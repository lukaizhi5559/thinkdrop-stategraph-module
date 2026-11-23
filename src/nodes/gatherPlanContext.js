/**
 * gatherPlanContext.js — StateGraph node
 *
 * Sits between resolveUserContext → preflightAgents → planSkills.
 * For command_automate requests, asks the LLM one question: "Is anything critical
 * missing to execute this task?" If yes, asks the user inline (max 3 rounds).
 *
 * Design principle: delegate fully to the LLM. No classifier short-circuits,
 * no taskType-based skips, no regex guards. The LLM sees the request + known
 * facts + recent conversation and decides if it's ready to execute.
 *
 * State inputs:
 *   state.intent.type            — must be 'command_automate' to activate
 *   state.message                — original user request
 *   state.resolvedMessage        — entity-resolved request
 *   state.gatherAnswerCallback   — async fn(question) that awaits user reply inline
 *   state._bypassGatherPlan      — if true, skip entirely (user said "just do it")
 *
 * State outputs:
 *   state.planGatheringComplete  — true when ready for planSkills (always set on exit)
 *   state.planGatheringSkipped   — true when node was a no-op
 *   state.planGatheringRound     — final round count
 *   state.planGatheringAnswers   — accumulated [{question, answer}] pairs
 *   state.resolvedMessage        — enriched with gathered answers when complete
 */

'use strict';

const { markAgentAuthed } = require('./preflightAgents');
const { formatHistoryTurns } = require('../utils/formatHistoryTurns');
const { parseLlmJson } = require('../utils/parseLlmJson');
const { makeAskDecision, boundedDecision } = require('../utils/askDecision');
const { isLocalMultiEntityTask, extractContextRefs } = require('../utils/contextRefs.cjs');

const MAX_ROUNDS = 3;
const MAX_AUTH_ROUNDS = 10; // auth sign-ins don't count against Q&A budget

// ── Grill-Me Phase B: batched question constants ─────────────────────────────
const GRILL_MAX_ROUNDS = 5;
// Grill mode is ON by default — batched clarifying questions are the standard
// missing-info UX. Set THINKDROP_GRILL_MODE=0 to opt out (tests, fallback).
const GRILL_MODE = process.env.THINKDROP_GRILL_MODE !== '0';

// ── Resolved live-surface block ──────────────────────────────────────────────
// ResolveReferencesV2 already resolves deictic referents ("this page", "on my
// screen", "here") into activeDocRef/activeDocTarget, a bound extension tab
// (_extSessionHint/_extSessions), the promoted browser session
// (activeBrowserUrl), or the frontmost app's screen capture
// (_priorScreenContext). The grill never saw any of it — observed: "sum up
// the comments on this page" → "Which page are we summarizing comments from?"
// even though the YouTube tab's URL was already resolved. Feed the resolved
// surface into every readiness/question prompt so page/file/screen identity
// is KNOWN, and let the caller hard-drop page-identity questions the LLM
// emits anyway.
function _liveSurface(state) {
  const tc = state?._taskClassification || {};
  const docRef = tc.activeDocRef || state?.activeDocRef || null;
  const docTarget = tc.activeDocTarget || null;
  const hint = state?._extSessionHint || null;
  const _allBound = (Array.isArray(state?._extSessions) ? state._extSessions : [])
    .filter(s => s && s.url && !/^about:|^chrome/.test(s.url));
  const extTab = _allBound.slice()
    .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))[0] || null;
  const screen = state?._priorScreenContext || null;
  const browserUrl = state?.activeBrowserUrl || null;

  const lines = [];
  const pageUrl = docTarget || hint?.url || extTab?.url || browserUrl || screen?.url || null;
  const pageTitle = hint?.title || extTab?.title || screen?.windowTitle || null;
  if (docRef === 'url' || hint || extTab || pageUrl) {
    lines.push(`- Active page: ${pageTitle ? `"${pageTitle}" — ` : ''}${pageUrl || '(current browser tab)'} [browser tab — 'this page' / 'the page' / 'this tab' / 'on this page' refer to it]`);
  }
  if (docRef === 'file' && docTarget) {
    lines.push(`- Active file: ${docTarget} ['this file' / 'this doc' refer to it]`);
  }
  if (screen?.appName) {
    lines.push(`- Frontmost app: ${screen.appName}${screen.windowTitle ? ` — "${screen.windowTitle}"` : ''} ['on screen' / 'what I'm looking at' refer to it — screen_intelligence/OCR reads it]`);
  }
  // All bound sessions — "is X already open in another tab?" is answerable
  // from this list (yes: reuse the bound session; no: the automation opens
  // its own). Never a user question — deterministic session binding decides.
  if (_allBound.length) {
    const _tabs = _allBound.slice(0, 6)
      .map(s => { try { return `${new URL(s.url).hostname.replace(/^www\./, '')}${s.sessionId ? ` (${s.sessionId})` : ''}`; } catch (_) { return null; } })
      .filter(Boolean).join(', ');
    if (_tabs) lines.push(`- Bound tabs already open: ${_tabs} ['already open' / 'in another tab' — reuse the matching bound session; NEVER ask navigate-or-already-open]`);
  }
  const resolved = !!(docRef === 'url' || docRef === 'file' || hint || extTab || pageUrl);
  return {
    resolved,
    docRef,
    block: lines.length
      ? `\n\nACTIVE SURFACE (already resolved — deictic referents like "this page", "on this screen", "here" point at it; NEVER ask which page/site/tab/URL/file):\n${lines.join('\n')}`
      : '',
  };
}

// Page/site/tab/URL/file-identity questions — a live-resolved surface makes
// these unanswerable-by-design (the referent IS the active surface). Used to
// _drop them from grill batches even when the LLM ignores the prompt rule.
const _PAGE_IDENTITY_Q_RE = /\b(?:which|what)\b[^?]{0,50}\b(?:page|site|website|web ?page|url|link|tab|article|screen|document|file|form)\b|\b(?:url|link|page name|file name|file path)\b[^?]{0,30}\b(?:of|for|to|from|should)\b|\bprovide\b[^?]{0,20}\b(?:url|link|path)\b/i;

// Tab-placement questions ("open it in the current tab or a new tab?") are
// always droppable — session binding answers deterministically: a bound/live
// session owns the tab; otherwise the automation session opens its own. The
// user can never supply information the system doesn't already have.
const _TAB_CHOICE_Q_RE = /\b(?:current|existing|same|another|other)\s+(?:browser\s+)?tab\b|\bnew\s+tab\b|\bnew\s+(?:browser\s+)?window\b|\bwhich\s+tab\b|\bseparate\s+(?:tab|window)\b|\bsame\s+window\b|\balready\s+open\b|\bopen\s+(?:it\s+)?in\s+(?:a\s+)?(?:new|another|different)\s+(?:tab|window)\b|\bnavigate\s+to\b[^?]{0,60}\bor\s+is\s+it\b/i;

// ── Deterministic bypass gate ────────────────────────────────────────────────
// Returns true when the task is fully specified and clarification cannot add
// value. Used to skip both the legacy loop and the Grill loop without spending
// an LLM call. Relies entirely on LLM-based signals from upstream nodes — no
// regex NLU. Only bypasses when ALL of these hold:
//   - classifyTask (LLM in resolveReferences) said needsClarification=false
//   - resolveAgent (LLM) had no question to ask
//   - no unauthenticated browser/cli agents are blocking (from preflight)
//
// If any signal is uncertain, the node falls through to the existing
// _askLLMDecision fast call (5-token LLM: 0=COMPLETE, 1=NEED_QUESTION,
// 2=NEED_AUTH) which is far more accurate than regex slot detection.
function _shouldBypassGather(state) {
  const tc = state._taskClassification || {};
  if (tc.needsClarification === true) return false;

  // Deterministic plan was force-classified at decompose — args are
  // message-verbatim and validated, nothing to clarify or gather for.
  // External service templates still need this check — unauthed agents
  // gathered below must surface the auth prompt.
  if (Array.isArray(state._deterministicPlan) && state._deterministicPlan.length > 0 && !state._deterministicExternal) return true;

  // Scheduling tasks always go through the grill loop — the _askLLMDecision
  // fast call already knows to ask about missing notification/delivery methods,
  // and the scheduling short-circuit generates the question directly. Bypassing
  // here would skip both, so the user would never be asked how to be notified.
  if (tc.taskType === 'scheduling') return false;

  // resolveAgent had a question → don't bypass
  if (state.resolveAgentResult?.question) return false;

  // Unauthenticated browser/cli agents block execution → don't bypass
  const unauthed = (state.preflightResult?.agents || []).some(
    a => a.authed === false && (a.type === 'browser' || a.type === 'cli')
  );
  if (unauthed) return false;

  return true;
}

const SYSTEM_PROMPT = `You are a task readiness checker for a desktop automation system.

Given a user's request and what is already known, decide if the task is ready to execute — or if one critical piece of information is missing.

Respond with ONLY valid JSON in exactly one of these three shapes:
{"complete": true}
{"complete": false, "question": "<one concise question, 15 words max>"}
{"complete": false, "question": "<one concise question, 15 words max>", "authAgentId": "<agentId from UNAUTHENTICATED AGENTS>"}

Rules:
- Return {"complete": true} if the task can proceed as-is.
- Return {"complete": false, "question": "..."} ONLY when a single critical piece is missing:
  * Messaging tasks with NO named provider — ask which service (gmail, outlook, sendgrid, etc.)
  * Messaging tasks with NO recipient — ask for the address/number
  * Scheduling tasks with NO time or frequency specified — ask for time
  * Scheduling tasks with NO notification/delivery method specified — ask how (macOS notification, ThinkDrop in-app alert, email, text message, write to file)
  * Open/examine/edit a file in an app AND the file name is a bare basename with NO extension and NO path separator (e.g. "UnifiedOverlay", "the readme", "the config file") — ask for the exact file path or extension. Do NOT ask if the file name already has an extension (e.g. "main.py", "instruction.runner.cjs") or an absolute/relative path.
  * The request asks to start/create/plan/build something with NO clear goal, deliverable, or scope — executing now would force the system to GUESS what to produce (e.g. "start a fishing project", "make a presentation", "I need an app", "let's do an activity") — ask the single most important scoping question (what's the goal or deliverable). Do NOT use this for well-specified requests ("create a file called notes.txt on the desktop") — those are complete.
- NEVER ask about: timezone, credentials, optional preferences, or things the system can look up.
- NEVER ask "which service" if the user already named one (gmail, slack, twilio, mailgun, etc.).
- Browse / search / find / extract / navigate / look up tasks → always {"complete": true}.
- Extraction tasks with a named site + topic → always {"complete": true}.
- If KNOWN FACTS already answer what's missing → {"complete": true}.
- If RECENT CONVERSATION resolves any pronoun ("it", "that folder", "the file") → {"complete": true}.
- Ask only one question. Never combine two into one.
- CRITICAL AUTH RULE: If the task requires a service AND that service's agent appears in UNAUTHENTICATED AGENTS below (marked [NEEDS AUTH]), return {"complete": false, "question": "<service> requires sign-in. Sign in to <service>, or use a different provider?", "authAgentId": "<the exact agentId from the list e.g. gmail.agent>"}.
- If a required service is NOT listed under UNAUTHENTICATED AGENTS, you MUST return {"complete": true} and proceed — do NOT ask about sign-in, credentials, or authentication.
- When authAgentId is set, the system will show a dedicated sign-in button — keep the question short (under 12 words).`;

