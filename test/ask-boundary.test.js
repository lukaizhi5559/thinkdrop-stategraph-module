'use strict';

/**
 * ask-boundary.test.js — resolved-referent ask filter (utils/askBoundary.js)
 *
 * One seam wrapping state.gatherAnswerCallback inside StateGraph.execute:
 * once a live surface / referent identity is resolved, page-identity and
 * tab-choice questions can never reach the user — regardless of which node
 * emitted them (resolveAgent, clarify, gatherPlanContext, planExecutor).
 *
 * Regression for: "explain to me what's on this page" → QuestionCard
 * "Which page would you like me to explain?" while activeDocTarget held the
 * resolved SERP URL (task_8ed46ab9).
 *
 * Run with: node stategraph-module/test/ask-boundary.test.js
 */

let _passed = 0, _failed = 0;

 async function describe(label, fn) { console.log(`\n${'─'.repeat(70)}\n  ${label}\n${'─'.repeat(70)}`); await fn(); }
async function it(label, fn) {
  try { await fn(); _passed++; console.log(`  ✓ ${label}`); }
  catch (err) { _failed++; console.log(`  ✗ ${label}\n    → ${err.message}`); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const { wrapGatherAnswer } = require('../src/utils/askBoundary');
const { isReferentIdentityQuestion, isIdentityResolved } = require('../src/utils/liveSurface');

const _logger = { info() {}, warn() {}, debug() {}, error() {} };
const _resolvedUrlState = {
  _taskClassification: { taskType: 'query', activeDocRef: 'url', activeDocTarget: 'https://www.google.com/search?q=chinese+MSS' },
  _extConnected: false,
  _priorScreenContext: { appName: 'Google Chrome', url: 'https://www.google.com/search?q=chinese+MSS' },
};
const _unresolvedState = { _taskClassification: { taskType: 'query' } };

async function run() {

await describe('isReferentIdentityQuestion — docRef-aware noun gating', async () => {
  await it('page-class nouns are identity on a url-resolved surface', async () => {
    assert(isReferentIdentityQuestion('Which page would you like me to explain?', _resolvedUrlState) === true);
    assert(isReferentIdentityQuestion('What site should I look at?', _resolvedUrlState) === true);
    assert(isReferentIdentityQuestion('Which tab is it on?', _resolvedUrlState) === true);
    assert(isReferentIdentityQuestion('What is the URL of the page?', _resolvedUrlState) === true);
  });

  await it('file/form nouns are NOT identity on a url-resolved surface (destination/field asks)', async () => {
    assert(isReferentIdentityQuestion('What file should I save it to?', _resolvedUrlState) === false,
      'save-destination ask must not be treated as referent identity');
    assert(isReferentIdentityQuestion('Which form field gets the resume?', _resolvedUrlState) === false,
      'form-field ask must not be treated as referent identity');
  });

  await it('file nouns ARE identity on a file-resolved surface', async () => {
    const fileState = { _taskClassification: { activeDocRef: 'file', activeDocTarget: '/tmp/report.docx' } };
    assert(isReferentIdentityQuestion('Which file do you mean?', fileState) === true);
    assert(isReferentIdentityQuestion('Which file do you mean?', _resolvedUrlState) === false);
  });

  await it('non-identity questions never match', async () => {
    assert(isReferentIdentityQuestion('Who should I send the summary to?', _resolvedUrlState) === false);
    assert(isReferentIdentityQuestion('What tone do you want?', _resolvedUrlState) === false);
    assert(isReferentIdentityQuestion('Should I include the comments?', _resolvedUrlState) === false);
  });
});

await describe('wrapGatherAnswer — legacy string asks', async () => {
  await it('suppresses a page-identity question when the surface is resolved', async () => {
    let called = false;
    const cb = wrapGatherAnswer(() => _resolvedUrlState, async () => { called = true; return 'answer'; }, _logger);
    const out = await cb('Which page would you like me to explain?');
    assert(out === null, `expected null (unanswered fallback), got ${JSON.stringify(out)}`);
    assert(called === false, 'underlying callback must not be invoked');
  });

  await it('passes a page-identity question when nothing is resolved', async () => {
    let seen = null;
    const cb = wrapGatherAnswer(() => _unresolvedState, async (q) => { seen = q; return 'the page'; }, _logger);
    const out = await cb('Which page would you like me to explain?');
    assert(out === 'the page', `expected passthrough answer, got ${JSON.stringify(out)}`);
    assert(seen === 'Which page would you like me to explain?');
  });

  await it('suppresses tab-choice questions unconditionally', async () => {
    const cb = wrapGatherAnswer(() => _unresolvedState, async () => { throw new Error('must not ask'); }, _logger);
    const out = await cb('Should I open it in the current tab or a new tab?');
    assert(out === null, `expected null, got ${JSON.stringify(out)}`);
  });

  await it('passes legitimate questions through on a resolved surface', async () => {
    let seen = null;
    const cb = wrapGatherAnswer(() => _resolvedUrlState, async (q) => { seen = q; return 'yes'; }, _logger);
    const out = await cb('Do you want the summary posted anywhere?');
    assert(out === 'yes');
    assert(seen === 'Do you want the summary posted anywhere?');
  });

  await it('a save-destination file question survives on a url-resolved surface', async () => {
    let seen = null;
    const cb = wrapGatherAnswer(() => _resolvedUrlState, async (q) => { seen = q; return '/tmp/x.txt'; }, _logger);
    await cb('What file should I save it to?');
    assert(seen === 'What file should I save it to?', `destination ask wrongly suppressed`);
  });
});

await describe('wrapGatherAnswer — batch asks', async () => {
  const batchOf = (...texts) => ({
    batch: true, batchId: 't', questions: texts.map((text, i) => ({ id: `q${i + 1}`, text, type: 'text', freeText: true })),
  });

  await it('drops identity questions but keeps the rest of the batch', async () => {
    let got = null;
    const cb = wrapGatherAnswer(() => _resolvedUrlState, async (q) => { got = q; return { q2: 'yes' }; }, _logger);
    const out = await cb(batchOf('Which page are we summarizing?', 'Do you want a short or detailed summary?'));
    assert(got.questions.length === 1, `expected 1 kept question, got ${got?.questions?.length}`);
    assert(got.questions[0].text === 'Do you want a short or detailed summary?');
    assert(out.q2 === 'yes');
  });

  await it('returns {} when every question is suppressed (unanswered fallback)', async () => {
    let called = false;
    const cb = wrapGatherAnswer(() => _resolvedUrlState, async () => { called = true; return {}; }, _logger);
    const out = await cb(batchOf('Which page are we summarizing?', 'What site is it on?'));
    assert(out && typeof out === 'object' && Object.keys(out).length === 0, `expected empty answers, got ${JSON.stringify(out)}`);
    assert(called === false, 'underlying callback must not be invoked');
  });

  await it('passes the batch untouched when nothing is resolved', async () => {
    let got = null;
    const cb = wrapGatherAnswer(() => _unresolvedState, async (q) => { got = q; return {}; }, _logger);
    const b = batchOf('Which page are we summarizing?');
    await cb(b);
    assert(got === b, 'expected the original batch object to pass through');
  });
});

await describe('StateGraph integration — the wrap lands on state.gatherAnswerCallback', async () => {
  await it('StateGraph.execute wraps the seeded callback via options.wrapGatherAnswer', async () => {
    const StateGraph = require('../src/core/StateGraph');
    let askSeen = null;
    const graph = new StateGraph({
      asker: async (state) => {
        const out = await state.gatherAnswerCallback('Which page would you like me to explain?');
        return { askedResult: out };
      },
    }, { start: 'asker' }, {
      logger: _logger,
      wrapGatherAnswer,
    });
    const state = await graph.execute({
      gatherAnswerCallback: async (q) => { askSeen = q; return 'the page'; },
      _taskClassification: { activeDocRef: 'url', activeDocTarget: 'https://x.com/a' },
    });
    assert(state.askedResult === null, `expected suppressed ask → null, got ${JSON.stringify(state.askedResult)}`);
    assert(askSeen === null, 'raw callback must not see the suppressed question');
  });

  await it('non-identity asks still reach the callback through the graph', async () => {
    const StateGraph = require('../src/core/StateGraph');
    let askSeen = null;
    const graph = new StateGraph({
      asker: async (state) => ({ askedResult: await state.gatherAnswerCallback('Who should I send this to?') }),
    }, { start: 'asker' }, { logger: _logger, wrapGatherAnswer });
    const state = await graph.execute({
      gatherAnswerCallback: async (q) => { askSeen = q; return 'sam@x.com'; },
      _taskClassification: { activeDocRef: 'url', activeDocTarget: 'https://x.com/a' },
    });
    assert(askSeen === 'Who should I send this to?');
    assert(state.askedResult === 'sam@x.com');
  });

  await it('StateGraphBuilder.full wires wrapGatherAnswer automatically', async () => {
    const StateGraphBuilder = require('../src/StateGraphBuilder');
    const MockMCPAdapter = require('../src/adapters/MockMCPAdapter');
    const graph = StateGraphBuilder.full({ logger: _logger, mcpAdapter: new MockMCPAdapter({ logger: _logger }), llmBackend: { getInfo() { return { name: 'stub' }; }, async generateAnswer() { return '{}'; } } });
    assert(typeof graph.wrapGatherAnswer === 'function', 'expected wrapGatherAnswer injected on the built graph');
  });
});

}

run().then(() => {
  console.log(`\n${_passed} passed, ${_failed} failed`);
  process.exit(_failed ? 1 : 0);
}).catch((e) => { console.error(e); process.exit(1); });
