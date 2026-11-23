'use strict';

/**
 * enhancePrompt
 *
 * Rewrites a terse user request into an executable task specification BEFORE
 * decomposePrompt/planSkills parse it. Every downstream consumer (decompose,
 * intent classification, planSkills step goals, screen.task, act.agent's
 * destination/entity extraction) otherwise re-parses the same ambiguous text
 * independently — each inventing its own interpretation ("add the song X to
 * the playlist" → destination "the"). One canonical spec fixes it at source.
 *
 * The spec injects four slots the terse prompt lacks:
 *   SURFACE       — where entities live ("left sidebar / Your Library")
 *   MECHANISM     — generic-but-true affordance path ("context menu → delete/
 *                   remove item → confirm"), never invented labels
 *   SKIP RULES    — per-item failure shapes ("rows with no delete option")
 *   TERMINATION   — checkable end state ("until only Quiet Hour remains")
 *
 * Writes state.enhancedMessage; state.message is never mutated (fallback).
 * Gated to action intents — greetings/knowledge/search/memory pass through.
 *
 * Observability: one JSONL line per call in logs/prompt-enhance.log carrying
 * original → enhanced + gate + timing (PROMPT_ENHANCE_LOG_PATH overrides).
 */

const fs = require('fs');
const path = require('path');

const ENHANCE_LOG_PATH = process.env.PROMPT_ENHANCE_LOG_PATH
  || (process.env.THINKDROP_PROJECT_ROOT
    ? path.join(process.env.THINKDROP_PROJECT_ROOT, 'logs', 'prompt-enhance.log')
    : path.join(process.cwd(), 'logs', 'prompt-enhance.log'));
let _logDirEnsured = false;
function writeEnhanceLog(entry) {
  try {
    if (!_logDirEnsured) { fs.mkdirSync(path.dirname(ENHANCE_LOG_PATH), { recursive: true }); _logDirEnsured = true; }
    fs.appendFileSync(ENHANCE_LOG_PATH, JSON.stringify(entry) + '\n', 'utf8');
  } catch (_) {}
}

let _TEMPLATE = null;
function template() {
  if (_TEMPLATE == null) {
    try { _TEMPLATE = fs.readFileSync(path.join(__dirname, '../prompts/prompt-enhance.md'), 'utf8'); }
    catch (_) { _TEMPLATE = false; }
  }
  return _TEMPLATE || null;
}

// Clear non-action intents from the classification envelope — anything else
// (command_automate, unset/uncertain with an action-y taskType) gets the pass.
const _SKIP_INTENTS = new Set([
  'greeting', 'general_knowledge', 'web_search', 'memory_store',
  'memory_retrieve', 'screen_display', 'screen_intelligence', 'clarify',
]);
const _ACTION_TASK_TYPES = new Set([
  'browser', 'command', 'messaging', 'file', 'media', 'schedule',
]);

module.exports = async function enhancePrompt(state) {
  const logger = state.logger || console;
  const message = String(state.resolvedMessage || state.message || '').trim();
  const tc = state._taskClassification || {};

  const skip = (reason) => {
    writeEnhanceLog({ ts: new Date().toISOString(), sessionId: state.sessionId || null,
      gate: `skipped:${reason}`, original: message, enhanced: null, llmMs: 0,
      promptChars: { in: message.length, out: 0 } });
    logger.debug(`[Node:EnhancePrompt] skipped (${reason})`);
    return state;
  };

  if (!message) return skip('empty');
  if (Array.isArray(state._deterministicPlan) && state._deterministicPlan.length) return skip('deterministic-plan');
  if (Array.isArray(state._skillPlan) && state._skillPlan.length) return skip('prebuilt-plan');

  const si = String(tc.suggestedIntent || '');
  const tt = String(tc.taskType || '');
  if (_SKIP_INTENTS.has(si)) return skip(`intent:${si}`);
  if (si !== 'command_automate' && si !== 'multi_step' && !_ACTION_TASK_TYPES.has(tt))
    return skip(`no-action-signal:${si || tt || 'none'}`);

  const tmpl = template();
  const llmBackend = state.llmBackend;
  if (!tmpl || !llmBackend) return skip(!tmpl ? 'no-template' : 'no-backend');

  const prompt = tmpl.replace('{{MESSAGE}}', message);
  const t0 = Date.now();
  let spec = '';
  try {
    const raw = await llmBackend.generateAnswer(prompt, {
      query: prompt,
      context: { systemInstructions: 'Rewrite the request into an executable task specification. Output only the specification text.' },
    }, { maxTokens: 400, temperature: 0.2, taskType: 'enhance' });
    spec = String(typeof raw === 'string' ? raw : (raw?.text || raw?.content || '')).trim();
  } catch (e) {
    logger.warn(`[Node:EnhancePrompt] enhance call failed: ${e.message} — passthrough`);
    return skip('llm-error');
  }
  const llmMs = Date.now() - t0;

  // Strip a leading "SPEC:" echo; reject empty/degenerate output.
  spec = spec.replace(/^\s*SPEC\s*:\s*/i, '').replace(/^["']|["']$/g, '').trim();
  if (!spec || spec.length < 20 || spec.length > 1500 || spec === message)
    return skip(spec === message ? 'unchanged' : 'bad-output');

  writeEnhanceLog({ ts: new Date().toISOString(), sessionId: state.sessionId || null,
    gate: 'enhanced', original: message, enhanced: spec, llmMs,
    model: llmBackend.getInfo?.().name || 'llmBackend',
    promptChars: { in: message.length, out: spec.length } });
  logger.info(`[Node:EnhancePrompt] "${message.slice(0, 60)}" → "${spec.slice(0, 80)}" (${llmMs}ms)`);

  // resolvedMessage is the canonical field every downstream consumer already
  // reads (`resolvedMessage || message` in decompose/classify/planSkills) —
  // writing the spec there threads it through ~20 sites with zero per-site
  // edits. state.message keeps the user's verbatim text as the fallback;
  // enhancedMessage stays for observability.
  return {
    ...state,
    enhancedMessage: spec,
    // originalMessage holds the user's pre-enhancement words — same contract
    // clarify's translate path uses. Don't overwrite an existing one.
    originalMessage: state.originalMessage || message,
    resolvedMessage: spec,
  };
};