// ── Fast number-based decision for gatherPlanContext ─────────────────────────
// Modeled on browser.agent _decisionCall: "Return ONLY a single number".
// Returns 0 (complete), 1 (need-question), or 2 (need-auth).
// Only on 1/2 does the caller run the full JSON generation to get question/authAgentId.
// Safe default on parse failure/timeout: 0 (complete) — matches existing fail-open.
async function _askLLMDecision(llmBackend, userMsg, originalMsg, priorQA, conversationHistory, resolvedSelfContext, preflightResult, logger, taskClassification = null, state = null, askDecision = null) {
  const priorBlock = priorQA.length > 0
    ? '\n\nPrior clarifications:\n' + priorQA.map(qa => `Q: ${qa.question}\nA: ${qa.answer}`).join('\n')
    : '';

  const isFollowUp = !!(taskClassification?.isFollowUp);
  const recentCtx = formatHistoryTurns(conversationHistory || [], { isFollowUp, maxTurns: 6 });
  const historyBlock = recentCtx
    ? `\n\nRecent conversation:\n${recentCtx}`
    : '';

  const knownLines = [];
  if (resolvedSelfContext) {
    if (resolvedSelfContext.name) knownLines.push('- User name: already resolved');
    if (resolvedSelfContext.email) knownLines.push('- User email: already resolved');
    if (resolvedSelfContext.phone) knownLines.push('- User phone: already resolved');
    const memCtx = resolvedSelfContext.memories?.context || [];
    if (memCtx.length > 0) knownLines.push(`- User memory: ${memCtx.length} facts available`);
  }
  const knownBlock = knownLines.length > 0
    ? `\n\nKNOWN FACTS (do NOT ask about these):\n${knownLines.join('\n')}`
    : '';

  const unauthedAgents = (preflightResult?.agents || [])
    .filter(a => a.authed === false && (a.type === 'browser' || a.type === 'cli'))
    .map(a => `- ${a.agentId} [NEEDS AUTH]`);
  const unauthedBlock = unauthedAgents.length > 0
    ? `\n\nUNAUTHENTICATED AGENTS (require sign-in before they can execute tasks):\n${unauthedAgents.join('\n')}`
    : '\n\nUNAUTHENTICATED AGENTS: none — all required services are authenticated or do not require auth.';

  const tc = resolvedSelfContext?._taskClassification || {};
  // iso_* sessions are context-isolated — no prior-turn injection.
  const _isIsoSession = resolvedSelfContext?._isIsoSession === true;
  const followUpTarget = !_isIsoSession && tc.isFollowUp && !tc.isScreenFollowUp ? tc.followUpTarget : null;
  const followUpBlock = followUpTarget
    ? `\n\n(Context from prior turn: ${followUpTarget})`
    : '';

  const tcBlock = taskClassification?.needsClarification === true
    ? `\n\nTASK CLASSIFICATION: This task was already flagged as needing clarification (a critical piece is missing). Do NOT return 0 unless the missing piece is now present in PRIOR CLARIFICATIONS above.`
    : '';

  const systemPrompt = `You are a task readiness checker for a desktop automation system.
Given a user's request and what is already known, decide if the task is ready to execute.
Return ONLY a single number — nothing else:
  0 = COMPLETE (task can proceed as-is — all required info is present)
  1 = NEED_QUESTION (a single critical piece of info is missing — recipient, time, provider name)
  2 = NEED_AUTH (a required service agent is in UNAUTHENTICATED AGENTS and needs sign-in)

Rules:
- Return 0 if the task can proceed as-is.
- Return 1 ONLY when a single critical piece is missing:
  * messaging with no recipient
  * scheduling (reminders, alarms, cron) with no time or frequency specified
  * scheduling (reminders, alarms, cron) with no notification/delivery method specified (macOS notification, ThinkDrop alert, email, text, write to file)
  * open/examine/edit a file in an app AND the file name is a bare basename with NO extension and NO path separator (e.g. "UnifiedOverlay", "the readme", "the config file") — return 1. Do NOT return 1 if the file name already has an extension (e.g. "main.py", "instruction.runner.cjs") or an absolute/relative path.
  * the request asks to start/create/plan/build something with NO clear goal, deliverable, or scope — executing now would force the system to GUESS what to produce (e.g. "start a fishing project", "make a presentation", "I need an app", "let's do an activity") — return 1. Do NOT return 1 for well-specified requests ("create a file called notes.txt on the desktop") — those are complete.
- Return 2 ONLY when a required service appears in UNAUTHENTICATED AGENTS
- Examples where the notification method is MISSING — return 1:
  "remind me to take out the trash" → 1 (no notification method)
  "remind me in 5 minutes" → 1 (no notification method)
  "set a reminder for 3pm" → 1 (no notification method)
- Examples where the notification method is SPECIFIED — return 0:
  "remind me to take out the trash via macOS notification" → 0
  "remind me in 5 minutes with a ThinkDrop alert" → 0
  "email me a reminder to call mom" → 0
  "text me when it's time" → 0
  "notify me via osascript" → 0
- NEVER ask about: timezone, credentials, optional preferences, or things the system can look up
- If a required service is NOT listed under UNAUTHENTICATED AGENTS, return 0 — do NOT ask about auth
- When in doubt about a slot value → 0. But an under-specified start/create/plan/build request is NEVER a doubt case → 1
- Deictic referents — "this page", "the page", "this tab", "on this page", "on my screen", "here", "this file" — resolve to the ACTIVE SURFACE below when one is present. Page/site/tab/URL/file identity is NEVER a missing input in that case → return 0.`;

  const _surfaceBlock = state ? _liveSurface(state).block : '';
  const userPrompt = `REQUEST: "${originalMsg}"
TASK: "${userMsg}"${followUpBlock}${priorBlock}${historyBlock}${knownBlock}${unauthedBlock}${tcBlock}${_surfaceBlock}

Ready? (0, 1, or 2)`;

  return boundedDecision({
    site: 'gatherPlanContext.askDecision',
    askDecision,
    questions: [{
      id: 'verdict', type: 'choice',
      question: 'Is this task ready to execute? COMPLETE = proceed as-is. NEED_QUESTION = exactly one critical piece is missing (messaging with no recipient; scheduling with no time/frequency or no notification method; bare-basename file with no extension/path; a start/create/build request with no clear goal or deliverable — well-specified requests are COMPLETE). NEED_AUTH = a required service appears in UNAUTHENTICATED AGENTS. Never ask about timezone, credentials, optional preferences, or deictic referents resolvable to an ACTIVE SURFACE. When in doubt, COMPLETE.',
      options: ['COMPLETE — proceed as-is', 'NEED_QUESTION — one critical input is missing', 'NEED_AUTH — required service is unauthenticated'],
    }],
    state: userPrompt,
    local: (a) => a.verdict?.index ?? null,
    remote: async () => {
      try {
        const raw = await llmBackend.generateAnswer(userPrompt, { query: userPrompt, context: { systemInstructions: systemPrompt } }, { maxTokens: 5, temperature: 0, taskType: 'classification' });
        const num = require('../utils/parseLlmJson').parseNumberDecision(raw);
        const result = (num === 0 || num === 1 || num === 2) ? num : 0;
        logger.info(`[Node:GatherPlanContext] _askLLMDecision: ${['COMPLETE', 'NEED_QUESTION', 'NEED_AUTH'][result]} (raw="${(raw || '').trim()}")`);
        return result;
      } catch (err) {
        logger.warn(`[Node:GatherPlanContext] _askLLMDecision failed (${err.message}) — defaulting to 0 (COMPLETE)`);
        return 0;
      }
    },
    logger,
  });
}

async function _askLLM(llmBackend, userMsg, originalMsg, priorQA, conversationHistory, resolvedSelfContext, preflightResult, logger, taskClassification = null, state = null) {
  const priorBlock = priorQA.length > 0
    ? '\n\nPrior clarifications:\n' + priorQA.map(qa => `Q: ${qa.question}\nA: ${qa.answer}`).join('\n')
    : '';

  const isFollowUp = !!(taskClassification?.isFollowUp);
  const recentCtx = formatHistoryTurns(conversationHistory || [], { isFollowUp, maxTurns: 6 });
  const historyBlock = recentCtx
    ? `\n\nRECENT CONVERSATION (resolve pronouns from this before deciding):\n${recentCtx}`
    : '';

  const knownLines = [];
  if (resolvedSelfContext) {
    if (resolvedSelfContext.email) knownLines.push('- User email: already resolved');
    if (resolvedSelfContext.phone) knownLines.push('- User phone: already resolved');
    const memCtx = resolvedSelfContext.memories?.context || [];
    if (memCtx.length > 0) knownLines.push(`- User memory: ${memCtx.length} facts available`);
  }
  const knownBlock = knownLines.length > 0
    ? `\n\nKNOWN FACTS (do NOT ask about these):\n${knownLines.join('\n')}`
    : '';

  // Inject unauthenticated agents from preflightResult so the LLM can block on auth before planning
  const unauthedAgents = (preflightResult?.agents || [])
    .filter(a => a.authed === false && (a.type === 'browser' || a.type === 'cli'))
    .map(a => `- ${a.agentId} [NEEDS AUTH]`);
  const unauthedBlock = unauthedAgents.length > 0
    ? `\n\nUNAUTHENTICATED AGENTS (require sign-in before they can execute tasks):\n${unauthedAgents.join('\n')}`
    : '\n\nUNAUTHENTICATED AGENTS: none — all required services are authenticated or do not require auth.';

  logger.info(`[Node:GatherPlanContext] preflightResult.agents=${JSON.stringify(preflightResult?.agents?.map(a => ({ agentId: a.agentId, type: a.type, authed: a.authed })) || [])} | unauthedAgents=${JSON.stringify(unauthedAgents)}`);

  const tc = resolvedSelfContext?._taskClassification || {};
  const _isIsoSession = resolvedSelfContext?._isIsoSession === true;
  const followUpTarget = !_isIsoSession && tc.isFollowUp && !tc.isScreenFollowUp ? tc.followUpTarget : null;
  const followUpBlock = followUpTarget
    ? `\n\n(Context from prior turn: ${followUpTarget})`
    : '';

  const _surfaceBlock = state ? _liveSurface(state).block : '';
  const prompt = `REQUEST: "${originalMsg}"
TASK: "${userMsg}"${followUpBlock}${priorBlock}${historyBlock}${knownBlock}${unauthedBlock}${_surfaceBlock}

Is this task ready to execute, or is one critical piece missing? If an ACTIVE SURFACE is listed above, "this page"/"the page"/"this tab"/"this file" already refer to it — never ask which page/site/tab/URL/file.`;

  try {
    const raw = await llmBackend.generateAnswer(prompt, { query: prompt, context: { systemInstructions: SYSTEM_PROMPT } }, { maxTokens: 80, temperature: 0, taskType: 'classification' });
    const text = (typeof raw === 'string' ? raw : raw?.text || raw?.content || '').trim();
    const parsed = parseLlmJson(text, logger, 'Node:GatherPlanContext');
    if (!parsed) {
      logger.warn(`[Node:GatherPlanContext] No JSON in LLM response: "${text.slice(0, 100)}" — treating as complete`);
      return { complete: true };
    }
    if (typeof parsed.complete !== 'boolean') throw new Error('missing "complete" key');
    return parsed;
  } catch (err) {
    logger.warn(`[Node:GatherPlanContext] LLM call failed (${err.message}) — passing through`);
    return { complete: true };
  }
}

