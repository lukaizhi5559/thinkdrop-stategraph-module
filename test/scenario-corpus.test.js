'use strict';
/**
 * scenario-corpus.test.js — data-driven pipeline scenario replay.
 *
 * Each case in fixtures/scenario-corpus.json replays a REAL function in the
 * data pipeline — no test-code edits to add a scenario, just a JSON row.
 * Layers:
 *   instruction  → shared/instruction-text.instructionText(input)
 *   dest         → ui-plan.deriveSteps(goal).dest   (destination resolution)
 *   originalAsk  → screen.task _internals._originalAsk(goal) (tutorial query)
 *   entities     → flow-cache.extractEntities(goal)
 *   formGoal     → screen.task _internals._formOrLivePageGoal(input)
 *   emit         → plan-rules computePlanFacts + applyEmitRules
 *   logGate      → text-patterns LOG_FILE_ASK_RE.test(input)
 *   searchQuery  → retrieveMemory._buildSearchQuery(input)
 *   pathStrip    → instruction-text.stripFilePaths(input)
 *   agentGate    → resolveAgent node with JSON-built state (stub agent.list +
 *                  LLM; expect: agents/questionNull/asked/llmCalled)
 *
 * source:production-incident rows pin real logged failures — the "vscode in
 * resume → opening Code" family; boundary rows pin deliberate near-misses.
 *
 * Run: node stategraph-module/test/scenario-corpus.test.js
 */

const path = require('path');
const { instructionText, stripFilePaths } = require('../../shared/instruction-text.cjs');
const { LOG_FILE_ASK_RE } = require('../../shared/text-patterns.cjs');
const { computePlanFacts, applyEmitRules } = require('../../shared/plan-rules.cjs');
const { deriveSteps } = require('../../mcp-services/command-service/src/skill-helpers/ui-plan.cjs');
const { extractEntities } = require('../../mcp-services/command-service/src/skill-helpers/flow-cache.cjs');
const { _internals } = require('../../mcp-services/command-service/src/skills/screen.task.agent.cjs');
const { _buildSearchQuery } = require('../src/nodes/retrieveMemory.js');

let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  PASS: ${name}`); }
  else { failed++; console.error(`  FAIL: ${name}${extra ? ' — ' + extra : ''}`); }
}

const corpus = require('./fixtures/scenario-corpus.json');

async function runLayer(c) {
  switch (c.layer) {
    // agentGate — replay a routing state through the REAL resolveAgent node.
    // Stubs: agent.list returns c.agents (default []), the LLM returns
    // c.llmQuestion (or throws when c.llmMustNotRun). Expect keys: agents
    // (count), questionNull, llmCalled.
    case 'agentGate': {
      const resolveAgentNode = require('../src/nodes/resolveAgent');
      let llmCalled = false;
      const adapter = {
        async callService(service, action) {
          if (service === 'command' && action === 'agent.list') return { data: c.agents || [] };
          return null;
        },
      };
      const llm = {
        async generateAnswer() {
          llmCalled = true;
          if (c.llmMustNotRun) throw new Error('LLM selection should not run');
          return JSON.stringify({ agents: c.llmAgents || [], reasoning: 'corpus', question: c.llmQuestion || null });
        },
      };
      let asked = null;
      const out = await resolveAgentNode({
        intent: { type: 'command_automate' },
        message: c.input, resolvedMessage: c.input,
        llmBackend: llm, mcpAdapter: adapter,
        logger: { info() {}, warn() {}, debug() {}, error() {} },
        _taskClassification: c.tc || {},
        _extConnected: !!c.extConnected,
        _extSessionHint: c.extSessionHint || null,
        _priorScreenContext: c.priorScreenContext || null,
        activeDocRef: c.activeDocRef || null,
        conversationHistory: [],
        gatherAnswerCallback: async (q) => { asked = q; return null; },
      });
      return {
        agents: out.resolveAgentResult?.agents?.length ?? null,
        questionNull: (out.resolveAgentResult?.question ?? null) === null,
        asked: asked === null ? null : true,
        llmCalled,
      };
    }
    case 'instruction': return instructionText(c.input);
    case 'pathStrip':   return stripFilePaths(c.input);
    case 'dest':        return deriveSteps(c.goal).dest;
    case 'originalAsk': return _internals._originalAsk(c.goal);
    case 'entities':    return extractEntities(c.goal);
    case 'formGoal':    return _internals._formOrLivePageGoal(c.input);
    case 'selfApp':     return _internals._isSelfApp(c.input);
    case 'logGate':     return LOG_FILE_ASK_RE.test(c.input);
    case 'searchQuery': return _buildSearchQuery(c.input, null);
    case 'emit': {
      const f = computePlanFacts({
        message: c.message,
        routeDecision: c.routeDecision || null,
        interactiveUi: c.interactiveUi != null ? c.interactiveUi : null,
      });
      return applyEmitRules(f);
    }
    default: throw new Error(`unknown layer ${c.layer}`);
  }
}

function checkExpect(c, out) {
  const e = c.expect || {};
  const id = `[${c.layer}] ${c.id}`;
  const ser = x => JSON.stringify(x ?? null);

  if (e.equals !== undefined)       check(`${id} equals`, out === e.equals, `got ${ser(out)}`);
  if (e.agents !== undefined)       check(`${id} agents`, out?.agents === e.agents, `got ${ser(out)}`);
  if (e.questionNull !== undefined) check(`${id} question null`, out?.questionNull === e.questionNull, `got ${ser(out)}`);
  if (e.asked !== undefined)        check(`${id} asked`, out?.asked === e.asked, `got ${ser(out)}`);
  if (e.llmCalled !== undefined)    check(`${id} llmCalled`, out?.llmCalled === e.llmCalled, `got ${ser(out)}`);
  if (e.result !== undefined)       check(`${id} result`, out === e.result, `got ${ser(out)}`);
  if (e.destNull !== undefined)     check(`${id} dest null`, (out == null) === e.destNull, `got ${ser(out)}`);
  if (e.destUrlContains)            check(`${id} dest url`, !!out && String(out.url || '').includes(e.destUrlContains), `got ${ser(out)}`);
  if (e.skills !== undefined) {
    const got = out?.steps?.map(s => s.skill) || null;
    if (e.skills === null) check(`${id} no emit`, !out?.steps?.length, `got ${ser(got)}`);
    else check(`${id} skills`, ser(got) === ser(e.skills), `got ${ser(got)}`);
  }
  const argsBlob = out?.steps ? JSON.stringify(out.steps.map(s => s.args)) : '';
  for (const s of (e.argsContains || []))   check(`${id} args has ${s}`, argsBlob.includes(s), `got ${argsBlob.slice(0, 200)}`);
  const outStr = Array.isArray(out) ? JSON.stringify(out) : String(out ?? '');
  for (const s of (e.contains || []))       check(`${id} has ${s}`, outStr.includes(s), `got ${outStr.slice(0, 160)}`);
  for (const s of (e.notContains || []))    check(`${id} lacks ${s}`, !outStr.includes(s), `got ${outStr.slice(0, 160)}`);
}

(async () => {
  for (const c of corpus.cases) {
    try { checkExpect(c, await runLayer(c)); }
    catch (e) { failed++; console.error(`  FAIL: [${c.layer}] ${c.id} threw — ${e.message}`); }
  }
  console.log(`\n${passed} passed, ${failed} failed (${corpus.cases.length} scenarios)`);
  process.exit(failed ? 1 : 0);
})();
