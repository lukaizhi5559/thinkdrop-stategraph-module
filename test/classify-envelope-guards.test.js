'use strict';
/**
 * classify-envelope-guards.test.js — post-parse envelope corrections
 *
 * Covers the deterministic/verdict guards added for the handshake-research
 * misroute (observed: "look online and see what the handshake code signal
 * test requires" → targetService="handshake_ai" + webAccessMode="interactive"
 * + isBrowseOnly → vetoed web_search → compiled a 4-min screen.task.agent
 * UI takeover):
 *
 *   - interactive + empty interactiveActions → binary confirm; 0 downgrades
 *     to public_read instead of the view_page backfill
 *   - an UNREGISTERED targetService surviving only on literal mention runs
 *     the subject-vs-surface verdict; subject → dropped (researchSubject kept)
 *   - registered services (amazon) named verbatim keep targetService
 *   - isBrowseOnly cannot survive without a targetService
 *   - a live-page referent + passive suggestion resolves to activeDocRef=url
 *     instead of episodic memory
 *
 * DECISION_LOCAL=0 forces the remote fallback inside the shared verdicts so
 * a stubbed llmBackend controls both the classify JSON and the binary answer.
 */
const assert = require('assert');
process.env.DECISION_LOCAL = '0';

const { classifyTask } = require('../src/utils/classifyTask');
const logger = { info() {}, warn() {}, debug() {}, error() {} };

function backend(envelope, binaryAnswer = '1') {
  return {
    generateAnswer: async (_prompt, _opts, gen = {}) =>
      gen.maxTokens === 1 ? binaryAnswer : JSON.stringify(envelope),
  };
}

let tests = 0, passed = 0;
async function check(name, fn) {
  tests++;
  try { await fn(); passed++; console.log(`  PASS: ${name}`); }
  catch (e) { console.error(`  FAIL: ${name} — ${e.message}`); }
}