module.exports = async function gatherPlanContext(state) {
  const logger = state.logger || console;
  const { intent, message, resolvedMessage, llmBackend } = state;
  const progressCallback = state.progressCallback || null;

  // ── Skip: wrong intent ───────────────────────────────────────────────────────
  if (intent?.type !== 'command_automate') {
    return { ...state, planGatheringSkipped: true };
  }

  // ── Skip: already completed ───────────────────────────────────────────────────
  if (state.planGatheringComplete) return { ...state };

  // ── Skip: bridge / cron source — action is pre-specified ────────────────────
  if (state.context?.source === 'bridge_listener' || state.context?.source === 'bridge_startup') {
    logger.info('[Node:GatherPlanContext] Bridge source — skipping clarification');
    return { ...state, planGatheringComplete: true, planGatheringSkipped: true };
  }

  // ── Skip: plan correction / pre-built plan / bypass ──────────────────────────
  if (state._planCorrectionMode) {
    logger.info('[Node:GatherPlanContext] Plan correction mode — skipping clarification');
    return { ...state, planGatheringComplete: true, planGatheringSkipped: true };
  }
  if (state._skillPlan) {
    logger.info('[Node:GatherPlanContext] _skillPlan pre-built — skipping clarification');
    return { ...state, planGatheringComplete: true, planGatheringSkipped: true };
  }
  if (state._bypassGatherPlan) {
    logger.info('[Node:GatherPlanContext] Bypass flag — passing through to planSkills');
    return { ...state, planGatheringComplete: true, planGatheringSkipped: false };
  }

  // ── Skip: no LLM backend ─────────────────────────────────────────────────────
  if (!llmBackend) {
    logger.warn('[Node:GatherPlanContext] No llmBackend — skipping');
    return { ...state, planGatheringComplete: true, planGatheringSkipped: true };
  }

  // iso_* sessions are context-isolated ([Context:] chip) — flag it so the
  // Q&A helpers suppress prior-turn/history injection.
  if (String(state.context?.sessionId || '').startsWith('iso_') && state.resolvedSelfContext) {
    state.resolvedSelfContext._isIsoSession = true;
  }

  // ── Delivery-channel question for scheduling tasks ──────────────────────────
  // For reminder/scheduling tasks, ask the user how they want the alert delivered
  // (in-app alert vs. macOS notification vs. both) BEFORE the bypass gate, since
  // _shouldBypassGather returns true for scheduling tasks (needsClarification=false).
  // Skip if the user already specified a channel in their message — or when the
  // task targets a named service (google_calendar owns its own reminders; asking
  // "how should ThinkDrop alert you" about a calendar event is off-topic). A
  // pinned service agent (e.g. google_calendar.agent) implies a named service
  // even when taskClassification didn't carry targetService.
  // Delivery-channel question applies ONLY to reminder/alarm CREATION — a
  // delete/cancel/reschedule of an existing event or reminder has nothing to
  // notify about (observed: "delete that event I just set" misclassified as
  // scheduling stalled 45s on "how would you like to be alerted").
  const _schedMsg = String(state.message || state.resolvedMessage || '');
  const _isReminderCreate =
    /\b(remind|reminder|reminders|alarm|alarms|timer|timers|alert\s+me|wake\s+me|notify\s+me)\b/i.test(_schedMsg)
    && !/\b(cancel|delete|delte|remove|erase|clear|reschedul\w*|postpone|turn\s+off|disable|move|change|edit|update)\b/i.test(_schedMsg);
  if (
    state._taskClassification?.taskType === 'scheduling' &&
    !state._taskClassification?.targetService &&
    !state._pinnedAgentId &&
    !state._deliveryChannelResolved &&
    state.intent?.type === 'command_automate' &&
    _isReminderCreate
  ) {
    const _userMsg = _schedMsg.toLowerCase();
    const _hasChannelKeyword = /\b(in[\s-]?app|notification|desktop\s+alert|macos\s+alert|sound|push)\b/i.test(_userMsg);
    if (!_hasChannelKeyword) {
      const _deliveryQuestion = 'How would you like to be alerted when the reminder fires?';
      const _deliveryOptions = [
        { label: 'ThinkDrop in-app alert', value: 'in-app', primary: true },
        { label: 'macOS desktop notification', value: 'macos-notification', primary: false },
        { label: 'Both', value: 'both', primary: false },
      ];
      logger.info('[Node:GatherPlanContext] Scheduling task — asking delivery channel');
      if (progressCallback) progressCallback({
        type: 'ask_user',
        question: _deliveryQuestion,
        options: _deliveryOptions,
        source: 'gatherPlanContext',
      });

      const _gatherAnswerCallback = state.gatherAnswerCallback || null;
      if (_gatherAnswerCallback) {
        try {
          // Don't block the task indefinitely on a delivery-channel choice —
          // if the user doesn't answer promptly, proceed with the primary
          // option rather than stalling the whole task.
          const _primary = _deliveryOptions.find(o => o.primary)?.value || _deliveryOptions[0]?.value || 'in-app';
          const _rawAnswer = await Promise.race([
            _gatherAnswerCallback(_deliveryQuestion),
            new Promise((res) => setTimeout(() => res(`__timeout__:${_primary}`), 45 * 1000)),
          ]);
          const _timedOut = typeof _rawAnswer === 'string' && _rawAnswer.startsWith('__timeout__:');
          if (_timedOut) {
            logger.info(`[Node:GatherPlanContext] Delivery channel unanswered after 45s — defaulting to "${_primary}"`);
            if (progressCallback) progressCallback({ type: 'gather_answer_received' });
          }
          const _channelAnswer = _timedOut ? _rawAnswer.slice('__timeout__:'.length) : _rawAnswer;
          const _channel = String(_channelAnswer || _primary).toLowerCase();
          logger.info(`[Node:GatherPlanContext] Delivery channel chosen: "${_channel}"`);
          // Inject the chosen channel into resolvedMessage so planSkillsV2 builds the right synthesize step
          let _channelSuffix = '';
          if (_channel.includes('in-app') || _channel === 'in-app') _channelSuffix = ' via ThinkDrop in-app alert';
          else if (_channel.includes('macos') || _channel === 'macos-notification') _channelSuffix = ' via macOS desktop notification';
          else if (_channel === 'both') _channelSuffix = ' via both ThinkDrop in-app alert and macOS desktop notification';
          const _newResolved = _channelSuffix
            ? `${resolvedMessage || message}${_channelSuffix}`
            : resolvedMessage || message;
          if (progressCallback) progressCallback({ type: 'gather_answer_received' });
          return {
            ...state,
            resolvedMessage: _newResolved,
            message: _channelSuffix ? `${message}${_channelSuffix}` : message,
            _deliveryChannelResolved: true,
            planGatheringComplete: true,
            planGatheringSkipped: true,
          };
        } catch (err) {
          logger.warn(`[Node:GatherPlanContext] Delivery channel question failed: ${err.message} — proceeding with default`);
        }
      } else {
        logger.warn('[Node:GatherPlanContext] No gatherAnswerCallback for delivery channel — proceeding with default');
      }
    } else {
      logger.info('[Node:GatherPlanContext] Scheduling task — user already specified a delivery channel, skipping question');
    }
  }

  // ── Consume file resolution from preflightAgents ───────────────────────────
  // If preflight already resolved a file path, enrich resolvedMessage and allow
  // bypass. If preflight found ambiguous/none but couldn't ask (no callback),
  // fall through to the griller/legacy loop to ask here.
  const _fileRes = state._fileResolution;
  if (_fileRes && (_fileRes.status === 'exact' || _fileRes.status === 'fuzzy') && _fileRes.path) {
    let _enrichedMsg = resolvedMessage || message || '';
    if (!_enrichedMsg.includes(`[Resolved file path: ${_fileRes.path}]`)) {
      _enrichedMsg = `${_enrichedMsg}\n[Resolved file path: ${_fileRes.path}]`;
    }
    logger.info(`[Node:GatherPlanContext] File already resolved by preflight: ${_fileRes.path} (${_fileRes.status}) — bypassing`);
    return { ...state, resolvedMessage: _enrichedMsg, planGatheringComplete: true, planGatheringSkipped: true };
  }

  // ── needs_plan escalation — local multi-entity sweep ───────────────────────
  // An anchored iterate-and-act task ("scan this folder and commit each repo")
  // needs a plan, not clarifying questions — grilling asks "which repos?" when
  // enumeration IS the task. Escalate to comms-graph planning with the prompt
  // + extracted refs as the seed; the router exits to logConversation and
  // handoffRunner reports status 'needs_plan'.
  const _gatherMsg = resolvedMessage || message || '';

  // ── Plan-rules emit seam — the rules table is coverage ───────────────────
  // An attachment-fed action (image/doc/folder → act in a UI) is a
  // deterministic shape the shared rules table compiles. Consult it BEFORE
  // any needs_plan escalation — the coverage gate's static map doesn't know
  // materialization shapes (observed: "[File: shot.png] add songs to
  // Spotify" escalated no_skill_coverage → planning-lane detour that read
  // the user's live Chrome with keyboard chords). Emits land as _skillPlan.
  if (!state._skillPlan?.length && !state._deterministicPlan?.length) {
    try {
      const { computePlanFacts, applyEmitRules } = require('../../../shared/plan-rules.cjs');
      const _f = computePlanFacts({ message: _gatherMsg, routeDecision: state._taskClassification || null });
      const _emit = applyEmitRules(_f);
      if (_emit?.steps?.length) {
        logger.info(`[Node:GatherPlanContext] plan-rule ${_emit.ruleId} → ${_emit.steps.length} step(s) — coverage found, skipping needs_plan`);
        return { ...state, _skillPlan: _emit.steps, planGatheringComplete: true };
      }
    } catch (_ruleErr) {
      logger.info(`[Node:GatherPlanContext] plan-rules emit skipped — ${_ruleErr.message}`);
    }
  }

  if (isLocalMultiEntityTask(_gatherMsg) || isLocalMultiEntityTask(state.originalMessage || '')) {
    logger.info(`[Node:GatherPlanContext] Local multi-entity shape → needs_plan escalation (no grill): "${_gatherMsg.slice(0, 80)}"`);
    return {
      ...state,
      planGatheringComplete: true,
      _needsPlan: {
        reason: 'local_multi_entity',
        seedPrompt: _gatherMsg,
        refs: extractContextRefs(_gatherMsg),
        gatheredContext: (state.planGatheringAnswers || []),
      },
    };
  }

  // ── needs_plan escalation — no deterministic coverage ──────────────────────
  // Coverage check: nothing deterministic claims this task — no compiled
  // template plan, no cached/reused plan, no pinned tool. Rather than letting
  // the LLM planner silently improvise (and grill for it), escalate to
  // comms-graph planning mode, which AUTHORS a named reusable plan — the
  // user-skill surface. Escape: a re-handoff carrying _allowPlannerFallback
  // (user declined the planning lane / "just run it") skips this gate.
  if (state.intent?.type === 'command_automate'
      && !state._allowPlannerFallback
      && !(Array.isArray(state._deterministicPlan) && state._deterministicPlan.length > 0)
      && !(Array.isArray(state._skillPlan) && state._skillPlan.length > 0)
      && !state._pinnedAgent
      && !state._planTask
      && !state.recoveryContext
      && !state.isMultiIntent
      && !(state.planGatheringAnswers || []).length
      && !state._taskClassification?.isBrowseOnly
      // Seeded RouteDecision envelope says the task is a single concrete
      // deliverable (local file/system/query) — the bounded planner handles
      // it; authoring a named plan here just stalls it (observed: "give me
      // code for hello world in python" → 96s planning + 2 questions).
      && state._taskClassification?.planShape !== 'single') {
    logger.info(`[Node:GatherPlanContext] No deterministic coverage → needs_plan escalation (no grill): "${_gatherMsg.slice(0, 80)}"`);
    return {
      ...state,
      planGatheringComplete: true,
      _needsPlan: {
        reason: 'no_skill_coverage',
        seedPrompt: _gatherMsg,
        refs: extractContextRefs(_gatherMsg),
        gatheredContext: (state.planGatheringAnswers || []),
      },
    };
  }

  // ── Grill-Me Phase B: batched questioning path ──────────────────────────────
  // Runs BEFORE the deterministic bypass gate: under grill mode the gate's
  // narrow slot-filling signals (needsClarification=false) wrongly skip
  // open-ended prompts ("start a fishing project") that the grill loop's
  // failure-risk lens would question. The grill loop has its own cheap
  // fast-decision exit for fully-specified tasks.
  // Falls back to legacy if the grill loop fails for any reason.
  // Deterministic fast-path skips the grill entirely — a force-classified
  // plan has verbatim validated args; there is nothing to question.
  // ── Nav/browse skip ──────────────────────────────────────────────────────
  // Fully-specified named-service tasks ("open chatgpt", "check my gmail",
  // "go to youtube") have nothing to clarify — the grill's NEED_AUTH route-
  // confirmation just stalls them (10min wait, queue-serialized). Landing on
  // the site — even a login page — IS the correct outcome for nav work.
  const _tcNav = state._taskClassification || {};
  if (GRILL_MODE && (_tcNav.isBrowseOnly === true
      || (_tcNav.newDestination === true && !!_tcNav.targetService && _tcNav.needsClarification !== true))) {
    logger.info(`[Node:GatherPlanContext] Grill skipped — fully-specified nav/browse task (service=${_tcNav.targetService || '-'})`);
    return { ...state, planGatheringComplete: true, planGatheringSkipped: true };
  }
  if (GRILL_MODE && !(Array.isArray(state._deterministicPlan) && state._deterministicPlan.length > 0)) {
    try {
      logger.info('[Node:GatherPlanContext] Grill-Me mode enabled — running batched Q&A loop');
      return await _runGrillLoop(state, logger);
    } catch (grillErr) {
      logger.warn(`[Node:GatherPlanContext] Grill-Me loop failed (${grillErr.message}) — falling back to legacy loop`);
      // Fall through to legacy loop
    }
  }

  // ── Deterministic bypass gate (legacy path only) ────────────────────────────
  // Skip clarification entirely when the task is fully specified. This avoids
  // the LLM readiness call for the common case where classifyTask +
  // resolveAgent + preflight already determined nothing is missing.
  if (_shouldBypassGather(state)) {
    logger.info('[Node:GatherPlanContext] Bypass — task fully specified (needsClarification=false, no agent question, no unauthed agents)');
    return { ...state, planGatheringComplete: true, planGatheringSkipped: true };
  }

  // ── Inject follow-up target into resolvedMessage for downstream nodes ────────
  const tc = state._taskClassification || {};
  // iso_* sessions are context-isolated — no prior-turn injection.
  const _isIsoSession = String(state.context?.sessionId || state.resolvedSessionId || '').startsWith('iso_')
    || state.resolvedSelfContext?._isIsoSession === true;
  let baseMsg = resolvedMessage || message || '';
  if (!_isIsoSession && tc.isFollowUp && tc.followUpTarget && !tc.isScreenFollowUp &&
      !baseMsg.includes('(Context from prior turn:')) {
    // A resolved literal path is a BINDING, not context — "that file" must
    // resolve to it and no other path in conversation history may substitute
    // (observed: planner appended to a Desktop file from an older turn while
    // followUpTarget correctly said /tmp/e2e/notes.txt — nearly wrote to a
    // real user file).
    const _isPathTarget = /^\/|~\/|^\.\.?\\?\//.test(String(tc.followUpTarget).trim());
    baseMsg = _isPathTarget
      ? `${baseMsg}\n\n(Resolved referent — "that file"/"it" refers to exactly ${tc.followUpTarget}. Use this path verbatim; ignore other file paths from earlier turns.)`
      : `${baseMsg}\n\n(Context from prior turn: ${tc.followUpTarget})`;
    logger.info(`[Node:GatherPlanContext] Follow-up target injected: "${tc.followUpTarget}"${_isPathTarget ? ' (binding path)' : ''}`);
  }

  const originalMsg = state.originalMessage || state.message || baseMsg;
  const priorAnswers = Array.isArray(state.planGatheringAnswers) ? state.planGatheringAnswers : [];
  const currentRound = typeof state.planGatheringRound === 'number' ? state.planGatheringRound : 0;
  const gatherAnswerCallback = state.gatherAnswerCallback || null;
  const answers = [...priorAnswers];
  let round = currentRound;
  let authRound = 0; // separate counter — auth sign-ins don't consume Q&A rounds

  // ── Inline Q&A loop (max MAX_ROUNDS) ─────────────────────────────────────────
  while (round < MAX_ROUNDS) {
    if (state.abortSignal?.aborted) {
      logger.info('[Node:GatherPlanContext] Aborted — exiting gather loop without asking further questions');
      return state;
    }
    if (progressCallback) progressCallback({ type: 'thinking', message: 'Checking task details…' });
    logger.info(`[Node:GatherPlanContext] Round ${round + 1}/${MAX_ROUNDS} — checking clarity for: "${baseMsg.slice(0, 80)}"`);

    // ── Fast number-based decision (COMPLETE/NEED_QUESTION/NEED_AUTH) ────────
    // Call the light model with "return ONLY a single number" to get a fast verdict.
    // If COMPLETE (0), return immediately — skip the 80-token JSON generation.
    // If NEED_QUESTION (1) or NEED_AUTH (2), run the full JSON generation to get
    // the question text and/or authAgentId.
    const _fastDecision = await _askLLMDecision(llmBackend, baseMsg, originalMsg, answers, state.conversationHistory || [], state.resolvedSelfContext || null, state.preflightResult || null, logger, state._taskClassification || null, state, makeAskDecision(state.mcpAdapter));
    let result;
    if (_fastDecision === 0) {
      logger.info('[Node:GatherPlanContext] Fast decision: COMPLETE — skipping full JSON generation');
      result = { complete: true };
    } else {
      logger.info(`[Node:GatherPlanContext] Fast decision: ${_fastDecision === 1 ? 'NEED_QUESTION' : 'NEED_AUTH'} — running full JSON generation`);
      result = await _askLLM(llmBackend, baseMsg, originalMsg, answers, state.conversationHistory || [], state.resolvedSelfContext || null, state.preflightResult || null, logger, state._taskClassification || null, state, makeAskDecision(state.mcpAdapter));
    }

    // Defensive override: if the LLM returned an auth question for an agent that
    // preflight already marked as authed, treat the task as complete. This prevents
    // repeated sign-in prompts after the user has already authenticated.
    if (!result.complete && (result.authAgentId || result.question)) {
      const _agents = state.preflightResult?.agents || [];
      const _mentionedId = (result.authAgentId || '').replace('.agent', '').toLowerCase();
      const _questionLower = (result.question || '').toLowerCase();

      // Does the question reference any agent that is actually unauthed?
      const _matchingUnauthedAgent = _agents.find(a =>
        a.authed === false &&
        (a.type === 'browser' || a.type === 'cli') &&
        (
          a.agentId.replace('.agent', '').toLowerCase() === _mentionedId ||
          _questionLower.includes(a.agentId.replace('.agent', '').toLowerCase())
        )
      );

      // If no matching unauthed agent exists, the LLM is hallucinating an auth requirement
      if (!_matchingUnauthedAgent) {
        logger.warn(`[Node:GatherPlanContext] LLM asked auth question for ${result.authAgentId || result.question}, but no matching unauthed agent in preflight — overriding to complete=true`);
        result.complete = true;
      }
    }

    if (result.complete) {
      let enriched = baseMsg;
      if (answers.length > 0) {
        enriched = `${enriched}\n[Additional context: ${answers.map(qa => `${qa.question}: ${qa.answer}`).join('; ')}]`;
        logger.info(`[Node:GatherPlanContext] Complete — enriched with ${answers.length} answer(s)`);
      } else {
        logger.info('[Node:GatherPlanContext] Task fully specified — passing through');
      }
      return { ...state, resolvedMessage: enriched, planGatheringComplete: true, planGatheringRound: round, planGatheringAnswers: answers };
    }

    const question = result.question || 'Could you provide more details about this task?';
    logger.info(`[Node:GatherPlanContext] Asking Q${round + 1}: "${question}"`);

    // ── Auth-action card: if LLM returned authAgentId, match against preflightResult
    // and emit gather_auth_action instead of a plain text question so the UI can
    // show actionable sign-in / open-agents-tab buttons.
    const _authAgentId = result.authAgentId || null;
    const _agents = state.preflightResult?.agents || [];
    // Normalize both sides — strip .agent suffix so "gmail" matches "gmail.agent" and vice versa
    const _normalizedAuthId = (_authAgentId || '').replace('.agent', '').toLowerCase();
    const _unauthedAgent = _normalizedAuthId
      ? _agents.find(a => a.agentId.replace('.agent', '').toLowerCase() === _normalizedAuthId && a.authed === false)
      : _agents.find(a => a.authed === false && (a.type === 'browser' || a.type === 'cli') &&
          question.toLowerCase().includes(a.agentId.replace('.agent', '').toLowerCase()));

    if (_unauthedAgent && progressCallback) {
      const _authType = _unauthedAgent.type === 'cli' ? 'cli_token' : (_unauthedAgent.sessionStale ? 'browser_reauth' : 'browser_oauth');
      const _actions = _unauthedAgent.type === 'browser'
        ? [
            { label: `Sign in to ${_unauthedAgent.agentId.replace('.agent', '')}`, value: 'auth_browser', primary: true },
            { label: 'Use a different service', value: 'use_api', primary: false },
          ]
        : [
            { label: 'Open Agents tab to add credentials', value: 'open_agents_tab', primary: true },
            { label: 'Use a different service', value: 'use_api', primary: false },
          ];
      logger.info(`[Node:GatherPlanContext] Auth-action card for ${_unauthedAgent.agentId} (${_authType})`);
      if (progressCallback) progressCallback({
        type: 'gather_auth_action',
        question,
        agentId: _unauthedAgent.agentId,
        agentType: _unauthedAgent.type,
        authType: _authType,
        iconUrl: _unauthedAgent.iconUrl || null,
        startUrl: _unauthedAgent.startUrl || null,
        actions: _actions,
        source: 'gatherPlanContext',
      });
    } else {
      if (progressCallback) progressCallback({ type: 'ask_user', question, source: 'gatherPlanContext' });
    }

    if (!gatherAnswerCallback) {
      logger.warn('[Node:GatherPlanContext] No gatherAnswerCallback — passing through');
      return { ...state, resolvedMessage: baseMsg, planGatheringComplete: true, planGatheringSkipped: true };
    }

    try {
      const answer = await gatherAnswerCallback(question);
      if (answer === 'authenticated') {
        // User completed sign-in — mark only this specific agent as authed so the next
        // LLM round no longer sees it in UNAUTHENTICATED AGENTS. Other agents remain
        // unauthed and will each get their own sequential prompt.
        const agentLabel = _unauthedAgent?.agentId?.replace('.agent', '') || 'the service';
        logger.info(`[Node:GatherPlanContext] Auth completed for ${agentLabel} (authRound ${authRound + 1}) — re-checking task readiness`);
        if (state.preflightResult?.agents && _unauthedAgent) {
          const idx = state.preflightResult.agents.findIndex(
            a => a.agentId.toLowerCase() === _unauthedAgent.agentId.toLowerCase()
          );
          if (idx >= 0) state.preflightResult.agents[idx] = { ...state.preflightResult.agents[idx], authed: true };
        }
        // Persist auth in preflight's session-level cache so subsequent StateGraph runs
        // (e.g. follow-up prompts) don't re-trigger the sign-in card.
        if (_unauthedAgent) markAgentAuthed(_unauthedAgent.agentId);
        // Inject into priorQA so LLM sees explicit auth confirmation next round
        answers.push({ question, answer: `authenticated — ${agentLabel} is now signed in` });
        if (progressCallback) progressCallback({ type: 'gather_answer_received' });
        authRound++;
        if (authRound >= MAX_AUTH_ROUNDS) break; // safety ceiling
        // Do NOT increment round — auth doesn't count against Q&A budget
        continue;
      } else if (answer) {
        answers.push({ question, answer });
        logger.info(`[Node:GatherPlanContext] Answer Q${round + 1}: "${String(answer).slice(0, 80)}"`);
        if (progressCallback) progressCallback({ type: 'gather_answer_received' });
      } else {
        logger.warn(`[Node:GatherPlanContext] No answer for Q${round + 1} — proceeding`);
        break;
      }
    } catch (err) {
      logger.warn(`[Node:GatherPlanContext] gatherAnswerCallback threw: ${err.message} — proceeding`);
      break;
    }
    round++;
  }

  let enriched = baseMsg;
  if (answers.length > 0) {
    enriched = `${enriched}\n[Additional context: ${answers.map(qa => `${qa.question}: ${qa.answer}`).join('; ')}]`;
  }
  return { ...state, resolvedMessage: enriched, planGatheringComplete: true, planGatheringRound: round, planGatheringAnswers: answers };
};

