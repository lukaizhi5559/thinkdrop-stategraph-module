'use strict';

/**
 * planSkillsV2.js — clean rewrite of planSkills.js
 *
 * Architectural improvements:
 *   1. PROMPT TIER SELECTION — URL-presence check replaces regex stacking.
 *      Slim browser prompt fires ONLY when message has an explicit URL/hostname
 *      AND no filesystem/OS context from upstream nodes.
 *   2. EXTRACTED UTILITIES — helpers live in src/utils/ and are imported.
 *   3. SAME RUNTIME BEHAVIOUR — all fast-paths, LLM call, post-processing guards
 *      are preserved exactly as in planSkills.js.
 *
 * Rollback: change StateGraphBuilder.js back to require('./nodes/planSkills')
 */

const path = require('path');
const fs   = require('fs');
const os   = require('os');

const { parsePlan, buildStepDescription, serializeSkillPlanToMd, lintFileEditPlan, lintAtomicBrowserPlan, CONFIRM_ONLY_RE, FILE_EDIT_INTENT_RE, getAttachedFilePaths } = require('../utils/planHelpers');
const { SCREEN_VISUAL_KIND_RE, SCREEN_DELIVERABLE_RE } = require('../utils/textPatterns.cjs');
const { SITE_SEARCH_URLS } = require('../utils/localPlanTemplates');
const { formatHistoryTurns } = require('../utils/formatHistoryTurns');
const { parseLlmJson } = require('../utils/parseLlmJson');
const { canonicalAgent } = require('../utils/agentCanonical.cjs');

const PLAN_GENERATION_TIMEOUT_MS = parseInt(
  process.env.THINKDROP_PLAN_GENERATION_TIMEOUT_MS || '180000',
  10,
);

