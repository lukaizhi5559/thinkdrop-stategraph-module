'use strict';

/**
 * askBoundary.js — resolved-referent ask filter
 *
 * One seam that screens EVERY node's user-facing question. Each ask site
 * (resolveAgent, clarify, gatherPlanContext, preflightAgents, planExecutor)
 * previously had to remember the rule "never ask which page/site/tab/URL/file
 * once the surface is resolved" — and nodes that forgot shipped QuestionCards
 * for referents the system already knew (observed: resolveAgent asking
 * "Which page would you like me to explain?" while activeDocTarget held the
 * resolved SERP URL).
 *
 * StateGraph.execute wraps state.gatherAnswerCallback with this once per run;
 * the () => state getter sees the CURRENT merged state at every ask, so
 * resolution facts set by any earlier node apply to all later askers.
 *
 * Suppressed questions take each node's designed "unanswered" fallback:
 *   - resolveAgent: null answer → breaks to the empty-selection passthrough
 *   - clarify:      empty batch → stays unresolved → memory_retrieve guard
 *   - gatherPlanContext: {} answers → unanswered skip
 * so nothing hangs waiting for an answer that can never come.
 */

const { isIdentityResolved, isReferentIdentityQuestion, _TAB_CHOICE_Q_RE } = require('./liveSurface');

function _qText(q) {
  return String(q?.text || q?.question || '');
}

/**
 * @param {Function} stateGetter — () => current graph state
 * @param {Function} cb — the raw gatherAnswerCallback
 * @param {Object} [logger]
 * @returns {Function} wrapped callback honoring the same call shapes
 *   (legacy string question, or {batch:true, questions:[...]})
 */
function wrapGatherAnswer(stateGetter, cb, logger) {
  if (typeof cb !== 'function') return cb;
  return async function askBoundary(q) {
    const state = typeof stateGetter === 'function' ? stateGetter() : null;

    if (q && typeof q === 'object' && Array.isArray(q.questions)) {
      const resolved = isIdentityResolved(state);
      const kept = [];
      for (const item of q.questions) {
        const text = _qText(item);
        if (resolved && isReferentIdentityQuestion(text, state)) {
          logger?.info?.(`[AskBoundary] Dropping page-identity question — referent already resolved: "${text.slice(0, 80)}"`);
          continue;
        }
        if (_TAB_CHOICE_Q_RE.test(text)) {
          logger?.info?.(`[AskBoundary] Dropping tab-choice question — session binding decides deterministically: "${text.slice(0, 80)}"`);
          continue;
        }
        kept.push(item);
      }
      if (!kept.length) {
        logger?.info?.('[AskBoundary] Entire question batch suppressed — returning empty answers (node takes its unanswered fallback)');
        return {};
      }
      return cb(kept.length === q.questions.length ? q : { ...q, questions: kept });
    }

    if (typeof q === 'string'
        && ((isIdentityResolved(state) && isReferentIdentityQuestion(q, state)) || _TAB_CHOICE_Q_RE.test(q))) {
      logger?.info?.(`[AskBoundary] Suppressing resolved-referent question: "${q.slice(0, 80)}"`);
      return null;
    }

    return cb(q);
  };
}

module.exports = { wrapGatherAnswer };