// ─────────────────────────────────────────────────────────────────────────────
// Grill-Me Phase B: memory-first batched questioning
// ─────────────────────────────────────────────────────────────────────────────

const GRILL_SYSTEM_PROMPT = `You are a task readiness griller for a desktop automation system.

Your job: given a user's request, what's already known (memory, probes, route decision), and prior clarifications, decide whether the task is ready to execute — or whether ANY missing, ambiguous, or unclear detail could cause the task to fail, produce wrong results, or force the system to guess.

Think like a careful engineer about to hand this task to an autonomous agent. Ask yourself: "Is there anything at all — no matter how small — that could cause confusion, ambiguity, or failure?" If yes, ask about it now. A redundant question is far cheaper than a failed or wrong execution.

Respond with ONLY valid JSON in exactly this shape:
{
  "complete": false,
  "requiredInputs": [
    { "name": "<input_slot>", "why": "<why needed>", "memoryQuery": "<search query for user-memory>" }
  ],
  "questions": [
    {
      "id": "q1",
      "text": "<question text, 15 words max>",
      "type": "confirm" | "text" | "choice",
      "options": [{ "label": "<short>", "value": "<value>", "primary": true|false, "description": "<optional>" }],
      "freeText": true|false,
      "memoryResolved": true|false,
      "memoryText": "<factual statement to store in memory if user confirms>",
      "memoryTextTemplate": "<factual statement with {answer} placeholder, for free-text questions>"
    }
  ],
  "routeConfirmation": {
    "service": "<service name>",
    "route": "<route from ROUTE DECISION>",
    "reason": "<human-readable reason>",
    "question": "<confirmation question, 12 words max>"
  }
}
OR: {"complete": true} when everything is resolved and the task can execute without guessing.

Failure-risk categories — ask a question when ANY of these apply:
- Ambiguous file, folder, or resource name: a bare name with no extension and no path (e.g. "UnifiedOverlay", "the readme", "the config file") where the system would have to guess which file you mean. Ask for the exact path or extension.
- A filename that could match multiple files in the project (e.g. "index" with no extension when several index.* files exist).
- Messaging tasks with no recipient.
- Scheduling tasks with no time or frequency.
- Scheduling tasks with no notification/delivery method (macOS notification, ThinkDrop in-app alert, email, text message, write to file).
- A service is named but multiple equally valid routes exist and the user gave no hint.
- Any other detail whose absence would force the system to guess, retry, or fail.

Rules:
- When in doubt, ASK. A redundant question is far cheaper than a failed or wrong execution.
- On round 1, return {"complete": true} ONLY if you are confident the task can execute without any guessing. If any failure-risk category applies, emit a question.
- Include routeConfirmation if a ROUTE DECISION is provided and hasn't been confirmed yet — but do NOT let it crowd out other questions. Batch it with any other questions in the same round.
- For each requiredInput, the system has already run memoryQuery and attached results in MEMORY RESULTS. If memory found enough data, set memoryResolved:true and ask a CONFIRMATION question (e.g. "I found N songs in your memory. Use these?"). If memory found nothing or too little, ask a from-scratch question.
- CONFIRMATION questions (memoryResolved:true OR type "confirm") MUST have at least 2 options OR set freeText:true. Always give the user a way to accept the suggested value AND a way to reject or type a different value. For example: [{ "label": "Yes", "value": "<suggested value>", "primary": true }, { "label": "No, use different", "value": "use_different" }] with "freeText": true.
- BATCH AGGRESSIVELY: Ask ALL questions you need answered in ONE batch — even if some answers might influence other questions' context. The user can answer them all at once. Do NOT split related questions across multiple rounds.
- Questions about the same topic (e.g., playlist name, genre, artists, songs) MUST be in the same batch — never ask them one at a time.
- Only defer a question to a later round if it TRULY cannot be asked without a prior answer (e.g., "Which specific album by [artist]?" when you don't know the artist yet). Even then, prefer asking "Which artist and album?" as one question.
- NEVER ask about things the system can look up (timezone, credentials, installed apps, auth status — these are in PROBE RESULTS).
- NEVER ask which page/site/tab/URL/document/file the task refers to when an ACTIVE SURFACE block is present — the deictic referent ("this page", "on my screen", "here", "this file") is ALREADY RESOLVED to that surface. The browser lane reads the active page directly; screen_intelligence reads the frontmost app.
- NEVER ask about things already answered in PRIOR CLARIFICATIONS. Every entry in PRIOR CLARIFICATIONS is a SETTLED answer — do NOT re-ask it, even with different wording.
- PINNED CAPABILITY: if a PINNED CAPABILITY block is present, the execution tool is already selected — NEVER ask which service/app/channel/provider/tool to use. Only ask about task-specific gaps the tool can't supply (e.g. a recipient's phone number).
- SERVICE CHOICE questions: if a question asks which service/tool/channel/provider/way to accomplish the task, mark it "serviceChoice": true and set "capabilityQuery" to the core action (e.g. "send a text message"). DO NOT invent options for these — the system populates real CLI/API/MCP candidates. Any other question type keeps normal options.
- If a PRIOR CLARIFICATION answer starts with "yes —", it is a CONFIRMED answer — do NOT ask that question again.
- If the ROUTE DECISION block is empty or all routes are marked [CONFIRMED], do NOT include a routeConfirmation. Confirmed routes are locked in.
- If ALL failure-risk categories are clear and all routes are confirmed, return {"complete": true}.
- Questions should be concise (15 words max). Options should be short labels.
- memoryText/memoryTextTemplate: a clean factual statement for future memory storage. Example: "User's preferred <app-name> playlist name is '{answer}'". This will be stored as type 'gather_clarification' so future tasks can find it.
- Max 5 questions per batch.
- CRITICAL: If type is "confirm" or "choice" and you provide NO options, you MUST set "freeText": true. A question with no options and freeText:false is unanswerable.
- A confirm question like "Use X?" should look like: "options": [{ "label": "Yes", "value": "<use this>", "primary": true }, { "label": "No", "value": "no" }] and "freeText": false.
- NEVER emit a question with type "confirm" and an empty options array unless freeText is true.`;

