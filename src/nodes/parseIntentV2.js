'use strict';

const fs   = require('fs');
const path = require('path');
// Canonical patterns live in shared/text-patterns.cjs — update there, not here.
const { SCREEN_OBSERVATION_RE } = require('../utils/textPatterns.cjs');
const { forceClassifyLocalPlan, _classifyDeterministic } = require('../utils/localPlanTemplates.js');

const INTENT_LOG_PATH = path.join(process.cwd(), 'logs', 'intent-classifier.log');
function writeIntentLog(entry) {
  try { fs.appendFileSync(INTENT_LOG_PATH, JSON.stringify(entry) + '\n', 'utf8'); }
  catch (_) {}
}

// ── Emit intent:decided progress event so the renderer can play intent sounds ──
// Flows through handoffRunner._makeProgressCallback → automation:progress IPC
function _emitIntentDecided(state, intent, confidence) {
  if (typeof state.progressCallback === 'function') {
    try {
      state.progressCallback({ type: 'intent:decided', intent, confidence });
    } catch (_) {}
  }
}

/**
 * parseIntentV2
 *
 * Slim rewrite — trusts the LLM classification from decomposePromptV2.
 * All regex hard-override guards removed. The LLM classifies intent correctly
 * when given a clean message; the planning LLM resolves ambiguity from context.
 *
 * Structural fast-paths kept (pipeline control signals, not NLU):
 *   1. recall_plan dot-syntax detection
 *   2. _planFile / _skillPlan / _planCorrectionMode / _resumeContext pass-through
 *   3. skillBuildRequest pass-through
 *   4. Multi-intent intentPlan processing (trust decomposePromptV2 estimates)
 *   5. _decomposedIntent signal from decomposePromptV2
 */

