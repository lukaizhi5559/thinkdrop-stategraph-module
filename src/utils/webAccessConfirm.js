'use strict';

/**
 * webAccessConfirm.js — shared bounded verdicts for web-access claims.
 *
 * Two verdicts that previously lived inside resolveReferencesV2 and now run
 * at BOTH envelope consumers (stategraph in-graph) and envelope PRODUCTION
 * (classifyTask post-parse + comms-graph dispatch compile):
 *
 *   confirmWebAccessMode — a 'webAccessMode=interactive' claim that names no
 *     interactive action is unverified; confirm before a UI takeover is
 *     baked. 0 = public_read, 1 = interactive. Fails safe to 1.
 *
 *   confirmServiceSurface — a targetService that survives the mention check
 *     may still be the research SUBJECT ("what the handshake test requires")
 *     rather than the surface to operate ("search handshake jobs"). Returns
 *     true = surface (keep the service), false = subject (drop it). Fails
 *     safe to true.
 *
 * Local path runs via boundedDecision (DECISION_LOCAL=0 → remote); remote
 * path needs a llmBackend-compatible {generateAnswer} — when neither is
 * available the callers get the fail-safe value.
 */

const { boundedDecision } = require('./askDecision');

function _boundHosts(extSessions) {
  return (extSessions || [])
    .map(s => { try { return new URL(s.url).hostname.replace(/^www\./, ''); } catch (_) { return null; } })
    .filter(Boolean);
}

async function confirmWebAccessMode({ userMessage, llmBackend, logger, askDecision, extSessions, site }) {
  const _site = site || 'webAccessMode';
  if ((!llmBackend && typeof askDecision !== 'function') || !userMessage) return 1;
  const hosts = _boundHosts(extSessions);
  const _boundCtx = hosts.length
    ? ` The user's browser currently has these live pages bound to automation: ${hosts.join(', ')} — if the prompt acts on or continues from one of those open pages, it IS interactive.`
    : '';
  return boundedDecision({
    site: _site,
    askDecision,
    questions: [{
      id: 'interactive', type: 'noul',
      question: "Does this prompt require the user's real browser session — login/account access, form submission — OR did the user explicitly ask to open/navigate a website or see the result in a browser or on screen, OR does it act on a page already open in the user's browser? false = public_read (search, browse, read, download, no browser surface); true = interactive (login, account data, form, cart, post, send, play, explicit 'open/goto <site>' / 'in the browser' request, OR acting on an already-open bound page)." + _boundCtx,
    }],
    state: `Prompt: "${userMessage}"${_boundCtx}`,
    local: (a) => a.interactive?.bool == null ? null : (a.interactive.bool ? 1 : 0),
    remote: async () => {
      try {
        const prompt = `Does this prompt require the user's real browser session — login/account access, form submission — OR did the user explicitly ask to open/navigate a website or see the result in a browser or on screen? Or can it be completed with public web search/crawl alone?

Prompt: "${userMessage}"

Answer ONLY "0" (public_read — search, browse, read, download, no browser surface requested) or "1" (interactive — login, account data, form, cart, post, send, play, or an explicit "open/goto <site>" / "in the browser" / "on my screen" request).`;
        const raw = await llmBackend.generateAnswer(prompt, {
          query: prompt,
          context: { systemInstructions: 'Answer with a single digit: 0 or 1.' },
        }, { maxTokens: 1, temperature: 0, fastMode: true, taskType: 'classification' });
        const text = typeof raw === 'string' ? raw : (raw?.text || raw?.content || '');
        const answer = text.trim();
        logger.info(`[${_site}] binary confirmation raw="${answer}"`);
        return answer === '0' ? 0 : 1;
      } catch (e) {
        logger.warn(`[${_site}] binary confirmation failed: ${e.message} — keeping interactive`);
        return 1;
      }
    },
    logger,
  });
}

async function confirmServiceSurface({ service, userMessage, llmBackend, logger, askDecision, site }) {
  const _site = site || 'serviceSurface';
  if (!service || !userMessage) return true;
  if (typeof askDecision !== 'function' && !llmBackend) return true;
  const remote = async () => {
    try {
      const prompt = `In this user request, is "${service}" the service the task should operate on — the site/app to search, check, or act inside — or is it only the subject the user wants to research or read about?

Prompt: "${userMessage}"

Answer ONLY "0" (subject only — the user wants information ABOUT "${service}", public web research) or "1" (surface — the task should drive "${service}"'s own website/app).`;
      const raw = await llmBackend.generateAnswer(prompt, {
        query: prompt,
        context: { systemInstructions: 'Answer with a single digit: 0 or 1.' },
      }, { maxTokens: 1, temperature: 0, fastMode: true, taskType: 'classification' });
      const text = typeof raw === 'string' ? raw : (raw?.text || raw?.content || '');
      const answer = text.trim();
      logger.info(`[${_site}] surface confirmation raw="${answer}"`);
      return answer !== '0';
    } catch (e) {
      logger.warn(`[${_site}] surface confirmation failed: ${e.message} — keeping service`);
      return true;
    }
  };
  const v = await boundedDecision({
    site: _site,
    askDecision,
    questions: [{
      id: 'surface', type: 'noul',
      question: `In the current prompt, is "${service}" the surface the task should operate on — its own website or app (search it, check it, act inside it)? false = "${service}" is only the subject being researched or read about (drop the service); true = the surface the task operates on (keep it).`,
    }],
    state: `Prompt: "${userMessage}"`,
    local: (a) => a.surface?.bool == null ? null : a.surface.bool,
    remote,
    logger,
  });
  return v !== false;
}

module.exports = { confirmWebAccessMode, confirmServiceSurface };