/**
 * Phase B1: Search user-memory for each required input slot.
 * @param {array} requiredInputs - [{ name, memoryQuery }] from the LLM
 * @param {object} mcpAdapter
 * @param {string} userId
 * @param {object} logger
 * @returns {Promise<object>} { slotName: { found: number, snippets: string[] } }
 */
async function _resolveTaskInputsFromMemory(requiredInputs, mcpAdapter, userId, logger) {
  if (!requiredInputs || requiredInputs.length === 0) return {};
  const results = {};
  await Promise.all(requiredInputs.map(async (input) => {
    if (!input.memoryQuery) {
      results[input.name] = { found: 0, snippets: [] };
      return;
    }
    try {
      const res = await mcpAdapter.callService('user-memory', 'memory.search', {
        query: input.memoryQuery,
        userId,
        limit: 10,
        filters: {},
      }).catch(() => null);
      const data = res?.data || res;
      const hits = Array.isArray(data?.results) ? data.results : [];
      const snippets = hits.slice(0, 5).map(h => h.text || h.content || '').filter(t => t.length > 5);
      results[input.name] = { found: snippets.length, snippets };
      logger.info(`[Node:GatherPlanContext:Grill] Memory search for "${input.memoryQuery}" → ${snippets.length} hits`);
    } catch (e) {
      results[input.name] = { found: 0, snippets: [] };
      logger.debug(`[Node:GatherPlanContext:Grill] Memory search failed for "${input.memoryQuery}": ${e.message}`);
    }
  }));
  return results;
}

/**
 * Phase B2: Ask the LLM to generate a batch of questions (the frontier).
 */
async function _askLLMBatch(llmBackend, userMsg, originalMsg, priorQA, conversationHistory, resolvedSelfContext, preflightResult, routeDecision, memoryResults, logger, taskClassification, pinnedAgent, state = null) {
  const priorBlock = priorQA.length > 0
    ? '\n\nPRIOR CLARIFICATIONS:\n' + priorQA.map(qa => {
        const displayAnswer = qa.confirmed ? `yes — ${qa.answer}` : qa.answer;
        return `Q: ${qa.question}\nA: ${displayAnswer}`;
      }).join('\n')
    : '';

  const isFollowUp = !!(taskClassification?.isFollowUp);
  const recentCtx = formatHistoryTurns(conversationHistory || [], { isFollowUp, maxTurns: 6 });
  const historyBlock = recentCtx ? `\n\nRECENT CONVERSATION:\n${recentCtx}` : '';

  // Route decision block — show both pending (need user confirmation) and
  // confirmed routes so the LLM knows which routes are locked in and doesn't
  // re-generate routeConfirmation questions for them.
  const unconfirmedRoutes = routeDecision
    ? Object.entries(routeDecision).filter(([_, rd]) => !rd.confirmed)
    : [];
  const confirmedRoutes = routeDecision
    ? Object.entries(routeDecision).filter(([_, rd]) => rd.confirmed)
    : [];
  const routeBlock = (unconfirmedRoutes.length > 0 || confirmedRoutes.length > 0)
    ? '\n\nROUTE DECISION (from preflight probes — confirmed routes are locked in, do NOT re-confirm them):\n' +
      unconfirmedRoutes.map(([svc, rd]) =>
        `- ${svc}: route=${rd.route}, reason="${rd.reason}" [PENDING — confirm with user]`
      ).join('\n') +
      (unconfirmedRoutes.length > 0 && confirmedRoutes.length > 0 ? '\n' : '') +
      confirmedRoutes.map(([svc, rd]) =>
        `- ${svc}: route=${rd.route}, reason="${rd.reason}" [CONFIRMED]`
      ).join('\n')
    : '';

  // Memory results block
  const memoryBlock = memoryResults && Object.keys(memoryResults).length > 0
    ? '\n\nMEMORY RESULTS (already searched — use these, don\'t re-ask):\n' +
      Object.entries(memoryResults).map(([slot, mr]) =>
        `- ${slot}: ${mr.found} hit(s)${mr.snippets.length > 0 ? ` — ${mr.snippets.slice(0, 3).join(' | ').slice(0, 200)}` : ''}`
      ).join('\n')
    : '';

  // Unauthed agents (for auth questions)
  const unauthedAgents = (preflightResult?.agents || [])
    .filter(a => a.authed === false && (a.type === 'browser' || a.type === 'cli'))
    .map(a => `- ${a.agentId} [NEEDS AUTH]`);
  const unauthedBlock = unauthedAgents.length > 0
    ? `\n\nUNAUTHENTICATED AGENTS:\n${unauthedAgents.join('\n')}`
    : '';

  // Capability pin — when the selector already bound a tool/agent, the service
  // choice is locked. The grill must not re-ask it (observed: a task pinned to
  // messages.app.agent still got "which texting service?").
  const pinBlock = pinnedAgent
    ? `\n\nPINNED CAPABILITY: ${pinnedAgent.id}${pinnedAgent.reason ? ` — ${pinnedAgent.reason}` : ''} [LOCKED — the tool is already chosen]`
    : '';

  const _surfaceBlock = state ? _liveSurface(state).block : '';
  const prompt = `REQUEST: "${originalMsg}"
TASK: "${userMsg}"${pinBlock}${priorBlock}${historyBlock}${routeBlock}${memoryBlock}${unauthedBlock}${_surfaceBlock}

Generate the frontier of questions for this task.`;

  try {
    const raw = await llmBackend.generateAnswer(prompt, { query: prompt, context: { systemInstructions: GRILL_SYSTEM_PROMPT } }, { maxTokens: 600, temperature: 0, taskType: 'super-heavy' });
    const text = (typeof raw === 'string' ? raw : raw?.text || raw?.content || '').trim();
    const parsed = parseLlmJson(text, logger, 'Node:GatherPlanContext:Grill');
    if (!parsed) {
      logger.warn(`[Node:GatherPlanContext:Grill] No JSON in LLM response: "${text.slice(0, 100)}" — treating as complete`);
      return { complete: true };
    }
    if (typeof parsed.complete !== 'boolean' && !parsed.questions) throw new Error('invalid response shape');

    // Post-process: ensure every question has at least one answerable control.
    // The LLM sometimes emits confirmation questions with no options and freeText:false,
    // which leaves the UI with no input field — only Cancel/Next buttons.
    if (Array.isArray(parsed.questions)) {
      for (const q of parsed.questions) {
        const _hasOptions = Array.isArray(q.options) && q.options.length > 0;
        const _hasFreeText = q.freeText === true;
        const _isText = q.type === 'text';

        if (_isText) {
          // Text questions must have freeText true
          q.freeText = true;
        } else if ((q.type === 'confirm' || q.type === 'choice') && !_hasOptions && !_hasFreeText) {
          // Confirmation/choice with no options and no free text — coerce to text
          q.type = 'text';
          q.freeText = true;
          q.options = undefined;
          logger.warn(`[Node:GatherPlanContext:Grill] question ${q.id} had no options/freeText — coerced to text`);
        } else if (q.type === 'confirm' && _hasOptions && q.options.length === 1) {
          // A single-option confirm is unanswerable — add a "No" option
          q.options.push({ label: 'No / different', value: 'no', primary: false });
          logger.warn(`[Node:GatherPlanContext:Grill] question ${q.id} had only 1 option — added "No / different"`);
        }

        // Ensure every option has a non-empty value/label
        if (Array.isArray(q.options)) {
          for (let i = 0; i < q.options.length; i++) {
            const opt = q.options[i];
            if (opt.value == null || String(opt.value).trim() === '') {
              opt.value = String(opt.label || `opt-${i}`);
            }
            if (opt.label == null || String(opt.label).trim() === '') {
              opt.label = String(opt.value || `Option ${i + 1}`);
            }
          }
        }
      }
    }

    return parsed;
  } catch (err) {
    logger.warn(`[Node:GatherPlanContext:Grill] LLM call failed (${err.message}) — passing through`);
    return { complete: true };
  }
}

