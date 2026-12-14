'use strict';

/**
 * liveSurface.js — shared resolved-surface contract
 *
 * resolveReferencesV2 resolves deictic referents ("this page", "on my screen",
 * "here") into activeDocRef/activeDocTarget, a bound extension tab
 * (_extSessionHint/_extSessions), the promoted browser session
 * (activeBrowserUrl), or the frontmost app's screen capture
 * (_priorScreenContext). Nodes that let an LLM emit user-facing questions must
 * feed that resolved surface into the prompt (liveSurface(state).block) and
 * hard-drop page-identity questions the LLM emits anyway — the referent IS
 * the active surface, so "which page?" is unanswerable-by-design.
 *
 * Shared home for the contract first built in gatherPlanContext (observed:
 * "sum up the comments on this page" → "Which page are we summarizing comments
 * from?" while the YouTube URL sat in activeDocTarget — and again in
 * resolveAgent: "explain to me what's on this page" → "Which page would you
 * like me to explain?" with the SERP URL resolved).
 */

// Page/site/tab/URL/file-identity questions — a live-resolved surface makes
// these unanswerable-by-design (the referent IS the active surface). Used to
// _drop them from question batches even when the LLM ignores the prompt rule.
const _PAGE_IDENTITY_Q_RE = /\b(?:which|what)\b[^?]{0,50}\b(?:page|site|website|web ?page|url|link|tab|article|screen|document|file|form)\b|\b(?:url|link|page name|file name|file path)\b[^?]{0,30}\b(?:of|for|to|from|should)\b|\bprovide\b[^?]{0,20}\b(?:url|link|path)\b/i;

// Tab-placement questions ("open it in the current tab or a new tab?") are
// always droppable — session binding answers deterministically: a bound/live
// session owns the tab; otherwise the automation session opens its own. The
// user can never supply information the system doesn't already have.
const _TAB_CHOICE_Q_RE = /\b(?:current|existing|same|another|other)\s+(?:browser\s+)?tab\b|\bnew\s+tab\b|\bnew\s+(?:browser\s+)?window\b|\bwhich\s+tab\b|\bseparate\s+(?:tab|window)\b|\bsame\s+window\b|\balready\s+open\b|\bopen\s+(?:it\s+)?in\s+(?:a\s+)?(?:new|another|different)\s+(?:tab|window)\b|\bnavigate\s+to\b[^?]{0,60}\bor\s+is\s+it\b/i;

/**
 * Build the ACTIVE SURFACE block + resolution flag from state.
 * @param {Object} state
 * @returns {{resolved:boolean, docRef:?string, block:string}}
 */
function liveSurface(state) {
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

/**
 * Is the page/file referent identity settled for this run? True when a live
 * surface is resolved OR a named target service has a canonical start URL —
 * "which ChatGPT domain?" is settled by the service registry
 * (chatgpt → chatgpt.com), not by asking the user.
 * @param {Object} state
 * @returns {boolean}
 */
function isIdentityResolved(state) {
  if (liveSurface(state).resolved) return true;
  try {
    const { _serviceHomeUrl } = require('./localPlanTemplates');
    const svc = state?._taskClassification?.targetService;
    return !!(svc && _serviceHomeUrl(svc));
  } catch (_) {
    return false;
  }
}

/**
 * Stricter referent-identity test for the ask boundary — docRef-aware so
 * "What file should I save it to?" on a url-resolved surface is NOT treated
 * as a referent question (it asks about a destination, not the referent).
 * file/form nouns only count as identity when the resolved referent is a
 * file/doc. Page-class nouns always count when a surface is resolved.
 * @param {string} text — the question text
 * @param {Object} state
 * @returns {boolean}
 */
function isReferentIdentityQuestion(text, state) {
  const t = String(text || '');
  const m = /\b(?:which|what)\b[^?]{0,50}\b(page|site|website|web ?page|url|link|tab|article|screen|document|files?|forms?)\b/i.exec(t);
  if (m) {
    if (/^files?$|^forms?$/i.test(m[1])) {
      return (state?._taskClassification?.activeDocRef || state?.activeDocRef) === 'file';
    }
    return true;
  }
  return /\b(?:url|link|page name|file name|file path)\b[^?]{0,30}\b(?:of|for|to|from|should)\b/i.test(t)
      || /\bprovide\b[^?]{0,20}\b(?:url|link|path)\b/i.test(t);
}

/**
 * Drop page-identity / tab-choice questions from a question array in place
 * (marks q._drop so the caller can splice + log its own tag).
 * @param {Array} questions
 * @param {Object} state
 * @param {Object} [logger]
 * @param {string} [tag] — log prefix, e.g. '[Node:Clarify]'
 */
function dropUnanswerableQuestions(questions, state, logger, tag = '[liveSurface]') {
  if (!Array.isArray(questions)) return;
  const resolved = isIdentityResolved(state);
  for (const q of questions) {
    if (!q || q._drop) continue;
    const text = q.text || q.question || '';
    if (resolved && _PAGE_IDENTITY_Q_RE.test(text)) {
      q._drop = true;
      logger?.info?.(`${tag} Dropping page-identity question "${q.id || '?'}" — surface already resolved ("${String(text).slice(0, 60)}")`);
    }
    if (!q._drop && _TAB_CHOICE_Q_RE.test(text)) {
      q._drop = true;
      logger?.info?.(`${tag} Dropping tab-choice question "${q.id || '?'}" — session binding decides deterministically ("${String(text).slice(0, 60)}")`);
    }
  }
}

module.exports = {
  liveSurface,
  isIdentityResolved,
  isReferentIdentityQuestion,
  dropUnanswerableQuestions,
  _PAGE_IDENTITY_Q_RE,
  _TAB_CHOICE_Q_RE,
  // Back-compat aliases — gatherPlanContext's old names are used by tests and
  // other nodes that already require them.
  _liveSurface: liveSurface,
};