module.exports = async function parseIntentV2(state) {
  const { message, resolvedMessage, conversationHistory } = state;
  let   intentPlan = state.intentPlan;
  const logger = state.logger || console;
  const classifyMessage = resolvedMessage || message || '';

  // ── 1. Recall plan fast-path ────────────────────────────────────────────────
  if (message && typeof message === 'string') {
    const _recallRe    = /(?:^|\s)(?:run|repeat|redo|replay|recall|do)\s+([a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){1,4})(?:\s|$)/i;
    const _recallMatch = message.match(_recallRe);
    if (_recallMatch) {
      const { isValidDotName } = require('../utils/planCacheHelpers');
      const _candidate = _recallMatch[1].toLowerCase();
      if (isValidDotName(_candidate)) {
        logger.info(`[Node:ParseIntentV2] recall_plan: "${_candidate}"`);
        return {
          ...state,
          _recallPlanName: _candidate,
          intent: { type: 'command_automate', confidence: 1.0, entities: [], requiresMemoryAccess: false },
          metadata: { parser: 'recall-plan-passthrough', processingTimeMs: 0 },
        };
      }
    }
  }

  // ── 2. Structural pass-throughs ─────────────────────────────────────────────
  // Plan-dispatched task (planning lane → planRunner → handoff). The task
  // prompt is the atomic unit: never merge it into neighbours, never split it
  // into sub-intents — it already carries the user's approved scope. This is
  // the adjacency rule: _planTask goes straight to planSkills → execute.
  if (state._planTask) {
    logger.info(`[Node:ParseIntentV2] _planTask — forcing command_automate (no merge/decompose): "${(state.message || '').slice(0, 60)}"`);
    return { ...state, intent: { type: 'command_automate', confidence: 1.0, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'plan-task-passthrough', processingTimeMs: 0 } };
  }
  if (state._planFile && typeof state._planFile === 'string' && !state._planMode) {
    return { ...state, intent: { type: 'plan_execute', confidence: 1.0, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'plan-execute-passthrough', processingTimeMs: 0 } };
  }
  if (state._planMode) {
    logger.info(`[Node:ParseIntentV2] _planMode step — forcing command_automate: "${(state.message || '').slice(0, 60)}"`);
    return { ...state, intent: { type: 'command_automate', confidence: 1.0, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'plan-step-passthrough', processingTimeMs: 0 } };
  }
  if (state._skillPlan && Array.isArray(state._skillPlan)) {
    return { ...state, intent: { type: 'command_automate', confidence: 1.0, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'skill-plan-passthrough', processingTimeMs: 0 } };
  }
  if (state._planCorrectionMode) {
    return { ...state, intent: { type: 'command_automate', confidence: 1.0, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'plan-correction-override', processingTimeMs: 0 } };
  }
  if (state._resumeContext && typeof state._resumeContext === 'object') {
    const ctx = state._resumeContext;
    return { ...state, intentQueue: ctx.intentQueue || [], intentResults: ctx.intentResults || [], dataContext: ctx.dataContext || {}, isMultiIntent: !!(ctx.intentQueue?.length || ctx.intentResults?.length), _resumeContext: null };
  }
  if (state.skillBuildRequest && state.intent?.type === 'skill_build') {
    return state;
  }
  if (state._gatherQuestionPending && state._pendingIntent?.type === 'command_automate') {
    logger.info('[Node:ParseIntentV2] Gather answer resume — forcing command_automate');
    return { ...state, intent: { type: 'command_automate', confidence: 0.98, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'gather-answer-resume', processingTimeMs: 0 } };
  }

  // ── 2b. Structural routing intents — StateGraphBuilder routes on these ────────
  // These are deterministic linguistic patterns, not NLU ambiguity.
  // Must run before the LLM passthrough because decomposePromptV2 doesn't know
  // about these internal routing intents.

  // Lift constraint: "remove the rule", "allow me to X again", "stop blocking me"
  if (
    /\b(remove|lift|drop|delete|clear|forget|undo)\s+(the\s+)?(rule|constraint|restriction|block|ban)\b/i.test(classifyMessage) ||
    /\b(allow|let)\s+me\s+(to\s+)?\w.{0,40}\bagain\b/i.test(classifyMessage) ||
    /\b(i\s+want\s+to\s+be\s+able\s+to)\b.{0,40}\bagain\b/i.test(classifyMessage) ||
    /\b(stop|no\s+longer)\s+(blocking|restricting)\b/i.test(classifyMessage)
  ) {
    logger.debug(`[Node:ParseIntentV2] lift_constraint detected: "${classifyMessage.slice(0, 60)}"`);
    writeIntentLog({ ts: new Date().toISOString(), message: classifyMessage, carriedHint: null, parser: 'lift-constraint-override', intent: 'lift_constraint', confidence: 0.98 });
    return { ...state, intent: { type: 'lift_constraint', confidence: 0.98, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'lift-constraint-override', processingTimeMs: 0 } };
  }

  // Set constraint: "never let me...", "don't let me...", "prevent me from..."
  if (
    /^(never|don'?t|do\s+not|please\s+(don'?t|never|do\s+not))\s+(let\s+me|allow\s+(me\s+to|me)|let\s+me)\s+/i.test(classifyMessage) ||
    /^(prevent|stop)\s+me\s+from\s+/i.test(classifyMessage) ||
    /\b(block|restrict|disallow|forbid)\s+(me\s+from\s+|access\s+to\s+)/i.test(classifyMessage) ||
    /\b(don'?t|do\s*not|never|not)\s+(allow|let)\s+me\s+(to\s+)?(go\s+to|goto|visit|access|browse|open|navigate)\b/i.test(classifyMessage) ||
    /\b(block|prevent|stop)\s+me\s+(from\s+)?(going|visiting|accessing|browsing|opening|navigating)\b/i.test(classifyMessage)
  ) {
    logger.debug(`[Node:ParseIntentV2] set_constraint detected: "${classifyMessage.slice(0, 60)}"`);
    writeIntentLog({ ts: new Date().toISOString(), message: classifyMessage, carriedHint: null, parser: 'set-constraint-override', intent: 'set_constraint', confidence: 0.98 });
    return { ...state, intent: { type: 'set_constraint', confidence: 0.98, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'set-constraint-override', processingTimeMs: 0 } };
  }

  // App control mode: "control Slack", "turn on control mode", "exit control mode"
  const _APP_CTRL_ENTER = /\b(turn\s+on|enable|activate|enter|start|switch\s+to)\b.{0,20}\bcontrol\s*(mode)?\b|\bcontrol\s+(slack|word|chrome|safari|firefox|figma|vscode|vs\s*code|notion|gmail|zoom|this\s+app|the\s+app|current\s+app)\b|\b(control\s+mode|app\s+control)\b/i;
  const _APP_CTRL_EXIT  = /\b(exit|stop|quit|turn\s+off|disable|deactivate|leave|end|release)\b.{0,20}\bcontrol(\s+mode)?\b|\bcontrol\s+mode\s+(off|done)\b/i;
  if (_APP_CTRL_ENTER.test(classifyMessage) || _APP_CTRL_EXIT.test(classifyMessage)) {
    logger.debug(`[Node:ParseIntentV2] app_control_start detected: "${classifyMessage.slice(0, 60)}"`);
    writeIntentLog({ ts: new Date().toISOString(), message: classifyMessage, carriedHint: null, parser: 'app-control-override', intent: 'app_control_start', confidence: 0.99 });
    return { ...state, intent: { type: 'app_control_start', confidence: 0.99, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'app-control-override', processingTimeMs: 0 } };
  }

  // System settings: "set plans to auto approval", "change plan approval to always", "turn off plan approval"
  const _SETTINGS_RE = /\b(set|change|switch|turn|enable|disable|make)\b.{0,40}\b(plan\s*approval|auto[\s-]?approv|always\s*approv|settings?|preference)/i;
  if (_SETTINGS_RE.test(classifyMessage)) {
    logger.debug(`[Node:ParseIntentV2] system_settings detected: "${classifyMessage.slice(0, 60)}"`);
    writeIntentLog({ ts: new Date().toISOString(), message: classifyMessage, carriedHint: null, parser: 'system-settings-override', intent: 'system_settings', confidence: 0.95 });
    return { ...state, intent: { type: 'system_settings', confidence: 0.95, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'system-settings-override', processingTimeMs: 0 } };
  }

  // System introspection: "how many agents", "list my agents", "what's in the database", "show my rules"
  const _INTROSPECT_RE = /\b(how\s+many|list\s+(my|all|the)|what('s|s|\s+is)\s+(in\s+(the|my)\s+)?(database|duckdb|agents?\s*db)|show\s+(my|all|the)|count\s+(my|the))\s*(agents?|skills?|rules?|context\s*rules?|tables?|databases?|workspace|thinkdrop\s*dir)/i;
  if (_INTROSPECT_RE.test(classifyMessage)) {
    logger.debug(`[Node:ParseIntentV2] system_introspect detected: "${classifyMessage.slice(0, 60)}"`);
    writeIntentLog({ ts: new Date().toISOString(), message: classifyMessage, carriedHint: null, parser: 'system-introspect-override', intent: 'system_introspect', confidence: 0.95 });
    return { ...state, intent: { type: 'system_introspect', confidence: 0.95, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'system-introspect-override', processingTimeMs: 0 } };
  }

  // ── 3. Multi-intent: process sub-prompts from decomposePromptV2 ─────────────
  if (intentPlan && Array.isArray(intentPlan) && intentPlan.length > 1) {
    logger.info(`[Node:ParseIntentV2] intentPlan (${intentPlan.length} sub-prompts) — processing multi-intent pipeline`);

    // ── 3a. Group consecutive command_automate sub-prompts into merged entries ──
    // Consecutive command_automate sub-prompts (e.g. "post on Twitter", "share on
    // Facebook", "share on LinkedIn") target different agents for the SAME goal.
    // Merging them ensures resolveAgent sees ALL agents, preflightAgents checks ALL
    // agents, and planSkillsV2 generates ONE unified plan with a step per agent.
    // Non-consecutive command_automate sub-prompts stay separate — each is a
    // single-agent task with data flowing between steps via dependsOn.
    const grouped = [];
    let _gi = 0;
    while (_gi < intentPlan.length) {
      const sp = intentPlan[_gi];
      if ((sp.estimatedIntent || 'command_automate') === 'command_automate') {
        const group = [sp];
        let _gj = _gi + 1;
        while (_gj < intentPlan.length &&
               (intentPlan[_gj].estimatedIntent || 'command_automate') === 'command_automate') {
          group.push(intentPlan[_gj]);
          _gj++;
        }
        if (group.length === 1) {
          grouped.push(group[0]);
        } else {
          const mergedText = group.map(g => g.text).join('; ');
          const mergedDependsOn = [...new Set(group.flatMap(g => g.dependsOn || []))].sort((a, b) => a - b);
          const anyLongRunning = group.some(g => g.isLongRunning);
          // Deterministic composition — classify each sub-prompt against the
          // local-plan catalog. If every one hits a local (non-external)
          // template, concatenate the compiled plans and skip merged LLM
          // planning entirely. Observed failure: "set volume + open apple.com"
          // → planner emitted a bogus ask_user step ("which page?") for a URL
          // that was verbatim in the prompt, looping ask→replan→ask.
          // Any miss or external template falls back to the merged LLM plan
          // (multi-agent external plans need the unified preflight/auth path).
          let _detCompose = null;
          try {
            const hits = [];
            let allLocal = true;
            for (const g of group) {
              const hit = await forceClassifyLocalPlan(g.text, state._taskClassification, state.llmBackend, logger);
              if (!hit || hit === '__error' || hit.external) { allLocal = false; break; }
              hits.push(hit);
            }
            if (allLocal && hits.length === group.length) {
              _detCompose = {
                steps: hits.flatMap(h => h.skillPlan),
                templates: hits.map(h => h.template),
                lowRisk: hits.every(h => h.lowRisk),
              };
              logger.info(`[Node:ParseIntentV2] multi-compose: ${_detCompose.templates.join(' + ')} → ${_detCompose.steps.length} deterministic steps — skipping merged LLM planning`);
            } else {
              // Per-part classify failed — often a false split: "goto google
              // and search X" decomposed into "goto google" (unclassifiable
              // alone) + "search X". The FULL message may still hit a compound
              // template (page_nav_scan). Adopt it only when every part is a
              // nav/read verb — a mutating part must never be silently
              // absorbed into a single read-only template.
              const _READ_ONLY_PART = /^\s*(?:goto|go\s+to|open|visit|navigate(?:\s+to)?|search|look\s*(?:up|for)|find|browse|check(?:\s+out)?|read|tell\s+me|what|summar\w*|copy|print|show)/i;
              const _MUTATING = /\b(?:set|post|send|delete|remove|create|write|append|rename|move|add\s+to\s+cart|buy|order|purchase|click|type|fill|submit|download|install|sign\s+up|log\s*in|follow|like|comment|reply|book|schedule|cancel|save|turn|volume|mute|quit)\b/i;
              const _allReadOnly = group.every(g => _READ_ONLY_PART.test(g.text) && !_MUTATING.test(g.text));
              if (_allReadOnly) {
                const merged = await _classifyDeterministic(
                  state.message || mergedText, state._taskClassification, state.llmBackend, logger);
                if (merged && merged !== '__error' && merged !== '__timeout' && !merged.external) {
                  _detCompose = { steps: merged.skillPlan, templates: [merged.template], lowRisk: merged.lowRisk };
                  logger.info(`[Node:ParseIntentV2] multi-compose: per-part classify failed — merged full-message hit (${merged.template}) adopted`);
                }
              }
            }
          } catch (e) {
            logger.debug(`[Node:ParseIntentV2] multi-compose classify failed: ${e.message} — merged LLM path`);
          }
          grouped.push({
            text:            mergedText,
            estimatedIntent: 'command_automate',
            confidence:      0.90,
            order:           group[0].order,
            dependsOn:       mergedDependsOn,
            isLongRunning:   anyLongRunning,
            dataTemplate:    group[0].dataTemplate || null,
            _detCompose,
          });
          logger.info(`[Node:ParseIntentV2] Merged ${group.length} consecutive command_automate sub-prompts into one: "${mergedText.slice(0, 80)}"`);
        }
        _gi = _gj;
      } else {
        grouped.push(sp);
        _gi++;
      }
    }

    // ── 3b. If grouping collapsed everything to a single entry, use single-intent path ──
    // This handles the pure multi-agent case (all command_automate → one group →
    // single intent with merged text). Falls through to section 4 below.
    if (grouped.length === 1) {
      logger.info(`[Node:ParseIntentV2] All sub-prompts collapsed to single unified intent — using single-intent path`);
      intentPlan = [grouped[0]];
      // Fall through to section 4 (single intentPlan passthrough)
    } else {
      // Mixed intents: use grouped array for multi-intent pipeline
      intentPlan = grouped;

      const firstSub    = intentPlan[0];
      const firstResult = await module.exports({
        ...state,
        message:         firstSub.text,
        resolvedMessage: firstSub.text,
        intentPlan:      [firstSub],
        _subParse:       true,
      });

      const intentQueue = intentPlan.slice(1).map(sp => ({
        ...sp,
        intent:     sp.estimatedIntent || 'command_automate',
        confidence: typeof sp.confidence === 'number' ? sp.confidence : 0.70,
      }));

      intentQueue.forEach(sp => logger.debug(`[Node:ParseIntentV2] Queue [${sp.order}] "${sp.text.slice(0, 60)}" → ${sp.intent}`));

      // Log the WHOLE plan under the original message — the recursive call's
      // first-sub entry must not be the last matching row for this message
      // (the E2E harness reads intent+subs off the newest matching entry;
      // [web_search, screen_display] was being reported as bare web_search).
      writeIntentLog({
        ts: new Date().toISOString(), message: classifyMessage, carriedHint: null,
        parser: 'multi-intent-pipeline', intent: firstSub.estimatedIntent || 'command_automate',
        subPromptCount: intentPlan.length, durationMs: 0,
        subPrompts: intentPlan.map(sp => ({ order: sp.order, text: sp.text, estimatedIntent: sp.estimatedIntent || 'command_automate', dependsOn: sp.dependsOn || [], isLongRunning: !!sp.isLongRunning })),
      });

      return { ...firstResult, intentQueue, intentResults: [], dataContext: {}, isMultiIntent: true, originalPrompt: message };
    }
  }

  // ── 4. Trust decomposePromptV2 intentPlan (single sub-prompt) ───────────────
  if (intentPlan && Array.isArray(intentPlan) && intentPlan.length === 1) {
    const sp         = intentPlan[0];
    let   finalIntent = sp.estimatedIntent || 'general_knowledge';
    const finalConf   = typeof sp.confidence === 'number' ? sp.confidence : 0.88;

    // Safety net: classifyTask independently flags named-app UI inspection tasks
    // (e.g. "show me where the input area is in Slack") which decomposePromptV2 can
    // misclassify as screen_intelligence. Override to command_automate so planSkills
    // generates the correct app.agent get_recent_ocr + synthesize plan.
    // Spec precondition: the flag is only defined for a NAMED app — targetService
    // must be set. Without one the flag contradicts its own contract (observed:
    // "is there an error dialog on my screen" → isAppUiInspection:true with no
    // app named → a pure-observation question burned a plan + clarify gate).
    if (finalIntent === 'screen_intelligence' && state._taskClassification?.isAppUiInspection === true && state._taskClassification?.targetService) {
      logger.info(`[Node:ParseIntentV2] isAppUiInspection override: screen_intelligence → command_automate for "${classifyMessage.slice(0, 80)}"`);
      finalIntent = 'command_automate';
    }

    // Spatial analysis queries ("what regions are on screen", "describe the layout") need
    // app.agent analyze_spatial_grid — screen_intelligence → answer only has plain OCR text
    // and structurally cannot return spatial coordinate data.
    if (finalIntent === 'screen_intelligence' && state._taskClassification?.isSpatialAnalysis === true) {
      logger.info(`[Node:ParseIntentV2] isSpatialAnalysis override: screen_intelligence → command_automate for "${classifyMessage.slice(0, 80)}"`);
      finalIntent = 'command_automate';
    }

    // Active-document referents ("print this", "what's this page about",
    // "explain this file") resolve to a concrete file/URL via the classifier's
    // activeDocRef — they need deterministic retrieval (fs.read / web.crawl /
    // shell.run), not viewport OCR. activeDocRef==='screen' stays on the OCR
    // path — there is no file/URL target to fetch.
    // Precondition: the message must not name the screen itself. classifyTask
    // conflates a screen referent with whatever URL happens to be open
    // (observed: "read the text visible on my screen" → activeDocRef:'url'
    // because Chrome had YouTube open; "what app am I looking at" →
    // activeDocRef:'file' from the focused editor tab — the referent IS the
    // screen in both). Any screen-observation phrasing (shared vocabulary)
    // or explicit surface word means the classification contradicts the
    // message and the override is skipped.
    const _msgNamesScreen = SCREEN_OBSERVATION_RE.test(classifyMessage)
      || /\b(screen|display|monitor|desktop)\b/i.test(classifyMessage);
    if (finalIntent === 'screen_intelligence'
        && ['file', 'url'].includes(state._taskClassification?.activeDocRef)
        && !_msgNamesScreen) {
      logger.info(`[Node:ParseIntentV2] activeDocRef override: screen_intelligence → command_automate (${state._taskClassification.activeDocRef}) for "${classifyMessage.slice(0, 80)}"`);
      finalIntent = 'command_automate';
    }

    // app_automation tasks (e.g. "In Devin use the AI to add tests") must never be
    // downgraded to local_system/synthesize by the decomposer. Force command_automate.
    // Contradiction check: taskType is one flaky classifyTask label — it set
    // app_automation + targetService:'Devin' on "summarize what I worked on
    // recently" (a memory question; the active app leaked into the label).
    // When the decomposer's decision and the deterministic comms hint concur
    // on a non-automation intent, they outweigh the bare label.
    const _hintNorm = state._carriedHint === 'screen_analysis' ? 'screen_intelligence' : state._carriedHint;
    const _hintConfirmsNonAction = _hintNorm
      && _hintNorm !== 'command_automate'
      && _hintNorm === finalIntent;
    if (state._taskClassification?.taskType === 'app_automation' && !_hintConfirmsNonAction) {
      logger.info(`[Node:ParseIntentV2] app_automation override: ${finalIntent} → command_automate for "${classifyMessage.slice(0, 80)}"`);
      finalIntent = 'command_automate';
    }

    // Conversation-recall meta-questions must be memory_retrieve, not general_knowledge.
    // decomposePromptV2 should already catch this, but override as a safety net in case
    // the LLM fast-decision path returned general_knowledge (5).
    if (state._taskClassification?.isConversationRecall === true && finalIntent !== 'memory_retrieve') {
      logger.info(`[Node:ParseIntentV2] isConversationRecall override: ${finalIntent} → memory_retrieve for "${classifyMessage.slice(0, 80)}"`);
      finalIntent = 'memory_retrieve';
    }

    // Seeded memory_retrieve verdicts must not be re-lost to SERP or shell.
    // The RouteDecision envelope rode the handoff in as _taskClassification
    // — when it names memory_retrieve, a passive or automation pick is the
    // decomposer ignoring the seeded answer and re-classifying (observed:
    // "what time is my standup" → webSearch returned Agile-methodology
    // articles; "what is my wifi network called" → command_automate ran a
    // shell probe, both while the stored fact sat in memory). The envelope
    // is flaky at spotting recall shapes, so the deterministic possessive
    // question pattern ("what is my X", "when is my X") is a parallel
    // trigger — a personal-fact ask is memory-first by product design; a
    // retrieval miss answers honestly "not stored" instead of answering a
    // fact question with a system action.
    const _possessiveRecall = /\b(?:what|when|where|who|which)(?:'s|\s+(?:is|are|was|were|did|do|does))\s+my\b/i.test(classifyMessage);
    if ((state._taskClassification?.suggestedIntent === 'memory_retrieve' || _possessiveRecall)
        && ['question', 'general_knowledge', 'web_search', 'command_automate'].includes(finalIntent)) {
      logger.info(`[Node:ParseIntentV2] memory_retrieve override (${state._taskClassification?.suggestedIntent === 'memory_retrieve' ? 'envelope' : 'possessive-question'}): ${finalIntent} → memory_retrieve for "${classifyMessage.slice(0, 80)}"`);
      finalIntent = 'memory_retrieve';
    }

    // Scheduling tasks (reminders, timers, alarms, cron) must be command_automate,
    // not memory_store. The fast-decision classifier can confuse "remind me" (action)
    // with "remember that" (store). Override to command_automate so planSkills
    // generates the correct scheduling plan.
    if (state._taskClassification?.taskType === 'scheduling' && finalIntent !== 'command_automate') {
      logger.info(`[Node:ParseIntentV2] scheduling override: ${finalIntent} → command_automate for "${classifyMessage.slice(0, 80)}"`);
      finalIntent = 'command_automate';
    }

    // Envelope drift detector — executionIntent is classifyTask's folded
    // verdict for this single-step interpretation. On envelope-bound runs the
    // overrides above should be no-ops; a divergence means the envelope
    // missed a case the legacy overrides still catch. Log loudly so the gap
    // is visible in intent-classifier.log before the overrides are retired.
    const _execHint = state._taskClassification?.executionIntent;
    if (_execHint && finalIntent !== _execHint) {
      logger.warn(`[Node:ParseIntentV2] executionIntent drift — envelope=${_execHint} final=${finalIntent} for "${classifyMessage.slice(0, 80)}"`);
    }

    logger.debug(`[Node:ParseIntentV2] intentPlan passthrough → ${finalIntent} (${finalConf}): "${classifyMessage.slice(0, 80)}"`);
    // Recursive sub-parses (multi-intent firstSub) skip the log — the parent
    // writes a 'multi-intent-pipeline' row covering the full plan instead.
    if (!state._subParse) {
      writeIntentLog({ ts: new Date().toISOString(), message: classifyMessage, carriedHint: null, parser: 'llm-decompose', intent: finalIntent, confidence: finalConf, subPromptCount: 1, durationMs: 0, subPrompts: [{ order: 0, text: sp.text, estimatedIntent: finalIntent, dependsOn: [], isLongRunning: sp.isLongRunning, dataTemplate: sp.dataTemplate }] });
    }

    _emitIntentDecided(state, finalIntent, finalConf);
    return {
      ...state,
      intent: { type: finalIntent, confidence: finalConf, entities: [], requiresMemoryAccess: finalIntent === 'memory_retrieve' },
      metadata: { parser: 'decompose-passthrough', processingTimeMs: 0 },
      // Composed deterministic plan from the multi-sub-prompt merge — adopted
      // by planSkillsV2's _deterministicPlan fast-path (skips LLM planning).
      ...(sp._detCompose ? {
        _deterministicPlan: sp._detCompose.steps,
        _deterministicTemplate: `multi_compose:${sp._detCompose.templates.join('+')}`,
        _deterministicLowRisk: sp._detCompose.lowRisk,
      } : {}),
    };
  }

  // ── 5. _decomposedIntent signal (LLM collapsed single CA step) ─────────────
  if (state._decomposedIntent === 'command_automate') {
    logger.debug(`[Node:ParseIntentV2] _decomposedIntent passthrough → command_automate`);
    writeIntentLog({ ts: new Date().toISOString(), message: classifyMessage, carriedHint: null, parser: 'decomposed-intent-passthrough', intent: 'command_automate', confidence: 0.88 });
    _emitIntentDecided(state, 'command_automate', 0.88);
    return { ...state, intent: { type: 'command_automate', confidence: 0.88, entities: [], requiresMemoryAccess: false }, metadata: { parser: 'decomposed-intent-passthrough', processingTimeMs: 0 } };
  }

  // ── 6. Fallback: phi4 classification when decomposePrompt had no opinion ─────
  // This fires for messages that bypassed decomposePrompt (short greetings, etc.)
  const { mcpAdapter } = state;
  if (mcpAdapter) {
    try {
      const recentCtx = (conversationHistory || []).slice(-4)
        .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${String(m.content || '').slice(0, 150)}`)
        .join('\n');
      const classifyRes = await mcpAdapter.callService('phi4', 'intent.classify', {
        message: classifyMessage,
        llmIntent: null,
        llmConfidence: null,
        recentConversation: recentCtx || undefined,
      });
      if (classifyRes?.topIntent) {
        const xIntent = classifyRes.topIntent;
        const xConf   = classifyRes.topConfidence || 0.70;
        logger.debug(`[Node:ParseIntentV2] phi4 classify → ${xIntent} (${xConf.toFixed(2)}): "${classifyMessage.slice(0, 60)}"`);
        writeIntentLog({ ts: new Date().toISOString(), message: classifyMessage, carriedHint: null, parser: 'phi4-classify', intent: xIntent, confidence: xConf });
        _emitIntentDecided(state, xIntent, xConf);
        return {
          ...state,
          intent: { type: xIntent, confidence: xConf, entities: [], requiresMemoryAccess: xIntent === 'memory_retrieve' },
          metadata: { parser: 'phi4-classify', processingTimeMs: 0 },
        };
      }
    } catch (e) {
      logger.warn(`[Node:ParseIntentV2] phi4 classify failed: ${e.message}`);
    }
  }

  // ── 6.5. Ambiguity Clarification ───────────────────────────────────────
  // Don't override if decomposePrompt already provided an intent
  if (state.intentPlan || state._decomposedIntent) {
    logger.debug(`[Node:ParseIntentV2] Skipping clarification - decomposePrompt already provided intent`);
    return state;
  }

  const lower = classifyMessage.toLowerCase();
  const hasPlatform = /\b([a-z]+\.(com|org|net|io|ai|co|app|gov|edu)|[a-z]+ (app|service|platform|site|website|store|shop))\b/i.test(lower);
  const hasContentVerb = /\b(find|search|locate|get|extract|retrieve|look up|track down)\b/.test(lower);
  const hasLowConfidence = true; // We're in fallback path
  
  if (hasPlatform && hasContentVerb && hasLowConfidence) {
    // Extract platform name for clarification
    const platformMatch = lower.match(/\b([a-z]+\.(com|org|net|io|ai|co|app|gov|edu)|[a-z]+ (app|service|platform|site|website|store|shop))\b/i);
    const platform = platformMatch ? platformMatch[1] : 'that platform';
    
    logger.info(`[Node:ParseIntentV2] Ambiguity detected - requesting clarification for platform: ${platform}`);
    return {
      ...state,
      intent: { type: 'clarification_needed', confidence: 0.50, entities: [], requiresMemoryAccess: false },
      clarification: {
        question: `Are you asking me to search the web for information about your request, or navigate to ${platform} to find specific content there?`,
        options: ['Search the web', `Navigate to ${platform}`]
      },
      metadata: { parser: 'ambiguity-clarification', processingTimeMs: 0 },
    };
  }

  // ── 7. Final fallback: rule-based (only if decomposePrompt had no opinion) ───────
  // Don't override if decomposePrompt already provided an intent
  if (state.intentPlan || state._decomposedIntent) {
    logger.debug(`[Node:ParseIntentV2] Skipping rule-fallback - decomposePrompt already provided intent`);
    return state;
  }

  // Plan correction mode: when LLM fails to decompose the correction message,
  // default to command_automate since user is correcting a browser automation task
  if (state._planCorrectionMode) {
    logger.info(`[Node:ParseIntentV2] Plan correction mode with failed decomposition → command_automate: "${classifyMessage.slice(0, 60)}"`);
    return {
      ...state,
      intent: { type: 'command_automate', confidence: 0.75, entities: [], requiresMemoryAccess: false },
      metadata: { parser: 'plan-correction-fallback', processingTimeMs: 0 },
    };
  }

  // Platform + Content Discovery: finding/searching/locating content on named platforms
  // Examples: "find youtube videos", "search twitter for X", "locate files on drive"
  const CONTENT_DISCOVERY_VERBS = /\b(find|search|locate|track down|look up|get|extract|retrieve|pull up)\b/;
  const NAMED_PLATFORMS = /\b(youtube\.?com|youtube|twitter\.?com|x\.?com|tiktok|instagram|facebook|linkedin|reddit|github|gmail|google|netflix|spotify|slack|notion|docs\.google\.com|drive\.google\.com)\b/;
  const hasContentDiscovery = CONTENT_DISCOVERY_VERBS.test(lower);
  const hasNamedPlatform = NAMED_PLATFORMS.test(lower);
  
  let fallbackIntent = 'general_knowledge';
  
  // Check taskClassification from resolveReferencesV2 - if browser automation follow-up, default to command_automate
  const tc = state._taskClassification;
  if (tc?.taskType === 'browser' && tc?.isFollowUp) {
    fallbackIntent = 'command_automate';
    logger.info(`[Node:ParseIntentV2] taskClassification override (browser follow-up) → command_automate: "${classifyMessage.slice(0, 60)}"`);
  }
  else if (tc?.isBrowseOnly === true) {
    fallbackIntent = 'command_automate';
    logger.info(`[Node:ParseIntentV2] taskClassification override (isBrowseOnly) → command_automate: "${classifyMessage.slice(0, 60)}"`);
  }
  else if (tc?.taskType === 'app_automation') {
    fallbackIntent = 'command_automate';
    logger.info(`[Node:ParseIntentV2] taskClassification override (app_automation) → command_automate: "${classifyMessage.slice(0, 60)}"`);
  }
  else if (/\b(remember|my name is|i am|my email|note that|store that|save that)\b/.test(lower)) fallbackIntent = 'memory_store';
  else if (/\b(what did i|do you know my|recall|retrieve|look up my|what was|what'?s my|what is my|what are my|when is my|when was my|when are my|where is my|where are my|who is my|who was my|which is my)\b/.test(lower)) fallbackIntent = 'memory_retrieve';
  // Social media actions on named platforms → command_automate (verb+platform avoids false positives)
  else if (hasNamedPlatform && /\b(post|tweet|share|publish|comment|reply|message|dm|upload|like|follow|retweet|schedule)\b/.test(lower)) {
    fallbackIntent = 'command_automate';
    logger.info(`[Node:ParseIntentV2] Social media action on named platform → command_automate: "${classifyMessage.slice(0, 60)}"`);
  }
  else if (/\b(goto|go to|navigate|open|close|quit|exit|minimize|hide|show|stop|kill|launch|start|visit|click|run|execute|install|send|create|rename|move|delete|download|resize|maximize|scroll|type|press|drag|watch|stream|play|view|browse|load|fetch|scrape|automate|interact|remind|reminder|alarm|alert me|wake me)\b/.test(lower)) fallbackIntent = 'command_automate';
  // NEW: Content discovery on named platforms → command_automate (browser automation needed)
  else if (hasContentDiscovery && hasNamedPlatform) {
    fallbackIntent = 'command_automate';
    logger.info(`[Node:ParseIntentV2] Platform+discovery pattern detected → command_automate: "${classifyMessage.slice(0, 60)}"`);
  }
  else if (/^(hi|hello|hey|good morning|good afternoon|howdy|sup)\b/i.test(lower)) fallbackIntent = 'greeting';

  logger.debug(`[Node:ParseIntentV2] Rule fallback → ${fallbackIntent}: "${classifyMessage.slice(0, 60)}"`);
  writeIntentLog({ ts: new Date().toISOString(), message: classifyMessage, carriedHint: null, parser: 'rule-fallback', intent: fallbackIntent, confidence: 0.60 });

  return {
    ...state,
    intent: { type: fallbackIntent, confidence: 0.60, entities: [], requiresMemoryAccess: fallbackIntent === 'memory_retrieve' },
    metadata: { parser: 'rule-fallback', processingTimeMs: 0 },
  };
};