/**
 * Phase B5: Record gather answers to user-memory as clean factual statements.
 * Fire-and-forget — doesn't block planning.
 */
async function _recordGatherAnswersToMemory(questions, answers, mcpAdapter, userId, logger, abortSignal = null) {
  if (!questions || !answers || !mcpAdapter) return;
  if (abortSignal?.aborted) return; // run was cancelled — don't persist stale answers
  for (const q of questions) {
    let answer = answers[q.id];
    if (answer == null) continue;
    // Coerce to string — answers may arrive as numbers/booleans from the UI
    // and .startsWith would throw TypeError on non-strings.
    answer = String(answer).trim();
    if (!answer || answer.startsWith('route_')) continue; // skip route confirmations
    let memoryText = q.memoryText || q.memoryTextTemplate;
    if (!memoryText) continue;
    if (memoryText.includes('{answer}')) {
      memoryText = memoryText.replace(/\{answer\}/g, answer);
    }
    // If memoryText is a fixed statement (confirm questions), only store if user confirmed
    const _confirmValue = q.options?.[0]?.value != null ? String(q.options[0].value) : '';
    if (q.memoryText && answer !== _confirmValue) continue;
    try {
      await mcpAdapter.callService('user-memory', 'memory.store', {
        text: memoryText,
        type: 'gather_clarification',
        userId,
        tags: ['gather', 'clarification'],
      }).catch(() => {});
      logger.info(`[Node:GatherPlanContext:Grill] Recorded to memory: "${memoryText.slice(0, 80)}"`);
    } catch (e) {
      logger.debug(`[Node:GatherPlanContext:Grill] memory.store failed: ${e.message}`);
    }
  }
}

/**
 * Phase B3: Run the batched Q&A loop (grill mode).
 */