(async () => {
  console.log('\nclassifyTask envelope guards');

  const poisoned = {
    taskType: 'browser', isFollowUp: true, followUpTarget: 'handshake AI',
    targetService: 'handshake_ai', isBrowseOnly: true, requiresDOM: false,
    webAccessMode: 'interactive', interactiveActions: [],
  };

  await check('interactive + [] + binary 0 → public_read, no actions, browseOnly cleared', async () => {
    const r = await classifyTask(
      'Look online and see what the handshake code signal test requires and how hard they are?',
      [], backend({ ...poisoned }, '0'), logger, null, null, {});
    assert.strictEqual(r.webAccessMode, 'public_read');
    assert.strictEqual(r.requiresDOM, false);
    assert.deepStrictEqual(r.interactiveActions, []);
    assert.strictEqual(r.isBrowseOnly, false);
  });

  await check('interactive + [] + binary 1 → interactive kept, view_page backfilled', async () => {
    const r = await classifyTask(
      'Open the handshake site and click through the coding test for me',
      [], backend({ ...poisoned, isFollowUp: false, followUpTarget: null }, '1'), logger, null, null, {});
    assert.strictEqual(r.webAccessMode, 'interactive');
    assert.deepStrictEqual(r.interactiveActions, ['view_page']);
  });

  await check('unregistered subject service + verdict 0 → targetService dropped, researchSubject kept', async () => {
    const r = await classifyTask(
      'Look online and see what the handshake code signal test requires',
      [], backend({ ...poisoned, webAccessMode: 'public_read' }, '0'), logger, null, null, {});
    assert.strictEqual(r.targetService, null);
    assert.strictEqual(r.researchSubject, 'handshake_ai');
  });

  await check('registered service (amazon) named verbatim → kept, no verdict', async () => {
    const r = await classifyTask(
      'Search Amazon for cheap exercise equipment',
      [], backend({ taskType: 'browser', targetService: 'amazon', webAccessMode: 'public_read', isBrowseOnly: false }), logger, null, null, {});
    assert.strictEqual(r.targetService, 'amazon');
  });

  await check('isBrowseOnly without service → false', async () => {
    const r = await classifyTask(
      'browse the web for new pizza places',
      [], backend({ taskType: 'browser', isBrowseOnly: true, webAccessMode: 'public_read' }, '0'), logger, null, null, {});
    assert.strictEqual(r.isBrowseOnly, false);
  });

  await check('live-page referent + memory_retrieve pick → activeDocRef=url, screen_intelligence', async () => {
    const r = await classifyTask(
      'Ok give me details of what this is telling me todo on this page in a few words',
      [], backend({ taskType: 'query', suggestedIntent: 'memory_retrieve', isFollowUp: true, followUpTarget: 'page details' }), logger, null, null, {});
    assert.strictEqual(r.activeDocRef, 'url');
    assert.strictEqual(r.suggestedIntent, 'screen_intelligence');
    assert.strictEqual(r.isScreenFollowUp, false);
  });

  // The browser+none fail-safe's product must be verified too — the mode
  // flip used to run AFTER the confirm check, minting unverified
  // interactive+[] envelopes (observed: "do some research on george
  // washington…write up a doc in google docs" → model emitted none →
  // fail-safe → interactive+[] reached dispatch → single_screen_goal
  // compiled a UI takeover + docs-dashboard session).
  await check('browser + none → fail-safe interactive → binary 0 → public_read, no actions', async () => {
    const r = await classifyTask(
      'Do some research on george washington who he is what did etc. and write up a doc in google docs for me',
      [], backend({ taskType: 'browser', targetService: 'google_docs', webAccessMode: 'none', interactiveActions: [] }, '0'), logger, null, null, {});
    assert.strictEqual(r.webAccessMode, 'public_read');
    assert.deepStrictEqual(r.interactiveActions, []);
  });

  await check('browser + none → fail-safe interactive → binary 1 → interactive + view_page', async () => {
    const r = await classifyTask(
      'Go to google docs and check my recent documents',
      [], backend({ taskType: 'browser', targetService: 'google_docs', webAccessMode: 'none', interactiveActions: [] }, '1'), logger, null, null, {});
    assert.strictEqual(r.webAccessMode, 'interactive');
    assert.deepStrictEqual(r.interactiveActions, ['view_page']);
  });

  // Lexical backfill — when the ask itself names the mutation, the user's
  // own verbs verify the interactive claim and the binary verdict never
  // runs (binary '0' would downgrade if it did). Observed: the decision
  // model answered 0 on "fill out this form application on this page" →
  // public_read → live-page fill demoted to a SearchExpress SERP.
  await check('interactive + [] + "fill out this form on this page" → fill_form backfilled, no verdict', async () => {
    const r = await classifyTask(
      'I need you to fill out this form application on this page base upon my resume information I upload about myself',
      [], backend({ taskType: 'browser', webAccessMode: 'interactive', requiresDOM: true, interactiveActions: [] }, '0'), logger, null, null, {});
    assert.strictEqual(r.webAccessMode, 'interactive');
    assert.deepStrictEqual(r.interactiveActions, ['fill_form']);
    // "on this page" is still the live referent — url, not a SERP.
    assert.strictEqual(r.activeDocRef, 'url');
    // Action asks keep their own pick — screen_intelligence is a READ
    // intent and must not be coerced onto a mutation.
    assert.notStrictEqual(r.suggestedIntent, 'screen_intelligence');
  });

  await check('live-page referent + action verbs → activeDocRef=url, suggestedIntent not coerced', async () => {
    const r = await classifyTask(
      'fill out this form on this page',
      [], backend({ taskType: 'query', suggestedIntent: 'memory_retrieve', webAccessMode: 'public_read', interactiveActions: [] }), logger, null, null, {});
    assert.strictEqual(r.activeDocRef, 'url');
    assert.strictEqual(r.suggestedIntent, 'memory_retrieve');
  });

  // Host-minted agent detection — resolveAgent drops unregistered service
  // agents minted from the bound tab's hostname for read-only page referents
  // ("aijoinhandshake.agent" for the open aijoinhandshake.com page).
  const { _agentIsPageHost } = require('../src/nodes/resolveAgent.js');
  await check('_agentIsPageHost — startUrl match', async () => {
    assert.strictEqual(_agentIsPageHost({}, 'aijoinhandshake.agent', 'aijoinhandshake', 'https://aijoinhandshake.com', 'aijoinhandshake.com'), true);
  });
  await check('_agentIsPageHost — stem containment in hostname', async () => {
    assert.strictEqual(_agentIsPageHost({}, 'aijoinhandshake.agent', 'aijoinhandshake', null, 'aijoinhandshake.com'), true);
  });
  await check('_agentIsPageHost — unrelated service → false', async () => {
    assert.strictEqual(_agentIsPageHost({}, 'gmail.agent', 'gmail', 'https://gmail.com', 'aijoinhandshake.com'), false);
  });
  await check('_agentIsPageHost — short stem → false (generic match floor)', async () => {
    assert.strictEqual(_agentIsPageHost({}, 'com.agent', 'com', null, 'aijoinhandshake.com'), false);
  });

  console.log(`\n${passed}/${tests} passed`);
  process.exit(passed === tests ? 0 : 1);
})();