// Plan generation is a provider call, not an MCP step, so the executor's
// normal skill heartbeat never sees it. Keep the queue card alive while the
// provider is actively working, but retain a finite provider deadline so a
// hung plan call becomes a recoverable planError instead of a 240s stall.
function _runWithPlanningHeartbeat(promise, progressCallback, intervalMs = 15000) {
  if (typeof progressCallback !== 'function') return promise;
  let settled = false;
  let timer = null;
  const tick = () => {
    if (settled) return;
    try {
      progressCallback({ type: 'planning', message: 'Still planning steps…' });
    } catch (_) {}
    timer = setTimeout(tick, intervalMs);
    timer.unref?.();
  };
  timer = setTimeout(tick, intervalMs);
  timer.unref?.();
  const clear = () => {
    settled = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return Promise.resolve(promise).then(
    value => { clear(); return value; },
    error => { clear(); throw error; },
  );
}

// Resolve classifyDeepLinkType from command-service (walk up to find
// mcp-services) — same pattern executeCommand uses. Used to label resolved
// deep-link URLs in the planner prompt so the LLM knows a creation/search/
// compose URL already performed that action.
let _classifyDeepLinkType = null;
try {
  let _dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const _candidate = path.join(_dir, 'mcp-services', 'command-service', 'src', 'skill-helpers', 'deep-link-types.cjs');
    if (fs.existsSync(_candidate)) {
      _classifyDeepLinkType = require(_candidate).classifyDeepLinkType;
      break;
    }
    _dir = path.dirname(_dir);
  }
} catch (_) {}
if (!_classifyDeepLinkType) {
  _classifyDeepLinkType = (url) => {
    if (!url) return 'none';
    return /\/(new|create)(\/|$|\?|#)/i.test(url) ? 'creation' : 'none';
  };
}

// Strip internal source-dump blocks from synthesized content before it can be
// reused as a message body. executeCommand formats page results as
// "=== Source: <url> ===\n<raw text>" for internal synthesis — those headers
// and their raw paragraphs must NEVER reach a user-facing email (observed: a
// help-center source dump was typed verbatim into a Gmail body).
function _sanitizeSynthesisBody(text) {
  let t = String(text || '');
  if (/={2,}\s*Source:/i.test(t)) {
    t = t.replace(/={2,}\s*Source:[^\n]*\n?[\s\S]*?(?=\n\s*={2,}\s*Source:|$)/gi, '\n');
  }
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

// Select the prior synthesized result a referent like "email me these
// addresses" points at. Scans ALL of conversationHistory (not just the last
// 5 turns — the referent can live in a rotated session, surfaced via
// source:'semantic-result' enrichment) and skips send-confirmation syntheses
// ("Confirmed sent…") which carry a delivery verdict, not referent data.
// Falls back to the most recent candidate when every synthesis is a
// confirmation — its "Body Content:" field may still carry the data.
function _selectPriorSynthesis(conversationHistory = []) {
  const MESSAGING_REQ_RE = /\b(email|e-mail|send|mail|message|text|sms|slack|post|share|forward|reply)\b/i;
  const CONFIRM_RE = /confirmed sent|email (was |has been )?sent|message (was |has been )?sent|i'?ve sent|sent (the|it|that|your)|delivery (failed|status|notification)|mail delivery subsystem|successfully (sent|delivered)|has been delivered|summary of actions|actions? (were |was )?completed|task(s)? (was |were )?completed|all steps (succeeded|completed)/i;
  const candidates = [];
  for (let i = 0; i < conversationHistory.length; i++) {
    const m = conversationHistory[i];
    if (m.role !== 'assistant' || !m.content || !m.content.includes('Step outputs:')) continue;
    const prevUser = conversationHistory.slice(0, i).reverse().find(p => p.role === 'user');
    candidates.push({
      content: m.content,
      isConfirmation: (prevUser && MESSAGING_REQ_RE.test(prevUser.content || '')) || CONFIRM_RE.test(m.content),
    });
  }
  const extract = (c) => {
    const soIdx = c.content.indexOf('Step outputs:');
    const after = c.content.slice(soIdx + 'Step outputs:'.length).trim();
    const synthMatch = after.match(/\[synthesize\]:\n([\s\S]+?)(?=\n\[|$)/);
    return _sanitizeSynthesisBody(synthMatch ? synthMatch[1] : after).slice(0, 2000);
  };
  // Prefer the newest non-confirmation synthesis whose sanitized body isn't
  // just an internal source dump.
  for (const c of [...candidates].reverse()) {
    if (c.isConfirmation) continue;
    const body = extract(c);
    if (body.length >= 30) return body;
  }
  const last = candidates[candidates.length - 1];
  if (last) {
    const body = extract(last);
    if (body.length) return body;
  }
  // Fallback: no 'Step outputs:'-marked synthesis (e.g. the prior turn answered
  // directly — a research/chat reply stored as plain prose). Use the most recent
  // substantive assistant message so referents like "email this info" still
  // resolve to real content instead of a generic placeholder.
  const ACK_RE = /^(got\s+it\b|i'?ll\b|i\s+understand\b|based\s+on\b|understood\b|sure[,!\s]|of\s+course[,!\s]|happy\s+to\b|done\b|ok\b|okay\b|yes\b|no\b)/i;
  for (let i = conversationHistory.length - 1; i >= 0; i--) {
    const m = conversationHistory[i];
    if (m.role !== 'assistant' || m.sender === 'system' || m.role === 'system') continue;
    const c = _sanitizeSynthesisBody(String(m.content || '').trim());
    if (c.length < 30) continue;
    if (CONFIRM_RE.test(c) || ACK_RE.test(c)) continue;
    return c.slice(0, 2000);
  }
  return null;
}

// ── Hard guard: action plans must always end with synthesize ─────────────────
// The LLM planner sometimes omits the synthesize step (e.g. "ask the AI" read
// tasks, single shell.run plans). This post-processing guard appends a
// confirmation synthesize whenever the final step is a "doing" skill and no
// synthesize exists — the user always gets a result summary.
// Meta/pause steps (ask_user, needs_skill, schedule, api_suggest, profile.*)
// are exempt — they wait for input or exit early, so a trailing synthesize
// would be unreachable or wrong.
const _SYNTHESIZE_EXEMPT_SKILLS = new Set([
  'synthesize', 'ask_user', 'needs_skill', 'schedule', 'schedule_cancel', 'api_suggest',
  'profile.store_secret', 'smartFill',
  // edit.agent ends a plan with its own completion UX — a draft card +
  // Apply button or an applied-edit result. A trailing "confirm" synthesize
  // can't inspect the file and confabulates write status (lint drops it —
  // don't re-add it here).
  'edit.agent',
]);

// Graph-internal step names — handled by executeCommand directly, never sent
// to command-service dispatch. Canonical set lives in utils/skillIds.js
// (GRAPH_INTERNAL_SKILLS); _sanitizeSkillPlan's gate consults it.

// ── Atomic browser agents (Phase 6 of the monolith decomposition) ───────────
// When ATOMIC_BROWSER_AGENTS is enabled, browser.agent {action:'run'} steps are
// rewritten post-generation to the deterministic atomic skills based on the
// planner-emitted stepType:
//   navigate        → url.first.agent   (deep-link resolution + nav + auth gate)
//   on-page-action  → dom.act           (runtime router picks the tier executor)
//   verify          → turn.loop.agent   (verify-only turn loop, no mutations)
//   extract / none  → left as browser.agent (legacy path until Phase 7)
// A valid step.agentHint (just.type/meta.find/shortcut.keys/tab.map/gesture/
// arrow.grid/turn.loop .agent) is carried into dom.act args for the router.
// Default ON — prompts emit atomic names directly now, so this is a safety net
// for stale plans. Set ATOMIC_BROWSER_AGENTS=0/false/no to disable.
const _ATOMIC_BROWSER_AGENTS = !/^(0|false|no|off)$/i.test(process.env.ATOMIC_BROWSER_AGENTS || '');
const _ONPAGE_AGENT_HINTS = new Set([
  'just.type.agent', 'meta.find.agent', 'shortcut.keys.agent',
  'tab.map.agent', 'gesture.agent', 'arrow.grid.agent', 'turn.loop.agent',
]);

// Deterministic stepType inference for browser.agent steps that lack one —
// keeps cached/legacy plans migratable instead of falling through untouched.
// A fused step (no stepType) is nav+act by definition: action verbs are checked
// FIRST so the rewrite splits it into url.first.agent + dom.act rather than
// collapsing to navigate-only. args.url must NOT imply 'navigate' — preflight
// injects deep links (e.g. gmail ?compose=new) onto fused action steps.
const _ACT_TASK_RE = /\b(send|email|compose|reply|forward|post|tweet|publish|create|upload|book|schedule|buy|purchase|checkout|order|delete|remove|comment|like|follow|subscribe|add|fill|type|click|enter|submit|sign|rsvp|invite|download|play|read|check|list|show|find|look|view|archive|star|mute|search|message)\b/i;
const _NAV_TASK_RE = /\b(go to|goto|open|navigate|visit|log ?in|sign ?in|search\b.{0,40}\bon\b)\b/i;
const _VERIFY_TASK_RE = /\b(confirm|verify|check|make sure|ensure|validate)\b/i;
function _inferStepType(step) {
  const a = step?.args || {};
  const t = String(a.task || a.goal || '');
  if (_ACT_TASK_RE.test(t)) return 'on-page-action';
  if (_VERIFY_TASK_RE.test(t)) return 'verify';
  if (a.url || _NAV_TASK_RE.test(t)) return 'navigate';
  return 'on-page-action';
}

// Semantic-goal dedupe — when a screen.task.agent step already covers the UI
// goal, any second step whose text is the same request (service-prefixed
// variants like "spotify: <goal>" or wrapped forms like "Diagnose and
// complete: ...") would re-drive the same UI. Observed: screen.task succeeded,
// then a cli.agent step internally re-dispatched screen.task with a
// "spotify:"-prefixed prompt and failed, poisoning the result set.
// Match = ≥90% of the screen-task goal's content words appear in the other
// step's combined args+description text.
const _DEDUPE_STOP = new Set(['the','a','an','to','it','on','in','of','for','and','or','my','me','please','can','you','i','that','this','with','into','called','make','create','new','add','drive','ui','complete','diagnose','do','go']);
function _dedupeUiGoalSteps(plan, logger) {
  if (!Array.isArray(plan) || plan.length < 2) return plan;
  const _words = (s) => new Set(
    String(s || '')
      .replace(/^[a-z][\w.-]{1,30}:\s+/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(w => w && !_DEDUPE_STOP.has(w))
  );
  const _stepFields = (st) => {
    const a = st?.args || {};
    return [a.prompt, a.task, a.goal, a.description, st?.description]
      .filter(Boolean).map(t => _words(t)).filter(w => w.size > 0);
  };
  const _union = (st) => {
    const u = new Set();
    for (const w of _stepFields(st)) for (const x of w) u.add(x);
    return u;
  };
  const screenGoalIdx = plan
    .map((s, i) => (s?.skill === 'screen.task.agent' ? { i, w: _union(s) } : null))
    .filter(x => x && x.w.size > 0);
  if (!screenGoalIdx.length) return plan;
  const _DROPPABLE = new Set([
    'cli.agent', 'app.agent', 'browser.agent', 'browser.act', 'dom.act',
    'turn.loop.agent', 'playwright.agent', 'gesture.agent', 'arrow.grid.agent',
    'form.fill.agent', 'web.agent', 'url.first.agent', 'screen.task.agent',
  ]);
  const _covers = (sw, sg) => {
    let hit = 0;
    for (const w of sw) if (sg.has(w)) hit++;
    // the step's words are essentially a subset of the screen-task goal —
    // the screen step already owns this request
    return hit / sw.size >= 0.9;
  };
  const _keptScreenIdx = new Set();
  let _dropped = 0;
  const out = plan.filter((st, idx) => {
    if (!st?.skill || !_DROPPABLE.has(st.skill)) return true;
    // Per-field coverage: ANY single text field whose words are ~wholly inside
    // a screen goal marks a duplicate — cli.agent wraps goals in noise like
    // 'Diagnose and complete: "..." failed: typed text not found', which would
    // dilute a joined-field score, while its clean description still matches.
    const fields = _stepFields(st);
    if (!fields.length) return true;
    // For screen.task steps compare only against EARLIER kept screen goals —
    // a step always covers itself.
    const targets = st.skill === 'screen.task.agent'
      ? [..._keptScreenIdx].map(i => screenGoalIdx.find(g => g.i === i)?.w).filter(Boolean)
      : screenGoalIdx.map(g => g.w);
    const covered = fields.some(sw => targets.some(sg => _covers(sw, sg)));
    if (covered) {
      _dropped++;
      logger?.warn?.(`[Node:PlanSkillsV2] dropped duplicate UI-goal step ${st.skill} — screen.task.agent already covers it`);
      return false;
    }
    if (st.skill === 'screen.task.agent') _keptScreenIdx.add(idx);
    return true;
  });
  return _dropped ? out : plan;
}

function _rewriteBrowserStepsToAtomicAgents(skillPlan, logger, userMessage) {
  if (!_ATOMIC_BROWSER_AGENTS || !Array.isArray(skillPlan)) return skillPlan;
  const _clean = (o) => { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; return o; };

  // ── Dormant-driver lockdown (unconditional) ─────────────────────────────
  // The legacy UI-driver stack is DORMANT: still registered/dispatchable for
  // internal callers, but planners must never emit it. Any step that slips
  // through (cached plan, template, prompt residue) is rewritten here —
  // driving actions collapse to screen.task.agent (observe→resolve→act→
  // verify in the user's real app), page reads to screen.act copy_page.
  const _DORMANT_UI = new Set([
    'app.agent', 'browser.agent', 'playwright.agent', 'browser.act',
    'dom.act', 'turn.loop.agent', 'gesture.agent', 'arrow.grid.agent',
    'form.fill.agent', 'web.agent',
  ]);
  const _APP_READ_ACTIONS = new Set(['scan_page', 'read_screen', 'get_recent_ocr', 'read_url']);
  {
    let _dormantHit = false;
    const _out = [];
    // Consecutive UI-driving steps merge into ONE screen.task step — clause-split
    // UI goals ("make playlist X" / "add A" / "add B") must reach the executor
    // as a single prompt or learned-flow lookup and entity slots can't see
    // the whole request. screen.task.agent itself is mergeable for the same
    // reason: two adjacent screen.task steps are one UI segment.
    // url.first.agent is dormant for plan emission too — navigation folds
    // into the screen.task step that owns the goal (screen.task navigates
    // via `open` itself; a standalone nav step is a dead end). It was the
    // one gap in the lockdown: guide.step→url.first→dom.act→turn.loop
    // leaked through as [guide, url.first, screen.task, synth].
    const _MERGEABLE_UI = new Set([..._DORMANT_UI, 'url.first.agent', 'screen.task.agent', 'screen.act.agent']);
    // Deterministic recipe payloads must survive a merge — the verbatim-prompt
    // rebuild below otherwise un-pipes designed data (observed: the
    // materialize emit's "…use this extracted data:\n{{prev_stdout}}" spec got
    // replaced by the raw ask, so the fill step had no resume data and the
    // auto-loop invented {{name}}/{{email}} placeholders and typed them into
    // the form). Whitelist = args screen.task.agent consumes + recipe keys.
    const _CARRY_ARG_KEYS = new Set([
      'text', 'title', 'service', 'sessionId', 'windowOnly', 'fastAx', 'answers',
      'plan', 'entityItems', 'tsv', 'data', 'display', 'filePath',
      '_frontApp', '_browserName', '_containerSearch', '_startUrl', '_tabMatch',
    ]);
    let _pending = null;
    const _flush = () => {
      if (!_pending) return;
      _out.push(_pending.read
        ? { skill: 'screen.act.agent',
            description: _pending.desc || 'Read the visible page',
            args: { goal: 'copy the visible page text', steps: [{ action: 'copy_page', why: 'page-read' }] } }
        : { skill: 'screen.task.agent',
            description: _pending.desc || `Drive the UI: ${_pending.goal.slice(0, 70)}`,
            // The user's verbatim request wins over planner paraphrase —
            // reworded goals ("In the Spotify desktop app, ...") invent
            // nonexistent targets, fragment learned-flow keys, and drop
            // entity words the recipe slots need. But a {{…}} token marks a
            // designed data pipe (e.g. {{prev_stdout}} filled at dispatch) —
            // keep the crafted prompt or the step silently loses its data.
            args: { ..._pending.extraArgs,
                    prompt: _pending.hasTemplate ? _pending.goal : (userMessage || _pending.goal) } });
      _pending = null;
    };
    for (const step of skillPlan) {
      const _isUiStep = step?.skill && _MERGEABLE_UI.has(step.skill);
      if (!_isUiStep) { _flush(); _out.push(step); continue; }
      _dormantHit = _dormantHit || _DORMANT_UI.has(step.skill);
      const a = step.args || {};
      const goal = String(a.task || a.goal || a.prompt || step.description || userMessage || '').trim();
      const isRead = (step.skill === 'app.agent' && _APP_READ_ACTIONS.has(String(a.action || '')))
        || (step.skill === 'screen.act.agent' && Array.isArray(a.steps) && a.steps.some(s => s?.action === 'copy_page'));
      if (_pending && (_pending.read !== isRead)) _flush();
      if (!_pending) _pending = { read: isRead, goal: '', desc: step.description, extraArgs: {}, hasTemplate: false };
      if (/\{\{[^{}]*\}\}/.test(JSON.stringify(a))) _pending.hasTemplate = true;
      for (const k of _CARRY_ARG_KEYS) if (a[k] !== undefined) _pending.extraArgs[k] = a[k];
      if (goal && !_pending.goal.includes(goal)) _pending.goal = _pending.goal ? `${_pending.goal} ${goal}` : goal;
    }
    _flush();
    // _out is identical to the input when nothing was rewritten or merged —
    // assigning unconditionally is safe and covers pure screen.task merges
    // that set no dormant flag.
    if (_dormantHit || _out.length !== skillPlan.length) {
      logger?.warn?.('[Node:PlanSkillsV2] dormant-driver lockdown: rewrote/merged UI-driver step(s) → screen.task/copy_page');
    }
    skillPlan = _out;

    // App-launch steps via cli.agent/terminal.agent are setup noise: when a
    // screen task exists its own deriveSteps setup opens the destination
    // (web URL or app) — the launch step is redundant and wrong when the
    // native app isn't installed (observed: "Launch or bring the Spotify
    // application to the foreground" → cli.agent binary hunt → 8-step fail,
    // while the task wanted the web player). Bare open-app plans without a
    // UI step fold to a deterministic `open -a` — never a cli crawl.
    const _OPENISH = /\b(open|launch|install|start|bring|activate|find|locate)\b[\s\S]{0,80}\b(app|application|program|\.app\b|player|browser|foreground|front)\b|navigate\s+to/i;
    const _hasScreenTask = skillPlan.some(s => s?.skill === 'screen.task.agent' || s?.skill === 'screen.act.agent');
    skillPlan = skillPlan.flatMap(step => {
      const sk = step?.skill;
      if (sk !== 'cli.agent' && sk !== 'terminal.agent' && sk !== 'shell.run') return [step];
      const txt = `${step?.description || ''} ${step?.args?.prompt || step?.args?.task || step?.args?.command || step?.args?.goal || ''}`;
      if (!_OPENISH.test(txt)) return [step];
      if (_hasScreenTask) {
        logger?.warn?.(`[Node:PlanSkillsV2] dropped app-launch step ${sk} — screen task setup owns the destination`);
        return [];
      }
      if (sk === 'shell.run') return [step];
      const m = txt.match(/(?:open|launch|start|bring)\s+(?:or\s+bring\s+)?(?:the\s+)?([A-Za-z0-9 ._'-]{1,30}?)(?:\s+(?:desktop\s+)?(?:app|application|program|player|browser)\b|\.app\b|\s+to\b|$)/i);
      const app = (m?.[1] || '').trim();
      return [{ skill: 'shell.run', description: `Open ${app || 'the application'}`,
                args: { command: app ? `open -a "${app}"` : (step.args?.command || '') } }];
    });
  }
  // Browser-automation kill switch — url.first/turn.loop/dom.act aren't
  // dispatchable when settings.browserAutomation is off. UI interaction
  // (navigate/click/type/verify on a page or in an app) collapses into
  // screen.task.agent: the screen-driven executor that observes the screen,
  // resolves visible elements, performs physical CGEvent input, verifies,
  // and recovers — in the user's real browser/app, no automation session.
  // It derives its own setup (open URL / focus app via `open`) and steps
  // from the natural-language goal, and self-verifies, so no separate
  // verify step follows it.
  const _browserOff = (() => {
    try { return !require('../../../shared/browser-automation.cjs').isBrowserAutomationEnabled(); } catch (_) { return false; }
  })();
  if (_browserOff) {
    const _UI_DRIVING = new Set([
      'url.first.agent', 'dom.act', 'turn.loop.agent', 'browser.act',
      'browser.agent', 'playwright.agent', 'gesture.agent', 'arrow.grid.agent',
    ]);
    const _screenStep = (goal, desc) => ({
      skill: 'screen.task.agent',
      description: desc || `Drive the UI: ${String(goal).slice(0, 70)}`,
      args: { prompt: String(goal) },
    });
    const _goalOf = (step) =>
      String(step?.args?.task || step?.args?.goal || step?.description || userMessage || '').trim();
    // Pure-UI plan (every step is browser-driving or synthesize) → one
    // screen.task step with the original prompt: it re-derives setup+steps
    // better than stepwise fragments, and a multi-service prompt stays whole.
    const _isUiOnly = skillPlan.length > 0 && skillPlan.every(s =>
      !s?.skill || _UI_DRIVING.has(s.skill) || s.skill === 'synthesize');
    if (_isUiOnly && userMessage) {
      const _synth = skillPlan.filter(s => s?.skill === 'synthesize');
      return _dedupeUiGoalSteps([_screenStep(userMessage), ..._synth], logger);
    }
    const _out0 = [];
    for (const step of skillPlan) {
      if (!step?.skill) { _out0.push(step); continue; }
      if (step.skill === 'screen.task.agent') { _out0.push(step); continue; } // no double-wrap
      if (_UI_DRIVING.has(step.skill)) {
        const goal = _goalOf(step);
        if (goal) _out0.push(_screenStep(goal));
        continue; // no goal text at all → drop the dead step
      }
      _out0.push(step); // app.agent reads, shell.run, cli.agent, etc. pass through
    }
    return _dedupeUiGoalSteps(_out0, logger);
  }
  // Track which agents already have a navigation step in this plan — a legacy
  // nav+act fused step (no stepType, e.g. localPlanTemplates service_task) must
  // split into url.first + dom.act so navigation isn't silently dropped.
  const _navigatedAgents = new Set(
    skillPlan
      .filter(s => s?.skill === 'url.first.agent' || (s?.skill === 'browser.agent' && s.args?.action === 'run' && s.stepType === 'navigate'))
      .map(s => String(s.args?.agentId || '').toLowerCase())
  );
  const _out = [];
  let _rewritten = 0;
  for (const step of skillPlan) {
    // Contract mismatch — a dom.act step the planner TYPED as 'navigate' is
    // a navigation step wearing the wrong skill (observed: a live-page-bound
    // plan emitted stepType:'navigate' + skill:'dom.act', which scanned the
    // stale tab instead of navigating). stepType is the intent annotation —
    // it wins over the skill field.
    if (step?.skill === 'dom.act' && (step.stepType === 'navigate' || step.stepType === 'verify')) {
      const a = step.args || {};
      if (step.stepType === 'navigate') {
        _out.push({ ...step, skill: 'url.first.agent',
          args: _clean({ task: a.task || a.goal, agentId: a.agentId, url: a.url, service: a.service, sessionId: a.sessionId, headed: a.headed }) });
        _navigatedAgents.add(String(a.agentId || '').toLowerCase());
      } else {
        _out.push({ ...step, skill: 'turn.loop.agent',
          args: _clean({ goal: a.task || a.goal, mode: 'verify', agentId: a.agentId, sessionId: a.sessionId, url: a.url }) });
      }
      _rewritten++;
      continue;
    }
    if (step?.skill !== 'browser.agent' || step.args?.action !== 'run') { _out.push(step); continue; }
    const a = step.args || {};
    const agentKey = String(a.agentId || '').toLowerCase();
    const hint = (step.agentHint || a.agentHint || null);
    const validHint = hint && _ONPAGE_AGENT_HINTS.has(hint) ? hint : null;
    const stepType = step.stepType || _inferStepType(step);
    switch (stepType) {
      case 'navigate':
        _out.push({ ...step, skill: 'url.first.agent',
          args: _clean({ task: a.task, agentId: a.agentId, url: a.url, service: a.service, sessionId: a.sessionId, headed: a.headed }) });
        _navigatedAgents.add(agentKey);
        _rewritten++;
        break;
      case 'verify':
        _out.push({ ...step, skill: 'turn.loop.agent',
          args: _clean({ goal: a.task, mode: 'verify', agentId: a.agentId, sessionId: a.sessionId, url: a.url }) });
        _rewritten++;
        break;
      case 'on-page-action': {
        // Fused nav+act step (no nav step for this agent earlier in the plan):
        // prepend a url.first.agent step so the session actually navigates.
        if (agentKey && !_navigatedAgents.has(agentKey)) {
          _out.push({ ...step, skill: 'url.first.agent', stepType: 'navigate',
            description: `Navigate to ${a.agentId || 'service'}`,
            args: _clean({ task: a.task, agentId: a.agentId, url: a.url, service: a.service, sessionId: a.sessionId, headed: a.headed }) });
          _navigatedAgents.add(agentKey);
          _rewritten++;
        }
        const _actArgs = _clean({ task: a.task, agentId: a.agentId, url: undefined, sessionId: a.sessionId, pageCategory: a.pageCategory, agentContext: a.agentContext });
        if (validHint) _actArgs.agentHint = validHint;
        _out.push({ ...step, skill: 'dom.act', args: _actArgs });
        _rewritten++;
        break;
      }
      default:
        _out.push(step); // 'extract' — keep legacy browser.agent
    }
  }
  if (_rewritten) logger?.info(`[Node:PlanSkillsV2] atomic-agents: rewrote ${_rewritten} browser.agent step(s) to atomic skills`);
  return _dedupeUiGoalSteps(_out, logger);
}

// Thin wrapper — apply the atomic-browser plan lint and keep only the plan.
// The lint guarantees a url.first.agent is never a dead end: mutation residue
// gets a dom.act step spliced in, and pure display-nav is downgraded to the
// app.agent real-browser lane when nothing reuses the session.
function _lintAtomicPlan(p, logger, extConnectedOrSessions, prompt, state) {
  const extSessions = Array.isArray(extConnectedOrSessions) ? extConnectedOrSessions : null;
  const linted = lintAtomicBrowserPlan(p, logger, {
    extConnected: extSessions ? extSessions.length > 0 : !!extConnectedOrSessions,
    extSessions,
    prompt,
    boundSession: state?.activeBrowserSessionId || null,
    boundUrl: state?.activeBrowserUrl || null,
    priorScreenUrl: state?._priorScreenContext?.url || null,
    taskClassification: state?._taskClassification || null,
    onScreenRef: state?._onScreenRef || null,
  }).plan;
  return _guardVideoSteps(linted, extSessions, logger);
}

// ── video.agent live-tab guard ───────────────────────────────────────────────
// The compile-time bake in handoff can't cover LLM-planned or replanned steps.
// Same rule there and here, defined once in shared/live-tabs.cjs: a video.agent
// live-watch step with no URL binds the tab media state says is the video —
// never a discovery step, never prompt text. A step we can't bind stays
// unbound (the skill resolves at runtime or fails into its own recovery —
// never into cli.agent).
//
// Plan-session coherence comes first: when the plan itself navigated a tab
// this turn (url.first.agent / browser.agent navigate), the page holding the
// video is THAT session — observed failure: url.first opened youtube_agent on
// a watch?v= URL while watch_live probed ext:default's unrelated front tab.
// Binding falls back to pickVideoTab only when the plan didn't navigate.
function _guardVideoSteps(plan, extSessions, logger) {
  if (!Array.isArray(plan) || !plan.length) return plan;
  const lt = require('../../../shared/live-tabs.cjs');
  const _deriveSession = (a) => {
    const raw = String(a?.agentId || 'default').trim();
    if (/^(ext:|open:|bg:)/i.test(raw)) return raw;
    return `${raw.replace(/\.agent$/i, '').replace(/_agent$/i, '').replace(/\s+/g, '_')}_agent`;
  };
  // url.first maps agent-derived names to ext: form when the extension owns
  // the session — prefer the bound form when a same-named ext session exists.
  const _extForm = (sid) => {
    const m = (extSessions || []).find(x => x && (x.sessionId === sid || x.sessionId === `ext:${sid}`));
    return m ? m.sessionId : sid;
  };
  let planNavSession = null;
  let planNavUrl = null;
  for (const s of plan) {
    const sk = s?.skill;
    if (sk === 'url.first.agent'
        || (sk === 'browser.agent' && ['navigate', 'run'].includes(s.args?.action))) {
      planNavSession = s.args?.sessionId || _deriveSession(s.args);
      if (s.args?.url) planNavUrl = s.args.url;
      continue;
    }
    if (sk !== 'video.agent') continue;
    // A bg/extraction session is never a valid live-watch target — strip it
    // even when there are no live sessions to re-resolve (runtime fallback).
    if (lt.isBackgroundSession(s.args && s.args.sessionId)) {
      delete s.args.sessionId;
      (logger || console).info(`[Node:PlanSkillsV2] video.agent guard — stripped bg sessionId from ${(s.args && s.args.action) || 'watch_video'}`);
    }
    const args = s.args || {};
    const action = args.action || 'watch_video';
    const stepUrl = String(args.videoUrl || args.pageUrl || '');
    // Unresolved token forms — {{_ctx_url_3}} ask-user vars, {{skill.url}}
    // result refs — are not real URLs; the step needs binding, not a skip.
    const placeholderUrl = /_ctx_|\{\{/.test(stepUrl);
    const urlMatchesNav = !!(planNavUrl && stepUrl && stepUrl === planNavUrl);
    // Bind the plan's navigated session when the watch target IS that page:
    // no URL yet, an unresolved context token, or the same URL the nav used.
    // A video-host nav URL also covers a placeholder token pointing at it.
    const navIsVideo = !!(planNavUrl && lt.isVideoHost(planNavUrl));
    if (planNavSession && !lt.isBackgroundSession(planNavSession)
        && (lt.wantsLiveTab(s) || placeholderUrl || urlMatchesNav || (navIsVideo && !stepUrl))) {
      const sid = _extForm(planNavSession);
      s.args = {
        ...args,
        ...(navIsVideo && (!stepUrl || placeholderUrl) ? { videoUrl: planNavUrl } : {}),
        sessionId: sid,
        ...(action === 'watch_live' ? { liveTab: true } : {}),
      };
      (logger || console).info(`[Node:PlanSkillsV2] video.agent guard — ${action} bound to plan session ${sid}${planNavUrl ? ` (${planNavUrl})` : ''}`);
      continue;
    }
    if (!lt.wantsLiveTab(s)) continue;
    if (!Array.isArray(extSessions) || !extSessions.length) continue;
    const tab = lt.pickVideoTab(extSessions);
    if (!tab) {
      (logger || console).info(`[Node:PlanSkillsV2] video.agent guard — live step unbound (no playing/video tab), runtime will resolve`);
      continue;
    }
    s.args = {
      ...args,
      ...(tab.url ? { videoUrl: tab.url } : {}),
      sessionId: tab.sessionId,
      ...(action === 'watch_live' ? { liveTab: true } : {}),
    };
    (logger || console).info(`[Node:PlanSkillsV2] video.agent guard — ${action} bound to ${tab.sessionId} (${tab.url || 'no url'})`);
  }
  return plan;
}

// interactiveActions vocabulary values that imply on-page mutation — used to
// reject a plan that is still nav-only end-to-end after the lint.
const _MUTATION_CLASSIFIED_ACTIONS = new Set([
  'post', 'save', 'create', 'move', 'delete', 'send', 'reply', 'comment',
  'add_to_cart', 'checkout', 'place_order', 'filter_ui', 'sort_ui',
  'fill_form', 'submit_form', 'book', 'schedule', 'upload', 'invite',
]);
function _mutationExpected(state) {
  const _tc = state?._taskClassification || state?.taskClassification;
  return Array.isArray(_tc?.interactiveActions)
    && _tc.interactiveActions.some(a => _MUTATION_CLASSIFIED_ACTIONS.has(String(a)));
}

function _ensureSynthesizeStep(skillPlan, userMessage) {
  if (!Array.isArray(skillPlan) || skillPlan.length === 0) return skillPlan;
  if (skillPlan.some(s => s.skill === 'synthesize')) return skillPlan;

  const lastStep = skillPlan[skillPlan.length - 1];
  if (!lastStep?.skill || _SYNTHESIZE_EXEMPT_SKILLS.has(lastStep.skill)) return skillPlan;

  const msgLower = (userMessage || '').toLowerCase();
  const _EDIT_VERBS = /\b(add|edit|modify|write|create|update|delete|remove|insert|replace|rename|move|fix|implement|generate|build|scaffold|extract|convert|translate|format|lint|debug|patch|apply)\b/;
  const _READ_VERBS = /\b(examine|read|summarize|explain|tell me about|what does|what is|describe|show me|review|analyze|inspect|investigate|find|locate|search|list|get|fetch|query|check|verify|confirm|report|present|ask)\b/;
  // Read-typed endings produce content to answer with — "what's this about"
  // needs the answer flavor, not "Done — ran the step". Covers the read
  // pseudo-skills and read actions on the agent skills.
  const _READ_ENDING_SKILLS = new Set(['fs.read', 'doc.read', 'screen.capture', 'image.analyze', 'web.agent', 'web.crawl']);
  const _READ_ENDING_ACTIONS = {
    'app.agent':     new Set(['run_app_flow', 'run_agent', 'scan_page', 'get_recent_ocr', 'read_screen']),
    'browser.act':   new Set(['getPageText', 'waitForStableText']),
    'browser.agent': new Set(['scan_page']),
  };
  const _QUESTION_RE = /^(?:what|what's|whats|who|whom|whose|where|when|why|how|which|is|are|was|were|do|does|did|can|could|tell me|show me|describe|summarize|explain)\b/i;
  const lastAction = lastStep.args?.action;
  const isReadEnding = _READ_ENDING_SKILLS.has(lastStep.skill)
    || !!(_READ_ENDING_ACTIONS[lastStep.skill] && _READ_ENDING_ACTIONS[lastStep.skill].has(lastAction));
  const isQuestion = _QUESTION_RE.test((userMessage || '').trim()) || /\?\s*$/.test(userMessage || '');
  const isEdit = _EDIT_VERBS.test(msgLower) && !_READ_VERBS.test(msgLower);
  const wantsAnswer = !isEdit && (isReadEnding || isQuestion || _READ_VERBS.test(msgLower));

  const synthesizePrompt = wantsAnswer
    ? `Answer the user's original question using the step output above. Original question: ${userMessage}`
    : isEdit
      ? `Summarize what was done in response to: ${userMessage}`
      : `Confirm what was done in response to: ${userMessage}`;

  // Confirm-only prompts are hollow work — lintFileEditPlan drops them at
  // execution (CONFIRM_ONLY_RE + <400 chars), leaving a phantom step in the
  // progress UI. Skip the append outright so the plan and the card agree.
  if (synthesizePrompt.length < 400 && CONFIRM_ONLY_RE.test(synthesizePrompt)) {
    return skillPlan;
  }

  skillPlan.push({
    skill: 'synthesize',
    description: wantsAnswer ? 'Present the answer to the user' : 'Confirm the result to the user',
    args: { prompt: synthesizePrompt },
  });
  return skillPlan;
}

// ── Preflight deep-link injection ────────────────────────────────────────────
// The preflight deep-link is resolved per agentId using the full task context.
// It's always more accurate than what the LLM guessed. The deepLinkMap is keyed
// by agentId, so:
//   - Different agents → different URLs (fixes cross-agent URL contamination)
//   - Same agent in multiple steps → same URL → browser.agent skips re-navigation
// Exception: template variables ({{bestUrl}}, {{PREV_OUTPUT}}) are preserved —
// they come from prior step output, not the LLM's guess.
// Used by BOTH the LLM plan path and the deterministic-template path (det plans
// previously bypassed this entirely — the gmail compose URL resolved in
// preflight never reached browser.agent run's args.url → urlFirstNav=false).
function _injectPreflightDeepLinks(skillPlan, state, logger) {
  if (!Array.isArray(skillPlan)) return skillPlan;
  const _log = logger || console;
  const deepLinkMap = new Map();
  const pfAgents = state?.preflightResult?.agents || [];
  for (const a of pfAgents) {
    if (a?.agentId && a?.deepLinkUrl) {
      deepLinkMap.set(a.agentId.toLowerCase(), { url: a.deepLinkUrl, source: a.deepLinkSource || null });
    }
  }
  if (deepLinkMap.size === 0) return skillPlan;

  // Track which agents have already received a URL — only inject for the FIRST
  // same-agent step. Subsequent steps must NOT get a creation deep-link URL
  // because it triggers urlFirstNav=true → classifyDeepLinkType=creation →
  // disables tiers 2,3,4 (Meta+F, Shortcuts, Tab-Map) needed for content entry.
  const _urlInjectedAgents = new Set();
  for (const step of skillPlan) {
    // url.first.agent is the atomic nav step — same deep-link injection applies.
    const _isNavTarget =
      (step.skill === 'browser.agent' && step.args?.action === 'run') ||
      step.skill === 'url.first.agent';
    if (_isNavTarget && step.args?.agentId) {
      const dl = deepLinkMap.get(step.args.agentId.toLowerCase());
      if (dl?.url) {
        // Don't override template variables — they come from prior step output
        const _isTemplateVar = step.args.url && /\{\{[^}]+\}\}/.test(step.args.url);
        if (_isTemplateVar) {
          _log.info(`[Node:PlanSkillsV2] Preserving template URL for ${step.args.agentId}: ${step.args.url}`);
        } else if (_urlInjectedAgents.has(step.args.agentId.toLowerCase())) {
          // Second+ step for same agent — strip URL so urlFirstNav=false and
          // all tiers (Tab-Map, Shortcuts) are available for content entry.
          // Legacy browser.agent semantics ONLY: a url.first.agent step is a
          // pure navigation — its args.url IS the destination, never strip it.
          if (step.skill === 'browser.agent' && step.args.url) {
            const _oldUrl = step.args.url;
            delete step.args.url;
            _log.info(`[Node:PlanSkillsV2] Stripped URL from subsequent same-agent step for ${step.args.agentId} ("${_oldUrl}" → none — would disable content-entry tiers)`);
          }
        } else {
          const _hadUrl = !!step.args.url;
          const _oldUrl = step.args.url || null;
          step.args.url = dl.url;
          _urlInjectedAgents.add(step.args.agentId.toLowerCase());
          if (_hadUrl && _oldUrl !== dl.url) {
            _log.warn(`[Node:PlanSkillsV2] Overrode LLM URL for ${step.args.agentId}: "${_oldUrl}" → "${dl.url}" (source=${dl.source || 'unknown'})`);
          } else {
            _log.info(`[Node:PlanSkillsV2] Injected deep-link URL for ${step.args.agentId}: ${dl.url} (source=${dl.source || 'unknown'})`);
          }
        }
      }
    }

    // app.agent navigate_url steps have no agentId — match by URL host
    // against agents whose startUrl host resolved a deep-link in preflight.
    // Corrects LLM-guessed URLs on authed services with the real deep link.
    if (step.skill === 'app.agent' && step.args?.action === 'navigate_url' && step.args?.url) {
      const _isTemplateVar = /\{\{[^}]+\}\}/.test(step.args.url);
      if (!_isTemplateVar) {
        try {
          const _stepHost = new URL(step.args.url).hostname.replace(/^www\./, '').toLowerCase();
          const _match = pfAgents.find(a => {
            if (!a?.deepLinkUrl || !a?.startUrl) return false;
            try {
              const _agentHost = new URL(a.startUrl).hostname.replace(/^www\./, '').toLowerCase();
              return _stepHost === _agentHost || _stepHost.endsWith('.' + _agentHost);
            } catch (_) { return false; }
          });
          if (_match && _match.deepLinkUrl !== step.args.url) {
            _log.info(`[Node:PlanSkillsV2] Overrode navigate_url URL for host ${_stepHost}: "${step.args.url}" → "${_match.deepLinkUrl}" (source=${_match.deepLinkSource || 'unknown'})`);
            step.args.url = _match.deepLinkUrl;
          }
        } catch (_) { /* non-fatal */ }
      }
    }
  }
  return skillPlan;
}

// ── Browser-step agentId post-pass ───────────────────────────────────────────
// Every browser-family step must carry the service agentId — execution groups
// lanes by args.agentId, so a step without one (observed: a turn.loop verify
// step) spawns a parallel lane, derives 'default_agent', launches a fresh
// about:blank browser, and verifies nothing. Fill it from the nearest
// preceding browser step deterministically — works for LLM and template plans.
const _BROWSER_STEP_SKILLS = new Set([
  'browser.agent', 'browser.act', 'url.first.agent', 'dom.act',
  'just.type.agent', 'meta.find.agent', 'shortcut.keys.agent', 'tab.map.agent',
  'gesture.agent', 'arrow.grid.agent', 'turn.loop.agent', 'playwright.agent',
]);
function _fillBrowserStepAgentIds(skillPlan, logger) {
  if (!Array.isArray(skillPlan)) return skillPlan;
  const _log = logger || console;
  let _lastAgentId = null;
  for (const step of skillPlan) {
    if (!step || !_BROWSER_STEP_SKILLS.has(step.skill)) continue;
    if (step.args?.agentId) {
      // Canonicalize service-specific agents onto their shared-auth parent —
      // google_calendar.agent must not spawn a fresh google_calendar_agent
      // profile (unauthed); it shares google.agent's signed-in session.
      const _canon = canonicalAgent(step.args.agentId);
      if (_canon && _canon !== step.args.agentId) {
        _log.info(`[Node:PlanSkillsV2] Canonicalizing step agent "${step.args.agentId}" → "${_canon}" (shared session/auth)`);
        step.args.agentId = _canon;
      }
      _lastAgentId = step.args.agentId;
    } else if (_lastAgentId) {
      step.args = { ...(step.args || {}), agentId: _lastAgentId };
      _log.info(`[Node:PlanSkillsV2] Filled missing agentId="${_lastAgentId}" on ${step.skill} step — keeps it in the same browser session lane`);
    }
  }
  return skillPlan;
}

// ── Redundant verify-step strip ──────────────────────────────────────────────
// A turn.loop verify step only earns its ~30-60s when the outcome can fail
// SILENTLY (an add-to-cart click that no-ops, a send that misfires) — the
// artifact lives off the current page so step results can't prove it. For
// create/navigate/read flows the evidence is already in step results (the
// landed URL, dom.act's ok) — the verify step re-checks what's known and adds
// a failure surface (observed: Docs verify burned 2 turns on phantom sub-tasks
// and failed while the doc was correctly created+titled).
// Driven by the STRUCTURED taskClassification.interactiveActions vocabulary —
// not regex on step text. No/empty classification → keep verify (fail-safe).
const _SIDE_EFFECT_ACTIONS = new Set([
  'add_to_cart', 'checkout', 'place_order', 'send_message', 'send_email',
  'post', 'comment', 'submit_form', 'delete', 'publish', 'book_reservation',
]);
// agentId → deepLinkType from preflight resolution + taskFacts (canonical —
// preflightAgents recorded destination+type once; dedup reads facts, not a
// re-derivation that could disagree).
function _agentDeepLinkTypes(state) {
  const map = {};
  for (const _pa of (state?.preflightResult?.agents || [])) {
    if (_pa?.agentId && _pa?.deepLinkUrl) map[_pa.agentId] = _classifyDeepLinkType(_pa.deepLinkUrl);
  }
  const _tf = state?.taskFacts;
  if (_tf?.agentId && _tf?.destination?.url) {
    map[_tf.agentId] = _tf.destination.deepLinkType && _tf.destination.deepLinkType !== 'none'
      ? _tf.destination.deepLinkType
      : _classifyDeepLinkType(_tf.destination.url);
  }
  return map;
}

const _OPEN_SURFACE_RE = /\b(open|launch|pull\s+up|bring\s+up|show|start|begin|create|new|add)\b[^.]{0,50}\b(dialog|modal|popup|popover|form|window|compose|create.?event|new\s+event|page)\b/i;

// MARK (not drop) open-surface steps whose surface a compose/creation deep
// link already opened — the step stays in the plan and renders "skipped —
// surface already open" so the presented list is stable (a completed/satisfied
// step switches to skipped rather than silently vanishing). Runs on BOTH the
// LLM-planned and deterministic-plan paths.
function _markSatisfiedOpenSteps(plan, state, logger) {
  if (!Array.isArray(plan)) return plan;
  const _dlTypes = _agentDeepLinkTypes(state);
  const _normDesc = (s) => String(s?.description || s?.args?.task || s?.args?.goal || s?.args?.query || '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // Order-independent seeding: an agent whose plan contains ANY url.first nav
  // to a compose/creation link has its surface opened — covers replans that
  // promote the open-dialog step ahead of the nav step.
  const _surfOpened = new Set();
  for (const _s of plan) {
    const _aid = String(_s?.args?.agentId || _s?.agentId || '');
    if (/^url\.first\.agent$/.test(String(_s?.skill || ''))
        && ['compose', 'creation'].includes(_dlTypes[_aid])) {
      _surfOpened.add(_aid);
    }
  }
  if (!_surfOpened.size) return plan;
  return plan.map((s) => {
    const _aid = String(s?.args?.agentId || s?.agentId || '');
    if (_aid && _surfOpened.has(_aid)
        && !/^url\.first\.agent$/.test(String(s?.skill || ''))
        && !s.skipped && !s.superseded
        && _OPEN_SURFACE_RE.test(_normDesc(s))) {
      logger?.info?.(`[Node:PlanSkillsV2] plan.dedupe: marking open-surface step "${_normDesc(s).slice(0, 60)}" skipped — ${_aid} deep-link already opened it (${_dlTypes[_aid]})`);
      return { ...s, skipped: true, skipReason: 'surface already open' };
    }
    return s;
  });
}

function _stripRedundantVerifySteps(skillPlan, state, logger) {
  if (!Array.isArray(skillPlan)) return skillPlan;
  // Plan-dispatched tasks (_planTask) carry canon-generated steps — their
  // verify steps are deliberate commit confirmation, and taskClassification
  // is thin (interactiveActions:[]) precisely because classification was
  // skipped. Don't second-guess them.
  if (state?._planTask === true) return skillPlan;
  const _log = logger || console;
  const _actions = state?._taskClassification?.interactiveActions
    || state?.taskClassification?.interactiveActions
    || null;
  if (!Array.isArray(_actions)) return skillPlan; // no classification → fail-safe keep
  if (_actions.some(a => _SIDE_EFFECT_ACTIONS.has(a))) return skillPlan; // mutation flow → keep
  const kept = skillPlan.filter(s =>
    !(s?.skill === 'turn.loop.agent' && (s.args?.mode === 'verify' || s.stepType === 'verify')));
  const dropped = skillPlan.length - kept.length;
  if (dropped > 0) {
    _log.info(`[Node:PlanSkillsV2] Stripped ${dropped} redundant verify step(s) — no side-effect actions in taskClassification ([${_actions.join(', ') || 'none'}])`);
  }
  return kept;
}

// ── Malformed-step guard ─────────────────────────────────────────────────────
// The LLM occasionally emits a shell.run step with no cmd and no goal (e.g.
// "print this file" with no File: in context → args:{} → execution fails with
// "cmd is required"). Convert those into an ask_user step at plan time so the
// user gets an actionable question instead of a validation error.
// Proven install recipes — installCmd/installPkg entries written to
// cli-registry.json by cli.agent after a verified install. Only these package
// names keep the blind shell.run fast path in plans; everything else routes
// through cli.agent's observe→adapt loop first.
let _provenPkgsCache = null;
let _provenPkgsMtime = 0;
function _provenInstallPkgs() {
  const _candidates = [
    path.join(__dirname, '..', '..', 'mcp-services', 'command-service', 'src', 'cli-registry.json'),
    path.join(__dirname, '..', '..', '..', 'mcp-services', 'command-service', 'src', 'cli-registry.json'),
  ];
  let file = null, mtime = 0;
  for (const c of _candidates) {
    try { const m = fs.statSync(c).mtimeMs; if (m) { file = c; mtime = m; break; } } catch (_) {}
  }
  if (!file) return _provenPkgsCache || new Set();
  if (_provenPkgsCache && mtime === _provenPkgsMtime) return _provenPkgsCache;
  const pkgs = new Set();
  try {
    const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const svc of Object.values(registry || {})) {
      for (const provider of Object.values(svc?.providers || {})) {
        if (provider.installCmd) {
          const parts = provider.installCmd.trim().split(/\s+/);
          const idx = parts.findIndex(p => p === 'install' || p === 'i');
          const pkg = idx >= 0 && parts[idx + 1] ? parts[idx + 1].replace(/^-+/, '') : parts[parts.length - 1];
          if (pkg) pkgs.add(pkg);
        }
        if (provider.installPkg) pkgs.add(provider.installPkg);
      }
    }
    _provenPkgsCache = pkgs;
    _provenPkgsMtime = mtime;
  } catch (_) {}
  return pkgs;
}

// ── F23: legal-skill adjudication ──────────────────────────────────────────
// stepCandidates() (deterministic policy) returns each governed step's legal
// skill set. A pick already inside the set stands — the LLM's skill choice IS
// the adjudication when it's legal. A pick OUTSIDE the set gets repaired:
// one candidate → forced; N candidates → one plan.skillPick typed-decision
// call (~300-600ms local) chooses among the legal options. On decision failure
// the LLM pick is kept (fail-open to prior behavior — never blocks a plan).
// Deliberately NOT run through boundedDecision/shadow: remote here would be
// the very pick being repaired.

function _argsForRepairedSkill(skill, step, ctx) {
  const prev = step.args || {};
  const desc = String(step.description || prev.task || prev.goal || prev.query || '').trim();
  switch (skill) {
    case 'dom.act':
    case 'just.type.agent':
    case 'meta.find.agent':
    case 'tab.map.agent':   return { task: desc || prev.task };
    case 'form.fill.agent': return { task: desc || prev.task };
    case 'turn.loop.agent': return { goal: desc || prev.goal, mode: prev.mode || 'act' };
    case 'browser.act':     return { action: 'getPageText' };
    // Dormant drivers must never be emitted — including as repair targets.
    // Screen-stack arg shapes; the lockdown merge treats them as mergeable.
    case 'screen.task.agent': return { prompt: desc || prev.prompt || prev.goal || prev.task };
    case 'screen.act.agent':  return { goal: 'copy the visible page text',
                                      steps: [{ action: 'copy_page', why: 'page-read' }] };
    case 'url.first.agent': return {
      url: prev.url || ctx.homeUrl || undefined,
      task: desc || prev.task,
      agentId: prev.agentId || (ctx.targetService ? `${ctx.targetService}.agent` : undefined),
    };
    case 'web.agent':       return { action: 'site_search', query: desc || prev.query, domain: ctx.targetService || prev.domain };
    case 'web.crawl':       return { url: prev.url || ctx.urlHint };
    // Browser-off substitutes: nav repairs land here as literal-argv opens;
    // read/action repairs land as the OS-lane scan.
    case 'shell.run':       return { cmd: 'open', argv: [prev.url || ctx.urlHint || ctx.homeUrl].filter(Boolean) };
    case 'app.agent':       return { action: 'scan_page', extOnly: true, appName: prev.appName };
    default:                return prev;
  }
}

async function _adjudicateSkillPicks(skillPlan, state, logger, mcpAdapter, userMessage) {
  if (!Array.isArray(skillPlan) || !skillPlan.length) return skillPlan;
  const { stepCandidates } = require('../utils/planHelpers');
  const _tc = state._taskClassification || {};
  const ctx = {
    tc: _tc,
    targetService: _tc.targetService || null,
    boundSessionId: state.activeBrowserSessionId || null,
    publicWeb: ['download', 'public_read'].includes(_tc.webAccessMode),
    urlHint: state.activeBrowserUrl || state._priorScreenContext?.url || null,
    homeUrl: null,
  };
  if (ctx.targetService) {
    try {
      const { _serviceHomeUrl } = require('../utils/localPlanTemplates');
      ctx.homeUrl = _serviceHomeUrl(ctx.targetService);
    } catch (_) {}
  }
  let _askDec = null;
  try { _askDec = require('../utils/askDecision').makeAskDecision(mcpAdapter); } catch (_) {}

  let planHasNav = false;
  const out = [];
  const _normDesc = (s) => String(s?.description || s?.args?.task || s?.args?.goal || s?.args?.query || '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  for (let i = 0; i < skillPlan.length; i++) {
    const step = skillPlan[i];
    let next = step;
    if (step?.skipped || step?.superseded) { out.push(step); continue; }
    // Consecutive-duplicate dedupe — planner artifacts like
    // "1) go to amazon click first item  2) click first item" emit the same
    // step twice; the second is a no-op replay, not a real step. Cheaper to
    // drop deterministically than to adjudicate.
    const _prev = out[out.length - 1];
    if (_prev && _prev.skill === step.skill && _normDesc(_prev) === _normDesc(step) && _normDesc(step)) {
      logger.info(`[Node:PlanSkillsV2] plan.dedupe: dropping consecutive duplicate "${_normDesc(step).slice(0, 60)}" (${step.skill})`);
      continue;
    }
    const cands = stepCandidates(step, { ...ctx, planHasNav });
    if (cands.length && !cands.includes(step.skill)) {
      const _desc = String(step.description || step.args?.task || step.args?.goal || step.args?.query || '').slice(0, 120);
      // Sibling-step context — the pick sees its neighbors so "click first
      // item" after a "go to amazon click first item" is judged in context,
      // not blind. planHasNav already tracks position; this adds content.
      const _prevDesc = String(_prev?.description || _prev?.args?.task || '').slice(0, 80);
      const _nextDesc = String(skillPlan[i + 1]?.description || skillPlan[i + 1]?.args?.task || '').slice(0, 80);
      let picked = null;
      if (cands.length === 1) {
        picked = cands[0];
        logger.info(`[Node:PlanSkillsV2] plan.skillPick "${_desc}": ${step.skill}→${picked} (single legal candidate)`);
      } else if (_askDec) {
        const q = [{
          id: 'skill', type: 'choice', options: cands,
          question: `A browser task step says: "${_desc}". Which skill should execute it?`
            + (ctx.boundSessionId ? ` A live browser session "${ctx.boundSessionId}" is already bound — the step acts on that open page.` : ''),
        }];
        try {
          const r = await _askDec(q, { state: `task: ${String(userMessage || '').slice(0, 300)}\nservice: ${ctx.targetService || 'none'}\nstep: ${_desc}${_prevDesc ? `\nprev step: ${_prevDesc}` : ''}${_nextDesc ? `\nnext step: ${_nextDesc}` : ''}` });
          const a = r?.answers?.skill;
          const v = a?.index != null ? cands[a.index] : (cands.includes(a?.answer) ? a.answer : null);
          // Confidence floor: a sub-0.5 pick is a guess (observed conf=0.27 →
          // dom.act "fetch and extract" hang). Fall back to candidates[0] —
          // the lists are policy-ordered, so index 0 IS the safe default —
          // never back to the planner's out-of-set pick.
          if (v && (a?.confidence == null || a.confidence >= 0.5)) {
            picked = v;
            logger.info(`[Node:PlanSkillsV2] plan.skillPick "${_desc}": ${step.skill}→${v} (decision, ${r.elapsedMs}ms${typeof a?.confidence === 'number' ? ` conf=${a.confidence}` : ''})`);
          }
        } catch (e) {
          logger.debug(`[Node:PlanSkillsV2] plan.skillPick decision failed: ${e.message}`);
        }
      }
      if (!picked) picked = cands[0]; // ordered-default — always legal
      if (picked !== step.skill) {
        next = { ...step, skill: picked, args: _argsForRepairedSkill(picked, step, ctx) };
      }
    }
    if (next.skill === 'url.first.agent' || (next.skill === 'browser.agent' && ['navigate', 'run'].includes(next.args?.action))) planHasNav = true;
    out.push(next);
  }
  return out;
}

function _sanitizeSkillPlan(skillPlan, state, opts = {}) {
  if (!Array.isArray(skillPlan)) return skillPlan;
  const _log = state?.logger || console;
  const _fileHint = state?._priorScreenContext?.filePath || null;
  const _appHint = state?._priorScreenContext?.appName || null;
  const _urlHint = state?._priorScreenContext?.url || null;
  const _dispatchable = opts.dispatchable instanceof Set ? opts.dispatchable : null;
  const _isSkillDispatchable = (id) => {
    if (!id) return true; // empty handled elsewhere
    try {
      const { isPlanLegalSkill, GRAPH_INTERNAL_SKILLS } = require('../utils/skillIds.js');
      const key = String(id).toLowerCase();
      if (GRAPH_INTERNAL_SKILLS.has(key)) return true;
      // Live dispatch table (contract ∪ /skill.list) is authoritative when
      // fetched; isPlanLegalSkill is the contract+internal+on-disk fallback.
      if (_dispatchable) return _dispatchable.has(key);
      return isPlanLegalSkill(id);
    } catch (_) { return true; }
  };

  // ── Anti-hallucination URL guard ──────────────────────────────────────────
  // The planner has filled recipe <URL> placeholders with defaults (google.com
  // printed instead of the user's page). A URL literal is only legitimate if it
  // is the resolved live context URL or the user typed it — anything else is an
  // invention. Fix by substitution when a context URL exists, else ask_user.
  const _msgForUrls = state?.resolvedMessage || state?.message || '';
  const _allowedUrls = new Set((_msgForUrls.match(/https?:\/\/[^\s"'<>)\]]+/gi) || []));
  // Bare hosts/domains typed verbatim ("go to amazon.com") are user intent —
  // sanction the scheme-prefixed forms the planner legitimately builds
  // (url_open emits `open https://<host>`). Without this, the invented-URL
  // guard blocks the user's own site whenever no browser URL is in context.
  for (const m of (_msgForUrls.match(/\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/[^\s"'<>)\]]*)?/gi) || [])) {
    _allowedUrls.add(`https://${m.toLowerCase()}`);
    _allowedUrls.add(`http://${m.toLowerCase()}`);
  }
  if (_urlHint) _allowedUrls.add(_urlHint);
  // Preflight-resolved deep links are injected into steps before sanitize runs
  // (see _injectPreflightDeepLinks) — trusted, not invented.
  for (const a of (state?.preflightResult?.agents || [])) {
    if (a?.deepLinkUrl) _allowedUrls.add(a.deepLinkUrl);
  }
  const _NAV_URL_ACTIONS = new Set(['navigate_url', 'navigate', 'goto']);
  const _isNavStep = (step) =>
    (step?.skill === 'app.agent' || step?.skill === 'browser.act')
    && _NAV_URL_ACTIONS.has(step.args?.action);
  const _guardStepUrls = (step) => {
    const fields = step?.skill === 'shell.run'
      ? [step.args?.cmd, step.args?.goal, ...(Array.isArray(step.args?.argv) ? step.args.argv : [])]
      : step?.skill === 'web.crawl' ? [step.args?.url]
      : _isNavStep(step) ? [step.args?.url] : [];
    let bad = [];
    for (const f of fields) {
      if (typeof f !== 'string') continue;
      for (const m of f.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) {
        if (!_allowedUrls.has(m[0])) bad.push(m[0]);
      }
    }
    if (!bad.length) return;
    // URLs that are destinations the user named — different repair than
    // substitute/ask_user. Deterministic search-template hosts (google.com/
    // search?q=…, youtube.com/results?…, etc.) are sanctioned planner output —
    // keep them. When the user literally named the site (e.g. "goto cathay
    // pacific" → cathaypacific.com, "go to amazon.com"), only the deep path
    // was invented — strip to the origin so the step lands on the real
    // homepage instead of a 404. Applies to every step shape that carries a
    // URL — nav steps (app.agent/browser.act navigate), `shell.run` (`open`,
    // `curl`), and `web.crawl` — not just _isNavStep.
    {
      const _hostLabel = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').split('.')[0].toLowerCase(); } catch (_) { return ''; } };
      // Any hostname label the user named sanctions the URL — "open.spotify.com"
      // for a "...on spotify" prompt is the service's real host, not an
      // invention. First-label-only matching missed this (observed: an
      // open.spotify.com literal was judged invented → ask_user paused the run).
      const _hostLabels = (u) => {
        try {
          return new URL(u).hostname.replace(/^www\./, '').split('.')
            .map(l => l.toLowerCase()).filter(l => l.length >= 3 && !/^(com|net|org|io|co|dev|app|ai|fm|tv|me)$/.test(l));
        } catch (_) { return []; }
      };
      const _msgNorm = _msgForUrls.toLowerCase().replace(/[^a-z0-9]/g, '');
      const _named = [];
      bad = bad.filter((u) => {
        const label = _hostLabel(u);
        // Sanctioned search templates are nav destinations only — a google.com
        // literal inside shell.run argv is still an invention.
        if (_isNavStep(step) && label && SITE_SEARCH_URLS[label]) return false;
        const labels = _hostLabels(u);
        if (labels.some(l => _msgNorm.includes(l.replace(/[^a-z0-9]/g, '')))) { _named.push(u); return false; }
        return true;
      });
      for (const u of _named) {
        const origin = (() => { try { const p = new URL(u); return `${p.protocol}//${p.host}`; } catch (_) { return u; } })();
        if (step.skill === 'shell.run') {
          if (typeof step.args?.cmd === 'string') step.args.cmd = step.args.cmd.split(u).join(origin);
          if (typeof step.args?.goal === 'string') step.args.goal = step.args.goal.split(u).join(origin);
          if (Array.isArray(step.args?.argv)) step.args.argv = step.args.argv.map(a => typeof a === 'string' ? a.split(u).join(origin) : a);
        } else if (typeof step.args?.url === 'string') {
          step.args.url = step.args.url.split(u).join(origin);
        }
        _log.info(`[Node:PlanSkillsV2] _sanitizeSkillPlan: user-named host — stripped invented path ${u} → ${origin}`);
      }
      if (!bad.length) return;
    }
    if (_urlHint) {
      const sub = (s) => typeof s === 'string' ? bad.reduce((acc, u) => acc.split(u).join(_urlHint), s) : s;
      if (step.skill === 'shell.run') {
        step.args.cmd = sub(step.args?.cmd);
        step.args.goal = sub(step.args?.goal);
        if (Array.isArray(step.args?.argv)) step.args.argv = step.args.argv.map(sub);
      } else {
        step.args.url = _urlHint;
      }
      _log.info(`[Node:PlanSkillsV2] _sanitizeSkillPlan: substituted invented URL(s) [${bad.join(', ')}] with context URL ${_urlHint}`);
      return null;
    }
    // No context URL — pause the plan instead of dead-ending it: insert an
    // ask_user that collects the page URL and rewrite the invented literal(s)
    // to {{_ctx_url_<n>}} so the original step runs with the user's answer at
    // dispatch (same convention as _repairStepPlaceholders — the answer lands
    // in state._gatheredVars[varName]).
    const varName = `_ctx_url_${step._urlVarIdx}`;
    const tok = `{{${varName}}}`;
    const subTok = (s) => typeof s === 'string' ? bad.reduce((acc, u) => acc.split(u).join(tok), s) : s;
    if (step.skill === 'shell.run') {
      step.args.cmd = subTok(step.args?.cmd);
      step.args.goal = subTok(step.args?.goal);
      if (Array.isArray(step.args?.argv)) step.args.argv = step.args.argv.map(subTok);
    } else {
      step.args.url = tok;
    }
    _log.info(`[Node:PlanSkillsV2] _sanitizeSkillPlan: blocked invented URL(s) [${bad.join(', ')}] — no URL in context/message → pausing for user input (${varName})`);
    return {
      skill: 'ask_user',
      args: {
        question: `I couldn't determine which page you're referring to — no browser URL is visible right now. Paste the URL (or name the page) and I'll continue.`,
        inputHint: 'Page URL or name',
        varName,
        options: [],
      },
      description: 'Clarify the target page',
    };
  };

  let _urlVarIdx = 0;
  const _guardedPlan = [];
  for (const step of skillPlan) {
    // ── Dispatchable-skill gate ───────────────────────────────────────────
    // A graph node name ('evaluate_skills') or invented skill id reaching
    // dispatch always fails 'Unknown skill' and burns a recovery loop —
    // observed in the wild. Mark it skipped with an honest reason instead of
    // splicing a guaranteed failure into the plan.
    if (step && typeof step === 'object' && step.skill && !step.skipped && !step.superseded
        && !_isSkillDispatchable(step.skill)) {
      step.skipped = true;
      step.skipReason = `skill "${step.skill}" is not dispatchable — the planner emitted a name the runtime can't execute`;
      _log.warn(`[Node:PlanSkillsV2] _sanitizeSkillPlan: marked non-dispatchable skill "${step.skill}" skipped`);
    }
    if (step && typeof step === 'object') step._urlVarIdx = _urlVarIdx;
    const _inserted = _guardStepUrls(step);
    if (_inserted) { _guardedPlan.push(_inserted); _urlVarIdx++; }
    delete step?._urlVarIdx;
    if (step?.skill === 'shell.run') {
      // ── Install/setup/auth goals must run through cli.agent's loop ────────
      // A one-shot argv can't observe its own stderr — a wrong package name or
      // interactive prompt dead-ends in a blind "Retry" loop. cli.agent sees
      // the error and picks a different approach (real package lookup, brew
      // fallback, PTY for menus). Deterministic rewrite — the LLM directive
      // above is guidance; this catches the misses.
      const _goalText = `${step.args?.goal || ''} ${step.description || ''}`;
      // Install-shaped verbs ONLY — `get`/`add` are fetch/edit verbs whose
      // object is almost never a tool name ("get first 50KB" captured "first",
      // "add a column" would capture "column"). The captured word must also
      // appear near the START of the step text — a verb buried mid-pipeline
      // ("extract the pdf, then install jq if missing") describes one clause
      // of a larger step; rewriting the whole step to build_agent would drop
      // the primary work.
      const _setupM = _goalText.match(/\b(install|set\s?up|setup|download)\s+(?:the\s+|a\s+|an\s+)?["']?([a-zA-Z0-9][\w.-]*)/i);
      const _setupEarly = (_setupM && _setupM.index <= 40) ? _setupM : null;
      const _authM  = _goalText.match(/\b(authenticat\w+|sign\s?in|log\s?in|connect|configure|authoriz\w+)\b/i);
      // Explicit-argv installs too — "npm install -g <pkg>" / "brew install <x>"
      // emitted as literal cmd/argv (the Nylas E404 was exactly this shape).
      const _PM = new Set(['npm', 'npm3', 'npx', 'brew', 'pip', 'pip3', 'pipx', 'gem', 'cargo', 'apt', 'apt-get', 'brew']);
      let _pkgArgv = null;
      if (Array.isArray(step.args?.argv) && _PM.has(step.args?.cmd)) {
        const _verbIdx = step.args.argv.findIndex(a => /^(install|i|add|add-global)$/.test(a));
        if (_verbIdx >= 0) {
          _pkgArgv = step.args.argv.find((a, i) => i > _verbIdx && typeof a === 'string' && a && !a.startsWith('-')) || null;
        }
      }
      // ── Proving-ground gate ────────────────────────────────────────────
      // A package-manager argv only keeps the blind shell.run fast path when
      // it's a PROVEN recipe — cli-registry.json installCmd written by a
      // successful cli.agent install. Unproven argv gets rewritten to
      // cli.agent so the observe→adapt loop discovers the real package first
      // (the "@nylas/cli" E404 was a guessed name planned blind).
      const _provenPkgs = _provenInstallPkgs();
      const _argvIsProven = _pkgArgv && _provenPkgs.has(_pkgArgv);
      if ((step.args?.goal && (_setupEarly || _authM)) || (_pkgArgv && !_argvIsProven)) {
        // Service name: argv package beats goal text — "@nylas/cli" → "nylas",
        // "nylas-cli" → "nylas", "pkg@1.2" → "pkg".
        const _pkgSvc = _pkgArgv
          ? (_pkgArgv.startsWith('@') ? _pkgArgv.split('/')[0].slice(1) : _pkgArgv.split('@')[0]).replace(/-?cli$/i, '')
          : '';
        const _svcRaw = _pkgSvc || _setupEarly?.[2] || '';
        const _svc = _svcRaw.toLowerCase().replace(/[^a-z0-9]/g, '');
        const _filler = new Set([
          // articles / pronouns / connectives
          'the', 'a', 'an', 'it', 'this', 'that', 'these', 'those', 'my', 'your', 'our', 'their', 'his', 'her', 'its',
          'to', 'on', 'in', 'for', 'with', 'of', 'off', 'up', 'out', 'as', 'at', 'by', 'or', 'and', 'if', 'is', 'are',
          'was', 'were', 'be', 'been', 'so', 'no', 'not', 'do', 'does', 'did', 'done', 'then', 'than', 'via', 'per', 'like',
          'me', 'us', 'them', 'him', 'we', 'you', 'i',
          // ordinals / quantifiers — "get FIRST 50KB", "download the LATEST release"
          'first', 'second', 'third', 'fourth', 'fifth', 'last', 'next', 'previous', 'latest', 'newest', 'oldest',
          'each', 'every', 'all', 'some', 'any', 'more', 'most', 'few', 'several', 'only', 'just', 'right', 'correct',
          'proper', 'appropriate', 'same', 'other', 'another', 'new', 'old', 'current', 'entire', 'full', 'whole',
          'rest', 'remaining', 'available', 'free', 'best', 'top', 'bottom',
          // generic nouns that are never the tool's name
          'file', 'files', 'folder', 'directory', 'path', 'output', 'content', 'contents', 'text', 'data', 'result',
          'results', 'stdout', 'stderr', 'code', 'script', 'commands', 'command', 'binary', 'packages', 'package',
          'tools', 'tool', 'cli', 'agents', 'agent', 'services', 'service', 'environment', 'env', 'var', 'variable',
          'variables', 'config', 'configuration', 'settings', 'setting', 'profile', 'credential', 'credentials',
          'account', 'version', 'releases', 'release', 'repos', 'repo', 'repository', 'dependencies', 'dependency',
          'modules', 'module', 'libraries', 'library', 'sdk', 'runtime', 'driver', 'plugins', 'plugin', 'extensions',
          'extension', 'updates', 'update', 'upgrades', 'upgrade', 'patch', 'reports', 'report', 'documents',
          'document', 'images', 'image', 'videos', 'video', 'audios', 'audio', 'assets', 'asset', 'archives',
          'archive', 'apps', 'app', 'application', 'applications', 'systems', 'system', 'machines', 'machine',
          'devices', 'device', 'processes', 'process', 'sessions', 'session', 'terminals', 'terminal', 'shells',
          'shell', 'key', 'keys', 'token', 'tokens', 'password', 'passwords', 'url', 'urls', 'link', 'links',
          'name', 'names', 'user', 'users', 'kb', 'mb', 'gb',
          // file extensions — "download the pdf" fetches a document, it does not install a tool named "pdf"
          'pdf', 'doc', 'docx', 'txt', 'rtf', 'odt', 'csv', 'tsv', 'xls', 'xlsx', 'ppt', 'pptx', 'png', 'jpg', 'jpeg',
          'gif', 'webp', 'svg', 'heic', 'mp4', 'mov', 'avi', 'mkv', 'mp3', 'wav', 'flac', 'aac', 'zip', 'tar', 'gz',
          'bz2', '7z', 'rar', 'json', 'xml', 'yaml', 'yml', 'toml', 'ini', 'md', 'markdown', 'epub', 'pages',
          'numbers', 'key', 'dmg', 'iso', 'exe', 'msi', 'deb', 'rpm',
        ]);
        if (_authM && !_setupEarly) {
          // auth/configure/connect — generic cli.agent run (drives PTY auth
          // menus itself); agentId left off so the generic loop handles it
          // whether or not a registered agent exists.
          step.skill = 'cli.agent';
          step.args = { action: 'run', task: (_goalText || step.description || '').trim() };
          _log.info(`[Node:PlanSkillsV2] _sanitizeSkillPlan: rewrote shell.run auth/setup step → cli.agent run "${step.args.task.slice(0, 80)}"`);
        } else if (_svc && !_filler.has(_svc) && _svc.length >= 2 && !/^\d/.test(_svc)) {
          // install/setup of a named tool — the generic cli.agent run loop
          // drives the install in the terminal without fabricating a
          // descriptor. Registering <svc>.agent is compile-time work
          // (capability.select), not a step in this plan.
          step.skill = 'cli.agent';
          step.args = { action: 'run', task: `Install and set up ${_svc}: ${(_goalText || step.description || '').trim()}`.slice(0, 400) };
          _log.info(`[Node:PlanSkillsV2] _sanitizeSkillPlan: rewrote shell.run install step → cli.agent run for "${_svc}" (no descriptor fabrication)`);
        }
      }
      // Coerce argv object entries to strings — the planner LLM sometimes wraps
      // file paths in {"file": "..."} objects instead of plain strings.
      // {"file": "/path"} → "/path", {"path": "/path"} → "/path", anything else → String(a)
      if (step.skill === 'shell.run' && Array.isArray(step.args?.argv)) {
        step.args.argv = step.args.argv.map(a => {
          if (typeof a === 'string') return a;
          if (a && typeof a === 'object') {
            if (typeof a.file === 'string') return a.file;
            if (typeof a.path === 'string') return a.path;
          }
          if (a != null) return String(a);
          return a;
        });
      }
      // Missing cmd/goal → fill from context or convert to ask_user
      // (skip when the step was just rewritten to cli.agent above)
      if (step.skill === 'shell.run' && !step.args?.cmd && !step.args?.goal) {
        const _msg = state?.resolvedMessage || state?.message || '';
        // If we have a file hint + user message, fill in goal so shell.run's
        // internal LLM can resolve it (e.g. "print this file" + File: /path)
        if (_fileHint && _msg) {
          step.args = { goal: `${_msg} — file: ${_fileHint}` };
          if (step._malformed) {
            _log.info(`[Node:PlanSkillsV2] _sanitizeSkillPlan: filled goal from context for _malformed step: "${_msg.slice(0, 60)} — file: ${_fileHint}"`);
          }
        } else {
          // No file context — convert to ask_user
          const q = _fileHint
            ? `Did you mean to run this on "${_fileHint}" (currently open in ${_appHint || 'the active app'})?`
            : 'I could not determine which file or target to run this on. What did you mean?';
          step.skill = 'ask_user';
          step.args = {
            question: q,
            options: _fileHint ? [`Yes, use ${_fileHint}`, 'Cancel'] : [],
          };
          step.description = 'Clarify the shell.run target';
        }
      }
    }

    // ── Active-document target fill ──────────────────────────────────────────
    // When the user refers to the open document ("print this", "read this
    // page", "fix this file") the planner may emit a doc skill with no
    // concrete target. Fill it from the live screen context rather than
    // failing at dispatch or degrading to ask_user. When no active doc is in
    // context, fall back to a path mined from the step's own text, then the
    // preflight file resolution, then the prompt's [File:] attachments —
    // observed: steps dispatching fs.read path:"" / edit.agent no_file while
    // the path sat right there in the step description.
    const _stepPathFallback = () => {
      if (_fileHint) return _fileHint;
      let mined = null;
      try {
        const { minePathFromText } = require('../utils/planHelpers');
        const texts = [step?.args?.goal, step?.args?.task, step?.args?.prompt, step?.description,
                       state?.resolvedMessage, state?.message];
        for (const t of texts) { mined = minePathFromText(t); if (mined) break; }
      } catch (_) {}
      if (mined) return mined;
      if (state?._fileResolution?.path) return state._fileResolution.path;
      try {
        const attached = getAttachedFilePaths(state?.resolvedMessage || state?.message || '');
        if (attached.length) return attached[0].resolved;
      } catch (_) {}
      return null;
    };
    const _targetPath = _stepPathFallback();
    if (step?.skill === 'edit.agent') {
      const a = step.args || (step.args = {});
      if (!a.filePath && !a.path && !a.file && _targetPath) {
        a.filePath = _targetPath;
        _log.info(`[Node:PlanSkillsV2] _sanitizeSkillPlan: filled edit.agent.filePath from ${_fileHint ? 'active doc' : 'step/context'}: ${_targetPath}`);
      }
    } else if (step?.skill === 'fs.read') {
      const a = step.args || (step.args = {});
      if (!a.path && _targetPath) {
        a.path = _targetPath;
        _log.info(`[Node:PlanSkillsV2] _sanitizeSkillPlan: filled fs.read.path from ${_fileHint ? 'active doc' : 'step/context'}: ${_targetPath}`);
      }
    } else if (step?.skill === 'image.analyze') {
      const a = step.args || (step.args = {});
      if (!a.filePath && !a.imagePath && !a.path && _targetPath && /\.(png|jpe?g|gif|webp|bmp|tiff?|heic)$/i.test(_targetPath)) {
        a.filePath = _targetPath;
        _log.info(`[Node:PlanSkillsV2] _sanitizeSkillPlan: filled image.analyze.filePath from ${_fileHint ? 'active doc' : 'step/context'}: ${_targetPath}`);
      }
    } else if (step?.skill === 'web.crawl') {
      const a = step.args || (step.args = {});
      if (!a.url && _urlHint) {
        a.url = _urlHint;
        _log.info(`[Node:PlanSkillsV2] _sanitizeSkillPlan: filled web.crawl.url from active doc: ${_urlHint}`);
      }
    }
    _guardedPlan.push(step);
  }

  // ── Browser-off read-back gate ──────────────────────────────────────────
  // `shell.run open <url>` only opens the page — nothing reads it. Without a
  // scan_page step the plan reports unverified success (observed: the flight
  // follow-up opened Google Flights then synthesized 'ambiguous' because no
  // step ever read the page). With browser automation off, append a
  // scan_page after each open-url step that has no read step following it.
  try {
    const { isBrowserAutomationEnabled } = require('../../../shared/browser-automation.cjs');
    if (!isBrowserAutomationEnabled()) {
      for (let i = 0; i < _guardedPlan.length; i++) {
        const s = _guardedPlan[i];
        if (!s || s.skill !== 'shell.run' || s.skipped || s.superseded) continue;
        const _cmdText = [s.args?.cmd, ...(Array.isArray(s.args?.argv) ? s.args.argv : [])]
          .filter(Boolean).join(' ');
        if (!/\bopen\b/.test(_cmdText) || !/https?:\/\//.test(_cmdText)) continue;
        const nxt = _guardedPlan[i + 1];
        const readsPage = nxt && !nxt.skipped && (
          (nxt.skill === 'app.agent' && /^(scan_page|read_screen|extract_content)/.test(String(nxt.args?.action || '')))
          || nxt.skill === 'web.crawl'
        );
        if (readsPage) continue;
        _guardedPlan.splice(i + 1, 0, {
          skill: 'app.agent',
          // extOnly — never the OS clipboard-scrape (it types chords into
          // the user's live browser). Ext lane empty → step fails soft.
          args: { action: 'scan_page', extOnly: true },
          description: 'Read the opened page to verify what loaded',
        });
        _log.info('[Node:PlanSkillsV2] _sanitizeSkillPlan: appended app.agent scan_page (extOnly) after shell.run open (browser-off verify)');
        i++;
      }
    }
  } catch (_) {}

  // ── Stale-year URL repair ───────────────────────────────────────────────
  // The planner hand-rolls date-bearing URLs and picks the wrong year
  // (observed: Google Flights q=…2025-12-12 for a request made in 2026).
  // Rewrite a PAST year to the current year only when the user never
  // mentioned that year — a year the user typed is intent, not invention.
  try {
    const _yr = new Date().getFullYear();
    // URLs are stripped first — a year inside a pasted/carried URL is the
    // page's own date, not a year the user typed as intent.
    const _msgText = `${state?.resolvedMessage || ''} ${state?.message || ''}`.replace(/https?:\/\/\S+/gi, ' ');
    const _fixYear = (txt) => typeof txt === 'string'
      // (?<=%20) catches years glued to URL-encoded space ("…on%202025-12-12");
      // (?<!\d) stops the match when the year sits inside a longer digit run.
      ? txt.replace(/(?:(?<=%20)|(?<!\d))(19|20)\d{2}(?=[-/]\d{1,2}[-/]\d{1,2})/g, (m, c) => {
          const n = parseInt(m, 10);
          return (n < _yr && !_msgText.includes(m)) ? String(_yr) : m;
        })
      : txt;
    for (const s of _guardedPlan) {
      if (!s || s.skipped || s.superseded) continue;
      if (s.skill === 'shell.run') {
        if (typeof s.args?.cmd === 'string') s.args.cmd = _fixYear(s.args.cmd);
        if (typeof s.args?.goal === 'string') s.args.goal = _fixYear(s.args.goal);
        if (Array.isArray(s.args?.argv)) s.args.argv = s.args.argv.map(_fixYear);
      } else if (typeof s.args?.url === 'string') {
        s.args.url = _fixYear(s.args.url);
      }
    }
  } catch (_) {}

  return _guardedPlan;
}

// ── Step-arg placeholder validation ──────────────────────────────────────────
// {{...}} tokens resolve at dispatch time (executeCommand.js) from prior-step
// state. The planner sometimes emits them where they can never resolve — e.g.
// {{PREV_OUTPUT_FILE}} in step 1 (it stood in for "my location", which had no
// source) — and the step dies as "Unresolved placeholder(s)" AFTER the user
// already approved the plan. Validate at plan time and repair instead:
//   • unresolvable token in a step → insert ONE ask_user step immediately
//     before it and rewrite the token to {{_ctx_<key>_<i>}} — the answer lands
//     in state._gatheredVars[varName] (serial flow populates it via
//     gatherCredentialCallback; handoffRunner.answerQuestion patches it on
//     resume) and resolveStepCredentials substitutes it at dispatch time.
//     {{PREV_OUTPUT}} would NOT work — ask_user's stdout is only
//     "Collected: <hint>", never the answer itself.
//   • {{PREV_OUTPUT_FILE}} on a non-browser.agent step → {{PREV_OUTPUT}}
//     (inline injection works for every skill once a prior step exists)
// Tokens resolved by other machinery are untouched: {{_var}}, {{service:field}}.
function _repairStepPlaceholders(skillPlan, state) {
  if (!Array.isArray(skillPlan) || skillPlan.length === 0) return skillPlan;
  const _log = (state && state.logger) || console;
  const TOKEN_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;

  // Returns 'ok' | 'rewrite' | 'insert' for a {{token}} at plan position i.
  const classify = (name, i, priorSkills, step) => {
    if (!name || /^_/.test(name)) return 'ok';                       // {{_var}}
    if (/^[a-z0-9_.-]+:[a-z0-9_]+$/i.test(name)) return 'ok';        // {{service:field}} cred
    if (/^PREV_OUTPUT_FILE$/i.test(name)) {
      if (i === 0) return 'insert';
      return step.skill === 'browser.agent' ? 'ok' : 'rewrite';
    }
    if (/^(PREV_OUTPUT|prev_stdout|prev_watchId)$/i.test(name)) return i === 0 ? 'insert' : 'ok';
    if (/^(synthesisAnswer|synthesisAnswerFile)$/i.test(name))
      return priorSkills.includes('synthesize') ? 'ok' : 'insert';
    if (/^(bestUrl|fallbackUrls)$/i.test(name))
      return priorSkills.includes('web.agent') ? 'ok' : 'insert';
    const cm = name.match(/^CONTRACT\[(\d+)\]/i);
    if (cm) return parseInt(cm[1], 10) < i ? 'ok' : 'insert';       // CONTRACT[N] is 0-based
    if (/^(PREV_CONTRACT|LAST_SUCCESSFUL|LAST_WITH_OUTPUT)\b/i.test(name))
      return i === 0 ? 'insert' : 'ok';
    // {{skill.name.resultPath.*}} — structured result references resolved at
    // dispatch time from skillResults ({{user.agent.resolved.email}} etc.).
    // Valid when the producing skill ran earlier in THIS plan; otherwise
    // nothing will ever populate it → insert the ask_user as before.
    const _rr = name.match(/^([a-z0-9_.]+)\.(result|resolved|stdout|output|summary|missingFields|filledFields|verification|sessionId|url)(?:\.[a-z0-9_.]+)*$/i);
    if (_rr) return priorSkills.includes(_rr[1]) ? 'ok' : 'insert';
    return 'insert';                                                // unknown token — never resolves
  };

  const out = [];
  let repairCount = 0;
  for (let i = 0; i < skillPlan.length; i++) {
    const step = skillPlan[i];
    if (!step || !step.args || typeof step.args !== 'object') { out.push(step); continue; }
    let argsJson;
    try { argsJson = JSON.stringify(step.args); } catch (_) { out.push(step); continue; }
    if (!argsJson.includes('{{')) { out.push(step); continue; }

    // Producer checks must use the ORIGINAL plan — inserted ask_user steps
    // would shift indices and look like producers.
    const priorSkills = skillPlan.slice(0, i).map(s => s && s.skill);
    let needsAskUser = false;
    let firstBadKey = null;
    let mutated = false;

    // Find the first arg key holding an unresolvable token — used to phrase
    // the ask_user question. Fresh regex per scan: /g regexes carry lastIndex
    // state across uses.
    for (const [k, v] of Object.entries(step.args)) {
      if (typeof v !== 'string' || !v.includes('{{')) continue;
      const bad = [...v.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)]
        .some(m => classify(m[1], i, priorSkills, step) === 'insert');
      if (bad) { firstBadKey = k; break; }
    }
    const varName = `_ctx_${String(firstBadKey || 'input').replace(/\W+/g, '_')}_${i}`;

    TOKEN_RE.lastIndex = 0;
    argsJson = argsJson.replace(TOKEN_RE, (match, rawName) => {
      const verdict = classify(rawName, i, priorSkills, step);
      if (verdict === 'ok') return match;
      mutated = true;
      if (verdict === 'insert') { needsAskUser = true; return `{{${varName}}}`; }
      return '{{PREV_OUTPUT}}';
    });

    if (!mutated) { out.push(step); continue; }
    try { step.args = JSON.parse(argsJson); } catch (_) { /* keep rewritten-as-possible */ }
    // {{fallbackUrls}} is array-typed — keep it an array after the rewrite.
    if (typeof step.args.fallbackUrls === 'string') {
      step.args.fallbackUrls = [step.args.fallbackUrls];
    }

    if (needsAskUser) {
      // video.agent with an unresolvable URL token — the media URL was meant
      // to come from a step that no longer produces one. video.agent resolves
      // the URL itself from a query: degrade to find_and_watch instead of
      // asking the user for a link we can discover headlessly.
      if (step.skill === 'video.agent' && /^(videoUrl|pageUrl|url)$/i.test(String(firstBadKey || ''))) {
        const q = step.args.query || step.args.task || step.args.goal || step.description || '';
        delete step.args.videoUrl;
        delete step.args.pageUrl;
        delete step.args.url;
        step.args.action = 'find_and_watch';
        if (q && !step.args.query) step.args.query = q;
        _log.info(`[Node:PlanSkillsV2] _repairStepPlaceholders: video.agent step ${i + 1} had unresolvable "${firstBadKey}" — degraded to find_and_watch{query:"${String(q).slice(0, 60)}"} instead of ask_user`);
        out.push(step);
        continue;
      }
      repairCount++;
      const keyHint = firstBadKey ? ` for "${firstBadKey}"` : '';
      _log.info(`[Node:PlanSkillsV2] _repairStepPlaceholders: step ${i + 1} (${step.skill}) referenced unresolvable token(s) — inserting ask_user (varName=${varName}) to collect the missing input`);
      out.push({
        skill: 'ask_user',
        args: {
          question: `I'm missing a detail${keyHint} for this step: ${step.description || step.skill}. What should I use?`,
          inputHint: 'Your answer',
          varName,
          options: [],
        },
        description: 'Collect missing input for the next step',
      });
    }
    out.push(step);
  }
  if (repairCount > 0) {
    _log.info(`[Node:PlanSkillsV2] _repairStepPlaceholders: ${repairCount} ask_user step(s) inserted`);
  }
  return out;
}

/**
 * Resolve {{_ctx_url_N}} tokens left by the invented-URL guard against the
 * FRESH live context URL — a plan can be approved/resumed minutes after it was
 * built, and the browser URL may have been resolved in the meantime.
 * Substitutes the token into step args, then drops the paired ask_user steps
 * (matched via args.varName). VarNames already answered by the user
 * (state._gatheredVars) are left alone — an explicit answer beats context.
 * @param {Array} plan
 * @param {string|null} ctxUrl — state._priorScreenContext.url
 * @param {object} gatheredVars — state._gatheredVars
 * @param {object} log
 * @returns {Array} plan (possibly with ask_user steps removed)
 */
function _resolveCtxUrlTokens(plan, ctxUrl, gatheredVars, log) {
  if (!ctxUrl || !Array.isArray(plan)) return plan;
  const answered = gatheredVars || {};
  const satisfied = new Set();
  const safeUrl = JSON.stringify(ctxUrl).slice(1, -1); // JSON-escape for in-args splice
  for (const step of plan) {
    if (!step || typeof step !== 'object' || !step.args) continue;
    const json = JSON.stringify(step.args);
    if (!json.includes('_ctx_url_')) continue;
    const names = [...new Set(
      [...json.matchAll(/\{\{\s*(_ctx_url_\d+)\s*\}\}/g)].map(m => m[1])
    )].filter(n => !(n in answered));
    if (!names.length) continue;
    let out = json;
    for (const n of names) {
      out = out.replace(new RegExp(`\\{\\{\\s*${n}\\s*\\}\\}`, 'g'), () => safeUrl);
      satisfied.add(n);
    }
    try { step.args = JSON.parse(out); } catch (_) { /* keep original args */ }
  }
  if (!satisfied.size) return plan;
  const kept = plan.filter(s => !(s?.skill === 'ask_user' && satisfied.has(s?.args?.varName)));
  if (kept.length !== plan.length) {
    log.info(`[Node:PlanSkillsV2] _resolveCtxUrlTokens: resolved ${satisfied.size} token(s) to live URL ${ctxUrl} — removed ${plan.length - kept.length} ask_user step(s)`);
  }
  return kept;
}

/**
 * Analyzes a skill plan and adds runGroup properties for parallel execution.
 * Only called for plans with 3+ steps to avoid unnecessary LLM overhead.
 * 
 * @param {Array} skillPlan - The generated skill plan
 * @param {string} userMessage - Original user request
 * @param {Object} backend - LLM backend instance
 * @param {Object} logger - Logger instance
 * @returns {Array} - Plan with runGroup properties added where appropriate
 */
async function analyzeAndAddParallelGroups(skillPlan, userMessage, backend, logger) {
  try {
    logger.info(`[Node:PlanSkillsV2] Analyzing ${skillPlan.length} steps for parallel execution opportunities`);
    
    // Create a numbered list of steps for the LLM
    const stepsList = skillPlan.map((step, i) => {
      const desc = step.description || buildStepDescription(step);
      return `${i + 1}. ${step.skill} — ${desc}`;
    }).join('\n');
    
    const analysisPrompt = `Analyze this skill plan and identify which steps can run in parallel.

USER REQUEST: "${userMessage}"

PLAN STEPS:
${stepsList}

ORIGINAL PLAN STRUCTURE (preserve exactly, only add runGroup):
${JSON.stringify(skillPlan, null, 2)}

RULES:
- Steps can run in parallel ONLY if they don't depend on each other's output
- Independent searches, fetches, or data gathering steps are good candidates
- synthesize, schedule, shell.run, api_suggest, needs_skill, ask_user, profile.store_secret, and smartFill steps must NEVER be parallelized — they are UI/meta skills that run sequentially through the stategraph
- Group consecutive independent steps with the same runGroup ID (g1, g2, etc.)
- If no steps can be parallelized, return the plan unchanged
- CRITICAL: Preserve ALL fields exactly as they are, only ADD runGroup where appropriate
- DO NOT modify args, skill, description, or any other existing fields
- IMPORTANT: Do NOT group steps that use template variables (like {{bestUrl}}, {{result}}, etc.) from previous steps
- IMPORTANT: If a step's args contain {{variable}} patterns, it depends on the previous step and cannot be parallel

Return the plan as a JSON array with runGroup properties added where appropriate.
The output must be a valid JSON array starting with [ and ending with ].
Example: [{"skill": "web.agent", "args": {"action": "...", "query": "..."}, "runGroup": "g1"}, ...]`;

    const response = await backend.generateAnswer(analysisPrompt, {
      query: analysisPrompt,
      context: {
        systemInstructions: 'You are a parallel execution optimizer. Return only valid JSON arrays.',
        conversationHistory: [],
        intent: 'command_automate'
      },
      options: { maxTokens: 1000, temperature: 0.1 }
    }, { maxTokens: 1000, temperature: 0.1, taskType: 'classification' });
    
    if (!response) {
      logger.warn('[Node:PlanSkillsV2] Parallel analysis returned empty response');
      return skillPlan;
    }
    
    // Try to parse the response
    let analyzedPlan;
    try {
      analyzedPlan = parsePlan(response, logger);
    } catch (parseErr) {
      logger.warn(`[Node:PlanSkillsV2] Failed to parse parallel analysis response: ${parseErr.message}`);
      return skillPlan;
    }
    
    if (!Array.isArray(analyzedPlan) || analyzedPlan.length !== skillPlan.length) {
      logger.warn('[Node:PlanSkillsV2] Parallel analysis returned invalid plan structure');
      return skillPlan;
    }
    
    // Validate that args objects are preserved correctly
    const corruptedArgs = analyzedPlan.filter((step, i) => {
      const originalArgs = skillPlan[i].args;
      const newArgs = step.args;
      // Check if args was converted from object to string
      return (typeof originalArgs === 'object' && originalArgs !== null) && 
             (typeof newArgs !== 'object' || newArgs === null);
    });
    
    if (corruptedArgs.length > 0) {
      logger.warn(`[Node:PlanSkillsV2] Parallel analysis corrupted ${corruptedArgs.length} args fields - falling back to original plan`);
      return skillPlan;
    }
    
    // Hard guard: strip runGroup from skills that must never run in parallel,
    // regardless of what the LLM returned
    const SEQUENTIAL_ONLY_SKILLS = new Set([
      'synthesize', 'schedule', 'schedule_cancel', 'shell.run',
      'api_suggest', 'needs_skill', 'ask_user',
      'profile.store_secret', 'smartFill',
    ]);
    analyzedPlan = analyzedPlan.map(step =>
      SEQUENTIAL_ONLY_SKILLS.has(step.skill) ? { ...step, runGroup: undefined } : step
    );

    // Hard guard: strip runGroup from steps with template-variable deps.
    // The runGroup dispatch path sends raw args — {{PREV_OUTPUT}}, {{CONTRACT[N]}},
    // {{LAST_SUCCESSFUL}} etc. only resolve in the serial path — so a grouped
    // template step would dispatch literal tokens to the skill (observed:
    // image.analyze receiving literal "{{PREV_OUTPUT}}" as filePath).
    let strippedTemplateGroups = 0;
    analyzedPlan = analyzedPlan.map(step => {
      if (!step.runGroup) return step;
      const stepText = JSON.stringify(step.args || {}) + ' ' + (step.description || '');
      if (!/\{\{[^}]+\}\}/.test(stepText)) return step;
      strippedTemplateGroups++;
      return { ...step, runGroup: undefined };
    });
    if (strippedTemplateGroups > 0) {
      logger.info(`[Node:PlanSkillsV2] Stripped runGroup from ${strippedTemplateGroups} template-dependent step(s) — group dispatch cannot resolve {{...}} refs`);
    }

    // Deterministic merge: if every step is independent (no {{variable}} dependencies)
    // and none are sequential-only, collapse all parallelizable steps into a single
    // runGroup. This guarantees that independent multi-agent plans execute concurrently
    // regardless of how the LLM split runGroups (e.g. g1, g2, g1 → all g1).
    const hasTemplateDeps = analyzedPlan.some(step => {
      const stepText = JSON.stringify(step.args || {}) + ' ' + (step.description || '');
      return /\{\{[^}]+\}\}/.test(stepText);
    });
    const hasSequentialOnly = analyzedPlan.some(step => SEQUENTIAL_ONLY_SKILLS.has(step.skill));

    if (!hasTemplateDeps && !hasSequentialOnly && analyzedPlan.length > 1) {
      analyzedPlan = analyzedPlan.map(step =>
        SEQUENTIAL_ONLY_SKILLS.has(step.skill) ? step : { ...step, runGroup: 'g1' }
      );
      logger.info('[Node:PlanSkillsV2] Deterministic merge: all independent steps collapsed into runGroup g1');
    }

    // Count how many runGroups were added
    const runGroupsAdded = analyzedPlan.filter(s => s.runGroup).length;
    if (runGroupsAdded > 0) {
      logger.info(`[Node:PlanSkillsV2] Added ${runGroupsAdded} steps to parallel groups`);
      return analyzedPlan;
    } else {
      logger.info('[Node:PlanSkillsV2] No parallel execution opportunities identified');
      return skillPlan;
    }
    
  } catch (err) {
    logger.error(`[Node:PlanSkillsV2] Error in parallel analysis: ${err.message}`);
    return skillPlan;
  }
}
const {
  resolveDateRange,
  buildRuntimeParams,
  substituteTokens,
} = require('../utils/planSkillsHelpers');
const { buildBridgeReminderPlan } = require('../utils/buildBridgeReminderPlan');
const { findSimilarCompletePlan, findMostRecentPlanInSession, domainsMatch, isCorrectionSignal }  = require('../utils/planCacheHelpers');
const { buildReminderSkill }       = require('../utils/buildReminderSkill');
const { IncrementalJsonArrayParser } = require('../utils/incrementalJsonParser');

// ─────────────────────────────────────────────────────────────────────────────
// Prompt loader
// ─────────────────────────────────────────────────────────────────────────────

const PROMPTS_DIR = path.join(__dirname, '..', 'prompts');

// Module-level cache for prompt files. Keyed by absolute path; invalidated when
// the file's mtime changes so edits to prompt files are picked up without a
// restart. Saves repeated disk I/O for the hot plan-skills* files.
const _promptFileCache = new Map();

function _loadPromptFile(filename) {
  try {
    const p = path.join(PROMPTS_DIR, filename);
    if (!fs.existsSync(p)) return null;
    const mtime = fs.statSync(p).mtimeMs;
    const cached = _promptFileCache.get(p);
    if (cached && cached.mtime === mtime) return cached.content;
    const content = fs.readFileSync(p, 'utf8');
    _promptFileCache.set(p, { mtime, content });
    return content;
  } catch (_) { return null; }
}

// ─────────────────────────────────────────────────────────────────────────────
// App descriptor loader for app.agent tasks
// Reads the per-app skill descriptor so the planner can use discovered shortcuts
// instead of guessing.
// ─────────────────────────────────────────────────────────────────────────────

function _extractAppNameFromMessage(userMessage, screenCtx) {
  if (screenCtx?.appName) return screenCtx.appName;

  const patterns = [
    /in\s+(?:the\s+)?([a-z][a-z0-9]*)\s+app/i,
    /using\s+(?:the\s+)?([a-z][a-z0-9]*)\s+app/i,
    /via\s+(?:the\s+)?([a-z][a-z0-9]*)\s+app/i,
    /open\s+(?:the\s+)?([a-z][a-z0-9]*)\s+app/i,
    /([a-z][a-z0-9]*)\s+app\b/i,
  ];

  for (const pattern of patterns) {
    const match = userMessage.match(pattern);
    if (match) {
      return match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
    }
  }

  return null;
}

function _readAppDescriptorForPlanner(appName) {
  try {
    const safe = appName.replace(/\s+/g, '_').toLowerCase();
    const descriptorPath = path.join(os.homedir(), '.thinkdrop', 'agents', `${safe}.app.agent.md`);
    if (!fs.existsSync(descriptorPath)) return null;

    const content = fs.readFileSync(descriptorPath, 'utf8');
    const shortcutsMatch = content.match(/## Shortcuts\n([\s\S]*?)(?=\n## |$)/);
    if (!shortcutsMatch) return null;

    const tableLines = shortcutsMatch[1].trim().split('\n').filter(l => l.startsWith('|') && !l.includes('---'));
    const shortcuts = tableLines.slice(1).map(line => {
      const cols = line.split('|').map(c => c.trim()).filter(Boolean);
      if (cols.length >= 2) return { action: cols[0], shortcut: cols[1], context: cols[2] || '' };
      return null;
    }).filter(Boolean);

    return { appName, shortcuts, descriptorPath };
  } catch (err) {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Prompt tier selection — V2 architecture
//
// BEFORE: regex stacking — "open" verb triggers slim → "open my-folder" fires slim
// AFTER:  URL presence check — slim fires ONLY when message has a URL/hostname
//         "open my-folder for me" has no URL → full prompt, always correct
// ─────────────────────────────────────────────────────────────────────────────

const _URL_RE = /https?:\/\/\S+/i;

// ---------------------------------------------------------------------------
// CLI registry keyword detection — used to decide whether to append the
// CLI-first appendix. Reads the same cli-registry.json that cli.agent.cjs
// loads, so phrases like "convert to pdf" trigger CLI-first planning.
// ---------------------------------------------------------------------------

function _loadCliRegistryForConversionDetection() {
  try {
    let dir = __dirname;
    for (let i = 0; i < 8; i++) {
      const candidate = path.join(dir, 'mcp-services', 'command-service', 'src', 'cli-registry.json');
      if (fs.existsSync(candidate)) {
        return JSON.parse(fs.readFileSync(candidate, 'utf8'));
      }
      dir = path.dirname(dir);
    }
  } catch (_) {}
  return null;
}

function _registryKeywordMatch(userMessage) {
  const registry = _loadCliRegistryForConversionDetection();
  if (!registry) return false;
  const msg = userMessage.toLowerCase();
  for (const serviceDef of Object.values(registry)) {
    const keywords = Array.isArray(serviceDef.keywords) ? serviceDef.keywords : [];
    if (keywords.some(k => k && msg.includes(k.toLowerCase()))) {
      return true;
    }
  }
  return false;
}

// If preflight already detected a CLI tool (registry, seed map, or LLM-discovered),
// make sure the planner loads the CLI-first appendix.
function _preflightImpliesCli(state) {
  const map = state?.preflightResult?.preflightCliMap;
  if (!map || typeof map !== 'object') return false;
  return Object.values(map).some(entry => entry?.hasCli);
}

function _inferOutputSchemaFallback(userMessage) {
  const msg = userMessage || '';
  // Only infer for very obvious single-type patterns.
  // Multi-type detection is left to the LLM — the regex is intentionally conservative
  // to avoid false positives that would enforce the wrong type.
  if (/\b(how many|count the|number of|how much|how long)\b/i.test(msg))
    return { type: 'INTEGER' };
  if (/\b(is there|are there|check if|can i|do i have)\b/i.test(msg))
    return { type: 'BOOLEAN' };
  if (/\b(list all|list every|show all|show me all|enumerate|find all|name all)\b/i.test(msg))
    return { type: 'ARRAY' };
  return null;
}

function _buildSystemPrompt(userMessage, state) {
  const isWindows = process.platform === 'win32';
  // Browser-driving skills are kill-switched (settings.browserAutomation:false
  // or THINKDROP_BROWSER_AUTOMATION=off). When off, the browser lane's
  // vocabulary (url.first/dom.act/turn.loop) is replaced by the browser-off
  // canon: shell.run open + app.agent scan_page + cli.agent.
  const _browserOff = (() => {
    try { return !require('../../../shared/browser-automation.cjs').isBrowserAutomationEnabled(); } catch (_) { return false; }
  })();

  const _hasExplicitUrl = _URL_RE.test(userMessage);
  const _hasLocalSignals = !!(
    state.grilledConstraints ||
    state.activeBrowserSessionId ||
    state.projectSkillPlan
  );
  const _tc = state._taskClassification;
  const _screenCtx = state._priorScreenContext;

  // Is a browser app currently in focus (live Chrome/Safari/Firefox window)?
  const _browserIsOpen = _screenCtx?.category === 'browser' && !!_screenCtx?.appName;

  // ── Determine which domain appendices are relevant ──────────────────────
  // The base prompt is always loaded; selected appendices are concatenated so
  // cross-domain tasks (e.g. browser extraction + file save) see the full toolset.
  let _needsBrowser = (_tc?.requiresDOM === true) || (_hasExplicitUrl && !_browserIsOpen)
    // Interactive web tasks (send email, add to cart, create event) classify as
    // taskType:messaging/productivity — not 'browser' — but still need the
    // atomic browser skills vocabulary (url.first/dom.act/turn.loop).
    || _tc?.webAccessMode === 'interactive'
    || (Array.isArray(_tc?.interactiveActions) && _tc.interactiveActions.length > 0)
    // A live automation session means follow-ups ("scroll down", "add that one")
    // are on-page actions — the planner needs the atomic vocabulary even when
    // the classifier emitted a bare local_system/app-shaped classification.
    || !!state.activeBrowserSessionId;

  // Public web tasks (download a file / read public info) get the light-weight
  // webfetch appendix — web.agent + web.crawl + curl patterns, no browser.agent.
  // Also load it when the referent is the open web page — crawl/curl patterns
  // are the deterministic path for reading/saving/printing it.
  // VETO (F19): a promoted bound session means the prompt refers to that live
  // page — web-fetch guidance is the wrong vocabulary for click/read/action
  // steps on it. Only applies when the task isn't departing to a new site.
  const _boundSessionHoldsReferent = !!state.activeBrowserSessionId
    && _tc?.newDestination !== true;
  const _needsWebFetch = (['download', 'public_read'].includes(_tc?.webAccessMode)
    || _tc?.activeDocRef === 'url')
    && !_boundSessionHoldsReferent;

  const _isNativeDesktopTask = _tc?.taskType !== 'browser'
    && !(_tc?.taskType === 'query' && !_tc?.targetService && !_tc?.isAppUiInspection); // exclude pure abstract knowledge Q (but not named-app UI inspection)

  const _isBrowserNavTask = _tc?.taskType === 'browser'
    && !_tc?.requiresDOM; // simple nav (Cmd+L, Cmd+T, scroll) — app.agent handles this

  // In-page click/select/open of a visible text element in the current browser window
  // is handled by app.agent search_and_click ONLY when the extension isn't
  // connected — with a live binding the browser lane (dom.act/tab.map/
  // form.fill) reaches the page directly and DOM-precisely.
  const _isBrowserInPageClick = _tc?.taskType === 'browser'
    && _browserIsOpen
    && !state._extConnected
    && /\b(click|open|select|tap|activate)\b/i.test(userMessage || '');

  const _needsApp = _isNativeDesktopTask || _isBrowserNavTask || _isBrowserInPageClick || _tc?.taskType === 'app_automation'
    // A live-page referent ("this page") is read via app.agent scan_page —
    // load the app appendix so the planner sees the Phase-4B signatures.
    || _tc?.activeDocRef === 'url';

  const _needsShell = _tc?.taskType === 'local_file'
    || !!_tc?.activeDocRef // doc tasks need shell recipes (lp, textutil, Chrome→PDF, screencapture)
    || (_tc?.taskType !== 'app_automation' && ['file', 'copy', 'save', 'write', 'export', 'convert', 'move', 'delete', 'find', 'print'].some(k =>
      _tc?.taskType?.includes(k) || _tc?.intent?.includes(k) || userMessage.toLowerCase().includes(k)
    ));

  let _needsCli = _tc?.taskType === 'cli'
    || _tc?.targetService?.startsWith('cli:')
    || ['gh', 'aws', 'yt-dlp', 'ffmpeg', 'pandoc', 'imagemagick'].some(t =>
      userMessage.toLowerCase().includes(t)
    )
    || _registryKeywordMatch(userMessage)
    || _preflightImpliesCli(state);

  // ── Pinned-agent lane constraint ──────────────────────────────────────────
  // A pinned registered agent defines the lane: a cli/api pin on a task whose
  // TEXT mentions a browser service ("search Gmail") must not load the
  // browser vocabulary — the planner would emit url.first/dom.act steps bound
  // to an agent that can't run them. Observed: nylas.agent-pinned task got
  // browser steps because classification read "Gmail" off the prompt.
  const _pinType = (state.resolveAgentResult?.agents || [])
    .find(a => a && a.agentId && a.exists)?.type || null;
  if (_pinType && _pinType !== 'browser') {
    _needsCli = true;
    _needsBrowser = false;
  }

  // ── Image-analysis detection ────────────────────────────────────────────
  // Triggers when the LLM classifier detects an image-analysis task. Loads
  // plan-skills-image.md so the planner knows to emit image.analyze steps
  // instead of falling back to shell.run (which can only read metadata, not
  // see image content). The classifier is the single source of truth — it
  // understands context like folder names ("screenshots-for-...") and phrasing
  // variants ("analysis this files") that regex cannot reliably match.
  const _needsImage = _tc?.isImageAnalysis === true
    // Attachment-fed tasks need the appendix too — an image feeding an action
    // ("add the songs in this screenshot to Spotify") isn't isImageAnalysis,
    // but the plan still must materialize the image before the UI step.
    || getAttachedFilePaths(userMessage || '').some(f =>
      /\.(png|jpe?g|gif|webp|bmp|tiff?|heic)$/i.test(f.resolved || f.original || ''));

  const _isMacOS = process.platform === 'darwin';

  // ── Prompt tier selection ────────────────────────────────────────────────
  // Tier 1 (simple): core prompt only — pure query/knowledge tasks with no
  //   follow-up, recurrence, named service, recovery, or creator context.
  // Tier 2 (standard, default): core prompt + relevant domain appendices.
  // Tier 3 (complex/recovery): full original plan-skills.md + appendices —
  //   byte-identical to pre-tier behavior. Used for recovery, creator, and
  //   plan-correction flows where the full reference catalog is valuable.
  // Windows always uses Tier 3 (no windows core variant). Any ambiguity or
  // core-file load failure falls back to the full original prompt (Tier 3).
  const _isRecoveryOrComplex = !!(
    state.recoveryContext ||
    state._planCorrectionMode
  );
  const _isSimpleQuery = !!(
    _tc?.taskType === 'query' &&
    !_tc?.isFollowUp &&
    !_tc?.isRecurring &&
    !_tc?.targetService &&
    !_tc?.requiresDOM &&
    !_tc?.isAppUiInspection &&
    !_tc?.isSpatialAnalysis
  );

  let _promptTier;
  let baseFile;
  let _skipAppendices = false;
  if (isWindows || _isRecoveryOrComplex) {
    _promptTier = 3;
    baseFile = isWindows ? 'plan-skills-windows.md' : 'plan-skills.md';
  } else if (_isSimpleQuery && !_hasLocalSignals) {
    _promptTier = 1;
    baseFile = 'plan-skills-core.md';
    _skipAppendices = true; // simple single-intent query — no domain appendices needed
  } else {
    _promptTier = 2;
    baseFile = 'plan-skills-core.md';
  }

  // Load base; if the core file is missing, fall back to the full original prompt.
  let base = _loadPromptFile(baseFile);
  if (!base && baseFile === 'plan-skills-core.md') {
    _promptTier = 3;
    baseFile = isWindows ? 'plan-skills-windows.md' : 'plan-skills.md';
    base = _loadPromptFile(baseFile);
  }
  base = base || _loadPromptFile('plan-skills.md');
  if (!base) return null;
  state._promptTier = _promptTier;

  let result = `## PRIMACY RULE\nThe CURRENT USER REQUEST below is the source of truth. Prior conversation and screen context are provided ONLY for pronoun resolution ("it", "that", "this"). If the current request names a specific task, service, or topic, plan for THAT task — do not continue prior tasks. Step args that carry user content (text to type, email/message bodies, search terms, titles) MUST be copied verbatim from the CURRENT USER REQUEST — never substitute prior step results, assistant replies, or screen context into them (observed: a compose step typed leaked prior-result text instead of the requested body).\n\n`
    + (_browserOff
      ? `## ENVIRONMENT CONSTRAINT\nLegacy UI drivers are DORMANT in this environment: app.agent, url.first.agent, dom.act, turn.loop.agent, browser.act, browser.agent, playwright.agent, gesture.agent, arrow.grid.agent, form.fill.agent, web.agent are NOT dispatchable — a step emitting one is rewritten to screen.task.agent (this overrides any vocabulary the base prompt or examples teach). For ANY UI task — navigating, clicking, typing, reading a page, driving a desktop app — emit ONE screen.task.agent step per UI task {prompt:"<the ENTIRE goal, verbatim — do not split a UI task into per-clause steps>"}; it observes the screen, resolves elements, acts physically, and verifies, and learned flows only match whole-goal prompts. For pure page-text reads emit screen.act.agent {goal:"copy the visible page text", steps:[{action:"copy_page"}]}. Navigate via shell.run {cmd:"open",argv:[url]}; CLI services via cli.agent.\n\n`
      : '')
    + base;
  const appendices = [];

  // Domain appendices are appended in skill-preference order: shell/CLI → image → app → browser.
  // Skip them when local signals or recovery context are present to avoid confusing the
  // planner with extra context during complex flows; the base prompt still applies.
  if (!_skipAppendices && !_hasLocalSignals && !state.recoveryContext && !isWindows) {
    if (_needsShell) appendices.push('plan-skills-shell.md');
    if (_needsCli) appendices.push('plan-skills-cli-first.md');
    if (_needsImage) appendices.push('plan-skills-image.md');
    if (_isMacOS) appendices.push('plan-skills-macos.md');
    // plan-skills-app.md teaches the dormant app.agent/GhostLayer stack —
    // not appended while those drivers are dormant (see lockdown above).
    // if (_needsApp) appendices.push('plan-skills-app.md');
    if (_needsWebFetch) appendices.push('plan-skills-webfetch.md');
    if (_needsBrowser) appendices.push(_browserOff ? 'plan-skills-browser-off.md' : 'plan-skills-browser.md');
  }

  // Public web fetch appendix is mandatory for public_read/download tasks even
  // when local signals skip the other appendices. Without it the planner may
  // fall back to browser.agent examples in the base prompt.
  if (_needsWebFetch && !appendices.includes('plan-skills-webfetch.md')) {
    appendices.push('plan-skills-webfetch.md');
  }

  // Always include the scheduling appendix for scheduling tasks. The user may
  // have confirmed a notification method via grilledConstraints, which makes
  // _hasLocalSignals true and skips the domain appendix block above. But the
  // scheduling guidance is required to avoid `shell.run sleep` and to map the
  // chosen method (thinkdrop_alert, macOS, email, etc.) to the correct skill.
  if (_tc?.taskType === 'scheduling' && !appendices.includes('plan-skills-scheduling.md')
      // External-service scheduling is browser automation, not a reminder —
      // "set a google event" must not emit reminder-shaped steps (observed:
      // a local reminder fired while the run claimed a Google event was made).
      && !(_tc?.targetService || /\b(google|gmail|calendly|outlook|eventbrite|zoom|meet|teams)\b/i.test(userMessage || ''))) {
    appendices.push('plan-skills-scheduling.md');
  }

  // File-edit appendix is mandatory whenever a local file is resolved or
  // attached — including recovery/tier-3 plans, whose base prompt
  // (plan-skills.md) never documents edit.agent. Without it a recovery replan
  // once produced app.agent keystroke macros (Cmd+C/Cmd+V) against the user's
  // live document instead of an edit.agent step.
  const _hasResolvedFile = state._fileResolution?.status === 'exact'
    || /\[File:/i.test(userMessage)
    || !!_tc?.activeDocTarget;
  if (_hasResolvedFile && !appendices.includes('plan-skills-file.md')) {
    appendices.push('plan-skills-file.md');
  }

  // Screen-deliverable appendix — the prompt names a GhostLayer artifact
  // (chart/deck/doc/scene/three) but the task still routed through
  // command_automate because it needs a gather step first. The plan must end
  // with a screen.display step so the artifact lands on the layer.
  const _isDeliverableTask = _tc?.isScreenOutput
    || SCREEN_VISUAL_KIND_RE.test(userMessage || '')
    || SCREEN_DELIVERABLE_RE.test(userMessage || '');
  if (_isDeliverableTask && !appendices.includes('plan-skills-screen.md')) {
    appendices.push('plan-skills-screen.md');
  }

  // Browser-off escape-hatch — recovery/complex plans skip domain appendices,
  // but the browser-off canon is exactly what a replanner needs after a step
  // failed on a disabled skill. Always present under the kill switch.
  if (_browserOff && !appendices.includes('plan-skills-browser-off.md')) {
    appendices.push('plan-skills-browser-off.md');
  }

  for (const filename of appendices) {
    const appendix = _loadPromptFile(filename);
    if (appendix) {
      result += `\n\n---\n\n${appendix}`;
    }
  }

  // Inject discovered app shortcuts for native desktop tasks so the planner
  // does not guess the wrong keys (e.g., Cmd+Shift+A for AI instead of Cmd+L).
  if (_needsApp || _tc?.taskType === 'app_automation') {
    const _appName = _extractAppNameFromMessage(userMessage, _screenCtx);
    if (_appName) {
      const _descriptor = _readAppDescriptorForPlanner(_appName);
      if (_descriptor && _descriptor.shortcuts.length > 0) {
        const _shortcutLines = _descriptor.shortcuts
          .map(s => `- ${s.action}: ${s.shortcut}${s.context ? ` (${s.context})` : ''}`)
          .join('\n');
        result += `\n\n## DISCOVERED SHORTCUTS FOR ${_appName}\n\nThe user is interacting with ${_appName}. Use these semantic action names, not hardcoded keys. The app.agent will resolve each action to the correct shortcut:\n\n${_shortcutLines}\n\nFor "open a file and use the app's AI assistant" tasks, use the \`app.agent\` \`run_agent\` action with \`appName: "${_appName}"\`, \`filePath: "<absolute path from user message>"\`, and \`prompt: "<AI instruction only, no boilerplate>"\`.`;
      }
    }
  }

  // CRITICAL: app-automation tasks must never be answered by synthesizing or shell-editing;
  // the named app owns the content and the save action.
  // However, examine/retrieve tasks (read, summarize, explain, tell me about) DO need a
  // synthesize step after run_app_flow to present the answer to the user.
  if (_tc?.taskType === 'app_automation') {
    const _msgLower = (userMessage || '').toLowerCase();
    const _EDIT_VERBS = /\b(add|edit|modify|refactor|write|create|update|delete|remove|insert|replace|rename|move|fix|implement|generate|build|scaffold|extract|convert|translate|format|lint|debug|patch|apply)\b/;
    const _READ_VERBS = /\b(examine|read|summarize|explain|tell me about|what does|what is|describe|show me|review|analyze|inspect|investigate|find|locate|search|list|get|fetch|query|check|verify|confirm|report|present|ask)\b/;
    const _isEditTask = _EDIT_VERBS.test(_msgLower);
    const _isReadTask = _READ_VERBS.test(_msgLower);
    // Default to edit path when ambiguous (both verbs present) or neither present —
    // preserves the original "app owns the save" behavior for the common case.
    if (_isEditTask && !_isReadTask) {
      // Edit/mutation task — single run_agent step, NO synthesize
      result += `\n\n## CRITICAL: APP-AI AUTOMATION (EDIT TASK)\n\nThis task asks to use a named desktop app's built-in AI assistant to MODIFY a file. You MUST produce exactly ONE \`app.agent\` step with \`action: "run_agent"\`. Pass the file path from the user message as \`filePath\` and the AI instruction as \`prompt\`. Do NOT use \`synthesize\`, \`shell.run\`, \`cli.agent\`, or any other skill to perform the edit. The target app owns the file and its save shortcut.\n`;
    } else if (_isReadTask && !_isEditTask) {
      // Examine/retrieve task — run_app_flow THEN synthesize to present the answer
      result += `\n\n## CRITICAL: APP-AI AUTOMATION (EXAMINE TASK)\n\nThis task asks to use a named desktop app's built-in AI assistant to READ and EXPLAIN content. You MUST produce TWO steps:\n1. \`app.agent\` with \`action: "run_app_flow"\`, \`appName: "<AppName from message>"\`, and \`goal: "<the user's full request>"\` — opens the file and uses the app's AI to analyze it.\n2. \`synthesize\` with \`prompt: "<rephrase the user's question>"\` — presents the app's answer to the user.\nDo NOT use \`shell.run\`, \`cli.agent\`, or any other skill to read the file. The target app owns the file view.\n`;
    } else {
      // Ambiguous — default to edit path (preserves current behavior)
      result += `\n\n## CRITICAL: APP-AI AUTOMATION\n\nThis task asks to use a named desktop app's built-in AI assistant. You MUST produce exactly ONE \`app.agent\` step with \`action: "run_agent"\`. Pass the file path from the user message as \`filePath\` and the AI instruction as \`prompt\`. Do NOT use \`synthesize\`, \`shell.run\`, \`cli.agent\`, or any other skill to perform the edit. The target app owns the file and its save shortcut.\n`;
    }
  }

  // ── stepType: classify each browser.agent step's interaction mode ──────────
  // The browser agent uses stepType to decide whether to navigate (deep-link
  // resolution) or stay on the current page (on-page action). Without it, the
  // agent re-infers intent from task text via regex — which misclassifies
  // contextual phrases like "search results page" as a search command.
  // Every browser.agent step MUST include a stepType field.
  // SKIP for public web modes (download/public_read) — those tasks must NOT
  // emit browser.agent steps at all, and the amazon.agent example below causes
  // the LLM to copy the browser.agent pattern instead of using web.agent.
  const _isPublicWebMode = ['download', 'public_read'].includes(_tc?.webAccessMode);
  if (!_isPublicWebMode) {
    if (state.activeBrowserSessionId) {
      result += `\n\n## ACTIVE BROWSER SESSION\n\nA browser automation session is already open${state.activeBrowserUrl ? ` at ${state.activeBrowserUrl}` : ''} (sessionId: "${state.activeBrowserSessionId}"). THE VISIBLE PAGE IS THE DEFAULT REFERENT — if this request acts on that page or its service (fill, write, click, reply, read, scroll — even when the prompt does not say "this page"), emit ONLY \`dom.act\`/\`form.fill.agent\`/\`turn.loop.agent\` steps with args.sessionId "${state.activeBrowserSessionId}". \`url.first.agent\` is for NEW destinations only — re-navigating moves the user's real tab away from the page they mean. Emit it only when the prompt asks to go somewhere else (a different site/service, or explicit "go to/leave/switch to" language).\n\nFor page READS on that open page, emit \`browser.act\` { action: "getPageText", sessionId: "${state.activeBrowserSessionId}" } — NOT \`app.agent\` scan_page (OS-level clipboard copy cannot read the automation window).`;
    }
  result += `\n\n## STEP TYPE CLASSIFICATION (REQUIRED for browser steps)\n\nBrowser steps decompose by intent — emit the matching atomic skill (with a \`stepType\` field for validation):\n\n- \`"navigate"\` → \`url.first.agent\` — opens a URL/searches/goes to a page (e.g., "Search Amazon for X", "Open Gmail")\n- \`"on-page-action"\` → \`dom.act\` — clicks/types/selects/scrolls on the CURRENT page (e.g., "Click the first result, then Add to Cart", "Fill the form and submit", "scroll to the bottom"). Optional \`agentHint\` (emit when intent is clear): \`"tab.map.agent"\` (multi-field forms and dialogs/overlays — fill several fields then submit; navigate-and-extract goals like "search the page for X" or "read the results"), \`"just.type.agent"\` (single-field typing into a focused or autofocused input — AI chat prompts, search bars — and single keypress/scroll goals like "press Enter" or "scroll to the bottom"), \`"meta.find.agent"\` (locate/click specific named text on the page — e.g. a named conversation in a chat-history list), \`"shortcut.keys.agent"\` (open/create/compose/new actions on apps with documented hotkeys — Google Calendar 'c' opens the event dialog, Gmail 'c' composes, '/' searches. Prefer this over scanning the landing page when a create/open intent maps to a known app hotkey; it self-falls-back to tab.map when the site has no shortcut table. NOT for content searches or multi-field entry), \`"turn.loop.agent"\` (dense commerce grids, multi-step action sequences, or typing when no input is focused), \`"gesture.agent"\` (drag/slider/swipe), \`"arrow.grid.agent"\` (spreadsheet cells). Emit \`args.pageCategory\` on dom.act steps when the site class is known (\`ai_chat\`, \`email_compose\`, \`shopping\`, \`spreadsheet\`, \`search_engine\`, \`social_feed\`, \`messaging\` — else omit).\n\nCONTRACT — fills never submit: \`form.fill.agent\` and dom.act fill goals do NOT press submit/send/post. A send/post/submit goal needs an explicit submit step or a workflow-capable skill — for email compose on Gmail, emit a SINGLE \`dom.act\` step with \`pageCategory: "email_compose"\` carrying the goal text (it parses To/Cc/Bcc/Subject/Body and sends with verification); do NOT emit \`form.fill.agent\` for email compose (it resolves profile fields, not goal-carried values, and never sends).\n- \`"watch-video"\` → \`video.agent\` — any watch/find/search-a-video goal (e.g., "watch a video about X", "find a Mike Winger video about Mormonism"). Emit \`{action:'find_and_watch', platform, query, goal}\` for discovery — it resolves the video URL itself, never decompose into dom.act/web.* search+extract chains; \`{action:'watch_video', videoUrl?, goal}\` for a known URL or the current tab; \`{action:'watch_live'}\` only when real-time playback is the point. On a watch_live failure, replan \`watch_video\` (extraction) — never dom.act/meta.find page scraping.
- \`"verify"\` → \`turn.loop.agent\` with \`mode:'verify'\` — confirms a result without interaction. Emit ONLY for silent-failure mutations whose outcome isn't provable from step results (add-to-cart, checkout, purchase, submit, send, post, delete). Do NOT emit for create/navigate/read flows — url.first's landed URL and dom.act's result already prove the outcome; synthesize confirms from step results.\n- \`"extract"\` → \`browser.agent\` with \`action:'extract_items'\` — reads/extracts structured content for display\n\nCRITICAL: A step that refers to a "search results page" or "product page" in its task text is an \`"on-page-action"\` — it operates on the page the browser is ALREADY on. Do NOT emit \`url.first.agent\` for it.\n\nCRITICAL: EVERY browser step for a service must carry that service's \`args.agentId\` — including \`turn.loop.agent\` verify steps. Steps without agentId run in a parallel lane with no browser session.\n\nExample: [\n  { "skill": "url.first.agent", "stepType": "navigate", "args": { "agentId": "amazon.agent", "task": "Search Amazon for 'children\\\\'s Bible storybook'" } },\n  { "skill": "dom.act", "stepType": "on-page-action", "args": { "agentId": "amazon.agent", "agentHint": "turn.loop.agent", "task": "Click on the first result to open its product page, then click the Add to Cart button" } },\n  { "skill": "turn.loop.agent", "stepType": "verify", "args": { "agentId": "amazon.agent", "goal": "Confirm the item was added to the cart", "mode": "verify" } },\n  { "skill": "synthesize", "args": { "prompt": "Confirm the item was added to the cart" } }\n]\n\nCalendar/compose example — the deep-link lands DIRECTLY on the creation surface (eventedit/compose); do NOT emit an "open the dialog" step:\n[\n  { "skill": "url.first.agent", "stepType": "navigate", "args": { "agentId": "google_calendar.agent", "task": "Create a Google Calendar event 'Dentist appointment' next Tuesday 2pm" } },\n  { "skill": "dom.act", "stepType": "on-page-action", "args": { "agentId": "google_calendar.agent", "agentHint": "form.fill.agent", "task": "Fill title 'Dentist appointment', date next Tuesday, time 2pm, then Save" } },\n  { "skill": "synthesize", "args": { "prompt": "Confirm the dentist appointment was created" } }\n]\n\nConditional steps — "if/when X then Y" phrasing needs a capture step then a gated step. The read/extract step stores its output under \`args.captureAs\` (a variable name); the action step carries \`args.runIf\` = {"var": "<name>", "op": "contains|eq|match|ne|exists", "value": "…"} and executes only when the captured value satisfies it (deterministic check, no model):\n[\n  { "skill": "browser.agent", "stepType": "extract", "args": { "agentId": "google_calendar.agent", "action": "extract_items", "task": "Read the title of the next upcoming calendar event", "captureAs": "next_event" } },\n  { "skill": "dom.act", "stepType": "on-page-action", "args": { "agentId": "smartthings.agent", "task": "Turn off the living room light", "runIf": { "var": "next_event", "op": "match", "value": "bedtime" } } },\n  { "skill": "synthesize", "args": { "prompt": "Report what the next event was and whether the light was turned off" } }\n]\n`;

    // ── Commerce routing note ──────────────────────────────────────────────
    // For Amazon/eBay/Etsy add-to-cart, checkout, filter, or sort tasks,
    // browser.agent internally routes to playwright.agent (Turn-Loop) instead
    // of Tab-Map. Tab-Map is unreliable on dense product grids — Turn-Loop can
    // target elements by CSS selector and clickByText instead of scanning focus
    // order. The planner should still emit browser.agent steps (the planner
    // doesn't need to know about the internal routing), but should keep
    // on-page-action steps atomic (one mutation per step) so Turn-Loop can
    // verify each action before proceeding.
    const _isCommerceMutation = _tc?.webAccessMode === 'interactive'
      && Array.isArray(_tc?.interactiveActions)
      && _tc.interactiveActions.some(a => ['add_to_cart', 'checkout', 'place_order', 'filter_ui', 'sort_ui'].includes(a));
    if (_isCommerceMutation) {
      result += `\n\n## COMMERCE MUTATION ROUTING\n\nThis task involves a commerce mutation (add-to-cart, checkout, filter, sort) on a dense product site. Emit \`dom.act\` steps with \`agentHint: "turn.loop.agent"\` — the Turn-Loop executor targets elements by selector/text and is more reliable than Tab-Map on product grids with 100+ elements. Keep each step atomic (one mutation per step, e.g., "click Add to Cart" as one step, then a \`turn.loop.agent\` verify step).`;
      console.info(`[Node:PlanSkillsV2] Injecting commerce mutation routing note (interactiveActions=${_tc.interactiveActions.join(',')})`);
    }

    // ── Generalized postcondition contracts for all state-changing interactions ──
    // For any interactive mutation (add_to_cart, submit, post, save, create,
    // move, delete, send, reply, comment), inject a postcondition note so the
    // planner generates goals that:
    //   1. State the intended mutation explicitly.
    //   2. Specify cardinality (exactly one, unless "all"/"every").
    //   3. Tell the agent NOT to repeat the action once the postcondition is met.
    // The authoritative verification is done by _verifyPostcondition in
    // playwright.agent.cjs (state-delta check), not by this text — but the text
    // guides the LLM planner and the Turn-Loop LLM to phrase goals correctly.
    const _mutationPostconditions = {
      add_to_cart: 'the item appears in the cart and the cart count/subtotal increased by exactly 1',
      checkout: 'the page navigates to the checkout flow or a checkout confirmation appears',
      place_order: 'an order confirmation appears or the page navigates to an order-confirmation page',
      submit: 'the submitted form/application is confirmed (form cleared, confirmation message, or navigation to a confirmation page)',
      post: 'the post/message/status appears in the feed or the composer closed',
      save: 'a save confirmation appeared or the saved item is in the destination (saved items, bookmarks, favorites)',
      create: 'the new item exists in the destination container (playlist, document list, folder, etc.) or the page navigated to the new item',
      move: 'the item is in the destination and gone from the source',
      delete: 'the item is no longer present in the source (list count decreased or item disappeared)',
      send: 'the message appears in the sent/destination thread or the composer cleared',
      reply: 'the reply appears in the conversation thread',
      comment: 'the comment appears in the comments section',
    };
    if (_tc?.webAccessMode === 'interactive' && Array.isArray(_tc?.interactiveActions)) {
      const _mutationActions = _tc.interactiveActions.filter(a => _mutationPostconditions[a]);
      if (_mutationActions.length > 0) {
        const _postLines = _mutationActions.map(a => `- ${a}: verify ${_mutationPostconditions[a]}`).join('\n');
        result += `\n\n## POSTCONDITION CONTRACTS (mandatory verification)\n\nEach step that performs a state-changing interaction MUST include a postcondition. The Turn-Loop will verify the postcondition via pre/post state-delta before accepting completion. Do NOT repeat the action if the postcondition is already met.\n\nPostconditions for this task:\n${_postLines}\n\nCRITICAL: For singular actions (add one item, send one message, post one update), use "exactly one" in the goal phrasing. The Turn-Loop will stop after the first successful mutation — do NOT click additional matching elements once the postcondition is met.`;
        console.info(`[Node:PlanSkillsV2] Injecting postcondition contracts (actions=${_mutationActions.join(',')})`);
      }
    }
  }

  const _skipReason = _skipAppendices ? ' (appendices skipped: tier1_simple)' : _hasLocalSignals ? ' (appendices skipped: local_signals)' : state.recoveryContext ? ' (appendices skipped: recovery)' : '';
  console.info(`[Node:PlanSkillsV2] system prompt: ${baseFile} tier:${_promptTier}${_skipReason} appendices:[${appendices.join(',')}] taskType:${_tc?.taskType || 'unknown'}`);

  if (state.grilledConstraints) {
    result += `\n\n## GRILLED CONSTRAINTS (User Confirmed)\n\nThese constraints were confirmed through detailed questioning. You MUST follow them:\n\n\`\`\`json\n${JSON.stringify(state.grilledConstraints, null, 2)}\n\`\`\``;
  }

  const _grillAnswers = state.gatheredContext?.resolvedAnswers;
  if (_grillAnswers && Object.keys(_grillAnswers).length > 0) {
    const _lines = Object.entries(_grillAnswers).map(([k, v]) => `- ${k}: ${v}`).join('\n');
    result += `\n\n## PRE-FLIGHT RESOLVED FACTS (user confirmed — use these exact values)\n\n${_lines}`;
  }

  // ── Grill-Me: inject batched Q&A answers + route decision ────────────────
  // The grill loop stores answers as [{ question, answer }] in planGatheringAnswers
  // and route decisions in routeDecision. Inject both so the planner generates
  // step-by-step browser agent tasks using the confirmed values.
  const _planGatheringAnswers = state.planGatheringAnswers;
  if (Array.isArray(_planGatheringAnswers) && _planGatheringAnswers.length > 0) {
    const _qaLines = _planGatheringAnswers.map(qa => `- ${qa.question}: ${qa.answer}`).join('\n');
    result += `\n\n## USER-CONFIRMED DETAILS (from pre-planning Q&A — use these exact values)\n\n${_qaLines}`;
  }
  const _routeDecision = state.routeDecision;
  if (_routeDecision && Object.keys(_routeDecision).length > 0) {
    const _rdLines = Object.entries(_routeDecision)
      .filter(([_, rd]) => rd.route && rd.route !== 'rejected_by_user')
      .map(([svc, rd]) => `- ${svc}: route=${rd.route} (${rd.reason})`);
    if (_rdLines.length > 0) {
      result += `\n\n## ROUTE DECISIONS (from preflight probes — mandatory)\n\n${_rdLines.join('\n')}`;
    }
  }

  // Resolved deep-link destinations — url.first.agent will navigate to these
  // URLs, and the URL itself performs the typed action. Without this block the
  // planner cannot know that docs.google.com/document/create ALREADY creates
  // the document, so it emits a redundant "create a new document" step that
  // downstream agents then fumble (observed: tab-map clicked "Doc home" and
  // created a second doc).
  const _pfDestAgents = state.preflightResult?.agents || [];
  const _destLines = [];
  for (const _pa of _pfDestAgents) {
    if (!_pa?.agentId || !_pa?.deepLinkUrl) continue;
    const _dlType = _classifyDeepLinkType(_pa.deepLinkUrl);
    const _dlNote =
      _dlType === 'creation' ? 'CREATION deep link — the URL creates the blank entity and opens it. Do NOT emit a "create a new X" step, but the URL performs NO other work: every requested field (title, name, dates, columns, content) still REQUIRES follow-on dom.act step(s)'
      : _dlType === 'compose' ? 'COMPOSE deep link — the create/compose surface is ALREADY OPEN at this URL (it may be a full page, not a dialog). Do NOT emit ANY open/launch/create/show-dialog step of any kind — emit only fill/submit steps (dom.act)'
      : _dlType === 'search' ? 'SEARCH deep link — results are already loaded at this URL. Do NOT emit a step that types the query into a search box'
      : null;
    _destLines.push(`- ${_pa.agentId}: ${_pa.deepLinkUrl}${_dlNote ? ` — ${_dlNote}` : ''}`);
    // taskFacts.entities: values the URL already carries (buildUrl-parsed
    // title/dates). The planner must not emit steps re-entering them.
    if (state.taskFacts?.agentId === _pa.agentId && state.taskFacts?.entities) {
      _destLines.push(`  PREFILLED VALUES already in the URL: ${JSON.stringify(state.taskFacts.entities)} — do NOT emit fill steps for these; verify/pass-through only.`);
    }
  }
  if (_destLines.length > 0) {
    result += `\n\n## RESOLVED DESTINATIONS (url.first.agent will navigate here — mandatory)\n\n${_destLines.join('\n')}\n\nurl.first.agent performs NAVIGATION ONLY — it never types, clicks, or fills. After each url.first.agent step, emit the dom.act / turn.loop.agent steps the task still needs (0-N per destination). A url.first.agent step by itself never completes a create/fill/send/add goal. If the task has multiple destinations, emit a url.first.agent + action-step group per destination.\n\nPure display-open requests ("open gmail", "go to calendar", nothing else) need no automation session — emit app.agent { action: "navigate_url", url: "<site url>" } instead of url.first.agent.`;
  }

  // Inject resolved user context (from resolveUserContext node) so planner knows what's available.
  // resolvedSelfContext has FLAT keys: { email, phone, memories, conversation }
  // (resolvedSelfContext.self is never populated — flat keys are the real data)
  const _resolvedContext = state.resolvedSelfContext;
  if (_resolvedContext) {
    const _ctxLines = [];

    // ── Flat scalar fields (email, phone, address) set by resolveUserContext ──
    const _FLAT_FIELD_LABELS = { email: 'User email', phone: 'User phone', address: 'User address' };
    for (const [key, label] of Object.entries(_FLAT_FIELD_LABELS)) {
      if (_resolvedContext[key] && typeof _resolvedContext[key] === 'string') {
        _ctxLines.push(`${label}: ${_resolvedContext[key]}`);
      }
    }

    // ── Legacy sub-object (user.agent resolve_form output) ───────────────────
    if (_resolvedContext.self && Object.keys(_resolvedContext.self).length > 0) {
      _ctxLines.push('User Profile:\n' + Object.entries(_resolvedContext.self)
        .map(([k, v]) => `  ${k}: ${v}`).join('\n'));
    }
    if (_resolvedContext.contacts && Object.keys(_resolvedContext.contacts).length > 0) {
      for (const [label, fields] of Object.entries(_resolvedContext.contacts)) {
        _ctxLines.push(`Contact — ${label}:\n` + Object.entries(fields)
          .map(([k, v]) => `  ${k}: ${v}`).join('\n'));
      }
    }

    // ── Memory snippets (broad context: favorites, family, preferences, etc.) ─
    const _memSnippets = _resolvedContext.memories?.context || (_resolvedContext.memories && Array.isArray(_resolvedContext.memories) ? _resolvedContext.memories : []);
    if (_memSnippets.length > 0) {
      _ctxLines.push('Known facts from memory:\n' + _memSnippets.slice(0, 5).map(m => `  • ${String(m).slice(0, 200)}`).join('\n'));
    }

    // ── Conversation snippets (cross-session context) ────────────────────────
    const _convSnippets = _resolvedContext.conversation?.context || [];
    if (_convSnippets.length > 0) {
      _ctxLines.push('Recent context from conversations:\n' + _convSnippets.slice(0, 3).map(m => `  • ${String(m).slice(0, 200)}`).join('\n'));
    }

    if (_ctxLines.length > 0) {
      result += `\n\n## RESOLVED USER CONTEXT (already retrieved — use this data directly, do NOT re-fetch):\n\n${_ctxLines.join('\n\n')}`;
    }
  }

  // Inject data from previous pipeline steps (from dataTemplate resolution)
  const _dataPrefix = state._dataPrefix;
  if (_dataPrefix && typeof _dataPrefix === 'string' && _dataPrefix.length > 0) {
    result += `\n\n## CONTEXT FROM PREVIOUS STEP (data to use in your plan):\n\n${_dataPrefix}`;
  }

  // Inject live screen context so the planner knows which app is actually active.
  // _screenContextNote is built by resolveReferencesV2 from getRecentOcr and contains
  // the real focused app name, category, window title, and URL (if any).
  // Skip when the active window is ThinkDrop itself — the window title may contain
  // plan file names that leak stale context into the planning prompt.
  // ALSO skip for non-follow-up command_automate intents: the OCR from a previous
  // (often failed) attempt can falsely imply the task is already complete.
  // Exception: when the classifier resolved an active-document referent
  // (activeDocRef — "print this", "read this page"), the app metadata IS the
  // target and must be injected; _screenContextNote is metadata-only
  // (app/category/window/URL/File — no OCR body) so the stale-OCR concern
  // does not apply to it.
  const _screenNote = state._screenContextNote;
  // Stale only when the captured window IS ThinkDrop/Electron itself — a Devin/
  // VS Code title like "thinkdrop — plan-xxx.md" (project-name prefix) is real
  // user context and must NOT be suppressed. The startsWith fallback covers
  // OCR-path captures where appName came back missing/'unknown'.
  const _ctxApp = state._priorScreenContext?.appName;
  const _ctxTitle = (state._priorScreenContext?.windowTitle || '').toLowerCase();
  const _screenIsStale = state._priorScreenContext && (
    _ctxApp === 'Electron' ||
    _ctxApp === 'ThinkDrop' ||
    ((!_ctxApp || _ctxApp === 'unknown') && _ctxTitle.startsWith('thinkdrop'))
  );
  const _isNonFollowUpAutomate = state.intent?.type === 'command_automate'
    && !state._taskClassification?.isFollowUp
    && !state._taskClassification?.isScreenFollowUp
    && !state._taskClassification?.activeDocRef;
  if (_screenNote && !_screenIsStale && !_isNonFollowUpAutomate && typeof _screenNote === 'string' && _screenNote.length > 0) {
    result += `\n\n## ACTIVE SCREEN CONTEXT (live — use this app as the target for screen-related tasks)\n\n${_screenNote}`;
  }

  // ── Extension-bound browser tabs — the real pages the user means ─────────
  // When the ThinkDrop Chrome extension has bound tabs, their URLs are GROUND
  // TRUTH for live-page referents ("here", "this page", "the open tab") —
  // prefer them over inventing URLs, and prefer the browser lane (url.first/
  // dom.act/turn.loop on the matching service agent) over app.agent GUI ops:
  // work lands on the user's real signed-in page and the session stays bound
  // for follow-ups.
  const _extSessions = Array.isArray(state._extSessions) ? state._extSessions : [];
  if (_extSessions.length) {
    const _tabLines = _extSessions.slice(0, 5).map(s =>
      `- ${s.sessionId} → ${s.url}${s.title ? ` — "${String(s.title).slice(0, 80)}"` : ''}`).join('\n');
    result += `\n\n## EXTENSION-BOUND TABS (real Chrome — live session)\n\n${_tabLines}\n\nThe ThinkDrop extension is CONNECTED. For navigation/reads/UI work on these pages or named web services, use the browser lane (dom.act/turn.loop.agent, with url.first.agent only for NEW destinations) — it drives the user's real signed-in Chrome via the extension. When the request acts on a bound page or its service — fill/write/reply/click/read on the visible site — the bound session IS the referent: emit dom.act/form.fill.agent/turn.loop.agent on that sessionId and NO url.first.agent (re-navigating moves the user's real tab to a start URL and abandons the page they mean). Reserve url.first.agent for a different site/service or explicit "go to/leave/switch to" language. Do NOT emit app.agent navigate_url/scan_page for work these tabs can serve — app.agent is the fallback only when the extension is disconnected. Multi-field forms (compose, checkout, signup) → emit turn.loop.agent, not a single dom.act step. NEVER use shell.run/curl to fetch or read a bound page — drive the extension session instead. Follow-ups that refer to items on a bound page ("the first three items", "click on it", "open the second result") are page actions on that session, not web searches and not shell commands. Questions about the bound page's content ("what is the shipping for this item", "price of the second listing", "subject of the latest email") MUST be answered from that tab — emit browser.act getPageText (sessionId from the list above) or dom.act on the matching agent; never substitute a Google/research URL — the answer is already on the page.`;
  }

  // ── Install scoring policy ──────────────────────────────────────────────
  // Injected for all local_file tasks (create, convert, export, generate, write).
  // Uses _taskClassification from the LLM classifier — no regex.
  if (state._taskClassification?.taskType === 'local_file') {
    result += `\n\n## INSTALL POLICY — ALWAYS FOLLOW THIS

When a task requires installing a tool or generating a document on macOS, score and pick the LOWEST available tier:

| Tier | Criteria | Examples |
|---|---|---|
| T1 \u2014 Zero-install | Already on macOS, no install needed | cupsfilter, osascript, /usr/bin/python3, open, textutil, sips |
| T2 \u2014 Lightweight | < 50 MB, fast install, actively maintained | pandoc (brew install pandoc ~50 MB), wkhtmltopdf, weasyprint |
| T3 \u2014 Standard | Industry standard, ~200 MB | pdflatex / BasicTeX (NOT full MacTeX) |
| T4 \u2014 Heavy | > 500 MB, slow, requires sudo installer | Full MacTeX (4 GB), texlive-full — NEVER use unless user explicitly requests |

**Timeout policy for install steps:**
- Any \`brew install\` step MUST include \`"timeoutMs": 300000\` (5 minutes) in the shell.run args — brew installs take 60-120 seconds and will fail with the default 30s timeout.

**sudo policy:**
- If a step requires sudo, mention it in the step description so the user is aware
- Never use sudo rm, sudo dd, sudo mkfs — these are forbidden
- sudo installer and sudo softwareupdate are allowed when necessary

**When multiple tiers can accomplish the task:** always go T1 → T2, document WHY in a synthesize step if you use T3+.`;
  }

  // ── Tool setup/auth policy — applies to every task type ──────────────────
  // A one-shot shell.run argv is the wrong executor for install/setup/auth
  // goals: a wrong package name or unexpected prompt dead-ends with no way to
  // observe and adapt. cli.agent's run loop sees stderr and self-corrects.
  result += `\n\n## TOOL SETUP & AUTH POLICY — ALWAYS FOLLOW THIS

A step whose goal is to install, set up, configure, authenticate, sign in to, or connect a CLI tool or service MUST use \`cli.agent\`, never \`shell.run\`:

- Install / get a tool working: \`{ "skill": "cli.agent", "args": { "action": "build_agent", "service": "<name>" } }\` — discovers the real package (never a guessed name), installs, verifies, and registers the agent so later steps can use it.
- Authenticate / sign in / connect / configure: \`{ "skill": "cli.agent", "args": { "action": "run", "agentId": "<svc>.agent", "task": "<the goal>" } }\` when the agent is registered; otherwise \`{ "action": "run", "task": "<the goal>" }\` (no agentId — the generic loop drives the CLI, including interactive prompts).
- NEVER emit \`shell.run\` argv for an install/setup/auth goal — a guessed package name cannot be corrected by retrying. \`shell.run\` stays for known deterministic commands (uname, which, file moves, opening a URL).`;

  // ── Public web mode hard guard ──────────────────────────────────────────
  // Some base prompts and agent-selection paths leak browser.agent examples.
  // For public_read/download tasks, forbid any browser/agent step and force the
  // web.agent + web.crawl path. This is a final guard, not a suggestion.
  // VETO (F19): same bound-session rule as _needsWebFetch above — a promoted
  // session means this prompt acts on the live page, so the web-only lane
  // ("click the first result" → web.crawl) must not forbid browser skills.
  const _publicWebGuard = ['download', 'public_read'].includes(_tc?.webAccessMode)
    && !_boundSessionHoldsReferent;
  if (_publicWebGuard) {
    result += `\n\n## CRITICAL: PUBLIC WEB MODE — BROWSER SKILLS FORBIDDEN

This task is classified as **${_tc.webAccessMode}**. It requires NO login, NO session, and NO DOM interaction. You MUST use ONLY <code>web.agent</code>, <code>web.crawl</code>, <code>shell.run</code> (for curl), and <code>synthesize</code>. 

**FORBIDDEN:** 
- <code>browser.agent</code> 
- <code>browser.act</code> 
- <code>playwright.agent</code> 
- Any service-specific agent like <code>etsy.agent</code> or <code>amazon.agent</code> 

**ALLOWED app.agent actions (real-browser lane — NOT playwright):** <code>navigate_url</code>, <code>scan_page</code>, <code>print_page</code>, <code>read_screen</code>. These drive the user's REAL default browser (open URL + clipboard page copy to ~/.thinkdrop/copies) — they are fast, never bot-blocked, and leave the page visible. All other app.agent actions remain forbidden here.

**Correct sequence for site search + extract:** 
1. <code>web.agent</code> with <code>action: "site_search"</code> and <code>domain</code> + <code>query</code> 
2. <code>web.crawl</code> with <code>url: "{{bestUrl}}"</code>, <code>extractItems: true</code>, and optional <code>fallbackUrls: "{{fallbackUrls}}"</code> 
3. <code>synthesize</code> to summarize the extracted items 

**Real-browser alternative (preferred when the user says "goto/open <site>" — they want to SEE the page):**
1. <code>app.agent { action: "navigate_url", url: "<search-or-page url>" }</code> — site-search URL templates like https://www.google.com/search?q=QUERY or https://www.amazon.com/s?k=QUERY work directly
2. <code>app.agent { action: "scan_page" }</code> — copies the rendered page to ~/.thinkdrop/copies/
3. <code>synthesize</code>

**Already-open page referent ("this page", "on this page", questions about the current tab):** when ACTIVE SCREEN CONTEXT shows a browser URL, emit <code>app.agent { action: "scan_page" }</code> directly — the page is already loaded, so NO <code>navigate_url</code> step. Prefer this over <code>web.crawl</code> on the same URL — the user's real rendered page carries their session (no bot wall, no stale snapshot). <code>web.crawl</code> is the fallback only.

**Fallback ordering:** if scan_page returns ok:false (no browser available, bot_detected), fall back to the web.agent → web.crawl sequence above.

If the user asks to "click the first result", treat that as selecting the first extracted URL for a follow-up <code>web.crawl</code>, NOT a browser click.`;
  }

  // ── Multi-step data pipeline rules ──────────────────────────────────────
  // Always-on: injected for every plan so the planner knows how to wire steps.
  result += `\n\n## MULTI-STEP DATA PIPELINE — MANDATORY RULES

When a step produces content (text, markdown, JSON, file list, etc.) that a LATER step must USE directly, you MUST wire the steps using the correct placeholder:

| Next step | Placeholder to use | Where to put it |
|---|---|---|
| shell.run | \`{{PREV_OUTPUT}}\` | Inside the \`goal\` string |
| cli.agent | \`{{PREV_OUTPUT}}\` | Inside the \`goal\` string |
| browser.agent | \`{{PREV_OUTPUT_FILE}}\` | Inside the \`task\` string |

**Examples:**
- browser.agent fetches ChatGPT markdown → shell.run goal: \`"Write the following markdown to /tmp/content.md and convert to PDF:\\n{{PREV_OUTPUT}}"\`
- shell.run reads a file → cli.agent goal: \`"Create a GitHub issue with this content as the body:\\n{{PREV_OUTPUT}}"\`
- shell.run extracts PDF text → browser.agent task: \`"Open ChatGPT and paste the content of {{PREV_OUTPUT_FILE}} as a prompt"\`

**FORBIDDEN — these cause silent failures:**
- NEVER use \`pbpaste\` — it reads the user's clipboard, which is unrelated to automation output
- NEVER emit \`{{prev_stdout}}\` as a URL or file path — it must only appear inside goal/task strings
- NEVER assume content from a browser step is "already on disk" unless a prior shell.run step explicitly wrote it
- NEVER hardcode placeholder text like "This is a template for ChatGPT responses" — use the actual prior step output via \`{{PREV_OUTPUT}}\`
- NEVER use \`{{PREV_OUTPUT}}\`/\`{{PREV_OUTPUT_FILE}}\`/\`{{CONTRACT[N]}}\`/\`{{bestUrl}}\`/\`{{synthesisAnswer}}\` (or any \`{{token}}\`) in the FIRST step — placeholders only resolve to output of EARLIER steps, so step 1 has nothing to reference
- \`{{PREV_OUTPUT_FILE}}\` is ONLY valid on \`browser.agent\` steps — for \`web.agent\`/\`cli.agent\`/\`shell.run\` use \`{{PREV_OUTPUT}}\`
- NEVER invent placeholders for missing user context (location, address, names, dates) — if the request needs info you don't have, make the first step \`ask_user\` to collect it`;

  // ── File context injection ───────────────────────────────────────────────
  // Scan the user message for file paths and inject real filesystem metadata
  // so the LLM can reason about format compatibility (e.g. .md vs .pdf) without
  // needing hardcoded rules. Only active for local_file tasks.
  if (state._taskClassification?.taskType === 'local_file') {
    try {
      const homeDir = os.homedir();
      const _rawMessage = (state.resolvedMessage || state.message || userMessage);

      // Extract paths from [File: ...] / [Folder: ...] tags first (ThinkDrop attachment format)
      const _tagRe = /\[(?:File|Folder):\s*([^\]]+)\]/gi;
      const _tagMatches = [..._rawMessage.matchAll(_tagRe)].map(m => m[1].trim());

      // Match: absolute paths, ~/... paths, and bare filenames with extensions
      const _pathRe = /(?:~\/[^\s"'`,]+|\/[^\s"'`,]+|[a-zA-Z0-9_\-. ]+\.(?:pdf|md|docx?|xlsx?|csv|txt|html?|png|jpg|jpeg|mp4|mov|zip|json|yaml|yml))/gi;
      const _strippedMessage = _rawMessage.replace(_tagRe, '');
      const _bareMatches = (_strippedMessage.match(_pathRe) || []);

      const _matches = [...new Set([..._tagMatches, ..._bareMatches])];
      const _FORMAT_MAP = {
        pdf: 'PDF (binary — cannot append text directly)',
        md: 'Markdown (plain text)',
        markdown: 'Markdown (plain text)',
        txt: 'Plain text',
        docx: 'Word document (Office binary)',
        doc: 'Word document (Office binary)',
        xlsx: 'Excel spreadsheet (Office binary)',
        xls: 'Excel spreadsheet (Office binary)',
        csv: 'CSV (plain text)',
        html: 'HTML (plain text)',
        htm: 'HTML (plain text)',
        json: 'JSON (plain text)',
        yaml: 'YAML (plain text)',
        yml: 'YAML (plain text)',
        png: 'PNG image (binary)',
        jpg: 'JPEG image (binary)',
        jpeg: 'JPEG image (binary)',
        mp4: 'MP4 video (binary)',
        mov: 'QuickTime video (binary)',
        zip: 'ZIP archive (binary)',
      };
      const _fileRows = [];
      for (const _raw of _matches) {
        const _expanded = _raw.startsWith('~/') ? path.join(homeDir, _raw.slice(2)) : _raw;
        const _ext = path.extname(_expanded).replace('.', '').toLowerCase();
        if (!_ext) continue;
        const _format = _FORMAT_MAP[_ext] || `${_ext.toUpperCase()} file`;
        let _exists = false, _sizeStr = 'unknown';
        try {
          const _st = fs.statSync(_expanded);
          _exists = true;
          _sizeStr = _st.size < 1024 ? `${_st.size} B` : _st.size < 1048576 ? `${Math.round(_st.size / 1024)} KB` : `${(_st.size / 1048576).toFixed(1)} MB`;
        } catch (_) {}
        _fileRows.push(`| \`${_raw}\` | ${_exists ? '✅ exists' : '❌ not found'} | ${_sizeStr} | ${_format} |`);
      }
      if (_fileRows.length > 0) {
        result += `\n\n## FILE CONTEXT (detected from your request)\n\n| Path | Status | Size | Format |\n|---|---|---|---|\n${_fileRows.join('\n')}\n\nUse this to plan correct conversion steps — e.g. if source is Markdown and target is PDF (binary), you must convert the markdown to PDF first, then merge the PDFs.`;
      }
    } catch (_) {}
  }

  return result;
}

const SKILL_SYSTEM_PROMPT_FALLBACK = `You are an automation planner. Convert the user's request into an ordered list of skill steps.

Available skills: shell.run, browser.act, api_suggest, needs_install

shell.run|args:{cmd,argv[],cwd?,timeoutMs?,dryRun?,stdin?}
browser.act|args:{action,url?,selector?,text?,sessionId?,timeoutMs?}

Priority: shell.run > browser.act > keyboard shortcuts.
api_suggest: use as FIRST step when task is RECURRING or programmatic AND the service has an API.
Policy: no sudo/su/passwd. argv is string[] — no shell interpolation.
Output ONLY a valid JSON array. No explanation, no markdown fences.
For synthesize steps: keep prompt strings UNDER 200 chars. Use {{EXPAND:<intent>}} for longer prompts.
For every browser step, include a "stepType" field: "navigate" → url.first.agent (opens URL/searches — navigation only), "on-page-action" → dom.act (clicks/types on current page), "verify" → turn.loop.agent mode:'verify' (confirms result), or "extract" → browser.agent extract_items (reads content). A url.first.agent step alone never completes an action goal — follow it with the dom.act steps the task needs.
If the request cannot be safely automated, output: { "error": "explain why it cannot be done" }`;

const PLANS_DIR = path.join(os.homedir(), '.thinkdrop', 'plans');

// ─────────────────────────────────────────────────────────────────────────────
// Main node
// ─────────────────────────────────────────────────────────────────────────────

async function planSkillsV2(state) {
  const {
    mcpAdapter,
    llmBackend,
    message,
    resolvedMessage,
    intent,
    context,
    recoveryContext,
    conversationHistory = [],
    activeBrowserSessionId = null,
    profileContext = null,
  } = state;

  const logger = state.logger || console;
  const progressCallback = state.progressCallback || null;
  const homeDir = process.env.HOME || process.env.USERPROFILE || '/Users/unknown';

  // Dispatchable-skill set for _sanitizeSkillPlan's gate — lazily fetched once
  // (skillIds caches for 60s, so post-preflight calls are nearly free). A step
  // naming a non-dispatchable skill ('evaluate_skills', invented ids) can only
  // fail 'Unknown skill' at dispatch — sanitize marks it skipped instead.
  let _dispatchableSet = null;
  const _getDispatchable = async () => {
    if (_dispatchableSet) return _dispatchableSet;
    try {
      const { dispatchableSkills } = require('../utils/skillIds.js');
      _dispatchableSet = await dispatchableSkills(mcpAdapter);
    } catch (_) { _dispatchableSet = null; }
    return _dispatchableSet;
  };

  // Debug logging for single-step replan
  if (state.singleStepReplan || recoveryContext?.replanMode === 'single_step') {
    logger.info(`[Node:PlanSkillsV2] DEBUG: singleStepReplan=${state.singleStepReplan}, recoveryMode=${recoveryContext?.replanMode}`);
    logger.info(`[Node:PlanSkillsV2] DEBUG: skillPlan exists=${!!state.skillPlan}, skillPlan length=${state.skillPlan?.length || 0}, skillCursor=${state.skillCursor}`);
    logger.info(`[Node:PlanSkillsV2] DEBUG: recoveryAction=${state.recoveryAction}, recoveryContext exists=${!!recoveryContext}`);
  }

  const _dataFileSuffix = state._dataFile
    ? `\n[Full content available at: ${state._dataFile} — read with fs.readFileSync if needed]`
    : '';

  // Sanitize _dataPrefix: strip raw HTML / Gist embed boilerplate that leaks from web-search
  // results into the planning query. We only want clean URLs and factual snippets — not full
  // page HTML which causes the planner to misread the task (e.g. "Clone this repository").
  let _sanitizedDataPrefix = '';
  if (state._dataPrefix) {
    const _raw = String(state._dataPrefix);
    const _hasHtmlNoise = /&amp;|&lt;|&gt;|&quot;|<script|Clone via HTTPS|Save .+ to your computer/i.test(_raw);
    if (_hasHtmlNoise) {
      // Extract plain URLs and keep only those as context
      const _urlMatches = _raw.match(/https?:\/\/[^\s"'<>]+/g) || [];
      const _uniqueUrls = [...new Set(_urlMatches)].slice(0, 5);
      _sanitizedDataPrefix = _uniqueUrls.length > 0
        ? `URL from previous step: ${_uniqueUrls[0]}`
        : '';
      if (_sanitizedDataPrefix) {
        logger.info(`[Node:PlanSkillsV2] _dataPrefix sanitized (HTML stripped) → "${_sanitizedDataPrefix.slice(0, 80)}"`);
      }
    } else {
      _sanitizedDataPrefix = _raw;
    }
  }

  const userMessage = (_sanitizedDataPrefix ? _sanitizedDataPrefix + '\n' : '') + (resolvedMessage || message) + _dataFileSuffix;

  const correctionSourcePrompt = state._planCorrectionMode && state._planCorrectionSourcePrompt
    ? String(state._planCorrectionSourcePrompt) : '';
  const runtimeParamMessage = correctionSourcePrompt
    ? `${correctionSourcePrompt}\n${userMessage}`
    : userMessage;

  let SKILL_SYSTEM_PROMPT = _buildSystemPrompt(userMessage, state) || SKILL_SYSTEM_PROMPT_FALLBACK;

  // ── planExecutor single-pass: skillPlan[] already built for all steps ────────
  // planExecutor sets _skillPlanFile=_planFile and builds the complete skillPlan[].
  // Skip all LLM planning — pass straight to executeCommand.
  // GUARD: must NOT fire during singleStepReplan recovery (recoveryContext set or singleStepReplan=true),
  // otherwise recovery resets skillCursor to 0 and re-runs already-completed steps.
  const _isRecoveryPath = !!recoveryContext || !!state.singleStepReplan;
  if (!_isRecoveryPath &&
      state._skillPlanFile && state._planFile && state._skillPlanFile === state._planFile &&
      Array.isArray(state.skillPlan) && state.skillPlan.length > 0) {
    // The plan was built with plan-time context — the live URL may have been
    // resolved while it waited for approval. Satisfy pending {{_ctx_url_N}}
    // tokens (and drop their ask_user gates) against the fresh context.
    const _resolvedPlan = _ensureSynthesizeStep(_resolveCtxUrlTokens(state.skillPlan, state._priorScreenContext?.url, state._gatheredVars, logger), userMessage);
    logger.info(`[Node:PlanSkillsV2] planExecutor passthrough — ${_resolvedPlan.length} steps pre-built, skipping planning`);
    if (progressCallback) progressCallback({ type: 'plan_ready', steps: _resolvedPlan.map((s, i) => ({ index: i, ...s })), intent: 'command_automate' });
    return { ...state, skillPlan: _resolvedPlan, skillCursor: 0, planError: null, awaitingPlanApproval: false, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null };
  }

  // ── planMode fast-path: planExecutor dispatched this step (legacy) ─────────
  // _planMode=true means planExecutor set message+intent for a single plan step.
  if (state._planMode && state._planFile) {
    const _stepMsg = state.resolvedMessage || state.message || '';
    const _stepPlan = (Array.isArray(state.skillPlan) && state.skillPlan.length > 0)
      ? state.skillPlan
      : [{ skill: 'shell.run', description: _stepMsg, args: { goal: _stepMsg } }];
    logger.info(`[Node:PlanSkillsV2] _planMode fast-path — skipping planning for: "${_stepMsg.slice(0, 60)}" (skill: ${_stepPlan[0]?.skill})`);
    if (progressCallback) progressCallback({ type: 'plan_ready', steps: _stepPlan.map((s, i) => ({ index: i, ...s })), intent: state.intent?.type || 'command_automate' });
    return { ...state, skillPlan: _stepPlan, skillCursor: 0, planError: null, awaitingPlanApproval: false, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null };
  }

  // ── Project skill plan passthrough ────────────────────────────────────────
  if (state.projectSkillPlan && Array.isArray(state.projectSkillPlan) && state.projectSkillPlan.length > 0) {
    const _guardedPlan = _ensureSynthesizeStep([...state.projectSkillPlan], userMessage);
    logger.info(`[Node:PlanSkillsV2] Using project skill plan: ${state.projectSkillPlan[0].skill}`);
    if (progressCallback) progressCallback({ type: 'plan_ready', steps: _guardedPlan.map((s, i) => ({ index: i, skill: s.skill, description: s.description, args: s.args, runGroup: s.runGroup || undefined })), intent: 'command_automate' });
    return { ...state, skillPlan: _guardedPlan, skillCursor: 0, planError: null, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null };
  }

  // ── Named plan recall fast-path ───────────────────────────────────────────
  if (state._recallPlanName) {
    const { findPlanByName } = require('../utils/planCacheHelpers');
    const recalled = findPlanByName(state._recallPlanName, PLANS_DIR, logger);
    if (recalled && Array.isArray(recalled.plan) && recalled.plan.length > 0) {
      const _guardedPlan = _ensureSynthesizeStep(recalled.plan, userMessage);
      logger.info(`[Node:PlanSkillsV2] Named plan recall: "${state._recallPlanName}" → ${_guardedPlan.length} steps`);
      if (progressCallback) progressCallback({ type: 'plan:found_existing', planName: state._recallPlanName });
      return { ...state, skillPlan: _guardedPlan, skillCursor: 0, planError: null, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null, _skillPlanFile: recalled.planFile };
    }
    logger.warn(`[Node:PlanSkillsV2] Named plan recall: "${state._recallPlanName}" not found — falling through to LLM`);
  }

  // ── Pre-approved skill plan fast-path ─────────────────────────────────────
  // _skillPlan may be either a JS array (decoded by main.js plan:approve before enqueue)
  // or a base64 string (legacy path / direct enqueue). Handle both to avoid silent failures.
  if (state._skillPlan && !recoveryContext) {
    try {
      const decoded = Array.isArray(state._skillPlan)
        ? state._skillPlan
        : JSON.parse(Buffer.from(state._skillPlan, 'base64').toString('utf8'));
      if (Array.isArray(decoded) && decoded.length > 0) {
        // Same freshness reconciliation as the planExecutor passthrough —
        // answer-resume plans can carry {{_ctx_url_N}} tokens whose URL has
        // since resolved in live context.
        const _resolvedPlan = _resolveCtxUrlTokens(decoded, state._priorScreenContext?.url, state._gatheredVars, logger);
        // Preserve an explicit skillCursor (e.g. from deferred reminder run) instead of always resetting to 0
        const _guardedPlan = _lintAtomicPlan(_rewriteBrowserStepsToAtomicAgents(_ensureSynthesizeStep(_resolvedPlan, userMessage), logger, userMessage), logger, state._extSessions, userMessage, state);
        const _startCursor = (typeof state.skillCursor === 'number' && state.skillCursor >= 0 && state.skillCursor < _guardedPlan.length) ? state.skillCursor : 0;
        logger.info(`[Node:PlanSkillsV2] Pre-approved skill plan: ${_guardedPlan.length} steps (startCursor=${_startCursor})`);
        if (progressCallback) progressCallback({ type: 'plan_ready', steps: _guardedPlan.map((s, i) => ({ index: i, skill: s.skill, description: s.description || buildStepDescription(s), args: s.args, runGroup: s.runGroup || undefined })), intent: state.intent?.type || 'command_automate', isResume: state._skillPlanIsResume === true });
        return { ...state, skillPlan: _guardedPlan, skillCursor: _startCursor, planError: null, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null, _skillPlanIsResume: false };
      }
    } catch (err) {
      logger.warn(`[Node:PlanSkillsV2] _skillPlan fast-path decode failed: ${err.message} — falling through to LLM`);
    }
  }

  // ── Login resume fast-path ────────────────────────────────────────────────
  if (state._loginResumeSkillPlan && !recoveryContext) {
    logger.info('[Node:PlanSkillsV2] Login resume: returning existing plan as-is');
    const _resumePlan = Array.isArray(state._loginResumeSkillPlan)
      ? _lintAtomicPlan(_rewriteBrowserStepsToAtomicAgents(_ensureSynthesizeStep([...state._loginResumeSkillPlan], userMessage), logger, userMessage), logger, state._extSessions, userMessage, state)
      : state._loginResumeSkillPlan;
    return { ...state, skillPlan: _resumePlan, skillCursor: 0, planError: null };
  }

  // ── LLM backend ──────────────────────────────────────────────────────────
  const backend = llmBackend;
  if (!backend) {
    logger.warn('[Node:PlanSkillsV2] No llmBackend — cannot plan skills');
    return { ...state, planError: 'No LLM backend available for skill planning' };
  }

  const _osName  = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
  const _now = new Date();
  const _currentDate = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;
  const _agentIdentity = `AGENT IDENTITY: You are ThinkDrop, a desktop automation agent running on ${_osName} (${os.release()}). You have FULL system access: shell commands, filesystem read/write, app control, and native ${_osName} APIs. You are NOT a web chatbot. Your job is to output a JSON skill plan.\n\nCURRENT DATE: ${_currentDate} — always use the current year (${_now.getFullYear()}) when generating dates for calendar events, deadlines, or any time-sensitive commands. Never use past years.`;

  // ── Recovery / correction notes ───────────────────────────────────────────
  let recoveryNote = '';
  if (recoveryContext) {
    const _isMetaSkillFailure = ['api_suggest', 'needs_skill'].includes(recoveryContext.failedSkill);
    if (_isMetaSkillFailure) {
      // api_suggest/needs_skill are UI card primitives — "no page content" is expected, not a real failure.
      // The previous plan correctly avoided [NEEDS AUTH] agents. Do NOT fall back to a browser agent that
      // requires authentication. Use a REST API alternative (build_agent) or surface the offer again.
      recoveryNote = `\n\nRECOVERY CONTEXT:\n- Previous plan used ${recoveryContext.failedSkill} (a UI information card — NOT a task executor). The card surfaced correctly; the plan is not truly failed.\n- Failure reason reported: ${recoveryContext.failureReason}\n⚠️ CRITICAL AUTH CONSTRAINT: The registered browser agents for this service are marked [NEEDS AUTH] and cannot execute tasks. DO NOT use browser.agent { action: "run" } with any [NEEDS AUTH] agent, and DO NOT emit build_agent steps — onboarding is a compile-time step. Use an already-registered REST API agent if one exists, or surface api_suggest again if the user has not yet chosen a provider.`;
    } else {
      recoveryNote = `\n\nRECOVERY CONTEXT (previous attempt failed — DO NOT repeat the same plan):\n- Failed step: ${recoveryContext.failedSkill} (step ${recoveryContext.failedStep})\n- Failure reason: ${recoveryContext.failureReason}\n- Actual URL reached: ${recoveryContext.actualUrl || 'unknown'}\n- Suggestion: ${recoveryContext.suggestion}\n- Constraint: ${recoveryContext.constraint || 'none'}\nYou MUST produce a DIFFERENT plan. RECOVERY TOOL CONSTRAINT: Any step that previously used a browser agent MUST keep the same browser route — url.first.agent for navigation plus dom.act / turn.loop.agent action steps for on-page work.`;
    }
    if (recoveryContext.constraint?.includes('USE GOAL MODE')) {
      recoveryNote += '\n⚠️ GOAL MODE REQUIRED: For any shell.run step, emit { "skill": "shell.run", "args": { "goal": "<plain English description>" } }. Do NOT write args.cmd or args.argv.';
    }
    // Include already-succeeded steps so the replan LLM can skip them
    if (Array.isArray(recoveryContext.succeededSteps) && recoveryContext.succeededSteps.length > 0) {
      const _succeededSummary = recoveryContext.succeededSteps
        .map(s => `  ✓ Step ${s.step}: ${s.skill} — ${s.description || ''} (result: ${(s.result || 'ok').slice(0, 100)})`)
        .join('\n');
      recoveryNote += `\n\nALREADY COMPLETED STEPS (DO NOT re-create these — skip them in the new plan):\n${_succeededSummary}`;
    }
  }

  let correctionNote = '';
  if (state._planCorrectionMode && state._planCorrectionText) {
    correctionNote = `\n\nPLAN CORRECTION MODE (user is revising a pending plan):\n- Feedback: "${String(state._planCorrectionText).replace(/"/g, '\\"').slice(0, 400)}"\n- Base plan file: ${state._basePlanFile || state._skillPlanFile || 'unknown'}\nApply this correction directly. Keep the same overall goal and only adjust strategy/skills needed.`;
    if (correctionSourcePrompt) correctionNote += `\n- Original request: "${correctionSourcePrompt.replace(/"/g, '\\"').slice(0, 500)}"`;
    if (state._skillPlanJson) {
      try {
        const parsedBase = JSON.parse(Buffer.from(state._skillPlanJson, 'base64').toString('utf8'));
        if (Array.isArray(parsedBase) && parsedBase.length > 0) {
          const summary = parsedBase.slice(0, 12).map((s, i) => `  ${i + 1}. ${s?.skill || 'unknown'}${s?.description ? ` — ${String(s.description).slice(0, 80)}` : ''}`).join('\n');
          correctionNote += `\nPrevious draft steps:\n${summary}`;
        }
      } catch (_) {}
    }
  }

  // ── Prior step results context ────────────────────────────────────────────
  const skillResults = state.skillResults || [];
  let priorResultsNote = '';
  let priorSynthesizedContent = '';
  if (skillResults.length > 0) {
    const resultLines = skillResults
      .filter(r => r.ok && r.stdout && r.stdout.trim())
      .map(r => {
        const lines = r.stdout.trim().split('\n');
        const snippet = r.skill === 'fs.read' ? lines.join('\n') : lines.slice(0, 3).join('; ');
        return `- ${r.skill || 'shell.run'} output:\n${snippet}`;
      });
    if (resultLines.length > 0) {
      const hasFsRead = skillResults.some(r => r.skill === 'fs.read' && r.ok);
      const fsNote = hasFsRead ? '\nIMPORTANT: The fs.read result above contains EXACT file paths. Use ONLY these real paths.' : '';
      priorResultsNote = `\n\nPREVIOUS STEP RESULTS (use to resolve references like "that file", "it", "the result"):${fsNote}\n${resultLines.join('\n')}`;
    }
  }

  // ── Conversation history context ──────────────────────────────────────────
  let conversationNote = '';
  if (conversationHistory && conversationHistory.length > 0) {
    const recentTurns = conversationHistory.slice(-5);
    const systemEvents = conversationHistory.filter(m => m.role === 'system' || m.sender === 'system').slice(-5);
    let systemNote = '';
    if (systemEvents.length > 0) {
      systemNote = `\n\n⚠️ SYSTEM EVENTS (treat as current facts):\n${systemEvents.map(m => `  • ${(m.content || m.text || '').trim()}`).join('\n')}`;
    }

    const _POISON = /^(got\s+it\b|i'?ll\s+(use|try|search|go\s+to|open|run|look)|i\s+understand\b|based\s+on\b|understood\b|sure[,!\s]|of\s+course[,!\s]|happy\s+to\b)/i;
    const _RECOVERY_CONTENT = /returned a navigation\/welcome page|requires login or redirected|automatic search fallbacks failed/i;

    // During recovery replanning, exclude all assistant turns — they may contain
    // hallucinated intermediate pipeline answers (e.g. "I have created the issue...")
    // that would corrupt the planner's understanding of what still needs to be done.
    // User turns are kept so the planner always has the original request.
    const historyTurnsForPlanning = recoveryContext
      ? recentTurns.filter(m => m.role === 'user' || m.role === 'system' || m.sender === 'system')
      : recentTurns;

    // Apply node-specific filters (poison/recovery) before formatting with timestamps
    const filteredTurns = historyTurnsForPlanning
      .filter(m => (m.role !== 'system' && m.sender !== 'system') && m.content?.trim())
      .filter(m => {
        if (m.role !== 'assistant') return true;
        const c = (m.content || '').trim();
        if (c.includes('Step outputs:')) return true;
        return !_POISON.test(c) && !_RECOVERY_CONTENT.test(c);
      });

    const _isFollowUp = !!(state._taskClassification?.isFollowUp);
    const turnLinesStr = formatHistoryTurns(filteredTurns, { isFollowUp: _isFollowUp, maxTurns: 5 });
    const turnLines = turnLinesStr ? turnLinesStr.split('\n').filter(Boolean) : [];
    if (turnLines.length > 0 || systemNote) {
      conversationNote = `${systemNote}\n\nRECENT CONVERSATION:\n${turnLines.join('\n')}`;
    }

    // Cross-session semantic matches (labeled so they aren't mistaken for
    // recent turns — they resolve old-session referents like "email me these
    // addresses" when the referent isn't in the recent window).
    const _semanticTurns = (state.semanticHistory || conversationHistory.filter(m => m.source === 'semantic' || m.source === 'semantic-result') || [])
      .filter(m => (m.role !== 'system' && m.sender !== 'system') && m.content?.trim())
      .slice(-4)
      .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${String(m.content || '').trim().slice(0, 400)}`);
    if (_semanticTurns.length > 0) {
      conversationNote += `\n\nRELEVANT EARLIER CONTEXT (older sessions — use only to resolve references in the current request):\n${_semanticTurns.join('\n')}`;
    }

    // Referent bodies — the full material a follow-up refers to
    // (highlighted/pasted content, prior answers). Truncated turns above
    // show fragments; these are enough for the planner to recognize the
    // content exists in-context. Synthesize receives the full bodies
    // automatically — a live-extraction step to re-fetch them is wasted
    // work and can drive the wrong tab.
    if (_isFollowUp && Array.isArray(state._referentBodies) && state._referentBodies.length) {
      const _rb = state._referentBodies.slice(0, 4)
        .map(b => `=== ${b.role === 'assistant' ? 'Prior answer' : 'Shared content'} (${b.source || 'history'}) ===\n${b.text.slice(0, 1200)}`)
        .join('\n\n');
      conversationNote += `\n\nREFERENCED CONTENT (material the request refers to — injected into the synthesize step automatically):\n${_rb}\nDo NOT emit live-page/browser extraction steps (dom.act, browser.act, turn.loop.agent) solely to re-fetch content already present above — reference it in the synthesize step's prompt instead.`;
    }

    priorSynthesizedContent = _selectPriorSynthesis(conversationHistory) || '';
  }

  // ── Messaging body extraction (shared) ──────────────────────────────────
  // Computed ONCE here so both the deterministic service_task fast-path and the
  // LLM planner inject the same content. Without this the deterministic branch
  // returns before the injection below and the email body falls back to a
  // generic placeholder (observed: "Here is the information you requested."
  // instead of the actual prior answer).
  const isMessagingTask = state._taskClassification?.taskType === 'messaging';
  // BODY content only applies to messaging/referential tasks — a fresh
  // create/search/navigate task must not inherit a prior run's synthesized
  // report as an "extracted param" (observed: a previous run's "# Summary of
  // Actions Completed" leaked into EXTRACTED PARAMS → BODY for a Google Doc
  // task and primed the planner to describe completed work).
  const _contentReferentTask = isMessagingTask
    || /\b(this|that|these|those|above|previous|prior|earlier|the\s+(?:info|data|results?|answer|output|content|list|addresses?|summary|report|findings|details|text|notes?))\b/i.test(userMessage);
  const _priorForParams = _contentReferentTask ? priorSynthesizedContent : '';
  const _hasExplicitBody = /\b(say|saying|with\s+message|body\s*:|message\s*:|tell\s+(?:them|him|her|me)\s+(?:that\s+)?")/i.test(userMessage)
    || /"[^"]{2,}"/.test(userMessage)
    || /'[^']{2,}'/.test(userMessage);
  let _messagingBody = '';
  if (isMessagingTask && priorSynthesizedContent && !_hasExplicitBody) {
    _messagingBody = _sanitizeSynthesisBody(priorSynthesizedContent);
    if (/^here is the raw data returned/i.test(_messagingBody.trim()) ||
        /^\[shell\.run\]:\s*[\[{]/m.test(_messagingBody)) {
      const _jsonMatch = _messagingBody.match(/```json\n([\s\S]*?)\n```/) ||
                         _messagingBody.match(/\[shell\.run\]:\n*([\s\S]+)/);
      if (_jsonMatch) {
        const _parsed = parseLlmJson(_jsonMatch[1], logger, 'Node:PlanSkillsV2:messagingBody');
        if (_parsed) {
          const _items = Array.isArray(_parsed) ? _parsed : (_parsed?.items || []);
          if (_items.length > 0) {
            _messagingBody = _items.map(item => `• ${item.summary || item.title || JSON.stringify(item)}`).join('\n');
          }
        }
      }
    }
  }

  // For non-follow-up command_automate tasks, previous conversation results
  // (assistant syntheses, system events, etc.) can falsely imply the task is
  // already complete. The current user request is already in the User request
  // field below, so drop the stale conversation context for fresh commands.
  const _isNonFollowUpAutomate = state.intent?.type === 'command_automate' && !state._taskClassification?.isFollowUp;
  if (_isNonFollowUpAutomate && conversationNote) {
    logger.info(`[Node:PlanSkillsV2] Non-follow-up command_automate — clearing stale conversationNote from planning prompt`);
    conversationNote = '';
  }

  // ── Constraint gate ───────────────────────────────────────────────────────
  const constraints = state.constraints || [];
  if (Array.isArray(constraints) && constraints.length > 0) {
    const active = constraints.filter(c => c.active !== false);
    if (active.length > 0) {
      const cLines = active.map(c => `- [${c.type || 'rule'}] ${c.description || c.rule || JSON.stringify(c)}`).join('\n');
      SKILL_SYSTEM_PROMPT += `\n\n## ACTIVE CONSTRAINTS (MUST FOLLOW):\n\n${cLines}`;
    }
  }

  // ── Follow-up plan correction fast-path (3 guards) ────────────────────────
  // When a follow-up message is detected as a correction to a recent pending plan,
  // activate _planCorrectionMode so the existing correction logic at line ~779
  // rewrites the plan in place instead of generating a fresh one.
  if (!recoveryContext && !state._planCorrectionMode && state._taskClassification?.isFollowUp) {
    try {
      const sessionId = state.context?.sessionId || null;
      const prevPlan = findMostRecentPlanInSession(sessionId, logger);
      if (prevPlan) {
        const _followUpTarget = state._taskClassification.followUpTarget || null;
        const _targetService = state._taskClassification.targetService || null;
        // Guard 2: domain + action-type match
        if (domainsMatch(_followUpTarget, _targetService, prevPlan)) {
          // Guard 3: correction signal vs chained action
          if (isCorrectionSignal(userMessage)) {
            logger.info(`[Node:PlanSkillsV2] Follow-up correction detected — activating plan correction mode for: ${prevPlan.planFile}`);
            const _skillPlanJson = Buffer.from(JSON.stringify(prevPlan.skillPlan)).toString('base64');
            state = {
              ...state,
              _planCorrectionMode: true,
              _planCorrectionText: userMessage,
              _planCorrectionSourcePrompt: prevPlan.originalPrompt,
              _basePlanFile: prevPlan.planFile,
              _skillPlanJson,
            };
          } else {
            logger.info(`[Node:PlanSkillsV2] Follow-up domain match but chained-action signal — treating as new request`);
          }
        } else {
          logger.info(`[Node:PlanSkillsV2] Follow-up domain mismatch — treating as new request`);
        }
      }
    } catch (_e) { logger.debug(`[Node:PlanSkillsV2] Follow-up correction check error: ${_e.message}`); }
  }

  // ── Semantic cache check ──────────────────────────────────────────────────
  // Use _taskClassification.isRecurring (LLM-based, from resolveReferencesV2) instead of
  // regex on userMessage — regex matched adjectives like "daily" in "my daily notes".
  const isRecurring = !!state._taskClassification?.isRecurring;
  if (!recoveryContext && !state._planCorrectionMode && !isRecurring) {
    try {
      const cached = await findSimilarCompletePlan(userMessage, PLANS_DIR, logger);
      if (cached && Array.isArray(cached.plan) && cached.plan.length > 0) {
        const _guardedPlan = _lintAtomicPlan(_rewriteBrowserStepsToAtomicAgents(_ensureSynthesizeStep(cached.plan, userMessage), logger, userMessage), logger, state._extSessions, userMessage, state);
        if (_guardedPlan.length > cached.plan.length) {
          logger.info(`[Node:PlanSkillsV2] Semantic cache hit: "${cached.planFile}" — appended synthesize step`);
        } else {
          logger.info(`[Node:PlanSkillsV2] Semantic cache hit: "${cached.planFile}"`);
        }
        if (progressCallback) progressCallback({ type: 'plan:found_existing', planFile: cached.planFile });
        return { ...state, skillPlan: _guardedPlan, skillCursor: 0, planError: null, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null, _skillPlanFile: cached.planFile };
      }
    } catch (_e) { logger.debug(`[Node:PlanSkillsV2] Cache check error: ${_e.message}`); }
  }

  // ── Deterministic fast-path plan — force-classified at decompose ──────────
  // localPlanTemplates compiled this plan with a validated template — skip ALL
  // planning: no grill, no preflight dependency, no 84k LLM prompt. The normal
  // approval gate is still honored (plan file + awaitingPlanApproval) so
  // planApprovalMode='always' users keep their review pass.
  if (!recoveryContext && Array.isArray(state._deterministicPlan) && state._deterministicPlan.length > 0) {
    // ── task.agent pilot (THINKDROP_TASK_AGENT=1) ────────────────────────
    // Local-class plan tasks (shell / cli.agent / edit.agent / none — NOT a
    // service or browser lane) collapse their authored steps into ONE
    // task.agent step: the loop calls skills directly and keeps results in
    // the LLM context — no {{PREV_OUTPUT}}/{{synthesisAnswer}} token seam.
    // Service/browser tasks keep the authored deterministic plan unchanged.
    let _taskAgentPlan = null;
    if (state._planTask === true && process.env.THINKDROP_TASK_AGENT === '1') {
      try {
        const _svcMap = require('../../../shared/service-map.cjs');
        const _pinned = state._deterministicServiceAgent || null;
        const _pinnedType = _pinned
          ? (_svcMap.describeAgent(String(_pinned).replace(/\.agent$/, '')) || {}).type
          : null;
        // Local-class pilot lane: no pinned agent, or a cli/local/mcp tool
        // (cli.agent/edit.agent describe to null). Service lanes — browser,
        // api, app — keep the authored deterministic plan.
        const _isLocalLane = !_pinnedType || ['cli', 'local', 'mcp'].includes(_pinnedType);
        if (_isLocalLane) {
          // The authored steps stay useful as an approach hint — the loop may
          // follow or deviate, but isn't starting blind.
          const _hint = state._deterministicPlan
            .map((s, i) => `  ${i + 1}. ${s.skill}${s.description ? ` — ${s.description}` : ''}`)
            .join('\n');
          const _taskText = String(state.resolvedMessage || state.message || '')
            + (_hint ? `\n\nSUGGESTED APPROACH (from the approved plan — follow unless a step fails):\n${_hint}` : '');
          _taskAgentPlan = [{
            skill: 'task.agent',
            args: {
              task: _taskText,
              ...(Array.isArray(state._priorResults) && state._priorResults.length
                ? { priorResults: state._priorResults } : {}),
              // Context refs — plan file (type:'plan') first so the loop can
              // re-read its Task-N section + sibling statuses on resume.
              ...(Array.isArray(state._refs) && state._refs.length
                ? { refs: state._refs } : {}),
              ...(state._planTaskNum ? { taskNum: state._planTaskNum } : {}),
              ...(state._planId ? { planId: state._planId } : {}),
            },
            description: 'Execute task via task.agent loop',
          }];
          logger.info(`[Node:PlanSkillsV2] task.agent pilot — plan task collapsed to single task.agent step (pinned=${_pinned || 'none'}, type=${_pinnedType || 'none'})`);
        } else {
          logger.info(`[Node:PlanSkillsV2] task.agent pilot skipped — service lane ${_pinned} (type=${_pinnedType})`);
        }
      } catch (_) { /* service-map unavailable — stay on authored plan */ }
    }
    // Preflight may have already resolved a deep-link for the pinned service
    // (e.g. gmail compose URL) — inject it into browser.agent run args.url so
    // browser.agent selects URL-first navigation instead of a blind start page.
    const detPlan = _taskAgentPlan || _sanitizeSkillPlan(_lintAtomicPlan(_rewriteBrowserStepsToAtomicAgents(_ensureSynthesizeStep(
      _stripRedundantVerifySteps(_markSatisfiedOpenSteps(_fillBrowserStepAgentIds(_injectPreflightDeepLinks(state._deterministicPlan.map((s, i) => ({ ...s, step: i + 1 })), state, logger), logger), state, logger), state, logger),
      userMessage), logger, userMessage), logger, state._extSessions, userMessage), state, { dispatchable: await _getDispatchable() });
    // Messaging follow-up body: the service_task template passes the raw
    // message as task ("send this info to X"), so the browser agent never sees
    // the actual content and invents a placeholder body. Attach the resolved
    // prior-turn content to the task so the agent types it verbatim.
    if (_messagingBody) {
      for (const _s of detPlan) {
        if (_s?.skill === 'browser.agent' && _s.args && typeof _s.args.task === 'string' &&
            !_s.args.task.includes('EMAIL BODY')) {
          _s.args = { ..._s.args, task: `${_s.args.task}\n\nEMAIL BODY — use this content verbatim as the message body (it is what the user means by "this info"/the prior result):\n---\n${_messagingBody}\n---` };
          logger.info(`[Node:PlanSkillsV2] Deterministic plan: injected prior content into ${_s.args.agentId || 'browser.agent'} task (${_messagingBody.length} chars)`);
        }
      }
    }
    logger.info(`[Node:PlanSkillsV2] Deterministic plan adopted (${state._deterministicTemplate || 'template'}, ${detPlan.length} step${detPlan.length !== 1 ? 's' : ''}) — skipping LLM planning`);
    let _detPlanFile = null;
    try {
      const _detPlanId = `plan_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const _detMd = serializeSkillPlanToMd(detPlan, userMessage, _detPlanId, state.context?.sessionId || 'unknown');
      _detPlanFile = path.join(PLANS_DIR, `${_detPlanId}.md`);
      fs.writeFileSync(_detPlanFile, _detMd, 'utf8');
    } catch (_) {}
    let _detApprovalMode = 'multi_step';
    try {
      const _dsp = path.join(os.homedir(), '.thinkdrop', 'settings.json');
      if (fs.existsSync(_dsp)) {
        const _dsd = JSON.parse(fs.readFileSync(_dsp, 'utf8'));
        if (_dsd.planApprovalMode && ['always', 'multi_step', 'auto'].includes(_dsd.planApprovalMode)) _detApprovalMode = _dsd.planApprovalMode;
      }
    } catch (_) {}
    // lowRisk deterministic plans (read-only templates: page reads, file
    // reads, system queries) skip the multi_step gate — an approval card for
    // "scan the open page then summarize it" is friction with no safety value.
    // planApprovalMode='always' still gates everything, as the user asked.
    const _detNeedsApproval = !state.userApproved && (
      _detApprovalMode === 'always' ||
      (_detApprovalMode === 'multi_step' && detPlan.length >= 2 && !state._deterministicLowRisk));
    if (_detNeedsApproval) {
      const _detContent = _detPlanFile ? fs.readFileSync(_detPlanFile, 'utf8') : '';
      if (progressCallback) progressCallback({
        type: 'plan:generated', planFile: _detPlanFile, planId: _detPlanFile?.split('/').pop()?.replace(/\.md$/, '') || null,
        content: _detContent, skillPlanJson: Buffer.from(JSON.stringify(detPlan)).toString('base64'),
        deterministic: true,
        // Preserved through plan:approve → _resumePriorSynthesizedContent so
        // executeCommand can still substitute {{BODY}} in agent-path steps.
        priorSynthesizedContent: priorSynthesizedContent || '',
      });
      return { ...state, awaitingPlanApproval: true, _skillPlanFile: _detPlanFile, skillPlan: null, skillCursor: 0, planError: null, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null, priorSynthesizedContent: priorSynthesizedContent || '' };
    }
    if (progressCallback) progressCallback({ type: 'plan_ready', steps: detPlan.map((s, i) => ({ index: i, ...s })), intent: 'command_automate', deterministic: true });
    return { ...state, skillPlan: detPlan, skillCursor: 0, planError: null, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null, _skillPlanFile: _detPlanFile, priorSynthesizedContent: priorSynthesizedContent || '' };
  }

  // ── Pre-LLM reminder-cancel intercept ────────────────────────────────────
  // "cancel my stretch reminder" → deterministic schedule_cancel step. Without
  // this the LLM planned tool.discover/app.agent flows against the Reminders
  // app — auth walls and ask-user loops — while the reminder lives in
  // SkillScheduler (registered by the schedule pseudo-skill).
  // Exclusion: calendar/service artifacts are NOT in-app reminders — "delete
  // that event I just set" must reach the event's service lane (nylas/google),
  // not a "No pending reminders" schedule_cancel no-op.
  const _namesServiceArtifact = /\b(events?|meetings?|appointments?|calendar)\b/i.test(userMessage)
    && !/\b(reminders?|alarms?|alerts?|timers?)\b/i.test(userMessage);
  if (!recoveryContext && !_namesServiceArtifact && /\b(cancel|delete|remove|clear|stop|turn\s+off|disable)\b/i.test(userMessage)
      && /\b(reminder|reminders|alarm|alarms|alert|alerts|scheduled\s+\w+|cron)\b/i.test(userMessage)) {
    const _cancelQuery = String(userMessage)
      // Strip injected context markers — "(Context from prior turn: …)" /
      // "(Resolved referent — …)" are pipeline metadata, not reminder text.
      .replace(/\s*\((?:Context from prior turn|Resolved referent)[^)]*\)/gi, ' ')
      .replace(/^.*?\b(?:cancel|delete|remove|clear|stop|turn\s+off|disable)\b/i, '')
      .replace(/\b(?:my|the|a|an|that|this|all|every|pending|please)\b/gi, ' ')
      .replace(/\b(?:reminder|reminders|alarm|alarms|alert|alerts|cron|scheduled|schedule|task|tasks|job|jobs)\b.*$/i, ' ')
      .replace(/\s+/g, ' ').trim();
    const _cancelAll = /\b(all|every)\s+(?:of\s+)?(?:my\s+|the\s+)?(?:pending\s+)?(?:reminder|reminders|alarm|alarms|alert|alerts)\b/i.test(userMessage)
      || /\b(?:reminder|alarm)s?\s+(?:I|i)\s+(?:have|set)\b/i.test(userMessage) && /\b(all|every)\b/i.test(userMessage);
    const cancelPlan = [{
      step: 1,
      skill: 'schedule_cancel',
      args: _cancelAll ? { query: _cancelQuery, all: true } : { query: _cancelQuery },
      description: _cancelAll ? 'Cancel all pending reminders'
        : (_cancelQuery ? `Cancel reminder matching "${_cancelQuery}"` : 'Cancel pending reminder'),
    }];
    const _guardedCancelPlan = _ensureSynthesizeStep(cancelPlan, userMessage);
    logger.info(`[Node:PlanSkillsV2] Reminder-cancel intercept: schedule_cancel query="${_cancelQuery}"`);
    if (progressCallback) progressCallback({ type: 'plan_ready', steps: _guardedCancelPlan.map((s, i) => ({ index: i, ...s })), intent: 'command_automate' });
    return { ...state, skillPlan: _guardedCancelPlan, skillCursor: 0, planError: null, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null };
  }

  // ── Pre-LLM recurring reminder intercept ─────────────────────────────────
  if (!recoveryContext) {
    try {
      const reminderResult = buildReminderSkill(userMessage, state, logger);
      if (reminderResult && Array.isArray(reminderResult.plan) && reminderResult.plan.length > 0) {
        const _guardedReminderPlan = _ensureSynthesizeStep(reminderResult.plan, userMessage);
        logger.info(`[Node:PlanSkillsV2] Reminder skill intercept: ${_guardedReminderPlan.length} steps`);
        if (progressCallback) progressCallback({ type: 'plan_ready', steps: _guardedReminderPlan.map((s, i) => ({ index: i, ...s })), intent: 'command_automate' });
        return { ...state, skillPlan: _guardedReminderPlan, skillCursor: 0, planError: null, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null };
      }
    } catch (_) {}
  }

  // ── Read preflight results from preflightAgents node ──────────────────────
  // preflightAgents node runs between gatherPlanContext → planSkills and populates
  // state.preflightResult with skill contracts, CLI checks, agent registry, trained recipes.
  // Fallback: if preflightResult is missing (e.g. recovery path skipped preflight), do inline fetch.
  let _preflightCliMap = {};
  let cliPreflightNote = '';
  let agentContextNote = '';
  let discoveredToolNote = '';
  let _registeredAgentServiceMap = {};
  let _trainedRecipeMap = {};

  if (state.preflightResult) {
    // ── Fast path: use preflightAgents results ──────────────────────────────
    const pf = state.preflightResult;
    cliPreflightNote = pf.cliPreflightNote || '';
    agentContextNote = pf.agentContextNote || '';
    discoveredToolNote = pf.discoveredToolNote || '';
    _preflightCliMap = pf.preflightCliMap || {};
    _registeredAgentServiceMap = pf.registeredAgentServiceMap || {};
    _trainedRecipeMap = pf.trainedRecipeMap || {};
    const mapSize = Object.keys(_trainedRecipeMap).length;
    logger.info(`[Node:PlanSkillsV2] Preflight result found: ${mapSize} recipe variants, ${Object.keys(_registeredAgentServiceMap).length} registered agents`);
    if (mapSize > 0) {
      state._trainedRecipeMap = _trainedRecipeMap;
    }
  } else if (mcpAdapter) {
    // ── Fallback: inline preflight fetches (recovery path or skipped preflight) ──
    logger.info('[Node:PlanSkillsV2] No preflightResult — running inline preflight fetches');
    await Promise.all([
      // ── CLI pre-flight ────────────────────────────────────────────────────
      (async () => {
        if (recoveryContext) return;
        try {
          const pfRes = await mcpAdapter.callService('command', 'command.automate', { skill: 'cli.agent', args: { action: 'preflight_check', task: userMessage } }, { timeoutMs: 5000 }).catch(() => null);
          const pf = pfRes?.data || pfRes;
          if (pf?.ok) {
            const lines = [];
            if (!pf.brew?.installed) lines.push('brew: NOT INSTALLED — install first');
            else lines.push('brew: installed ✓');
            if (!pf.curl?.installed) lines.push('curl: NOT INSTALLED');
            else lines.push('curl: installed ✓');
            if (Array.isArray(pf.detectedClis)) {
              for (const c of pf.detectedClis) {
                _preflightCliMap[c.service.toLowerCase()] = { hasCli: !!c.cli };
                if (!c.cli) {
                  const provider = c.isOAuth ? 'OAuth-based' : c.isApiKey ? 'API key required' : 'unknown';
                  lines.push(`${c.service}: ${provider} — no CLI route; use a REGISTERED agent only (onboarding new agents is a compile-time step — do not emit build steps)`);
                  continue;
                }
                if (!c.installed) {
                  const installCmd = c.installMethod === 'npm' ? `npm install -g ${c.installPkg}` : `brew install ${c.installPkg || c.cli}`;
                  lines.push(`${c.service}: ${c.cli} NOT INSTALLED — install: ${installCmd}`);
                } else {
                  const authNote = c.authUser ? ` — authenticated as ${c.authUser}` : (c.authStatus === 'authenticated' ? ' — authenticated' : '');
                  // c.agentId is only set for registered agents — fabricating
                  // "<svc>.agent" for a merely-detected CLI makes the planner
                  // emit agentIds that don't exist in the registry.
                  if (c.agentId) {
                    lines.push(`${c.service}: ${c.cli} installed${authNote} ✓ — use cli.agent { action: 'run', agentId: '${c.agentId}', task: '...' }`);
                  } else {
                    lines.push(`${c.service}: ${c.cli} installed${authNote} ✓ — no registered agent; use cli.agent { action: 'run', task: '...' } (generic loop drives ${c.cli}) or shell.run`);
                  }
                }
              }
            }
            if (lines.length > 0) cliPreflightNote = `\n\nCLI PRE-FLIGHT:\n${lines.join('\n')}`;
          }
        } catch (_) {}
      })(),

      // ── Agent registry ────────────────────────────────────────────────────
      (async () => {
        try {
          const agRes = await mcpAdapter.callService('command', 'agent.list', {}, { timeoutMs: 3000 }).catch(() => null);
          const agents = agRes?.data || agRes || [];
          if (Array.isArray(agents) && agents.length > 0) {
            const agentLines = [];
            const trainedRecipeLines = [];

            for (const a of agents) {
              const canonicalAgentId = (typeof a.id === 'string' && a.id)
                ? (a.id.endsWith('.agent') ? a.id : `${a.id}.agent`)
                : a.id;
              const baseLine = `- ${canonicalAgentId}: ${a.type} agent${a.status === 'not_installed' ? ' [CLI NOT INSTALLED — must install before use]' : ''}${a.start_url ? ` (starts at ${a.start_url})` : ''}${Array.isArray(a.capabilities) ? ` — capabilities: ${a.capabilities.slice(0, 5).join(', ')}` : ''}`;
              agentLines.push(baseLine);
              const svc = (canonicalAgentId || '').replace('.agent', '').toLowerCase();
              if (svc) _registeredAgentServiceMap[svc] = canonicalAgentId;

              if (a.type === 'browser' || a.type === 'cli') {
                try {
                  const tsRes = await mcpAdapter.callService('command', 'command.automate', {
                    skill: 'trainer.agent',
                    args: { action: 'list_skills', agentId: svc }
                  }, { timeoutMs: 3000 }).catch(() => null);
                  const skills = tsRes?.data?.skills || tsRes?.skills || [];
                  if (skills.length > 0) {
                    const skillNames = skills.map(s => s.name).join(', ');
                    const agentTypeSkill = a.type === 'cli'
                      ? `cli.agent { action: "run", agentId: "${canonicalAgentId}" }`
                      : `url.first.agent { agentId: "${canonicalAgentId}", task: "..." } → dom.act { agentId: "${canonicalAgentId}", task: "..." }`;
                    trainedRecipeLines.push(`- ${canonicalAgentId}: [${skillNames}] → use ${agentTypeSkill}`);

                    for (const s of skills) {
                      const baseName = s.name.toLowerCase();
                      const variants = [
                        baseName,
                        baseName.replace(/_/g, '.'),
                        baseName.replace(/\./g, ' '),
                        baseName.replace(/_/g, ' '),
                        baseName.replace(/\./g, '_'),
                        baseName.replace(/^[^.]+\./, ''),
                      ];
                      for (const v of variants) {
                        if (!_trainedRecipeMap[v]) {
                          _trainedRecipeMap[v] = { agentId: canonicalAgentId, skillName: s.name, agentType: a.type === 'cli' ? 'cli.agent' : 'browser.agent' };
                        }
                      }
                    }
                  }
                } catch (err) {
                  logger.warn(`[Node:PlanSkillsV2] trainer.agent call failed for ${svc}: ${err.message}`);
                }
              }
            }

            agentContextNote = `\n\nREGISTERED AGENTS (use the matching executor — type 'cli' → cli.agent { action: "run", agentId: "<id>", task: "..." }; type 'browser' → atomic browser skills with agentId "<id>": url.first.agent opens the destination, then dom.act / turn.loop.agent steps do the on-page work. Agents with status 'not_installed' need their CLI installed first):\n${agentLines.join('\n')}`;

            if (trainedRecipeLines.length > 0) {
              agentContextNote += `\n\nTRAINED RECIPES (when user mentions these, use browser.agent/cli.agent):\n${trainedRecipeLines.join('\n')}`;
            }
          }
        } catch (_) {}
      })(),

    ]);

    // ── Disk-scan fallback ────────────────────────────────────────────────────
    try {
      const skillsRoot = path.join(os.homedir(), '.thinkdrop', 'skills');
      if (fs.existsSync(skillsRoot)) {
        let diskCount = 0;
        const agentDirs = fs.readdirSync(skillsRoot).filter(d => {
          try { return fs.statSync(path.join(skillsRoot, d)).isDirectory(); } catch (_) { return false; }
        });
        for (const agentDir of agentDirs) {
          const recipeDir = path.join(skillsRoot, agentDir);
          let recipeFiles;
          try { recipeFiles = fs.readdirSync(recipeDir).filter(f => f.endsWith('.skill.json') || f.endsWith('.recipe.json')); }
          catch (_) { continue; }
          for (const recipeFile of recipeFiles) {
            try {
              const recipe = JSON.parse(fs.readFileSync(path.join(recipeDir, recipeFile), 'utf8'));
              if (!recipe.name) continue;
              const inferredRawAgentId = recipe.agentId || `${agentDir}.agent`;
              const inferredAgentId = inferredRawAgentId.endsWith('.agent') ? inferredRawAgentId : `${inferredRawAgentId}.agent`;
              const agentType = 'browser.agent';
              const baseName = recipe.name.toLowerCase();
              const variants = [
                baseName,
                baseName.replace(/_/g, '.'),
                baseName.replace(/\./g, ' '),
                baseName.replace(/_/g, ' '),
                baseName.replace(/\./g, '_'),
                baseName.replace(/^[^.]+\./, ''),
              ];
              for (const v of variants) {
                if (!_trainedRecipeMap[v]) {
                  _trainedRecipeMap[v] = { agentId: inferredAgentId, skillName: recipe.name, agentType };
                  diskCount++;
                }
              }
            } catch (_) { /* skip unreadable recipe */ }
          }
        }
        if (diskCount > 0) {
          logger.info(`[Node:PlanSkillsV2] Disk-scan added ${diskCount} recipe variant(s) (DB had ${Object.keys(_trainedRecipeMap).length - diskCount})`);
        }
      }
    } catch (diskErr) {
      logger.warn(`[Node:PlanSkillsV2] Disk-scan fallback error: ${diskErr.message}`);
    }

    const mapSize = Object.keys(_trainedRecipeMap).length;
    logger.info(`[Node:PlanSkillsV2] Trained recipe map built: ${mapSize} variants`);
    if (mapSize > 0) {
      state._trainedRecipeMap = _trainedRecipeMap;
      logger.info(`[Node:PlanSkillsV2] Trained recipes loaded: ${Object.keys(_trainedRecipeMap).slice(0, 5).join(', ')}...`);
    } else {
      logger.warn(`[Node:PlanSkillsV2] No trained recipes loaded — trainer.agent calls may have failed or returned empty (check for database lock conflicts)`);
    }
  }

  // ── Date range resolution (deterministic) ─────────────────────────────────
  let dateRangeNote = '';
  const dateRange = resolveDateRange(userMessage);
  if (dateRange) {
    dateRangeNote = `\n\nDATE RANGE RESOLVED (use THESE values in shell.run commands — do NOT compute dates yourself):\n- timeMin: ${dateRange.timeMin}\n- timeMax: ${dateRange.timeMax}\n- UNIX_MIN: ${dateRange.UNIX_MIN}\n- UNIX_MAX: ${dateRange.UNIX_MAX}\n- DATE_MIN: ${dateRange.DATE_MIN}\n- DATE_MAX: ${dateRange.DATE_MAX}`;
  }

  // ── Trained recipe fuzzy match fast-path ──────────────────────────────────
  // If user message directly matches a trained recipe name, short-circuit to agent
  const _recipeMap = state._trainedRecipeMap || {};
  const recipeMapSize = Object.keys(_recipeMap).length;
  logger.info(`[Node:PlanSkillsV2] Fast-path check: ${recipeMapSize} recipes, recovery=${!!recoveryContext}, msg="${userMessage.slice(0, 60)}"`);
  
  if (!recoveryContext && recipeMapSize > 0 && !state._taskClassification?.isScreenFollowUp) {
    const messageLower = userMessage.toLowerCase();
    let matchedRecipe = null;
    let matchedVariant = null;
    
    // Strategy 1: Exact phrase match (longer matches prioritized)
    const sortedVariants = Object.keys(_recipeMap).sort((a, b) => b.length - a.length);
    for (const variant of sortedVariants) {
      if (messageLower.includes(variant)) {
        matchedRecipe = _recipeMap[variant];
        matchedVariant = variant;
        break;
      }
    }
    
    // Strategy 2: Scoring-based fuzzy matching with multi-signal confidence
    if (!matchedRecipe) {
      const stopWords = new Set(['use', 'the', 'with', 'for', 'to', 'a', 'an', 'and', 'or', 'in', 'on', 'at', 'from', 'by', 'my', 'me', 'i', 'you', 'it', 'this', 'that', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could', 'should', 'may', 'might', 'must', 'shall', 'can', 'need', 'dare', 'ought', 'used', 'however', 'whatever', 'whenever', 'wherever', 'whether', 'although', 'though', 'because', 'since', 'unless', 'until', 'while', 'before', 'after', 'once', 'when', 'where', 'why', 'what', 'who', 'which', 'whom', 'whose', 'how', 'via', 'using', 'through', 'about', 'into', 'onto', 'upon', 'over', 'under', 'again', 'further', 'then', 'once', 'here', 'there', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'so', 'than', 'too', 'very', 'just', 'now']);
      
      // Clean message: remove stopwords, short words, extract meaningful tokens
      const msgTokens = messageLower
        .replace(/[^a-z0-9._\s]/g, ' ')  // remove punctuation except ._ 
        .split(/\s+/)
        .filter(w => w.length >= 4 && !stopWords.has(w));
      
      let bestMatch = null;
      let bestScore = 0;
      const SCORE_THRESHOLD = 0.3; // minimum match quality
      
      for (const [variant, info] of Object.entries(_recipeMap)) {
        const skillName = info.skillName.toLowerCase();
        const skillTokens = skillName.split(/[._]/).filter(w => w.length >= 3);
        
        let score = 0;
        const matchedTokens = [];
        
        // 1. Exact token matches (highest weight: 1.0)
        for (const token of msgTokens) {
          if (skillTokens.includes(token)) {
            score += 1.0;
            matchedTokens.push(token);
          }
        }
        
        // 2. Substring matches (weight: 0.7 for msg ⊂ skill, 0.5 for skill ⊂ msg)
        for (const msgToken of msgTokens) {
          for (const skillToken of skillTokens) {
            if (msgToken === skillToken) continue; // already counted above
            // msgToken is substring of skillToken (e.g., "editor" in "theeditor")
            if (skillToken.includes(msgToken) && msgToken.length >= 5) {
              score += 0.7 * (msgToken.length / skillToken.length);
              matchedTokens.push(`${msgToken}⊂${skillToken}`);
            }
            // skillToken is substring of msgToken (e.g., "schools" in "w3schoolsplatform")
            else if (msgToken.includes(skillToken) && skillToken.length >= 4) {
              score += 0.5 * (skillToken.length / msgToken.length);
              matchedTokens.push(`${skillToken}⊂${msgToken}`);
            }
          }
        }
        
        // 3. Prefix/suffix matches (weight: 0.4) - for compound words
        for (const msgToken of msgTokens) {
          for (const skillToken of skillTokens) {
            if (msgToken === skillToken) continue;
            // Common prefix (e.g., "gmail" matches "gmailcompose" or "compose" matches "gmailcompose")
            let commonPrefix = 0;
            for (let i = 0; i < Math.min(msgToken.length, skillToken.length); i++) {
              if (msgToken[i] === skillToken[i]) commonPrefix++;
              else break;
            }
            if (commonPrefix >= 4) {
              score += 0.4 * (commonPrefix / Math.max(msgToken.length, skillToken.length));
              matchedTokens.push(`prefix:${commonPrefix}`);
            }
          }
        }
        
        // Normalize by token count to avoid bias toward longer skill names
        const normalizedScore = score / Math.max(skillTokens.length, msgTokens.length * 0.5);
        
        // Boost if domain word appears in message (strong signal)
        const domainBoost = skillTokens.some(st => 
          msgTokens.some(mt => mt === st || mt.includes(st) || st.includes(mt))
        ) ? 0.2 : 0;
        
        const finalScore = normalizedScore + domainBoost;
        
        if (finalScore > bestScore && finalScore >= SCORE_THRESHOLD) {
          bestScore = finalScore;
          bestMatch = { info, matchedTokens: [...new Set(matchedTokens)], score: finalScore };
        }
      }
      
      if (bestMatch) {
        matchedRecipe = bestMatch.info;
        matchedVariant = `${bestMatch.matchedTokens.join(',')}=${bestMatch.score.toFixed(2)}`;
      }
    }
    
    if (matchedRecipe) {
      logger.info(`[Node:PlanSkillsV2] Trained recipe fast-path: "${matchedVariant}" → ${matchedRecipe.agentId} (${matchedRecipe.skillName})`);
      const normalizedMatchedAgentId =
        (typeof matchedRecipe.agentId === 'string' && matchedRecipe.agentId)
          ? (matchedRecipe.agentId.endsWith('.agent') ? matchedRecipe.agentId : `${matchedRecipe.agentId}.agent`)
          : matchedRecipe.agentId;
      const fastPlan = [{
        skill: matchedRecipe.agentType,
        args: { action: 'run', agentId: normalizedMatchedAgentId, task: userMessage },
        description: `Execute trained recipe: ${matchedRecipe.skillName}`
      }];
      const _guardedFastPlan = _ensureSynthesizeStep(fastPlan, userMessage);
      if (progressCallback) progressCallback({ type: 'plan_ready', steps: _guardedFastPlan.map((s, i) => ({ index: i, ...s })), intent: 'command_automate' });
      return { ...state, skillPlan: _guardedFastPlan, skillCursor: 0, planError: null, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null, _trainedRecipeMap };
    } else {
      logger.info(`[Node:PlanSkillsV2] No trained recipe match found, falling through to LLM planning`);
    }
  } else if (recipeMapSize === 0) {
    logger.info(`[Node:PlanSkillsV2] No trained recipes available in map`);
  }

  // ── Training gate: multi-step browser content-creation requires a trained recipe ──
  // If the task is a browser mutation (content creation/editing) that requires DOM
  // interaction AND is multi-step AND no trained recipe matched, surface an ask_user
  // card offering guided training instead of attempting brittle automation.
  // Signals: _taskClassification.requiresDOM (LLM-classified, already computed by
  // resolveReferencesV2 via classifyTask) — NOT regex, which is fragile (false
  // positives on "new"/"book"/"post" in read contexts, false negatives on gerunds
  // like "creating"/"adding").
  // if (!recoveryContext && !state._planCorrectionMode && !state._skipTrainingGate) {
  //   const _tc = state._taskClassification;
  //   const _isBrowserMutation = _tc?.taskType === 'browser'
  //     && _tc?.requiresDOM === true;
  //   // Multi-step signal: decomposePrompt subPrompts > 1, or 2+ distinct mutation
  //   // action clauses joined by "and" (e.g. "create a playlist and add X, Y, Z").
  //   const _subPrompts = Array.isArray(state.subPrompts) ? state.subPrompts : null;
  //   const _hasMultiSubPrompts = _subPrompts && _subPrompts.length > 1;
  //   const _hasAndConjunction = /\b(?:and|then|also)\b/i.test(userMessage)
  //     && /\b(?:create|make|build|add|post|share|send|write|edit|update|delete|remove|upload|publish|submit|compose|draft)\b/i.test(userMessage);
  //   const _isMultiStep = !!(_hasMultiSubPrompts || _hasAndConjunction);

  //   if (_isBrowserMutation && _isMultiStep) {
  //     // For follow-up / ambiguous prompts _tc.targetService may be null even though
  //     // resolveAgent already selected the right agent. Use the resolved agent as a
  //     // fallback so the training gate has a real agentId to hand off to.
  //     const _resolvedAgentId = state.resolveAgentResult?.agents?.[0]?.agentId || null;
  //     const _targetService = _tc?.targetService
  //       || (_resolvedAgentId ? _resolvedAgentId.replace(/\.agent$/i, '') : null);
  //     const _agentId = _resolvedAgentId || (_targetService ? `${_targetService}.agent` : null);
  //     logger.info(`[Node:PlanSkillsV2] Training gate: browser mutation + multi-step + no trained recipe — surfacing guided training offer (service=${_targetService || 'unknown'}, agentId=${_agentId || 'none'})`);
  //     const _gatePlan = [{
  //       skill: 'ask_user',
  //       description: `Training required for: ${userMessage.slice(0, 80)}`,
  //       args: {
  //         question: `This task (${userMessage.slice(0, 120)}) requires multiple steps on ${_targetService || 'this service'} that I haven't been trained on yet. I can't guarantee it'll work without training. Would you like to train me?`,
  //         options: [
  //           { label: 'Start guided training', value: 'guided_train' },
  //           { label: 'Proceed anyway', value: 'proceed_anyway' },
  //           { label: 'Cancel', value: 'cancel' },
  //         ],
  //         trainingHandoff: true,
  //         agentId: _agentId,
  //         originalTask: userMessage,
  //         trainingTask: resolvedMessage || message || userMessage,
  //       },
  //     }];
  //     if (progressCallback) {
  //       progressCallback({
  //         type: 'plan_ready',
  //         steps: _gatePlan.map((s, i) => ({ index: i, ...s })),
  //         intent: state.intent?.type || 'command_automate',
  //       });
  //     }
  //     return { ...state, skillPlan: _gatePlan, skillCursor: 0, planError: null, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null };
  //   }
  // }

  // ── Deterministic file-op fast-path (bypass LLM planner for known patterns) ──
  // The planner LLM sometimes emits empty args despite explicit examples in the
  // prompt. For high-frequency, deterministic patterns like "print this file",
  // bypass the LLM entirely and emit the correct step directly. Same pattern as
  // SYSTEM_QUERY_REGISTRY in shell.run.cjs (force-classification for known queries).
  if (!recoveryContext && !state._planFile) {
    const _fileHint = state?._priorScreenContext?.filePath || null;
    if (_fileHint) {
      try {
        if (fs.existsSync(_fileHint)) {
          // "print this/that/the file/document/doc" → lp <File>
          if (/\bprint\s+(?:this|that|the)?\s*(?:current\s+)?(?:file|document|doc)\b/i.test(userMessage)) {
            const _fastPlan = [
              { skill: 'shell.run', args: { cmd: 'lp', argv: [_fileHint] }, description: `Print ${_fileHint}` },
              { skill: 'synthesize', args: { prompt: 'Confirm the file was sent to the printer.' }, description: 'Confirm print' },
            ];
            logger.info(`[Node:PlanSkillsV2] File-op fast-path: "${userMessage.slice(0, 60)}" → lp ${_fileHint}`);
            if (progressCallback) progressCallback({ type: 'plan_ready', steps: _fastPlan.map((s, i) => ({ index: i, ...s })), intent: 'command_automate' });
            return { ...state, skillPlan: _fastPlan, skillCursor: 0, planError: null, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null };
          }
        }
      } catch (_) { /* non-fatal — fall through to LLM planner */ }
    }
  }

  // ── Build the LLM planning query ──────────────────────────────────────────
  const runtimeNote = buildRuntimeParams(runtimeParamMessage || userMessage, profileContext, _priorForParams)
    ? (() => {
        const rp = buildRuntimeParams(runtimeParamMessage || userMessage, profileContext, _priorForParams);
        const hints = Object.entries(rp).filter(([, v]) => v).map(([k, v]) => `- ${k}: ${k === 'BODY' ? v.slice(0, 60) + '…' : v}`).join('\n');
        return hints ? `\n\nEXTRACTED PARAMS (use these in commands):\n${hints}` : '';
      })()
    : '';

  // ── Messaging body injection (follow-up: "email/text this info to me") ─────
  // When the user says "email this to me", "text this info", etc. and prior
  // synthesized content exists, inject it explicitly so the LLM doesn't plan
  // a user.agent/browser step to re-fetch content that's already available.
  // Use _taskClassification.taskType === 'messaging' (LLM-based) instead of regex —
  // regex matched nouns like "text" in "visible text on my screen" causing plan poisoning.
  // isMessagingTask/_hasExplicitBody/_messagingBody are computed earlier (above
  // the deterministic fast-path) so both plan paths share the same content.
  let messagingBodyNote = '';
  if (_messagingBody) {
    messagingBodyNote = `\n\n⚠️ MESSAGE BODY — CRITICAL:\nThe user said "${userMessage}". The content they want sent is from the PREVIOUS task. Use this EXACT content as the message body (do not summarize or replace with a placeholder):\n---\n${_messagingBody}\n---\nDo NOT add a user.agent step to re-fetch this content — it is already provided above. Only add steps to resolve the recipient address (if unknown) and to send the email.`;
    logger.info(`[Node:PlanSkillsV2] Injected prior synthesized content as messaging body (${_messagingBody.length} chars)`);
  } else if (isMessagingTask && priorSynthesizedContent && !_hasExplicitBody) {
    logger.info('[Node:PlanSkillsV2] Prior synthesis sanitized to empty — skipping messaging body injection');
  }

  // ── SMS gateway injection ─────────────────────────────────────────────────
  let smsGatewayNote = '';
  if (state.smsGatewayTarget) {
    const gwt = state.smsGatewayTarget;
    const isMms = gwt.mode === 'mms' && gwt.mmsEmail;
    const activeEmail = isMms ? gwt.mmsEmail : gwt.email;
    if (activeEmail) {
      const maxChars = isMms ? 1600 : 160;
      smsGatewayNote = `\n\n⚠️ SMS GATEWAY ROUTE: To send an SMS/text message, send an email to "${activeEmail}" via gmail.agent (action: "run", agentId: "gmail.agent"). NEVER use Twilio, ClickSend, or any paid SMS API. Keep message body under ${maxChars} chars. The carrier gateway converts email→SMS automatically.`;
    }
  }

  // ── Parallel runGroup instruction ─────────────────────────────────────────
  // When steps are clearly independent (e.g. scraping two sites, resolving user
  // info while browsing), instruct the LLM to mark them with the same runGroup
  // value so executeCommand.js can fan them out with Promise.allSettled.
  const parallelNote = `\n\n## PARALLEL EXECUTION (runGroup)
When 2+ steps are independent (no {{variable}} dependency between them), add the same "runGroup": "<id>" (e.g. "g1") to each so they execute in parallel via Promise.allSettled. Any plan with 3+ steps MUST be analyzed for parallel opportunities (multiple distinct requests, independent searches/lookups, data from different sources).
RULES: only group steps with NO {{variable}} references to each other; grouped steps MUST be consecutive; do NOT group synthesize/schedule/shell.run (sequential). When in doubt, parallelize independent steps.
EXAMPLE: [ { "skill": "web.agent", "args": { "action": "search", "query": "A reviews" }, "runGroup": "g1" }, { "skill": "web.agent", "args": { "action": "search", "query": "B reviews" }, "runGroup": "g1" }, { "skill": "synthesize", "args": { "prompt": "Compare A and B" } } ]`;

  // ── Route choice constraint from preflightAgents ───────────────────────────
  let routeChoiceNote = '';
  const preflightRouteChoice = state.preflightRouteChoice || state.preflightResult?.routeChoice || {};
  if (Object.keys(preflightRouteChoice).length > 0) {
    const choiceLines = [];
    for (const [svc, route] of Object.entries(preflightRouteChoice)) {
      if (route === 'cli_api') {
        choiceLines.push(`- ${svc}: User selected CLI/API route. Use cli.agent or shell.run with API calls. Do NOT use browser.agent for ${svc}.`);
      } else if (route === 'browser') {
        choiceLines.push(`- ${svc}: User selected Browser Agent route. Use the atomic browser skills with agentId "${svc}.agent" (url.first.agent → dom.act / turn.loop.agent). Do NOT use api_suggest or cli.agent for ${svc}.`);
      } else if (route === 'app') {
        choiceLines.push(`- ${svc}: User selected Desktop App route. Use app.agent { action: "run_agent", appName: "${svc}", task: "..." }. Do NOT use browser.agent or api_suggest for ${svc}.`);
      }
    }
    routeChoiceNote = `\n\n⚠️ ROUTE CHOICE — USER SELECTED EXECUTION ROUTE (MANDATORY):\nThe user explicitly chose the following execution routes during preflight. You MUST use the selected route and MUST NOT use alternative routes or api_suggest for these services:\n${choiceLines.join('\n')}\n\nDo NOT generate api_suggest steps for services listed above — the user already chose their preferred route.`;
    logger.info(`[Node:PlanSkillsV2] Route choice constraint injected: ${JSON.stringify(preflightRouteChoice)}`);
  }

  // ── Single-route mandate from preflightAgents ─────────────────────────────
  let singleRouteNote = '';
  const singleRouteMandate = state?.preflightResult?.singleRouteMandate || {};
  if (Object.keys(singleRouteMandate).length > 0) {
    const mandateLines = [];
    for (const [svc, m] of Object.entries(singleRouteMandate)) {
      if (m.route === 'cli_api') {
        mandateLines.push(`- ${svc}: The only available and authenticated route is CLI/API via ${m.agentId}. You MUST use cli.agent { action: 'run', agentId: '${m.agentId}', task: '...' }. FORBIDDEN: api_suggest, browser.agent, browser.act, app.agent, or any other route for ${svc}.`);
      } else if (m.route === 'browser') {
        mandateLines.push(`- ${svc}: The only available and authenticated route is ${m.agentId} (browser). You MUST use the atomic browser skills with agentId '${m.agentId}': url.first.agent to open the destination, then dom.act / turn.loop.agent steps for the on-page work. FORBIDDEN: api_suggest, browser.act, browser.agent, cli.agent, app.agent, or raw API calls for ${svc}.`);
      } else if (m.route === 'app') {
        mandateLines.push(`- ${svc}: The only available and authenticated route is desktop app via ${m.agentId}. You MUST use app.agent { action: 'run_agent', appName: '${svc}', task: '...' }. FORBIDDEN: api_suggest, browser.agent, browser.act, cli.agent, or any other route for ${svc}.`);
      }
    }
    singleRouteNote = `\n\n⚠️ SINGLE-ROUTE MANDATE — MANDATORY ROUTE FOR THESE SERVICES:\n${mandateLines.join('\n')}\n\nThese services have only one authenticated route available. You MUST use that route and MUST NOT generate api_suggest or alternative routes for them.\n\nIMPORTANT: The single-route mandate specifies WHICH agent to use, NOT how many steps. If the task involves multiple distinct actions or destinations (e.g., create X, then add Y, then add Z), emit one url.first.agent step per destination followed by the dom.act / turn.loop.agent steps that destination's work needs — all using the same agentId. url.first.agent is NAVIGATION-ONLY: it never types, clicks, fills, or saves, so a url.first.agent step alone NEVER completes an action goal. Do NOT combine multiple distinct actions into one monolithic task string.\n`;
    logger.info(`[Node:PlanSkillsV2] Single-route mandate injected: ${JSON.stringify(singleRouteMandate)}`);
  }

  // ── Resolved file path from preflightAgents ───────────────────────────────
  // If preflight resolved an ambiguous file name to an absolute path, inject it
  // into the planning prompt so the LLM uses the exact path in shell.run/app.agent steps.
  let resolvedFileNote = '';
  const _fileRes = state._fileResolution;
  if (_fileRes && (_fileRes.status === 'exact' || _fileRes.status === 'fuzzy') && _fileRes.path) {
    resolvedFileNote = `\n\n📁 RESOLVED FILE PATH (already confirmed by preflight): ${_fileRes.path}\nUse this exact absolute path in any shell.run or app.agent steps. Do NOT use the original ambiguous name "${_fileRes.originalName || ''}".\n`;
    logger.info(`[Node:PlanSkillsV2] Resolved file path injected: ${_fileRes.path}`);
  }

  // ── System info fresh-data note ──────────────────────────────────────────
  // System info (disk, memory, CPU, battery) is time-sensitive. On follow-up
  // queries the planner may generate a synthesize-only plan relying on stale
  // conversation history. Force it to always include a shell.run step.
  const _SYSTEM_INFO_KEYWORDS = /\b(disk\s+(storage|space|capacity|usage|info)|memory|ram|cpu|processor|battery|power\s+level|os\s+version|macos\s+version|running\s+processes|display\s+info|screen\s+resolution|usb\s+devices|audio\s+info|sound\s+(card|device))\b/i;
  // Strip attachment tags + resolved-path notes before the keyword test — a
  // filename like "kids-weekly-memory-verse.rtf" must not count as a
  // system-info query ("memory" matched and forced a shell.run→synthesize
  // plan on a file-edit request).
  const _deTaggedMsg = String(userMessage || '')
    .replace(/\[(?:File|Folder|Highlighted|Context|Thought):[^\]]*\]/gi, '')
    .replace(/\[\s*Resolved file path:[^\]]*\]/gi, '');
  const _isSystemInfoQuery = _SYSTEM_INFO_KEYWORDS.test(_deTaggedMsg);
  const _systemInfoFreshDataNote = _isSystemInfoQuery
    ? `\n\n⚠️ SYSTEM INFO QUERY — FRESH DATA REQUIRED:\nThis is a system/hardware information query (disk, memory, CPU, battery, etc.).\nSystem info is time-sensitive — ALWAYS include a shell.run step to get CURRENT data, even on follow-up queries.\nDo NOT generate a synthesize-only plan that relies on prior conversation context — the data may be stale.\nRequired plan structure: [shell.run (get system info) → synthesize (summarize for user)]`
    : '';
  if (_isSystemInfoQuery) {
    logger.info(`[Node:PlanSkillsV2] System info query detected — injecting fresh-data note to force shell.run step`);
  }

  // ── Public web hard constraint — injected LAST before the user request so ──
  // recency bias works in our favor. The webfetch appendix is loaded but gets
  // drowned out by 46 browser.agent mentions elsewhere in the prompt. This
  // short, explicit, final constraint overrides all prior browser.agent examples.
  let _publicWebConstraint = '';
  const _webMode = state._taskClassification?.webAccessMode;
  if (_webMode === 'public_read' || _webMode === 'download') {
    _publicWebConstraint = `\n\n⚠️ HARD CONSTRAINT — PUBLIC WEB TASK (webAccessMode=${_webMode}):\nThis task has been classified as a PUBLIC web task. You MUST NOT use \`browser.agent\`.\n- For named-site listing/search ("search <site> for X", "show pics of X on <site>", "find X for sale on <site>"): Use \`web.agent { action: "site_search", domain: "<domain>", query: "<user's search terms>" }\` → \`web.crawl { url: "{{bestUrl}}", extractItems: true }\` → \`synthesize\`. site_search resolves directly to the site's search-results URL (e.g. amazon.com/s?k=…) so the crawl lands on the SERP, not a single product page.\n- For public_read: Use \`web.agent { action: "search_and_navigate", query: "<query> site:<domain>", preferDomain: "<domain>" }\` → \`synthesize\`. If full page text is needed, add \`web.crawl { url: "{{bestUrl}}" }\` before synthesize. When the task asks for content that lives on a subpage of a named site (events, calendar, menu, staff, hours, pricing), use \`web.crawl { url: "{{bestUrl}}", follow: "<what the user wants>" }\` — it extracts the page's links, picks the best matching subpage, and crawls it in one hop.\n- For download: Use \`web.agent { action: "find_download", query: "<query>", fileExt: "<ext>" }\` → \`shell.run curl -sL -o <dest> {{bestUrl}}\` → \`shell.run file <dest>\` → \`synthesize\`.\nNaming a website (e.g. amazon, youtube, wikipedia) does NOT require browser.agent — only login/forms/cart/account actions do.\n`;
    logger.info(`[Node:PlanSkillsV2] Injecting public-web hard constraint (webAccessMode=${_webMode})`);
  }

  // ── File-edit hard constraint — a prompt that attaches a file and asks to
  // modify it MUST produce an edit.agent step. A read+synthesize plan only
  // describes the change and leaves the file untouched. Injected last before
  // the user request (recency bias) so it overrides weaker upstream guidance.
  let _fileEditConstraint = '';
  const _attachedEditFile = (_fileRes && (_fileRes.status === 'exact' || _fileRes.status === 'fuzzy') && _fileRes.path)
    ? _fileRes.path
    : (getAttachedFilePaths(userMessage)[0]?.resolved || null);
  if (_attachedEditFile && FILE_EDIT_INTENT_RE.test(_deTaggedMsg)) {
    _fileEditConstraint = `\n\n⚠️ HARD CONSTRAINT — FILE EDIT TASK:\nThe user attached "${_attachedEditFile}" and asked to modify it. The plan MUST include an edit.agent step:\n{ "skill": "edit.agent", "args": { "goal": "<what to change, including the user's wording>", "filePath": "${_attachedEditFile}", "mode": "draft" } }\nGather steps (doc.read / fs.read / shell.run listings of related folders) MAY precede it — carry their output into the edit via {{PREV_OUTPUT}} in the goal. doc.read + synthesize alone does NOT satisfy an edit request — it only describes the change and leaves the file untouched. The draft + diff is the deliverable.`;
    logger.info(`[Node:PlanSkillsV2] File-edit constraint injected (file=${_attachedEditFile})`);
  }

  // ── Filesystem grounding — the runtime planner invents paths without it ────
  // Mirrors comms-graph's stepgen block: verified paths + repo topology + a
  // hard rule against invented roots. The journal IS the compile→runtime
  // handoff — paths verified at plan-compile surface here as KNOWN PATHS.
  let _pathGroundingNote = '';
  try {
    const _pc = require('../../../shared/path-context.cjs');
    const _gAttach = new Set();
    if (_fileRes && _fileRes.path && fs.existsSync(_fileRes.path)) _gAttach.add(_fileRes.path);
    for (const a of (getAttachedFilePaths(userMessage) || [])) {
      const p = a && a.resolved;
      if (p && fs.existsSync(p)) _gAttach.add(p);
    }
    const _gKnown = [...new Set([..._gAttach, ...(_pc.journalRelevantPaths(userMessage) || [])])].slice(0, 15);
    const _gBits = [
      `Runtime environment: HOME=${homeDir}, cwd=${process.cwd()}.`,
      _gKnown.length ? `KNOWN PATHS (verified to exist — use these instead of inventing a root):\n${_gKnown.map(p => `- ${p}`).join('\n')}` : '',
    ];
    if (/\b(repo|repos|repositories|git|commit|push|pull|branch|merge)\b/i.test(String(userMessage || ''))) {
      const _gRepos = new Set();
      for (const p of _gKnown) {
        for (const r of _pc.repoTopology(p)) _gRepos.add(r);
        if (_gRepos.size >= 15) break;
      }
      if (_gRepos.size) _gBits.push(`REPOSITORIES (verified — commit/push targets may ONLY come from this list):\n${[..._gRepos].slice(0, 15).map(r => `- ${r}`).join('\n')}`);
    }
    _gBits.push('Emit ONLY absolute paths that exist — from KNOWN PATHS/REPOSITORIES, attached files, or paths a step discovers at run time. Never invent a project root or a repository directory name.');
    _pathGroundingNote = `\n\n${_gBits.filter(Boolean).join('\n')}`;
  } catch (_) {}

  const planningQuery = [
    _agentIdentity,
    SKILL_SYSTEM_PROMPT,
    recoveryNote,
    correctionNote,
    priorResultsNote,
    conversationNote,
    cliPreflightNote,
    agentContextNote,
    discoveredToolNote,
    routeChoiceNote,
    singleRouteNote,
    resolvedFileNote,
    smsGatewayNote,
    dateRangeNote,
    runtimeNote,
    messagingBodyNote,
    parallelNote,
    _systemInfoFreshDataNote,
    _publicWebConstraint,
    _fileEditConstraint,
    _pathGroundingNote,
    `\n\nUser request: "${(runtimeParamMessage || userMessage).replace(/"/g, '\\"').slice(0, 2000)}"`,
  ].filter(Boolean).join('\n');

  // Debug: write the planning prompt to a temp file so we can see exactly
  // what prior context is being passed to the LLM.
  try {
    const debugPath = `/tmp/thinkdrop_plan_prompt_${Date.now()}.txt`;
    fs.writeFileSync(debugPath, planningQuery, 'utf8');
    logger.info(`[Node:PlanSkillsV2] Planning prompt written to ${debugPath} (length=${planningQuery.length})`);
  } catch (_e) { /* non-fatal */ }

  // ── Single-step replan mode ───────────────────────────────────────────────
  // When recoverSkill decides only the failed step needs regeneration, we generate
  // a replacement step instead of rebuilding the entire plan.
  logger.debug(`[Node:PlanSkillsV2] Single-step replan check: recoveryContext?.replanMode=${recoveryContext?.replanMode}, state.singleStepReplan=${state.singleStepReplan}, state.skillPlan=${!!state.skillPlan}, skillCursor=${state.skillCursor}`);
  
  // Check if we should do single-step replan
  const shouldSingleStepReplan = (recoveryContext?.replanMode === 'single_step' || state.singleStepReplan);
  
  if (shouldSingleStepReplan) {
    // Try to get the skill plan from various sources
    let skillPlanToUse = state.skillPlan;
    
    // If no skillPlan in state (e.g. evaluateSkills FIX verdict cleared it),
    // reconstruct from the plan file's skill_plan_json frontmatter so we can
    // splice in just the replacement step without a full LLM replan.
    if (!skillPlanToUse && (state._skillPlanFile || state._planFile)) {
      const planFilePath = state._skillPlanFile || state._planFile;
      try {
        const planContent = fs.readFileSync(planFilePath, 'utf8');
        const fmMatch = planContent.match(/^---\n(.*?)\n---/s);
        if (fmMatch) {
          const spMatch = fmMatch[1].match(/skill_plan_json:\s*'([^']+)'/);
          if (spMatch) {
            const decoded = JSON.parse(Buffer.from(spMatch[1], 'base64').toString('utf8'));
            if (Array.isArray(decoded) && decoded.length > 0) {
              skillPlanToUse = decoded;
              logger.info(`[Node:PlanSkillsV2] Single-step replan: recovered skillPlan[${decoded.length}] from plan file frontmatter`);
            }
          }
        }
      } catch (e) {
        logger.warn(`[Node:PlanSkillsV2] Single-step replan: failed to recover skillPlan from plan file — ${e.message}`);
      }
    }
    
    if (skillPlanToUse && Array.isArray(skillPlanToUse)) {
      logger.info(`[Node:PlanSkillsV2] Single-step replan: regenerating step ${state.skillCursor} (${recoveryContext?.failedSkill || 'unknown skill'})`);
      
      const { generateSingleStep } = require('../utils/singleStepPlanner');
      
      const replacementStep = await generateSingleStep({
        failedStep: recoveryContext?.failedStep || skillPlanToUse[state.skillCursor],
        failedSkill: recoveryContext?.failedSkill || skillPlanToUse[state.skillCursor]?.skill,
        failedArgs: recoveryContext?.failedStepArgs || skillPlanToUse[state.skillCursor]?.args,
        suggestion: recoveryContext?.suggestion,
        constraint: recoveryContext?.constraint,
        priorResults: skillResults,
        userMessage: resolvedMessage || message,
        llmBackend: backend,
        mcpAdapter: state.mcpAdapter,
      });

      if (replacementStep?._needsFullReplan) {
        // The only viable replacement isn't dispatchable (LLM emitted a graph
        // node name like 'evaluate_skills', or the failed skill itself can't
        // be retried). Splicing it would guarantee an 'Unknown skill'
        // dispatch failure — fall through to the full replan below.
        logger.warn(`[Node:PlanSkillsV2] Single-step replan produced non-dispatchable skill "${replacementStep._invalidSkill}" (${replacementStep._reason}) — falling back to full replan`);
      } else {

      // Plan-lock semantics: the failed step stays in place marked superseded
      // (renders skipped — never silently rewritten); the replacement inserts
      // at cursor+1. Plan length grows by one; indices stay consistent
      // between the runtime and the emitted plan_ready list.
      const _failedOrig = skillPlanToUse[state.skillCursor];
      let newPlan = [
        ...skillPlanToUse.slice(0, state.skillCursor),
        { ..._failedOrig, skipped: true, superseded: true,
          skipReason: `superseded — replanned after ${recoveryContext?.failedSkill || _failedOrig?.skill || 'step'} failed` },
        replacementStep,
        ...skillPlanToUse.slice(state.skillCursor + 1),
      ];

      // Single-step replan output must clear the same gates as full plans —
      // dormant-driver lockdown + unproven install argv, invented URLs, etc.
      // Otherwise the recovery path silently reintroduces exactly what the
      // rewrite and sanitize strip (observed: a spliced app.agent step ran
      // scan_page + keystrokes into the same window mid-screen.task).
      newPlan = _rewriteBrowserStepsToAtomicAgents(newPlan, logger, userMessage);
      newPlan = _sanitizeSkillPlan(newPlan, state, { dispatchable: await _getDispatchable() });

      logger.info(`[Node:PlanSkillsV2] Single-step replan complete: replaced step ${state.skillCursor} with new ${newPlan[state.skillCursor]?.skill}`);
      
      // Emit plan_ready with single-step replan flag so UI merges instead of replaces
      if (progressCallback) {
        progressCallback({
          type: 'plan_ready',
          steps: newPlan.map((s, i) => ({
            index: i,
            skill: s.skill,
            description: s.description || buildStepDescription(s),
            args: s.args,
            runGroup: s.runGroup || undefined,
            skipped: s.skipped || undefined,
            superseded: s.superseded || undefined,
            skipReason: s.skipReason || undefined,
          })),
          intent: intent?.type || 'command_automate',
          singleStepReplan: true,  // Signal this is a single-step replan (preserve prior step statuses)
        });
      }
      
      return {
        ...state,
        skillPlan: newPlan,
        skillCursor: state.skillCursor,  // Stay at same position
        planError: null,
        recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null,  // Clear after use
      };
      }
    } else {
      logger.warn(`[Node:PlanSkillsV2] Single-step replan requested but no valid skillPlan found - falling back to full replan`);
    }
  }

  // ── LLM call ──────────────────────────────────────────────────────────────
  if (progressCallback) progressCallback({ type: 'planning', message: 'Planning steps…' });

  // Flat token budget — the old formula (4000 - len/4, floor 800) was backwards:
  // it penalized long prompts by clamping to 800 tokens, which is barely enough
  // for 2 steps. A 10-step decomposition needs ~850-1275 tokens. 2000 gives
  // comfortable headroom for 12-15 steps with detailed task strings.
  const _maxTokens = 2000;
  const payload = {
    query: planningQuery,
    context: {
      systemInstructions: SKILL_SYSTEM_PROMPT,
      conversationHistory: [],
      intent: intent?.type || 'command_automate',
    },
    options: {
      maxTokens: _maxTokens,
      temperature: 0.1,
      taskType: 'complex',
      // Cancellation — a cancelled task must tear down the in-flight plan
      // stream, not finish it silently (seen: 14min stream surviving cancel).
      abortSignal: state.abortSignal,
      // ── Structured output: constrain the LLM to emit valid JSON matching
      // the skill_plan schema. This eliminates parse retries (30-50% fewer
      // output tokens, no prose padding) and guarantees schema adherence.
      // The ThinkDrop backend router expects camelCase `responseFormat`
      // (see thinkdrop-backend/src/types/streaming.ts). If the provider
      // doesn't support it, the backend gracefully degrades (retries
      // without it on 400). parseLlmJson handles any malformed JSON.
      responseFormat: {
        type: 'json_schema',
        json_schema: {
          name: 'skill_plan',
          strict: true,
          schema: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                skill: { type: 'string' },
                args: { type: 'object' },
                description: { type: 'string' },
                runGroup: { type: 'string' },
                stepType: { type: 'string', enum: ['navigate', 'on-page-action', 'verify', 'extract'] },
              },
              required: ['skill', 'args'],
              additionalProperties: false,
            },
          },
        },
      },
    },
    messages: [{ role: 'user', content: planningQuery }],
  };

  let rawPlan;
  try {
    // ── Stream plan tokens to frontend with incremental JSON parsing ──────────
    // As the LLM emits tokens, the IncrementalJsonArrayParser detects complete
    // step objects and emits plan:step_revealed events so the user sees each
    // step appear one-by-one with skill icons instead of a static spinner.
    if (progressCallback) progressCallback({ type: 'plan:stream_start' });

    let _revealedStepIndex = 0;
    const _planParser = new IncrementalJsonArrayParser((step) => {
      if (progressCallback) {
        progressCallback({
          type: 'plan:step_revealed',
          stepIndex: _revealedStepIndex++,
          skill: step.skill || 'unknown',
          description: step.description || buildStepDescription(step),
          args: step.args || {},
          runGroup: step.runGroup || undefined,
          stepType: step.stepType || undefined,
        });
      }
    });

    const _planAbort = new AbortController();
    const _planSignal = state.abortSignal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([state.abortSignal, _planAbort.signal])
      : (state.abortSignal || _planAbort.signal);
    payload.options.abortSignal = _planSignal;
    let _planTimedOut = false;
    const _planTimer = setTimeout(() => {
      _planTimedOut = true;
      _planAbort.abort();
    }, PLAN_GENERATION_TIMEOUT_MS);
    _planTimer.unref?.();
    const _planPromise = backend.generateAnswer(
      planningQuery,
      payload,
      payload.options,
      typeof progressCallback === 'function'
        ? (token) => { _planParser.feed(token); }
        : null
    );
    try {
      rawPlan = await _runWithPlanningHeartbeat(_planPromise, progressCallback);
    } catch (err) {
      if (_planTimedOut) {
        throw new Error(`LLM planning timed out after ${PLAN_GENERATION_TIMEOUT_MS}ms`);
      }
      throw err;
    } finally {
      clearTimeout(_planTimer);
    }
    if (_planTimedOut) {
      throw new Error(`LLM planning timed out after ${PLAN_GENERATION_TIMEOUT_MS}ms`);
    }
    logger.info(`[Node:PlanSkillsV2] Plan stream complete — ${_planParser.getObjectCount()} step(s) revealed incrementally`);
  } catch (err) {
    logger.error(`[Node:PlanSkillsV2] LLM call failed: ${err.message}`);
    return { ...state, planError: `LLM planning failed: ${err.message}` };
  }

  if (!rawPlan || typeof rawPlan !== 'string' || rawPlan.trim().length === 0) {
    logger.warn('[Node:PlanSkillsV2] LLM returned empty response');
    return { ...state, planError: 'LLM returned empty response — please try again' };
  }

  // ── Parse + retry ─────────────────────────────────────────────────────────
  let skillPlan = parsePlan(rawPlan, logger);
  if (!skillPlan) {
    logger.warn('[Node:PlanSkillsV2] Initial parse failed — retrying with enriched context');
    if (progressCallback) progressCallback({ type: 'planning', message: 'Retrying plan generation…' });
    const enrichedQuery = `${planningQuery}\n\nIMPORTANT: You MUST output a valid JSON array of skill steps. Do NOT output prose or { "error": ... } unless the task is truly impossible.`;
    try {
      const rawRetry = await backend.generateAnswer(enrichedQuery, payload, payload.options, null);
      skillPlan = parsePlan(rawRetry, logger);
    } catch (_) {}
  }

  if (!skillPlan) {
    return { ...state, planError: `Failed to parse skill plan from LLM output: ${rawPlan.substring(0, 200)}` };
  }

  // ── Normalize single-step object ──────────────────────────────────────────
  if (!Array.isArray(skillPlan) && skillPlan && typeof skillPlan === 'object') {
    if (skillPlan.skill) skillPlan = [skillPlan];
    else if (Array.isArray(skillPlan.steps)) skillPlan = skillPlan.steps;
    else {
      for (const v of Object.values(skillPlan)) {
        if (Array.isArray(v) && v.length > 0 && typeof v[0]?.skill === 'string') { skillPlan = v; break; }
      }
    }
    if (!Array.isArray(skillPlan)) return { ...state, planError: `Cannot parse skill plan — no step array found` };
  }

  // ── Filesystem gate A: verify → repair → informed retry ───────────────────
  // The grounding note is advisory; this is the floor. Runs BEFORE the heavy
  // post-processing so a retried plan still flows through every transform.
  try {
    const _pc = require('../../../shared/path-context.cjs');
    const _missA = _pc.missingInputPaths(skillPlan);
    if (_missA.length) {
      const _repA = _pc.repairMissingPaths(skillPlan, _missA);
      if (_repA.repairs.length) {
        logger.info(`[Node:PlanSkillsV2] Path repair applied: ${_repA.repairs.map(r => `${r.from} → ${r.to}`).join('; ')}`);
      }
      if (_repA.stillMissing.length && backend) {
        logger.warn(`[Node:PlanSkillsV2] Plan references missing path(s) — informed retry: ${_repA.stillMissing.map(m => m.path).join(', ')}`);
        if (progressCallback) progressCallback({ type: 'planning', message: 'Fixing path references…' });
        const _pathQuery = `${planningQuery}\n\nINVALID PATHS IN PRIOR DRAFT (verified NOT to exist on this machine — use only KNOWN PATHS/discovered paths, or drop the steps that need them):\n${_repA.stillMissing.map(m => `- ${m.path}`).join('\n')}`;
        try {
          const _rawRetry2 = await backend.generateAnswer(_pathQuery, payload, payload.options, null);
          let _retryPlan = parsePlan(_rawRetry2, logger);
          if (_retryPlan && !Array.isArray(_retryPlan)) {
            if (_retryPlan.skill) _retryPlan = [_retryPlan];
            else if (Array.isArray(_retryPlan.steps)) _retryPlan = _retryPlan.steps;
          }
          if (Array.isArray(_retryPlan) && _retryPlan.length) skillPlan = _retryPlan;
        } catch (_) {}
      }
    }
  } catch (_) {}

  // ── Post-parse backstop: rewrite browser/playwright/app.agent → web for public modes ──
  // Even with the hard constraint, the LLM may still emit browser.agent due to
  // the overwhelming number of browser.agent examples in the base prompt. This
  // backstop catches those cases and rewrites them to the appropriate web.agent
  // action so the plan executes via the light path instead of Playwright.
  const _postWebMode = state._taskClassification?.webAccessMode;
  if (Array.isArray(skillPlan) && (_postWebMode === 'public_read' || _postWebMode === 'download')) {
    const _forbiddenPublicSkills = new Set(['browser.agent', 'browser.act', 'playwright.agent', 'app.agent']);
    // Real-browser lane is explicitly allowed for public_read — navigate_url /
    // scan_page / print_page drive the user's own browser (no Playwright, no
    // bot wall; scan_page reads the already-open tab). Any OTHER app.agent
    // action still rewrites; 'download' mode rewrites everything (scan_page
    // can't fetch files).
    const _PUBLIC_REAL_BROWSER_ACTIONS = new Set(['navigate_url', 'scan_page', 'print_page', 'read_url', 'read_screen']);
    const _publicWebListingSignals = /\b(?:search|find|look up|show|pics|pictures|images|listings|products|items|for sale|on sale|cheap|deals)\b/i;
    let _rewritten = 0;
    skillPlan = skillPlan.flatMap((step) => {
      if (!_forbiddenPublicSkills.has(step.skill)) return [step];
      if (step.skill === 'app.agent' && _postWebMode === 'public_read'
          && _PUBLIC_REAL_BROWSER_ACTIONS.has(step.args?.action)) return [step];
      _rewritten++;
      const _taskText = step.args?.task || userMessage || '';
      const _svc = step.args?.agentId?.replace(/\.agent$/, '') || step.args?.appName || '';
      logger.warn(`[Node:PlanSkillsV2] Post-parse backstop: rewriting ${step.skill} → web.agent for ${_postWebMode} task (agentId=${step.args?.agentId || step.args?.appName || 'none'})`);
      if (_postWebMode === 'download') {
        return [{
          skill: 'web.agent',
          args: { action: 'find_download', query: _taskText },
          description: step.description || `Find download for: ${_taskText.slice(0, 80)}`,
        }];
      }
      // public_read
      const _hasListingSignal = _publicWebListingSignals.test(_taskText) || _publicWebListingSignals.test(userMessage);
      // search_and_navigate (not research_domain) — it exists to resolve a
      // navigable URL; research_domain is a guidance extractor that happens to
      // return bestUrl as a byproduct. preferDomain + a resolved-target query
      // stop baseline-50 junk (a YouTube Short once beat biblehub.net for a
      // "biblehub john 3:16" task when preferDomain was null and the query was
      // the raw sentence).
      const _rwQuery = step.args?.query || state._taskClassification?.followUpTarget || _taskText;
      const _rwDomain = _svc || state._taskClassification?.targetService || undefined;
      const _webAgentStep = {
        skill: 'web.agent',
        args: _svc
          ? { action: 'site_search', domain: _svc, query: _rwQuery }
          : { action: 'search_and_navigate', query: _rwQuery, preferDomain: _rwDomain },
        description: step.description || `Search the web for: ${_rwQuery.slice(0, 80)}`,
      };
      const _crawlStep = {
        skill: 'web.crawl',
        args: {
          url: '{{bestUrl}}',
          fallbackUrls: '{{fallbackUrls}}',
          maxChars: 12000,
          extractItems: _hasListingSignal,
          hidden: true,
        },
        description: `Fetch and extract ${_hasListingSignal ? 'listing cards' : 'content'} from the resolved URL`,
      };
      return [_webAgentStep, _crawlStep];
    });
    if (_rewritten > 0) {
      logger.info(`[Node:PlanSkillsV2] Post-parse backstop: rewrote ${_rewritten} forbidden step(s) → web.agent + web.crawl (webAccessMode=${_postWebMode})`);
    }

    // Also inject hidden:true into any pre-existing web.crawl steps so the
    // warm retry inside web.crawl is skipped and executeCommand's hidden
    // fallback handles bot walls instead.
    let _hiddenInjected = 0;
    skillPlan = skillPlan.map((step) => {
      if (step.skill !== 'web.crawl') return step;
      if (step.args?.hidden === true) return step;
      _hiddenInjected++;
      return { ...step, args: { ...(step.args || {}), hidden: true } };
    });
    if (_hiddenInjected > 0) {
      logger.info(`[Node:PlanSkillsV2] Injected hidden:true into ${_hiddenInjected} web.crawl step(s) for ${_postWebMode}`);
    }
  }

  // ── api_suggest guard (deprecated skill — route selection belongs to preflight) ──
  // api_suggest was a route-selection pseudo-skill that overlapped with preflight's
  // route choice gate and single-route mandate. Its user-choice options were never
  // consumed by main.js, making it non-functional. Replace any emitted api_suggest
  // step with the mandated agent (if a route is resolved) or a build_agent fallback.
  if (Array.isArray(skillPlan)) {
    const _singleRouteMandate = state?.preflightResult?.singleRouteMandate || {};
    const _routeChoice = state?.preflightRouteChoice || state?.preflightResult?.routeChoice || {};
    const _mandatedServices = new Set([
      ...Object.keys(_singleRouteMandate),
      ...Object.keys(_routeChoice),
    ]);

    let _replacedCount = 0;
    skillPlan = skillPlan.map((step) => {
      if (step.skill !== 'api_suggest') return step;
      const targetService = step.args?.service || step.args?.app;
      _replacedCount++;

      // If a route is mandated for this service, use it directly
      if (targetService && _mandatedServices.has(targetService)) {
        const mandate = _singleRouteMandate[targetService] || _routeChoice[targetService];
        if (mandate?.route === 'browser') {
          return {
            skill: 'browser.agent',
            args: { action: 'run', agentId: mandate.agentId, task: step.description || userMessage },
            description: step.description || `Execute via ${mandate.agentId}`,
          };
        }
        if (mandate?.route === 'cli_api') {
          return {
            skill: 'cli.agent',
            args: { action: 'run', agentId: mandate.agentId, task: step.description || userMessage },
            description: step.description || `Execute via ${mandate.agentId}`,
          };
        }
        if (mandate?.route === 'app') {
          return {
            skill: 'screen.task.agent',
            args: { prompt: `In ${targetService}: ${step.description || userMessage}`, timeoutMs: 180000 },
            description: step.description || `Execute via ${targetService}`,
          };
        }
      }

      // No mandate — replace with a browser.agent run on the named service.
      // If the agent isn't registered, run returns needsBuild and execution
      // escalates to compile-time onboarding — never a fabricated build step.
      return {
        skill: 'browser.agent',
        args: { action: 'run', agentId: `${targetService || 'unknown'}.agent`, task: step.description || userMessage || `Use ${targetService || 'the service'}` },
        description: step.description || `Use ${targetService || 'service'}`,
      };
    });

    if (_replacedCount > 0) {
      logger.warn(`[Node:PlanSkillsV2] api_suggest guard: replaced ${_replacedCount} deprecated api_suggest step(s) with mandated agent or build_agent`);
    }
  }

  // ── File-edit lint — enforce the "no synthesize saveToFile over an existing
  // file" rule the LLM keeps ignoring: rewrite those steps to edit.agent and
  // drop trailing confirm-only synthesize steps that confabulate write status.
  if (Array.isArray(skillPlan)) {
    const _linted = lintFileEditPlan(skillPlan, logger, { prompt: userMessage, filePath: _fileRes?.path || null });
    if (_linted.rewrites.length > 0) {
      logger.warn(`[Node:PlanSkillsV2] File-edit lint applied ${_linted.rewrites.length} fix(es)`);
      skillPlan = _linted.plan;
    }
  }

  // ── F23: legal-skill adjudication per step ────────────────────────────────
  // Deterministic candidate sets (policy) + plan.skillPick repair (judgment).
  // Runs before session stamping/deep-link injection so those passes see the
  // final skills. No-ops on template plans (already-legal picks stand).
  skillPlan = await _adjudicateSkillPicks(skillPlan, state, logger, mcpAdapter, userMessage);

  // ── Inject direct deep-link URLs from preflight ───────────────────────────
  // Shared with the deterministic-template path (which adopts plans before the
  // LLM section below) — see _injectPreflightDeepLinks for the mechanics.
  skillPlan = _stripRedundantVerifySteps(_markSatisfiedOpenSteps(_fillBrowserStepAgentIds(_injectPreflightDeepLinks(skillPlan, state, logger), logger), state, logger), state, logger);

  // ── Clarification / error objects from LLM ────────────────────────────────
  if (!Array.isArray(skillPlan) && skillPlan?.ask) {
    const { ask: question, options: opts = [] } = skillPlan;
    logger.debug(`[Node:PlanSkillsV2] LLM needs clarification: ${question}`);
    if (progressCallback) progressCallback({ type: 'plan_error', error: question });
    return { ...state, recoveryAction: 'ask_user', pendingQuestion: { question, options: opts, context: null }, commandExecuted: false, answer: question };
  }
  if (!Array.isArray(skillPlan) && skillPlan?.error) {
    const errMsg = skillPlan.error;
    const isPlaceholder = !errMsg || errMsg === 'reason' || errMsg.length < 10;
    if (isPlaceholder) {
      logger.warn('[Node:PlanSkillsV2] LLM returned placeholder error — retrying');
      if (progressCallback) progressCallback({ type: 'planning', message: 'Retrying with more context…' });
      const enrichedQuery = `${planningQuery}\n\nIMPORTANT: You MUST output a valid JSON array of skill steps. Do NOT output { "error": ... } unless the task is truly impossible.`;
      try {
        const retryRaw = await backend.generateAnswer(enrichedQuery, payload, payload.options, null);
        const retryPlan = parsePlan(retryRaw, logger);
        if (retryPlan && Array.isArray(retryPlan)) {
          const _guardedPlan = _ensureSynthesizeStep(retryPlan, userMessage);
          if (progressCallback) progressCallback({ type: 'plan_ready', steps: _guardedPlan.map((s, i) => ({ index: i, skill: s.skill, description: s.description || buildStepDescription(s), args: s.args, runGroup: s.runGroup || undefined })), intent: state.intent?.type || 'command_automate' });
          return { ...state, skillPlan: _guardedPlan, skillCursor: 0, recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null, planError: null };
        }
      } catch (_) {}
    }
    const humanError = isPlaceholder
      ? 'I need more context — try being more specific (e.g. include the full file path).'
      : `Cannot automate this: ${errMsg}`;
    if (progressCallback) progressCallback({ type: 'plan_error', error: humanError });
    return { ...state, planError: humanError, commandExecuted: false, answer: humanError };
  }

  // ── browser.act bypass detector ───────────────────────────────────────────
  const _BYPASS_GUARD_SERVICES = new Set(['perplexity','grok','claude','deepseek','mistral','copilot','suno','midjourney','runway','chatgpt','gemini','openai']);
  const _NAV_ACTIONS = new Set(['navigate','tab-new','newPage']);

  if (Array.isArray(skillPlan)) {
    const _collectBypasses = (plan) => {
      const found = [];
      for (const s of plan) {
        if (s.skill !== 'browser.act' || !_NAV_ACTIONS.has(s.args?.action) || !s.args?.url) continue;
        let host = '';
        try { host = new URL(s.args.url).hostname.replace(/^www\./, ''); } catch (_e) { continue; }
        const bare = host.replace(/\.(ai|com|io|org|net|co|app|dev|me|us|uk)(\.[a-z]{2})?$/, '');
        const matched = _registeredAgentServiceMap[bare] || _registeredAgentServiceMap[host];
        if (matched && !found.some(b => b.agentId === matched)) { found.push({ service: bare || host, agentId: matched, needsBuild: false }); continue; }
        const guardKey = bare || host.split('.')[0];
        if (_BYPASS_GUARD_SERVICES.has(guardKey) && !found.some(b => b.service === guardKey)) { found.push({ service: guardKey, agentId: `${guardKey}.agent`, needsBuild: true }); }
        const sid = (s.args?.sessionId || '').toLowerCase();
        if (sid && _registeredAgentServiceMap[sid] && !found.some(b => b.agentId === _registeredAgentServiceMap[sid])) { found.push({ service: sid, agentId: _registeredAgentServiceMap[sid], needsBuild: false }); }
        else if (sid && _BYPASS_GUARD_SERVICES.has(sid) && !found.some(b => b.service === sid)) { found.push({ service: sid, agentId: `${sid}.agent`, needsBuild: true }); }
      }
      return found;
    };

    const bypasses = _collectBypasses(skillPlan);
    if (bypasses.length > 0) {
      // Runtime never builds agents — a bypass that needs an unregistered
      // agent escalates to the compiler (capability.select onboards it),
      // rather than splicing a build_agent step into the live plan.
      const _nb = bypasses.filter(b => b.needsBuild);
      if (_nb.length > 0 && !state._allowPlannerFallback) {
        logger.warn(`[Node:PlanSkillsV2] browser.act bypass needs unregistered agent(s): [${_nb.map(b => b.agentId).join(', ')}] — escalating needs_plan (agent_not_onboarded)`);
        return {
          ...state,
          _needsPlan: {
            reason: 'agent_not_onboarded',
            detail: `plan needs unregistered agent(s): ${_nb.map(b => b.agentId).join(', ')} — onboard at compile time (capability.select)`,
            seedPrompt: `${state.resolvedMessage || state.message || userMessage || ''}\n\n[Runtime readiness: agent_not_onboarded — ${_nb.map(b => b.agentId).join(', ')}]`,
            refs: [],
            gatheredContext: (state.planGatheringAnswers || []),
            missingAgents: _nb.map(b => b.agentId),
          },
        };
      }
      logger.warn(`[Node:PlanSkillsV2] browser.act bypass detected: [${bypasses.map(b => b.service).join(', ')}] — rewriting`);
      const bypassKeys = new Set(bypasses.map(b => b.service));
      const rewritten = [];
      let i = 0;
      while (i < skillPlan.length) {
        const s = skillPlan[i];
        let clusterSvc = null;
        if (s.skill === 'browser.act') {
          let url = s.args?.url || '';
          let cHost = '';
          try { cHost = new URL(url).hostname.replace(/^www\./, ''); } catch (_e) {}
          const cBare = cHost.replace(/\.(ai|com|io|org|net|co|app|dev|me|us|uk)(\.[a-z]{2})?$/, '');
          const cSid = (s.args?.sessionId || '').toLowerCase();
          if (bypassKeys.has(cBare)) clusterSvc = cBare;
          else if (bypassKeys.has(cHost.split('.')[0])) clusterSvc = cHost.split('.')[0];
          else if (bypassKeys.has(cSid)) clusterSvc = cSid;
        }
        if (clusterSvc) {
          const cluster = [];
          let j = i;
          while (j < skillPlan.length && skillPlan[j].skill === 'browser.act') { cluster.push(skillPlan[j]); j++; }
          const typeAction = cluster.find(c => ['type','fill','keyboard-type'].includes(c.args?.action) && c.args?.text);
          const taskStr = typeAction?.args?.text || userMessage;
          const bEntry = bypasses.find(b => b.service === clusterSvc);
          if (bEntry?.needsBuild) rewritten.push({ skill: 'browser.agent', args: { action: 'build_agent', service: clusterSvc }, description: `Set up ${clusterSvc} agent` });
          rewritten.push({ skill: 'browser.agent', args: { action: 'run', agentId: bEntry?.agentId || `${clusterSvc}.agent`, task: taskStr }, description: `Research on ${clusterSvc}` });
          i = j;
        } else {
          rewritten.push(s);
          i++;
        }
      }
      skillPlan = rewritten;
      logger.info(`[Node:PlanSkillsV2] Bypass rewrite complete — ${skillPlan.length} steps`);
    }
  }

  // ── Phase 2: {{EXPAND}} placeholder expansion ─────────────────────────────
  if (Array.isArray(skillPlan)) {
    const EXPAND_RE = /^\{\{EXPAND:(.+)\}\}$/;
    for (let i = 0; i < skillPlan.length; i++) {
      const step = skillPlan[i];
      if (step.skill !== 'synthesize' || !step.args?.prompt) continue;
      const match = step.args.prompt.match(EXPAND_RE);
      if (!match) continue;
      const expandIntent = match[1].trim();
      logger.debug(`[Node:PlanSkillsV2] Phase 2 expand: step ${i + 1} — "${expandIntent}"`);
      const priorSteps = skillPlan.slice(0, i).map((s, j) => `Step ${j + 1}: ${s.skill}${s.args?.url ? ` (${s.args.url})` : ''}${s.description ? ` — ${s.description}` : ''}`).join('\n');
      const expandQuery = `Write a detailed synthesize prompt for this task.\n\nContext — this is step ${i + 1} in a plan:\n${priorSteps}\n\nIntent: ${expandIntent}\nUser request: "${userMessage}"\n\nWrite ONLY the prompt text (no JSON, no fences).`;
      try {
        const expanded = await backend.generateAnswer(expandQuery, { query: expandQuery, context: { systemInstructions: 'You write precise LLM prompts. Output only the prompt text, nothing else.', conversationHistory: [], intent: 'command_automate' }, options: { maxTokens: 800, temperature: 0.1, fastMode: true, abortSignal: state.abortSignal } }, { maxTokens: 800, temperature: 0.1, fastMode: true, taskType: 'classification', abortSignal: state.abortSignal }, null);
        if (expanded && expanded.trim().length > 20) {
          skillPlan[i].args.prompt = expanded.trim().replace(/^```[a-zA-Z]*\r?\n/, '').replace(/\n```\s*$/, '').trim();
          logger.info(`[Node:PlanSkillsV2] Phase 2 expanded step ${i + 1}: ${skillPlan[i].args.prompt.length} chars`);
        } else {
          skillPlan[i].args.prompt = expandIntent;
        }
      } catch (_) { skillPlan[i].args.prompt = expandIntent; }
    }
  }

  // ── URL hallucination guard ───────────────────────────────────────────────
  if (Array.isArray(skillPlan) && userMessage) {
    const navIdx = skillPlan.findIndex(s => s.skill === 'browser.act' && s.args?.action === 'navigate' && s.args?.url);
    if (navIdx !== -1) {
      try {
        const navUrl = skillPlan[navIdx].args.url;
        const plannedHost = new URL(navUrl).hostname.replace(/^www\./, '');
        const plannedBase = plannedHost.split('.')[0];
        const msgLow = userMessage.toLowerCase();
        const oldSessionBase = (state.activeBrowserSessionId || '').split('.')[0].toLowerCase();
        if (!msgLow.includes(plannedBase) && oldSessionBase === plannedBase) {
          const siteWords = (msgLow.match(/\b[a-z]{4,}\b/g) || []).filter(w => !['goto','open','navigate','look','find','search','first','john','and','with','that','this','then','when','from','into','about','over','some','have','been','will','your','they','them','what','which','also','just','like','well','very','make','need','want','take','give','come','here','there','where','while'].includes(w));
          let bestWord = null, bestScore = 0;
          for (const w of siteWords) {
            let shared = 0;
            const minLen = Math.min(w.length, plannedBase.length);
            for (let i = 0; i < minLen; i++) { if (w[i] === plannedBase[i]) shared++; else break; }
            if (shared > bestScore) { bestScore = shared; bestWord = w; }
          }
          if (bestWord && bestScore >= 4 && bestWord !== plannedBase) {
            const tld = plannedHost.includes('.') ? plannedHost.slice(plannedBase.length) : '.com';
            const corrected = `https://www.${bestWord}${tld}`;
            try { new URL(corrected); skillPlan = skillPlan.map((s, i) => i !== navIdx ? s : { ...s, args: { ...s.args, url: corrected } }); logger.info(`[Node:PlanSkillsV2] URL hallucination guard: "${navUrl}" → "${corrected}"`); } catch (_) {}
          }
        }
      } catch (_) {}
    }
  }

  // ── Active browser session enforcement ────────────────────────────────────
  // Nav-URL → owning service session. A plan that navigates to a different
  // destination must be stamped with that destination's session — never the
  // old bound session (observed: gmail plan under bound ext:chatgpt_agent got
  // every browser.act step stamped chatgpt → lint rewrote the mail.google.com
  // nav into a tab-select on the YouTube tab).
  const _sessForHostUrl = (u) => {
    try {
      const host = new URL(u).hostname.replace(/^www\./, '').toLowerCase();
      const bare = host.replace(/\.(ai|com|io|org|net|co|app|dev|me|us|uk)(\.[a-z]{2})?$/, '');
      const agentId = _registeredAgentServiceMap[bare] || _registeredAgentServiceMap[host] || null;
      if (!agentId) return null;
      const svc = String(agentId).replace(/\.agent$/, '').replace(/\./g, '_');
      return `ext:${svc}_agent`;
    } catch (_) { return null; }
  };
  const effectiveSessionId = state.activeBrowserSessionId || activeBrowserSessionId;
  if (effectiveSessionId && Array.isArray(skillPlan)) {
    const browserSteps = skillPlan.filter(s => s.skill === 'browser.act');
    if (browserSteps.length > 0) {
      const plannedSessionIds = new Set(browserSteps.map(s => s.args?.sessionId).filter(Boolean));
      const isMultiTab = plannedSessionIds.size > 1;
      if (isMultiTab) {
        const [primarySession] = [...plannedSessionIds];
        let firstNavSeen = false;
        skillPlan = skillPlan.map(step => {
          if (step.skill !== 'browser.act') return step;
          const unified = { ...step, args: { ...step.args, sessionId: primarySession } };
          if (step.args?.action === 'navigate') {
            if (!firstNavSeen) { firstNavSeen = true; return unified; }
            return { ...unified, args: { ...unified.args, action: 'tab-new', url: step.args.url } };
          }
          return unified;
        });
        logger.debug(`[Node:PlanSkillsV2] Multi-tab: ${plannedSessionIds.size} sessions → 1 session "${primarySession}"`);
      } else {
        const navStep = skillPlan.find(s => s.skill === 'browser.act' && s.args?.action === 'navigate');
        const activeBrowserUrl = state.activeBrowserUrl || null;
        const DOMAIN_ALIASES = { 'chat.openai.com': 'chatgpt.com', 'chatgpt.com': 'chat.openai.com', 'www.google.com': 'google.com', 'google.com': 'www.google.com' };
        const normalizeDomain = h => DOMAIN_ALIASES[h] ? [h, DOMAIN_ALIASES[h]] : [h];
        const isSameDomain = navStep && activeBrowserUrl ? (() => { try { return normalizeDomain(new URL(navStep.args.url).hostname).includes(new URL(activeBrowserUrl).hostname); } catch (_) { return false; } })() : false;
        const isEvalRetry = (state.evaluationRetryCount || 0) > 0;
        if (isSameDomain && !isEvalRetry) {
          skillPlan = skillPlan.map(s => s.skill !== 'browser.act' ? s : { ...s, args: { ...s.args, sessionId: effectiveSessionId } });
          const withoutNav = skillPlan.filter(s => !(s.skill === 'browser.act' && s.args?.action === 'navigate'));
          if (withoutNav.length > 0) { skillPlan = withoutNav; logger.debug(`[Node:PlanSkillsV2] Reused active session "${effectiveSessionId}" — stripped navigate (same domain)`); }
        } else {
          // Different domain — the plan's destination session owns the work,
          // not the old bound session. Explicit step sessionIds are preserved.
          const _destSess = navStep?.args?.url ? _sessForHostUrl(navStep.args.url) : null;
          // 'browser' is a dead stamp: the extension refuses to bind generic
          // sessions, so every later in-page step on 'ext:browser' fails with
          // 'no live tab'. Post-nav steps belong to the session that actually
          // owns the destination tab — the nav step's own session, or the
          // last nav's session when the plan returns to that same page
          // (observed: replanned docs title steps stamped 'browser' while the
          // doc tab lived on ext:google_agent → bound-page-missing loop).
          const _hostOfPlan = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch (_) { return ''; } };
          const _destHost = navStep?.args?.url ? _hostOfPlan(navStep.args.url) : '';
          const _navSess = state.lastBrowserNav?.sessionId || null;
          const _navHost = _hostOfPlan(state.lastBrowserNav?.url);
          const _navOwnsDest = !!(_navSess && (!_destHost
            || (_navHost === _destHost || _destHost.endsWith('.' + _navHost))));
          const _stampSess = _destSess || navStep?.args?.sessionId
            || (_navOwnsDest ? _navSess : null) || 'browser';
          skillPlan = skillPlan.map(s => s.skill !== 'browser.act' || s.args?.sessionId ? s : { ...s, args: { ...s.args, sessionId: _stampSess } });
          logger.debug(`[Node:PlanSkillsV2] New-destination plan — stamped "${_stampSess}" (bound "${effectiveSessionId}" not enforced)`);
        }
      }
    }
  }

  // ── Active browser session — atomic lane ──────────────────────────────────
  // The block above covers legacy browser.act; this one handles the atomic
  // skills (url.first.agent / dom.act / turn.loop.agent / app.agent reads):
  //   · url.first.agent for the SAME service the session owns → strip (the
  //     page is already open; re-navigating disrupts it) — kept when the
  //     message names a different destination (explicit URL or other service).
  //   · Atomic steps missing sessionId → stamped with the live session.
  //   · app.agent scan_page reads of the session's page → browser.act
  //     getPageText (OS-level Cmd+A/C can't focus the automation window).
  if (effectiveSessionId && Array.isArray(skillPlan)) {
    const _sessService = String(effectiveSessionId).replace(/^(?:(?:ext|open|bg):)+/i, '').replace(/\.agent$|_agent$/i, '').toLowerCase();
    const _hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch (_) { return ''; } };
    const _sessHost = _hostOf(state.activeBrowserUrl);
    // New-destination signal: explicit URL to a different host, or the message
    // names a different registered service ("now check my gmail").
    const _newDestination = (() => {
      try {
        const m = String(userMessage || '').match(/https?:\/\/[^\s"'`<>\]]+/i);
        if (m) {
          const h = _hostOf(m[0]);
          if (h && _sessHost && h !== _sessHost) return true;
        }
      } catch (_) {}
      for (const svc of Object.keys(_registeredAgentServiceMap || {})) {
        const s = String(svc).toLowerCase();
        if (s && s !== _sessService && new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(userMessage || '')) return true;
      }
      return false;
    })();

    if (!_newDestination) {
      skillPlan = skillPlan.filter(s => {
        if (s.skill !== 'url.first.agent') return true;
        const stepService = String(s.args?.agentId || '').replace(/\.agent$/, '').toLowerCase();
        if (_sessService && _sessService !== 'browser' && stepService === _sessService) {
          logger.info(`[Node:PlanSkillsV2] Reused live session "${effectiveSessionId}" — stripped url.first.agent ("${String(s.description || s.args?.task || '').slice(0, 60)}")`);
          return false;
        }
        return true;
      });
      // Activation steps the LLM emits to fill the gap after a stripped nav
      // ("Activate ChatGPT session and bring to foreground — via turn.loop")
      // are deterministic work: activate the bound tab+window via tab-select.
      // A generative executor wastes turns and can wander (observed: turn.loop
      // activation step failed empty → ask_user; dom.act routed a focus goal
      // to tab.map which clicked through the user's chat sidebar).
      const _ACTIVATE_STEP_RE = /\b(activate|activating|bring(?:ing)?\s+(?:it\s+)?to\s+(?:the\s+)?(?:forefront|foreground|front)|bring\s+(?:the\s+)?(?:session|tab|window|page)\s+(?:to|into)\s+(?:focus|view|front)|ensure|ensuring|make\s+sure|confirm(?:ing)?|verify(?:ing)?|focus(?:ing)?)\b[^.]{0,80}\b(session|tab|window|foreground|focus|ready|open|loaded|active|visible|usable|interaction|prepared)\b/i;
      skillPlan = skillPlan.map(s => {
        if (s.skill !== 'turn.loop.agent' && s.skill !== 'dom.act' && s.skill !== 'tab.map.agent') return s;
        const _txt = `${s.description || ''} ${s.args?.goal || s.args?.task || ''}`;
        if (!_ACTIVATE_STEP_RE.test(_txt)) return s;
        logger.info(`[Node:PlanSkillsV2] Deterministic activation — replaced ${s.skill} step with browser.act tab-select on "${effectiveSessionId}" ("${_txt.slice(0, 60)}")`);
        return {
          ...s,
          skill: 'browser.act',
          args: { action: 'tab-select', sessionId: effectiveSessionId },
          description: `Bring bound session ${effectiveSessionId} to the foreground`,
          deterministic: true,
        };
      });
    }

    // Destination session for this plan — the url.first.agent's service or
    // the nav URL's owning service. Atomic steps in a new-destination plan
    // bind to THAT session, not the stale bound one.
    const _destSessAtomic = (() => {
      if (!_newDestination) return effectiveSessionId;
      const ufAgent = skillPlan.find(s => s.skill === 'url.first.agent' && s.args?.agentId)?.args?.agentId;
      if (ufAgent) {
        const svc = String(ufAgent).replace(/\.agent$/, '').replace(/\./g, '_');
        return `ext:${svc}_agent`;
      }
      const navUrl = skillPlan.find(s => s.skill === 'browser.act' && s.args?.action === 'navigate' && s.args?.url)?.args?.url;
      return _sessForHostUrl(navUrl) || effectiveSessionId;
    })();
    const _ATOMIC_SESS = new Set(['dom.act', 'turn.loop.agent', 'tab.map.agent', 'just.type.agent', 'meta.find.agent', 'shortcut.keys.agent', 'gesture.agent', 'arrow.grid.agent']);
    skillPlan = skillPlan.map(s => (_ATOMIC_SESS.has(s.skill) && s.args && !s.args.sessionId)
      ? { ...s, args: { ...s.args, sessionId: _destSessAtomic } } : s);

    // Page read on the session's page → in-process getPageText, not OS copy.
    const _liveHost = _hostOf(state._priorScreenContext?.url);
    const _readsSessionPage = (_liveHost && _sessHost && _liveHost === _sessHost)
      || (!_liveHost && state._taskClassification?.isFollowUp);
    if (_readsSessionPage) {
      skillPlan = skillPlan.map(s =>
        (s.skill === 'app.agent' && (s.args?.action === 'scan_page' || s.args?.action === 'read_screen'))
          ? { ...s, skill: 'browser.act', args: { action: 'getPageText', sessionId: effectiveSessionId } }
          : s);
    }
  }

  // ── Standalone atomic → dom.act ───────────────────────────────────────────
  // A bare tab.map/just.type/etc. step skips the runtime router's live-DOM
  // cascade — always route through dom.act with the skill as agentHint so the
  // pick is revalidated against the page. turn.loop.agent stays standalone
  // (verify mode + deliberate act-mode picks are valid plan shapes).
  const _STANDALONE_TO_DOM = new Set(['tab.map.agent', 'just.type.agent', 'meta.find.agent', 'shortcut.keys.agent', 'gesture.agent', 'arrow.grid.agent']);
  if (Array.isArray(skillPlan)) {
    skillPlan = skillPlan.map(s => {
      if (!_STANDALONE_TO_DOM.has(s?.skill)) return s;
      const hint = s.skill;
      logger.info(`[Node:PlanSkillsV2] Standalone ${hint} → dom.act { agentHint: "${hint}" }`);
      return { ...s, skill: 'dom.act', stepType: s.stepType || 'on-page-action',
        args: { ...s.args, agentHint: s.args?.agentHint || hint, task: s.args?.task || s.args?.goal } };
    });
  }

  // ── Stamp missing sessionIds ──────────────────────────────────────────────
  if (Array.isArray(skillPlan)) {
    const navStep = skillPlan.find(s => s.skill === 'browser.act' && s.args?.action === 'navigate' && s.args?.url);
    const existingSessions = new Set(skillPlan.filter(s => s.skill === 'browser.act').map(s => s.args?.sessionId).filter(Boolean));
    if (existingSessions.size <= 1 && navStep && !navStep.args?.sessionId) {
      let derived = null;
      if (state.activeBrowserSessionId && state.activeBrowserUrl && navStep.args?.url) {
        try {
          if (new URL(state.activeBrowserUrl).hostname === new URL(navStep.args.url).hostname) derived = state.activeBrowserSessionId;
        } catch (_) {}
      }
      if (!derived && navStep?.args?.url) derived = _sessForHostUrl(navStep.args.url);
      if (!derived) derived = 'browser';
      skillPlan = skillPlan.map(s => s.skill !== 'browser.act' || s.args?.sessionId ? s : { ...s, args: { ...s.args, sessionId: derived } });
      logger.info(`[Node:PlanSkillsV2] Stamped missing sessionIds with "${derived}"`);
    }
  }

  // ── Final session normalization ───────────────────────────────────────────
  if (Array.isArray(skillPlan)) {
    const bSteps = skillPlan.filter(s => s.skill === 'browser.act');
    if (bSteps.length > 0) {
      const sessionIds = new Set(bSteps.map(s => s.args?.sessionId).filter(Boolean));
      if (sessionIds.size === 1) {
        const [onlySession] = [...sessionIds];
        if (onlySession && onlySession !== 'browser') {
          // Strip ext:/open: routing prefixes and agent suffixes before the
          // registry lookup — 'ext:chatgpt_agent' IS registered as 'chatgpt';
          // the prefixed lookup missed it and rewrote a real service session
          // to 'browser', minting the generic ext:browser session that then
          // stole service-tab ownership (bound-page-missing cascade).
          const _sessKey = onlySession.toLowerCase()
            .replace(/^(?:(?:ext|open|bg):)+/i, '')
            .replace(/\.agent$|_agent$/i, '');
          const isRegisteredAgent = !!_registeredAgentServiceMap[_sessKey]
            || !!_registeredAgentServiceMap[onlySession.toLowerCase()];
          const BROWSER_PROFILES_DIR = path.join(os.homedir(), '.thinkdrop', 'browser-profiles');
          const profileDir = onlySession.endsWith('_agent') ? onlySession : `${onlySession}_agent`;
          const hasProfile = fs.existsSync(path.join(BROWSER_PROFILES_DIR, profileDir));
          if (isRegisteredAgent || hasProfile) {
            logger.info(`[Node:PlanSkillsV2] Skipping sessionId normalization — "${onlySession}" has persisted profile`);
          } else {
            skillPlan = skillPlan.map(s => s.skill !== 'browser.act' ? s : { ...s, args: { ...s.args, sessionId: 'browser' } });
            logger.info(`[Node:PlanSkillsV2] Normalized sessionId "${onlySession}" → "browser"`);
          }
        }
      }
    }
  }

  // ── project.launcher guard ────────────────────────────────────────────────
  const projectLauncherStep = skillPlan.length === 1 && skillPlan[0].skill === 'project.launcher' ? skillPlan[0] : null;
  if (projectLauncherStep) {
    const msgLower = (userMessage || '').toLowerCase();
    // Use only the args-based check — the regex branch matched "project" as a generic word
    // (e.g. "show me the project files") and caused false positives.
    const explicit = !!(projectLauncherStep.args?.projectName && msgLower.includes(projectLauncherStep.args.projectName.toLowerCase()));
    if (!explicit) {
      logger.info('[Node:PlanSkillsV2] Guard: project.launcher without explicit reference — converting to needs_skill');
      skillPlan = [{ skill: 'needs_skill', args: { capability: userMessage, suggestion: null }, description: 'needs_skill' }];
    }
  }

  // ── needs_skill intercept ─────────────────────────────────────────────────
  const needsSkillStep = skillPlan.find(s => s.skill === 'needs_skill');
  if (needsSkillStep) {
    const capability = needsSkillStep.args?.capability || userMessage;
    if (progressCallback) progressCallback({ type: 'needs_skill', capability });
    logger.info(`[Node:PlanSkillsV2] needs_skill: "${capability}"`);
  }

  // ── Conditional parallel execution analysis ───────────────────────────────
  // Only analyze plans with 3+ steps for parallel execution opportunities
  if (Array.isArray(skillPlan) && skillPlan.length >= 3 && backend) {
    skillPlan = await analyzeAndAddParallelGroups(skillPlan, userMessage, backend, logger);
  }

  // ── Fallback browser cleanup ──────────────────────────────────────────────
  // Close any Playwright browsers left open by preflight auth probes or deep-link
  // resolution. The persistent profile retains cookies; only the browser process is killed.
  // NEVER close a session the plan is about to use or the live continuation
  // session (state.activeBrowserSessionId) — killing it mid-pipeline leaves
  // execution acting on about:blank (observed: resolve_deep_link + close-all
  // destroyed the amazon_agent window before a scroll follow-up ran).
  if (mcpAdapter) {
    try {
      const _protectedSids = _protectedBrowserSessionIds(state, skillPlan);
      await mcpAdapter.callService('command', 'command.automate', {
        skill: 'browser.act',
        args: { action: 'close-all', except: _protectedSids },
      }, { timeoutMs: 8000 }).catch(() => {});
      logger.debug(`[Node:PlanSkillsV2] Fallback browser cleanup: close-all sent (except=[${_protectedSids.join(',')}])`);
    } catch (_) {}
  }

  // ── Date year fixer ────────────────────────────────────────────────────────
  // Deterministic safety net: replace past years in date-like strings within the plan
  // with the current year. Catches cases where the LLM generates "2023-07-15" instead of "2026-07-15".
  {
    const _currentYear = new Date().getFullYear();
    const _pastYearRe = new RegExp(`\\b(20[0-9]{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12][0-9]|3[01])\\b`, 'g');
    for (const step of skillPlan) {
      if (!step.args) continue;
      for (const key of ['task', 'goal', 'cmd', 'command']) {
        if (typeof step.args[key] === 'string') {
          step.args[key] = step.args[key].replace(_pastYearRe, (match, year, mo, day) => {
            const y = parseInt(year, 10);
            if (y < _currentYear && y >= 2020) {
              const fixed = `${_currentYear}-${mo.padStart(2, '0')}-${day.padStart(2, '0')}`;
              logger.info(`[Node:PlanSkillsV2] Date fixer: ${match} → ${fixed} in step.args.${key}`);
              return fixed;
            }
            return match;
          });
        }
      }
    }
  }

  // ── Output schema fallback ────────────────────────────────────────────────
  // If the LLM didn't set outputSchema on the synthesize step, try to infer it
  // from the user's prompt as a conservative safety net.
  // The regex is intentionally limited to obvious patterns — if neither the LLM
  // nor the regex sets outputSchema, no enforcement happens (backward compatible).
  if (Array.isArray(skillPlan)) {
    for (let i = skillPlan.length - 1; i >= 0; i--) {
      if (skillPlan[i].skill === 'synthesize') {
        if (!skillPlan[i].args?.outputSchema) {
          const _fallback = _inferOutputSchemaFallback(userMessage);
          if (_fallback) {
            skillPlan[i].args = skillPlan[i].args || {};
            skillPlan[i].args.outputSchema = _fallback;
            logger.info(`[Node:PlanSkillsV2] Output schema fallback: ${_fallback.type} → synthesize step ${i + 1}`);
          }
        } else {
          logger.info(`[Node:PlanSkillsV2] Output schema already set by LLM: ${JSON.stringify(skillPlan[i].args.outputSchema.type)} → synthesize step ${i + 1}`);
        }
        break;
      }
    }
  }

  // ── Inject preflight deep-link URL from proceed_anyway resume ──────────────
  // When the user clicks "Proceed anyway" on a training handoff, main.js passes
  // the preflight-resolved deep-link URL as _proceedDeepLinkUrl. The URL was
  // resolved for a SPECIFIC agent (the one that triggered the training gate),
  // passed as _proceedAgentId. Inject it ONLY into browser.agent steps with
  // that agentId — otherwise multi-agent plans get contaminated (e.g. all
  // agents navigate to the docs URL when only the docs agent hit the gate).
  if (state._proceedDeepLinkUrl && state._proceedAgentId && Array.isArray(skillPlan)) {
    let _injected = 0;
    const _targetId = state._proceedAgentId.toLowerCase();
    for (const step of skillPlan) {
      if (step.skill === 'browser.agent' && step.args?.action === 'run' && step.args?.agentId?.toLowerCase() === _targetId) {
        if (!step.args.url || step.args.url !== state._proceedDeepLinkUrl) {
          step.args.url = state._proceedDeepLinkUrl;
          _injected++;
        }
      }
    }
    if (_injected > 0) {
      logger.info(`[Node:PlanSkillsV2] Injected proceed resume deep-link URL ${state._proceedDeepLinkUrl} into ${_injected} step(s) for ${_targetId}`);
    }
  }

  // ── Atomic browser agents: rewrite browser.agent run steps → atomic skills ──
  if (Array.isArray(skillPlan)) {
    skillPlan = _rewriteBrowserStepsToAtomicAgents(skillPlan, logger, userMessage);
    const _atomicLint = lintAtomicBrowserPlan(skillPlan, logger, {
      extConnected: (state._extSessions || []).length > 0,
      extSessions: state._extSessions,
      prompt: userMessage,
      boundSession: state.activeBrowserSessionId || null,
      boundUrl: state.activeBrowserUrl || null,
      priorScreenUrl: state._priorScreenContext?.url || null,
      taskClassification: state._taskClassification || null,
      onScreenRef: state._onScreenRef || null,
    });
    skillPlan = _atomicLint.plan;
    skillPlan = _guardVideoSteps(skillPlan, state._extSessions, logger);
    // A mutation-classified task whose plan is STILL nav-only end-to-end was
    // not repairable by the lint (every destination was described as pure
    // navigation) — fail honestly rather than let synthesize claim success
    // from landed URLs.
    if (_atomicLint.navOnlyPlan && _mutationExpected(state)) {
      logger.warn(`[Node:PlanSkillsV2] Rejecting nav-only plan for mutation task (interactiveActions=${(state._taskClassification?.interactiveActions || state.taskClassification?.interactiveActions || []).join(',')})`);
      return { ...state, planError: 'Planned steps only navigate to pages — none perform the requested on-page action. Please try rephrasing the request.', commandExecuted: false };
    }
  }

  // ── Agent-family guard: browser steps bound to a non-browser agent ────────
  // Same rule planRunner applies to stored steps, applied to the LIVE plan —
  // a cli-pinned task ("search Gmail via nylas") can still emit
  // url.first/dom.act when the text classifier saw a browser service. Repair:
  // replace the offending browser-family steps with one cli.agent run step
  // bound to the pinned agent carrying the task text — deterministic, matches
  // what a correct cli-first plan looks like (cli.agent + synthesize).
  if (Array.isArray(skillPlan)) {
    try {
      const _planSteps = require('../../../shared/plan-steps.cjs');
      const _svcMap = require('../../../shared/service-map.cjs');
      const _mismatch = _planSteps.agentFamilyMismatch(skillPlan);
      if (_mismatch) {
        const _boundCli = skillPlan
          .map(s => s && s.args && s.args.agentId)
          .find(id => id && (_svcMap.describeAgent(String(id).replace(/\.agent$/, '')) || {}).type
            && _svcMap.describeAgent(String(id).replace(/\.agent$/, '')).type !== 'browser');
        const _taskText = String(state.resolvedMessage || state.message || '').slice(0, 500);
        if (_boundCli && _taskText) {
          skillPlan = skillPlan.filter(s => {
            const aid = s && s.args && s.args.agentId;
            return !(aid && _planSteps.AGENT_FAMILY_MISMATCH_SKILLS.has(s.skill)
              && String(aid).toLowerCase() === String(_boundCli).toLowerCase());
          });
          skillPlan.unshift({
            skill: 'cli.agent',
            args: { action: 'run', agentId: _boundCli, task: _taskText },
            description: `Run ${_boundCli} to complete: ${_taskText.slice(0, 120)}`,
          });
          logger.warn(`[Node:PlanSkillsV2] Agent-family mismatch (${_mismatch}) — replaced browser steps with cli.agent run for ${_boundCli}`);
        } else {
          logger.warn(`[Node:PlanSkillsV2] Agent-family mismatch (${_mismatch}) but no repair target — leaving plan`);
        }
      }
    } catch (_) { /* shared helper unavailable — leave plan untouched */ }
  }

  // ── Malformed-step guard: shell.run without cmd/goal → ask_user ────────────
  if (Array.isArray(skillPlan)) {
    skillPlan = _sanitizeSkillPlan(skillPlan, state, { dispatchable: await _getDispatchable() });
    // Repair {{token}}s that can never resolve at their position (e.g.
    // {{PREV_OUTPUT_FILE}} in step 1) — otherwise the step dies at dispatch
    // as "Unresolved placeholder(s)" after the user already approved the plan.
    skillPlan = _repairStepPlaceholders(skillPlan, state);
  }

  // ── Synthesize guard: every action plan ends with a confirmation ────────────
  if (Array.isArray(skillPlan)) {
    skillPlan = _ensureSynthesizeStep(skillPlan, userMessage);
  }

  // ── Resolved file path injection: pass structured path to app.agent steps ──
  // preflightAgents already resolved the file path; instead of relying on regex
  // re-parsing in app.runner, inject it as a structured arg so runAppFlow can
  // use it directly.
  if (Array.isArray(skillPlan) && _fileRes && (_fileRes.status === 'exact' || _fileRes.status === 'fuzzy') && _fileRes.path) {
    let _injected = 0;
    for (const step of skillPlan) {
      if (step.skill === 'app.agent' && step.args?.action === 'run_app_flow' && !step.args.resolvedFilePath) {
        step.args.resolvedFilePath = _fileRes.path;
        _injected++;
      }
    }
    if (_injected > 0) {
      logger.info(`[Node:PlanSkillsV2] Injected resolvedFilePath into ${_injected} app.agent step(s): ${_fileRes.path}`);
    }
  }

  // ── Filesystem gate B: final verify before the plan is saved/approved ──────
  // Post-processing injects only verified paths, but the check is cheap — a
  // doomed plan fails here, honestly, instead of executing into cli.agent
  // "does not exist" loops (observed: ~6 min burned on invented repos).
  try {
    const _pc = require('../../../shared/path-context.cjs');
    const _missB = _pc.missingInputPaths(skillPlan);
    if (_missB.length) {
      const _repB = _pc.repairMissingPaths(skillPlan, _missB);
      if (_repB.repairs.length) {
        logger.info(`[Node:PlanSkillsV2] Final path repair applied: ${_repB.repairs.map(r => `${r.from} → ${r.to}`).join('; ')}`);
      }
      if (_repB.stillMissing.length) {
        const _list = [...new Set(_repB.stillMissing.map(m => m.path))].join(', ');
        logger.warn(`[Node:PlanSkillsV2] Plan rejected — missing path(s): ${_list}`);
        return { ...state, planError: `The plan references path(s) that don't exist on this machine: ${_list}. Point me at the right location or rephrase.` };
      }
    }
    // Verified inputs earn journal entries — the runtime lane's contribution
    // back to the shared path map (deferred follow-up, landed here).
    const _verified = _pc.collectMustExistPaths(skillPlan).map(x => x.path);
    if (_verified.length) _pc.journalRecord(_verified);
  } catch (_) {}

  // ── Save plan to disk ─────────────────────────────────────────────────────
  let _skillPlanFile = state._skillPlanFile || null;
  let _planId = null;
  try {
    if (!fs.existsSync(PLANS_DIR)) fs.mkdirSync(PLANS_DIR, { recursive: true });
    _planId = `plan_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const planMd = serializeSkillPlanToMd(skillPlan, userMessage, _planId, state.context?.sessionId || 'unknown');
    _skillPlanFile = path.join(PLANS_DIR, `${_planId}.md`);
    fs.writeFileSync(_skillPlanFile, planMd, 'utf8');
    logger.info(`[Node:PlanSkillsV2] Plan saved: ${_skillPlanFile}`);
  } catch (_) {}

  // ── Plan approval gate ──────────────────────────────────────────────────────
  // Read planApprovalMode from settings: "always" | "multi_step" (default) | "auto"
  let _planApprovalMode = 'multi_step';
  try {
    const _settingsPath = path.join(os.homedir(), '.thinkdrop', 'settings.json');
    if (fs.existsSync(_settingsPath)) {
      const _sd = JSON.parse(fs.readFileSync(_settingsPath, 'utf8'));
      if (_sd.planApprovalMode && ['always', 'multi_step', 'auto'].includes(_sd.planApprovalMode)) {
        _planApprovalMode = _sd.planApprovalMode;
      }
    }
  } catch (_) {}

  // state.userApproved: the originating surface already collected the user's OK
  // (e.g. a Brain thought approval dispatched via /comms.proactive). Re-gating
  // here would surface the SAME item as a second approval card in the Queue.
  const _needsApproval = !state.userApproved && (
    _planApprovalMode === 'always' ||
    (_planApprovalMode === 'multi_step' && skillPlan.length >= 2));

  if (_needsApproval) {
    logger.info(`[Node:PlanSkillsV2] Plan approval required (mode=${_planApprovalMode}, steps=${skillPlan.length})`);
    const planContent = _skillPlanFile ? fs.readFileSync(_skillPlanFile, 'utf8') : '';
    const skillPlanJson = Buffer.from(JSON.stringify(skillPlan)).toString('base64');
    if (progressCallback) {
      progressCallback({
        type: 'plan:generated',
        planFile: _skillPlanFile,
        planId: _planId,
        content: planContent,
        skillPlanJson,
        // Preserve multi-intent context so plan:approve can restore the queue
        // after the graph exits at the approval gate (planApprovalMode: 'always').
        isMultiIntent: state.isMultiIntent || false,
        intentQueue:   state.intentQueue || [],
        intentResults: state.intentResults || [],
        dataContext:   state.dataContext || {},
        // Preserve priorSynthesizedContent so executeCommand can substitute
        // {{BODY}} (and other buildRuntimeParams tokens) in agent-path steps
        // after the plan:approve round-trip.
        priorSynthesizedContent: priorSynthesizedContent || '',
      });
    }
    return {
      ...state,
      awaitingPlanApproval: true,
      _skillPlanFile,
      skillPlan: null,
      skillCursor: 0,
      planError: null,
      recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null,
      priorSynthesizedContent: priorSynthesizedContent || '',
    };
  }

  // ── Auto-execute: emit plan_ready ─────────────────────────────────────────
  logger.debug(`[Node:PlanSkillsV2] Plan ready (auto-execute, mode=${_planApprovalMode}): ${skillPlan.length} steps`);
  skillPlan.forEach((s, i) => logger.debug(`  Step ${i + 1}: ${s.skill} — ${s.description || JSON.stringify(s.args)}`));

  if (progressCallback) {
    progressCallback({
      type: 'plan_ready',
      steps: skillPlan.map((s, i) => ({ index: i, skill: s.skill, description: s.description || buildStepDescription(s), args: s.args, runGroup: s.runGroup || undefined, skipped: s.skipped || undefined, superseded: s.superseded || undefined, skipReason: s.skipReason || undefined })),
      intent: state.intent?.type || 'command_automate',
      singleStepReplan: state.singleStepReplan || false,  // Preserve single-step replan context for UI
    });
  }

  return {
    ...state,
    skillPlan,
    skillCursor: 0,
    planError: null,
    recoveryContext: null, recoveryAction: null, failedStep: null, singleStepReplan: null,
    _skillPlanFile,
    priorSynthesizedContent: priorSynthesizedContent || '',
  };
}

// SessionIds the fallback browser cleanup must never close: the promoted
// continuation session, the prior-turn context session, and every sessionId
// explicitly referenced by a plan step.
function _protectedBrowserSessionIds(state, skillPlan) {
  const out = new Set();
  // lastBrowserNav survives replans/ask_user resumes (persisted ledger) — a
  // live session recorded there must be protected even if the promotion fields
  // are absent (e.g. a state path that never ran resolveReferencesV2).
  for (const sid of [state?.activeBrowserSessionId, state?.priorBrowserContext?.sessionId, state?.lastBrowserNav?.sessionId]) {
    if (sid) out.add(String(sid));
  }
  for (const s of Array.isArray(skillPlan) ? skillPlan : []) {
    if (s?.args?.sessionId) out.add(String(s.args.sessionId));
  }
  return [...out];
}

module.exports = planSkillsV2;
module.exports._protectedBrowserSessionIds = _protectedBrowserSessionIds;
module.exports._buildSystemPrompt = _buildSystemPrompt;
module.exports._inferOutputSchemaFallback = _inferOutputSchemaFallback;
module.exports._selectPriorSynthesis = _selectPriorSynthesis;
module.exports._sanitizeSkillPlan = _sanitizeSkillPlan;
module.exports._rewriteBrowserStepsToAtomicAgents = _rewriteBrowserStepsToAtomicAgents;
module.exports._ensureSynthesizeStep = _ensureSynthesizeStep;
module.exports._injectPreflightDeepLinks = _injectPreflightDeepLinks;
module.exports._fillBrowserStepAgentIds = _fillBrowserStepAgentIds;
module.exports._stripRedundantVerifySteps = _stripRedundantVerifySteps;
// Back-compat alias — external callers/tests may still import the old name.
module.exports._ensureSynthesizeForAppFlow = _ensureSynthesizeStep;
module.exports._resolveCtxUrlTokens = _resolveCtxUrlTokens;
module.exports._rewriteBrowserStepsToAtomicAgents = _rewriteBrowserStepsToAtomicAgents;
module.exports._repairStepPlaceholders = _repairStepPlaceholders;
module.exports._guardVideoSteps = _guardVideoSteps;
module.exports._runWithPlanningHeartbeat = _runWithPlanningHeartbeat;