async function _runGrillLoop(state, logger) {
  const { intent, message, resolvedMessage, llmBackend, mcpAdapter } = state;
  const progressCallback = state.progressCallback || null;
  const gatherAnswerCallback = state.gatherAnswerCallback || null;
  const userId = state.context?.userId || 'local_user';

  const tc = state._taskClassification || {};
  // iso_* sessions are context-isolated — no prior-turn injection.
  const _isIsoSession = String(state.context?.sessionId || state.resolvedSessionId || '').startsWith('iso_')
    || state.resolvedSelfContext?._isIsoSession === true;
  let baseMsg = resolvedMessage || message || '';
  if (!_isIsoSession && tc.isFollowUp && tc.followUpTarget && !tc.isScreenFollowUp &&
      !baseMsg.includes('(Context from prior turn:')) {
    const _isPathTarget = /^\/|~\/|^\.\.?\\?\//.test(String(tc.followUpTarget).trim());
    baseMsg = _isPathTarget
      ? `${baseMsg}\n\n(Resolved referent — "that file"/"it" refers to exactly ${tc.followUpTarget}. Use this path verbatim; ignore other file paths from earlier turns.)`
      : `${baseMsg}\n\n(Context from prior turn: ${tc.followUpTarget})`;
  }
  const originalMsg = state.originalMessage || state.message || baseMsg;
  const priorAnswers = Array.isArray(state.planGatheringAnswers) ? state.planGatheringAnswers : [];
  const answers = [...priorAnswers];
  const routeDecision = state.routeDecision || state.preflightResult?.routeDecision || {};

  // ── Auto-confirm single-route mandates ────────────────────────────────────
  // When preflight determined only one viable route exists for a service (e.g.
  // spotify → browser), there is nothing for the user to choose — confirm it
  // automatically so the grill loop doesn't ask a redundant route confirmation.
  // This was previously masked because the old JSON parser failed on the grill
  // LLM output (returning {complete:true}), skipping the route confirmation
  // entirely. With parseLlmJson now succeeding, the confirmation is asked but
  // the fragile matching failed to mark it confirmed, causing an infinite loop.
  const _mandate = state.preflightResult?.singleRouteMandate || {};
  for (const [svc, m] of Object.entries(_mandate)) {
    // Try exact match first
    if (routeDecision[svc] && !routeDecision[svc].confirmed) {
      routeDecision[svc] = { ...routeDecision[svc], confirmed: true };
      logger.info(`[Node:GatherPlanContext:Grill] Auto-confirmed single-route mandate for ${svc}: ${m.route}`);
      continue;
    }
    // Fallback: match by prefix. singleRouteMandate keys are often more specific
    // (e.g. "google_calendar") than routeDecision keys (e.g. "google" from
    // taskClassification.targetService). Match when the mandate key starts with
    // the routeDecision key + "_" so "google_calendar" matches "google".
    const _svcNorm = svc.toLowerCase().replace(/\.agent$/, '');
    let _matched = false;
    for (const [rdKey, rd] of Object.entries(routeDecision)) {
      if (rd.confirmed) continue;
      const _rdNorm = rdKey.toLowerCase().replace(/\.agent$/, '');
      if (_svcNorm === _rdNorm || _svcNorm.startsWith(_rdNorm + '_')) {
        routeDecision[rdKey] = { ...rd, confirmed: true };
        logger.info(`[Node:GatherPlanContext:Grill] Auto-confirmed single-route mandate for ${svc} → matched routeDecision key "${rdKey}": ${m.route}`);
        _matched = true;
        break;
      }
    }
    if (!_matched) {
      logger.warn(`[Node:GatherPlanContext:Grill] Could not auto-confirm single-route mandate for ${svc} — no matching routeDecision key (keys: ${Object.keys(routeDecision).join(',')})`);
    }
  }

  // ── Form-fill probe short-circuit ────────────────────────────────────────
  // "Fill out this form on my screen" — the generic grill asked blind
  // questions ("which fields?", "what email?") because nobody had scanned the
  // DOM. Probe the bound extension tab instead: form.fill.agent's read-only
  // 'probe' action enumerates the live form's fields and resolves each label
  // against user profile + memory. Three outcomes:
  //   1. probe fails / no fields → fall through to the normal grill loop.
  //   2. all fields resolved  → skip questions entirely (nothing to ask).
  //   3. missing requireds    → ONE deterministic batch card, one input per
  //      missing field — answers land in _formFillAnswers for the fill step
  //      and persist to memory via the existing Phase B5 path.
  const _FILL_FORM_GOAL_RE = /\b(?:fill|complete|enter|type)[^.]{0,40}\b(?:form|application|registration|signup|fields?)\b|\b(?:form|application|registration)\b[^.]{0,40}\b(?:fill|complete)\b/i;
  if (mcpAdapter && state._extConnected && _FILL_FORM_GOAL_RE.test(baseMsg)) {
    try {
      const _probeSession = state._extSessionHint?.sessionId || state.activeBrowserSessionId || 'ext:default';
      if (progressCallback) progressCallback({ type: 'gathering', message: 'Scanning the form on screen…' });
      const _pRes = await mcpAdapter.callService('command', 'command.automate', {
        skill: 'form.fill.agent',
        args: { action: 'probe', sessionId: _probeSession },
      }, { timeoutMs: 15000 }).catch(() => null);
      const _probe = _pRes?.data?.result || _pRes?.data || _pRes?.result || _pRes;
      if (_probe?.ok && Array.isArray(_probe.fields) && _probe.fields.length >= 2) {
        logger.info(`[Node:GatherPlanContext:Grill] form probe: ${_probe.fields.length} field(s), ${Object.keys(_probe.resolved || {}).length} resolved, ${(_probe.missing || []).length} missing (url=${String(_probe.url || '').slice(0, 80)})`);
        state._formFillProbe = _probe;
        state._formFillAnswers = {};

        // Only REQUIRED missing fields block — optional fields just go unfilled.
        const _missingRequired = (_probe.missing || []).filter(m => m.required !== false);
        if (_missingRequired.length === 0) {
          logger.info('[Node:GatherPlanContext:Grill] form probe: all required values resolved from memory — skipping questions');
          const _enriched = `${baseMsg}\n(Form on the live page was pre-scanned: ${Object.keys(_probe.resolved || {}).length} field value(s) already resolved from your profile/memory. Fill it — do NOT submit.)`;
          return { ...state, resolvedMessage: _enriched, planGatheringComplete: true, planGatheringRound: 0, planGatheringAnswers: answers, _formFillProbe: _probe, _formFillAnswers: {} };
        }

        if (gatherAnswerCallback) {
          const questions = _missingRequired.slice(0, 8).map((m) => ({
            id: `q_ff_${m.key}`,
            text: `The form asks for "${m.label}" — what should I use?`,
            type: 'text',
            freeText: true,
            memoryResolved: false,
            memoryText: `The user's ${String(m.key).replace(/^self:/, '').replace(/_/g, ' ')} is {answer}`,
            memoryTextTemplate: `The user's ${String(m.key).replace(/^self:/, '').replace(/_/g, ' ')} is {answer}`,
          }));
          const batchId = `grill_formfill_${Date.now()}`;
          logger.info(`[Node:GatherPlanContext:Grill] form probe: asking ${questions.length} missing field value(s) (batch ${batchId})`);
          const batchAnswers = await gatherAnswerCallback({ batch: true, batchId, questions });
          if (batchAnswers && Object.keys(batchAnswers).length > 0) {
            for (const q of questions) {
              const ans = batchAnswers[q.id];
              const key = q.id.replace(/^q_ff_/, '');
              if (ans && String(ans).trim()) {
                answers.push({ question: q.text, answer: ans, confirmed: true });
                state._formFillAnswers[key] = String(ans).trim();
              }
            }
            // Persist to memory (fire-and-forget Phase B5 semantics)
            _recordGatherAnswersToMemory(questions, batchAnswers, mcpAdapter, userId, logger, state.abortSignal).catch(() => {});
          } else {
            logger.warn('[Node:GatherPlanContext:Grill] form-fill batch returned empty — proceeding with resolved values only');
          }
        }
        const _enriched = answers.length
          ? `${baseMsg}\n[Additional context: ${answers.map(qa => `${qa.question}: ${qa.answer}`).join('; ')}]`
          : baseMsg;
        return { ...state, resolvedMessage: _enriched, planGatheringComplete: true, planGatheringRound: 0, planGatheringAnswers: answers, _formFillProbe: _probe, _formFillAnswers: state._formFillAnswers };
      }
      logger.info(`[Node:GatherPlanContext:Grill] form probe: ${_probe?.ok ? 'no form detected' : `failed (${_probe?.error || 'unavailable'})`} — continuing normal grill`);
    } catch (e) {
      logger.warn(`[Node:GatherPlanContext:Grill] form probe threw (${e.message}) — continuing normal grill`);
    }
  }

  let round = 0;
  let batchCounter = 0;
  let memoryResults = {}; // populated on round 0, used to substitute confirmation answers
  let _lastRouteConfirmKey = null; // tracks repeated route confirmations for loop guard

  while (round < GRILL_MAX_ROUNDS) {
    if (state.abortSignal?.aborted) {
      logger.info('[Node:GatherPlanContext:Grill] Aborted — exiting grill loop without asking further questions');
      return state;
    }
    if (progressCallback) progressCallback({ type: 'gathering', message: 'Checking task details…' });
    logger.info(`[Node:GatherPlanContext:Grill] Round ${round + 1}/${GRILL_MAX_ROUNDS} — checking clarity for: "${baseMsg.slice(0, 80)}"`);

    // ── needs_plan escalation — grill is not converging on a plan-shaped task ──
    // Past round 2 on an anchored iterate-and-act prompt, another question
    // batch is noise: enumeration IS the task. Hand the gathered context back
    // to comms-graph planning instead of asking again.
    if (round >= 2 && isLocalMultiEntityTask(baseMsg)) {
      logger.info(`[Node:GatherPlanContext:Grill] Round ${round + 1} on local multi-entity task — escalating to planning with ${answers.length} gathered answer(s)`);
      return {
        ...state,
        planGatheringComplete: true,
        planGatheringRound: round,
        planGatheringAnswers: answers,
        _needsPlan: {
          reason: 'grill_round_overflow',
          seedPrompt: `${baseMsg}${answers.length ? `\n[Already answered: ${answers.map(qa => `${qa.question}: ${qa.answer}`).join('; ')}]` : ''}`,
          refs: extractContextRefs(baseMsg),
          gatheredContext: answers,
        },
      };
    }

    // ── Fast number-based decision before the expensive batch prompt ────────
    // Ask the light model "return ONLY a single number" (0=COMPLETE, 1=NEED_QUESTION,
    // 2=NEED_AUTH). If COMPLETE, skip the batch prompt entirely — no questions to ask.
    // This prevents the Grill loop from inventing questions for fully-specified tasks.
    const _fastDecision = await _askLLMDecision(
      llmBackend, baseMsg, originalMsg, answers,
      state.conversationHistory || [], state.resolvedSelfContext || null,
      state.preflightResult || null, logger, tc, state, makeAskDecision(state.mcpAdapter)
    );
    if (_fastDecision === 0) {
      logger.info('[Node:GatherPlanContext:Grill] Fast decision: COMPLETE — skipping batch prompt');
      break;
    }
    logger.info(`[Node:GatherPlanContext:Grill] Fast decision: ${_fastDecision === 1 ? 'NEED_QUESTION' : 'NEED_AUTH'} — running batch prompt`);

    // ── Scheduling short-circuit ────────────────────────────────────────────
    // For scheduling tasks (reminders, alarms, cron, recurring) that need a
    // notification/delivery method, generate the question directly — no LLM
    // batch call needed. We know exactly what to ask: "How do you want to be
    // notified?" with standard options. This avoids JSON parse failures from
    // the batch prompt and prevents irrelevant unauthed agents (e.g. gh.agent)
    // from polluting the question.
    if (tc.taskType === 'scheduling' && (tc.needsClarification || _fastDecision === 1)) {
      logger.info('[Node:GatherPlanContext:Grill] Scheduling short-circuit — generating notification method question directly');
      const schedulingResult = {
        complete: false,
        requiredInputs: [{ name: 'notification_method', why: 'User did not specify how they want to be notified', memoryQuery: 'reminder notification preference' }],
        questions: [{
          id: 'q_notif_method',
          text: 'How do you want to be notified?',
          type: 'choice',
          options: [
            { label: 'macOS notification', value: 'macos_notification', primary: true, description: 'Show a native macOS notification' },
            { label: 'ThinkDrop alert', value: 'thinkdrop_alert', primary: false, description: 'Show an in-app alert in ThinkDrop' },
            { label: 'Email', value: 'email', primary: false, description: 'Send an email notification' },
            { label: 'Text message', value: 'text', primary: false, description: 'Send a text/SMS notification' },
          ],
          freeText: true,
          memoryResolved: false,
          memoryText: 'User prefers to be notified via {answer} for reminders',
          memoryTextTemplate: 'User prefers to be notified via {answer} for reminders',
        }],
        routeConfirmation: null,
      };

      // Use the same question-processing flow as the normal grill loop
      const questions = schedulingResult.questions;
      const routeConfirmation = null;

      if (!gatherAnswerCallback) {
        logger.warn('[Node:GatherPlanContext:Grill] No gatherAnswerCallback — passing through');
        break;
      }

      const batchId = `grill_sched_${Date.now()}_${batchCounter++}`;
      logger.info(`[Node:GatherPlanContext:Grill] Asking scheduling batch ${batchId}: ${questions.length} question(s)`);

      try {
        const batchAnswers = await gatherAnswerCallback({
          batch: true,
          batchId,
          questions,
          routeConfirmation,
        });

        if (!batchAnswers || Object.keys(batchAnswers).length === 0) {
          logger.warn('[Node:GatherPlanContext:Grill] Empty scheduling batch answers — proceeding');
          break;
        }

        for (const q of questions) {
          const ans = batchAnswers[q.id];
          if (ans) {
            answers.push({ question: q.text, answer: ans });
            logger.info(`[Node:GatherPlanContext:Grill] Scheduling answer: "${q.text}" → "${String(ans).slice(0, 80)}"`);
            if (progressCallback) progressCallback({ type: 'gather_answer_received' });
          }
        }
      } catch (err) {
        logger.warn(`[Node:GatherPlanContext:Grill] Scheduling batch callback threw: ${err.message} — proceeding`);
        break;
      }

      // Inject answer into resolvedMessage and exit
      let enriched = baseMsg;
      if (answers.length > 0) {
        enriched = `${enriched}\n[Additional context: ${answers.map(qa => `${qa.question}: ${qa.answer}`).join('; ')}]`;
        logger.info(`[Node:GatherPlanContext:Grill] Scheduling complete — enriched with ${answers.length} answer(s)`);
      }
      const grilledConstraints = {
        notification_method: String(answers[0]?.answer || ''),
        question: answers[0]?.question || 'How do you want to be notified?',
      };
      return { ...state, resolvedMessage: enriched, planGatheringComplete: true, planGatheringRound: round, planGatheringAnswers: answers, grilledConstraints };
    }

    // Capability pin — when the selector already bound an agent, the service
    // choice is locked; the grill must not re-ask "which service/channel".
    const _pinnedAgent = state._pinnedAgentId
      ? { id: state._pinnedAgentId, reason: state._capabilityReason || null }
      : null;

    // B2: Ask LLM for the frontier of questions
    const result = await _askLLMBatch(
      llmBackend, baseMsg, originalMsg, answers,
      state.conversationHistory || [], state.resolvedSelfContext || null,
      state.preflightResult || null, routeDecision, null,
      logger, tc, _pinnedAgent, state
    );

    if (result.complete) {
      logger.info('[Node:GatherPlanContext:Grill] Task fully specified — passing through');
      break;
    }

    // B1: Resolve required inputs from memory (first round only)
    // Keep memoryResults accessible throughout the loop so we can substitute
    // confirmation answers ("yes") with the actual memory data.
    if (round === 0 && result.requiredInputs && mcpAdapter) {
      memoryResults = await _resolveTaskInputsFromMemory(result.requiredInputs, mcpAdapter, userId, logger);
      // Re-ask with memory results so the LLM can generate memory-informed questions
      const resultWithMemory = await _askLLMBatch(
        llmBackend, baseMsg, originalMsg, answers,
        state.conversationHistory || [], state.resolvedSelfContext || null,
        state.preflightResult || null, routeDecision, memoryResults,
        logger, tc, _pinnedAgent, state
      );
      if (!resultWithMemory.complete) {
        Object.assign(result, resultWithMemory);
      }
    }

    const questions = result.questions || [];
    let routeConfirmation = result.routeConfirmation || null;

    // ── Capability-sourced service choices ──────────────────────────────────
    // Questions marked serviceChoice ask "which way/tool to accomplish X" —
    // the LLM is told NOT to invent options (observed: a texting task offered
    // a hallucinated "browser_sms" route). Populate options from a real
    // capability search: verified CLI/API/MCP/local candidates, friction-sorted.
    for (const q of questions) {
      if (!q || q.serviceChoice !== true) continue;
      if (_pinnedAgent) {
        // Pin already locked the tool — a "which service" question is noise.
        q._drop = true;
        continue;
      }
      try {
        const _cq = String(q.capabilityQuery || baseMsg).slice(0, 300);
        const _res = await fetch('http://127.0.0.1:3007/capability.infer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: _cq }),
          signal: AbortSignal.timeout(12000),
        }).then(r => r.json()).catch(() => null);
        const _cands = Array.isArray(_res?.candidates) ? _res.candidates : [];
        if (_cands.length) {
          q.options = _cands.slice(0, 5).map(c => ({
            label: c.service || c.id,
            value: c.id,
            primary: false,
            description: [
              c.kind || c.type || '',
              c.installed ? 'installed' : 'needs setup',
              ...(Array.isArray(c.capabilities) ? c.capabilities.slice(0, 3) : []),
            ].filter(Boolean).join(' · '),
          }));
          q.freeText = true;
          logger.info(`[Node:GatherPlanContext:Grill] serviceChoice "${q.id}" — ${_cands.length} real candidates (${_cands.slice(0, 3).map(c => c.id).join(', ')})`);
        } else {
          // No verified candidates — free text so the user can still answer
          q.freeText = true;
          if (!Array.isArray(q.options) || !q.options.length) q.type = 'text';
          logger.info(`[Node:GatherPlanContext:Grill] serviceChoice "${q.id}" — no candidates, falling back to free text`);
        }
      } catch (e) {
        logger.warn(`[Node:GatherPlanContext:Grill] serviceChoice enrichment failed (${e.message}) — keeping question as-is`);
      }
    }

    // Fix B: Strip routeConfirmation if all routes are already confirmed.
    // The LLM may still emit a routeConfirmation even though the route is
    // marked [CONFIRMED] in the prompt — don't trust it, check the code state.
    if (routeConfirmation) {
      const _unconfirmed = routeDecision
        ? Object.entries(routeDecision).filter(([_, rd]) => !rd.confirmed)
        : [];
      if (_unconfirmed.length === 0) {
        logger.info('[Node:GatherPlanContext:Grill] All routes confirmed — stripping LLM routeConfirmation');
        routeConfirmation = null;
      }
    }

    // Fix B2: Infinite-loop guard for route confirmation.
    // If the LLM emits the same routeConfirmation (same service+route) as the
    // previous round after the user already accepted it, the matching code
    // failed to mark it confirmed. Force-confirm by service name lookup and
    // strip the routeConfirmation so the loop can proceed.
    if (routeConfirmation) {
      const _rcKey = `${(routeConfirmation.service || '').toLowerCase()}:${routeConfirmation.route || ''}`;
      if (_lastRouteConfirmKey && _lastRouteConfirmKey === _rcKey) {
        logger.warn(`[Node:GatherPlanContext:Grill] Route confirmation repeated (${_rcKey}) — force-confirming to break loop`);
        const _svcNorm = String(routeConfirmation.service || '').toLowerCase().replace(/\.agent$/, '');
        for (const [k, rd] of Object.entries(routeDecision)) {
          if (k.toLowerCase() === _svcNorm || k.toLowerCase().replace(/\.agent$/, '') === _svcNorm) {
            routeDecision[k] = { ...rd, confirmed: true };
            break;
          }
        }
        routeConfirmation = null;
      }
      _lastRouteConfirmKey = _rcKey;
    } else {
      _lastRouteConfirmKey = null;
    }

    // Fix C: Force complete if there are no new questions to ask and no
    // unconfirmed routes. The LLM may keep generating questions that were
    // already answered — check if any question is truly new (not already in
    // prior answers by text similarity).
    if (questions.length > 0 && answers.length > 0) {
      const _newQuestions = questions.filter(q => {
        // A question is "new" if its text doesn't match any already-answered question
        const _qText = (q.text || '').toLowerCase().trim();
        return !answers.some(a => {
          const _aText = (a.question || '').toLowerCase().trim();
          // Match by exact text or by shared keywords (>60% word overlap)
          if (_qText === _aText) return true;
          const _qWords = new Set(_qText.split(/\s+/).filter(w => w.length > 3));
          const _aWords = new Set(_aText.split(/\s+/).filter(w => w.length > 3));
          if (_qWords.size === 0 || _aWords.size === 0) return false;
          let _overlap = 0;
          for (const w of _qWords) if (_aWords.has(w)) _overlap++;
          return _overlap / Math.min(_qWords.size, _aWords.size) > 0.6;
        });
      });
      if (_newQuestions.length === 0 && !routeConfirmation) {
        logger.info(`[Node:GatherPlanContext:Grill] All ${questions.length} LLM question(s) already answered — forcing complete`);
        break;
      }
      if (_newQuestions.length === 0 && routeConfirmation) {
        // Only the route confirmation is new — keep it, drop the duplicate questions
        logger.info(`[Node:GatherPlanContext:Grill] Dropping ${questions.length} duplicate question(s), keeping route confirmation`);
        questions.length = 0;
      }
    }

    // Page/site/tab/URL/file-identity questions are unanswerable-by-design
    // when a live surface is resolved — the deictic referent IS the active
    // page/tab/file (observed: "sum up the comments on this page" → "Which
    // page are we summarizing comments from?" while the YouTube URL sat in
    // activeDocTarget). Mark them _drop even if the LLM ignored the rule.
    const _surfaceNow = _liveSurface(state);
    // A named service with a canonical start URL also makes page-identity
    // questions unanswerable-by-design — "which ChatGPT domain?" is settled by
    // the service registry (chatgpt → chatgpt.com), not by asking the user.
    let _svcHasHome = false;
    try {
      const { _serviceHomeUrl } = require('../utils/localPlanTemplates');
      _svcHasHome = !!(state._taskClassification?.targetService
        && _serviceHomeUrl(state._taskClassification.targetService));
    } catch (_) {}
    const _identityResolved = _surfaceNow.resolved || _svcHasHome;
    for (const q of questions) {
      if (!q || q._drop) continue;
      if (_identityResolved && _PAGE_IDENTITY_Q_RE.test(q.text || '')) {
        q._drop = true;
        logger.info(`[Node:GatherPlanContext:Grill] Dropping page-identity question "${q.id}" — surface already resolved ("${String(q.text || '').slice(0, 60)}")`);
      }
      if (!q._drop && _TAB_CHOICE_Q_RE.test(q.text || '')) {
        q._drop = true;
        logger.info(`[Node:GatherPlanContext:Grill] Dropping tab-choice question "${q.id}" — session binding decides deterministically ("${String(q.text || '').slice(0, 60)}")`);
      }
    }

    // Drop questions suppressed above (e.g. serviceChoice under a pin).
    for (let i = questions.length - 1; i >= 0; i--) {
      if (questions[i]?._drop) {
        logger.info(`[Node:GatherPlanContext:Grill] Dropping pinned-service question "${questions[i].id}"`);
        questions.splice(i, 1);
      }
    }

    if (questions.length === 0 && !routeConfirmation) {
      logger.info('[Node:GatherPlanContext:Grill] No questions to ask — complete');
      break;
    }

    // Emit batch to UI via gatherAnswerCallback (batch mode)
    if (!gatherAnswerCallback) {
      logger.warn('[Node:GatherPlanContext:Grill] No gatherAnswerCallback — passing through');
      break;
    }

    const batchId = `grill_${Date.now()}_${batchCounter++}`;
    logger.info(`[Node:GatherPlanContext:Grill] Asking batch ${batchId}: ${questions.length} question(s)${routeConfirmation ? ' + route confirmation' : ''}`);

    try {
      const batchAnswers = await gatherAnswerCallback({
        batch: true,
        batchId,
        questions,
        routeConfirmation,
      });

      if (!batchAnswers || Object.keys(batchAnswers).length === 0) {
        logger.warn('[Node:GatherPlanContext:Grill] Empty batch answers — proceeding');
        break;
      }

      // Process answers
      for (const q of questions) {
        let ans = batchAnswers[q.id];
        if (ans) {
          // B4: If this is a memory-resolved confirmation question and the user
          // confirmed, substitute the actual memory data instead of storing "yes"
          // as the answer. Keep the original answer for the LLM's prior
          // clarifications so it sees a clear "yes" and stops re-asking.
          //
          // Confirmation is detected when:
          //   - The answer matches the primary option's value (the "Yes, use this"
          //     button), OR
          //   - The answer text starts with yes/use_found/use_/confirm/accept/true
          let confirmed = false;
          if (q.memoryResolved) {
            const _primaryOpt = q.options?.find(o => o.primary) || q.options?.[0];
            const _primaryValue = _primaryOpt?.value;
            const _primaryMatch = _primaryValue != null && String(ans).trim() === String(_primaryValue).trim();
            const _yesMatch = /^(yes|use_found|use_|confirm|accept|true)/i.test(String(ans));
            if (_primaryMatch || _yesMatch) {
              confirmed = true;
              // Prefer memoryText (fixed factual statement with the value embedded),
              // fall back to joining memory snippets for the matching slot.
              if (q.memoryText) {
                ans = q.memoryText;
              } else if (q.memorySlot && memoryResults[q.memorySlot]?.snippets?.length > 0) {
                ans = memoryResults[q.memorySlot].snippets.join('; ');
              }
              logger.info(`[Node:GatherPlanContext:Grill] Memory-resolved ${q.id} — substituted actual value (confirmed via ${_primaryMatch ? 'primary option' : 'yes-match'})`);
            }
          }
          // Any non-empty answer is a settled answer — tell the next LLM round
          // not to re-ask it. The prompt shows "yes — <answer>" for confirmed answers.
          if (ans && String(ans).trim() !== '') {
            confirmed = true;
          }
          answers.push({ question: q.text, answer: ans, confirmed });
          logger.info(`[Node:GatherPlanContext:Grill] Answer ${q.id}: "${String(ans).slice(0, 80)}"${confirmed ? ' [confirmed]' : ''}`);
        }
      }

      // Handle route confirmation — robust matching with normalization
      if (routeConfirmation && batchAnswers['__route__']) {
        const routeAns = batchAnswers['__route__'];
        // Helper: normalize a service name for comparison (lowercase, strip .agent)
        const _normSvc = (s) => String(s || '').toLowerCase().replace(/\.agent$/, '').trim();
        // Helper: find a routeDecision key matching a normalized service name
        const _findRouteKey = (svc) => {
          const norm = _normSvc(svc);
          if (!norm) return null;
          // Exact match
          if (routeDecision[svc]) return svc;
          if (routeDecision[norm]) return norm;
          // Normalized match
          for (const k of Object.keys(routeDecision)) {
            if (_normSvc(k) === norm) return k;
          }
          return null;
        };

        if (routeAns.startsWith('route_reject:')) {
          // Extract service from the answer value (route_reject:<svc>) — this is
          // the authoritative source since it comes from the UI option value.
          const svcFromAns = routeAns.split(':').slice(1).join(':');
          const routeKey = _findRouteKey(svcFromAns) || _findRouteKey(routeConfirmation.service);
          logger.info(`[Node:GatherPlanContext:Grill] User rejected route for ${svcFromAns} (matched key: ${routeKey}) route=${routeConfirmation.route} — will re-probe`);
          if (routeKey && routeDecision[routeKey]) {
            routeDecision[routeKey] = { ...routeDecision[routeKey], route: 'rejected_by_user' };
          }
          answers.push({ question: routeConfirmation.question, answer: 'rejected — user wants different route' });
        } else {
          // Accept: extract service from the answer value (route_accept:<svc>)
          // as the primary source, fall back to routeConfirmation.service.
          const svcFromAns = routeAns.startsWith('route_accept:')
            ? routeAns.split(':').slice(1).join(':')
            : '';
          const routeKey = _findRouteKey(svcFromAns) || _findRouteKey(routeConfirmation.service);
          if (routeKey && routeDecision[routeKey]) {
            routeDecision[routeKey] = { ...routeDecision[routeKey], confirmed: true };
            logger.info(`[Node:GatherPlanContext:Grill] Route confirmed for ${routeKey}: ${routeConfirmation.route} (matched via ${svcFromAns ? 'answer value' : 'routeConfirmation.service'})`);
          } else {
            // No match found — log loudly so we can diagnose, and try matching
            // by route type as a last resort.
            const _rcRoute = routeConfirmation.route;
            const _fallbackKey = Object.entries(routeDecision).find(([_, rd]) => rd.route === _rcRoute)?.[0];
            if (_fallbackKey) {
              routeDecision[_fallbackKey] = { ...routeDecision[_fallbackKey], confirmed: true };
              logger.warn(`[Node:GatherPlanContext:Grill] Route confirmed via fallback route-match for ${_fallbackKey}: ${_rcRoute} (svcFromAns=${svcFromAns}, routeConfirmation.service=${routeConfirmation.service})`);
            } else {
              logger.warn(`[Node:GatherPlanContext:Grill] Could not match route confirmation to any routeDecision key — svcFromAns=${svcFromAns}, routeConfirmation.service=${routeConfirmation.service}, routeDecision keys=${Object.keys(routeDecision).join(',')}`);
            }
          }
          answers.push({ question: routeConfirmation.question, answer: routeConfirmation.route, confirmed: true });
        }
      }

      // B5: Record answers to memory (fire-and-forget)
      if (mcpAdapter) {
        _recordGatherAnswersToMemory(questions, batchAnswers, mcpAdapter, userId, logger, state.abortSignal).catch(e => {
          logger.warn(`[Node:GatherPlanContext:Grill] _recordGatherAnswersToMemory failed: ${e.message}`);
        });
      }

      if (progressCallback) progressCallback({ type: 'gather_answer_received' });
    } catch (err) {
      logger.warn(`[Node:GatherPlanContext:Grill] Batch callback threw: ${err.message} — proceeding`);
      break;
    }

    round++;
  }

  // B6: Enrich resolvedMessage
  let enriched = baseMsg;
  const enrichmentParts = [];
  if (Object.keys(routeDecision).length > 0) {
    const routeParts = Object.entries(routeDecision)
      .filter(([_, rd]) => rd.route && rd.route !== 'rejected_by_user')
      .map(([svc, rd]) => `${svc}: ${rd.route}`);
    if (routeParts.length > 0) enrichmentParts.push(`Route: ${routeParts.join(', ')}`);
  }
  if (answers.length > 0) {
    enrichmentParts.push(answers.map(qa => `${qa.question}: ${qa.answer}`).join('; '));
  }
  if (enrichmentParts.length > 0) {
    enriched = `${enriched}\n[Additional context: ${enrichmentParts.join('; ')}]`;
  }

  return {
    ...state,
    resolvedMessage: enriched,
    planGatheringComplete: true,
    planGatheringRound: round,
    planGatheringAnswers: answers,
    routeDecision,
  };
}

// Exported for tests — resolved-surface helpers used by the grill.
module.exports._liveSurface = _liveSurface;
module.exports._PAGE_IDENTITY_Q_RE = _PAGE_IDENTITY_Q_RE;
