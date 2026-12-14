'use strict';
/**
 * resolveAgent.test.js
 *
 * Unit tests for the dynamic start-URL discovery in stategraph-module/src/nodes/resolveAgent.js.
 *
 * Run from repo root with:
 *   node stategraph-module/test/resolveAgent.test.js
 */

const http = require('http');
const path = require('path');

const resolveAgent = require(path.resolve(__dirname, '..', 'src/nodes/resolveAgent.js'));
const {
  _fallbackStartUrl,
  _isParkingContent,
  _verifyDiscoveredUrl,
  _resolveStartUrlForService,
  _discoverVerifiedStartUrl,
} = resolveAgent;

let _passed = 0;
let _failed = 0;
const _failures = [];

async function it(label, fn) {
  try {
    await fn();
    _passed++;
    console.log(`  ✅ ${label}`);
  } catch (e) {
    _failed++;
    _failures.push({ label, error: e.message });
    console.log(`  ❌ ${label}\n     ${e.message}`);
  }
}

function section(label) {
  console.log(`\n${'─'.repeat(72)}\n  ${label}\n${'─'.repeat(72)}`);
}

function startTestServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      try {
        handler(req, res);
      } catch (e) {
        res.writeHead(500);
        res.end(e.message);
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function makeMcpAdapter({ cachedUrl, discoveredUrl, writable = true, registeredAgents = null }) {
  const calls = [];
  return {
    calls,
    async callService(service, action, payload, opts) {
      calls.push({ service, action, payload, opts });
      if (service === 'command' && action === 'agent.list') {
        return { data: registeredAgents || [] };
      }
      if (service === 'user-memory' && action === 'profile.get') {
        return cachedUrl ? { data: { valueRef: cachedUrl } } : { data: null };
      }
      if (service === 'user-memory' && action === 'profile.set') {
        if (!writable) throw new Error('profile.set disabled');
        return { ok: true };
      }
      if (service === 'command' && (action === 'web.agent'
          || (action === 'command.automate' && payload?.skill === 'web.agent'))) {
        return discoveredUrl ? { data: { bestUrl: discoveredUrl } } : { ok: false, error: 'no results' };
      }
      return null;
    },
  };
}

async function runTests() {
  section('Fallback URL generation');
  await it('generates a standard www fallback', () => {
    if (_fallbackStartUrl('foo') !== 'https://www.foo.com') {
      throw new Error('fallback URL mismatch');
    }
  });
  await it('preserves normalized service key in fallback', () => {
    if (_fallbackStartUrl('openai') !== 'https://www.openai.com') {
      throw new Error('fallback URL mismatch');
    }
  });

  section('Parking content detection');
  await it('detects parking text', () => {
    if (!_isParkingContent('This domain is for sale - make an offer')) {
      throw new Error('should be parking content');
    }
  });
  await it('accepts normal page text', () => {
    if (_isParkingContent('Welcome to Gmail. Secure email for everyone.')) {
      throw new Error('should not be parking content');
    }
  });

  section('HTTP verification');
  let server;
  let serverUrl;
  try {
    const s = await startTestServer((req, res) => {
      if (req.url === '/good') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><head><title>Foo Official Site</title></head><body>Welcome to Foo</body></html>');
      } else if (req.url === '/parking') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><head><title>Domain is for sale</title></head><body>Buy this domain</body></html>');
      } else if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/good' });
        res.end();
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    });
    server = s.server;
    serverUrl = s.url;

    await it('accepts a reachable, relevant page', async () => {
      const v = await _verifyDiscoveredUrl(`${serverUrl}/good`, 'foo');
      if (!v.ok) throw new Error(`Expected ok but got ${v.reason}`);
    });
    await it('rejects a parking page', async () => {
      const v = await _verifyDiscoveredUrl(`${serverUrl}/parking`, 'foo');
      if (v.ok) throw new Error('Expected parking-content rejection');
      if (v.reason !== 'parking-content') throw new Error(`Expected parking-content but got ${v.reason}`);
    });
    await it('follows redirects and verifies the landing page', async () => {
      const v = await _verifyDiscoveredUrl(`${serverUrl}/redirect`, 'foo');
      if (!v.ok) throw new Error(`Expected ok but got ${v.reason}`);
    });
    await it('rejects an unreachable page', async () => {
      const v = await _verifyDiscoveredUrl(`${serverUrl}/missing`, 'foo');
      if (v.ok) throw new Error('Expected rejection');
    });
    await it('rejects a domain mismatch when title/body does not contain service', async () => {
      const v = await _verifyDiscoveredUrl(`${serverUrl}/good`, 'bar');
      if (v.ok) throw new Error('Expected domain-mismatch rejection');
      if (v.reason !== 'domain-mismatch') throw new Error(`Expected domain-mismatch but got ${v.reason}`);
    });
  } finally {
    if (server) server.close();
  }

  section('Dynamic discovery with cache');
  let cacheServer;
  let cacheUrl;
  try {
    const s = await startTestServer((req, res) => {
      if (req.url === '/cached') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><head><title>Foo Official Site</title></head><body>Welcome to Foo</body></html>');
      } else if (req.url === '/discovered') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><head><title>Baz Official Site</title></head><body>Welcome to Baz</body></html>');
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    });
    cacheServer = s.server;
    cacheUrl = s.url;

    await it('returns cached URL when it verifies', async () => {
      const adapter = makeMcpAdapter({ cachedUrl: `${cacheUrl}/cached`, discoveredUrl: 'http://127.0.0.1:1/no' });
      const url = await _discoverVerifiedStartUrl('foo', adapter, console);
      if (url !== `${cacheUrl}/cached`) throw new Error(`Expected cached URL, got ${url}`);
      const webCalls = adapter.calls.filter(c => c.service === 'command' && c.action === 'web.agent');
      if (webCalls.length !== 0) throw new Error('web.agent should not be called when cache hits');
    });

    await it('rediscovers and caches when the cached URL no longer verifies', async () => {
      const adapter = makeMcpAdapter({ cachedUrl: `${cacheUrl}/missing`, discoveredUrl: `${cacheUrl}/discovered` });
      const url = await _discoverVerifiedStartUrl('baz', adapter, console);
      if (url !== `${cacheUrl}/discovered`) throw new Error(`Expected discovered URL, got ${url}`);
      const setCalls = adapter.calls.filter(c => c.service === 'user-memory' && c.action === 'profile.set');
      if (setCalls.length !== 1) throw new Error('Expected one profile.set call');
      if (setCalls[0].payload.key !== 'nav-start-url:baz') throw new Error('Wrong cache key');
      if (setCalls[0].payload.valueRef !== `${cacheUrl}/discovered`) throw new Error('Wrong cached value');
    });
  } finally {
    if (cacheServer) cacheServer.close();
  }

  await it('discovers, verifies, and caches a new URL when cache is empty', async () => {
    let server2;
    let url2;
    try {
      const s = await startTestServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><head><title>Qux Official Site</title></head><body>Welcome to Qux</body></html>');
      });
      server2 = s.server;
      url2 = s.url;
      const adapter = makeMcpAdapter({ cachedUrl: null, discoveredUrl: url2 });
      const url = await _discoverVerifiedStartUrl('qux', adapter, console);
      if (url !== url2) throw new Error(`Expected ${url2}, got ${url}`);
      const setCalls = adapter.calls.filter(c => c.service === 'user-memory' && c.action === 'profile.set');
      if (setCalls.length !== 1) throw new Error('Expected one profile.set call');
      if (setCalls[0].payload.key !== 'nav-start-url:qux') throw new Error('Wrong cache key');
      if (setCalls[0].payload.valueRef !== url2) throw new Error('Wrong cached value');
    } finally {
      if (server2) server2.close();
    }
  });

  await it('falls back to generated URL when discovery fails', async () => {
    const adapter = makeMcpAdapter({ cachedUrl: null, discoveredUrl: null });
    const url = await _discoverVerifiedStartUrl('quux', adapter, console);
    if (url !== 'https://www.quux.com') throw new Error(`Expected fallback, got ${url}`);
  });

  await it('falls back when discovered URL is unreachable', async () => {
    const adapter = makeMcpAdapter({ cachedUrl: null, discoveredUrl: 'http://127.0.0.1:1/no' });
    const url = await _discoverVerifiedStartUrl('corge', adapter, console);
    if (url !== 'https://www.corge.com') throw new Error(`Expected fallback, got ${url}`);
  });

  section('User-supplied bare hostname');
  await it('uses a hostname found in the user message', async () => {
    const adapter = makeMcpAdapter({});
    const url = await _resolveStartUrlForService('unknown', 'go to example.org', adapter, console);
    if (url !== 'https://example.org') throw new Error(`Expected https://example.org, got ${url}`);
    const mcpCalls = adapter.calls.filter(c => c.service === 'command' || c.service === 'user-memory');
    if (mcpCalls.length !== 0) throw new Error('Should not call discovery when user provides a hostname');
  });

  section('Cached result invalidation');
  await it('re-normalizes cached results with bare agent ids', async () => {
    const userMessage = 'send a gmail message';
    const adapter = makeMcpAdapter({});
    const llmBackend = {
      async generateAnswer(prompt, opts) {
        // This should only be called if the cache is invalidated.
        return JSON.stringify({
          agents: [{ agentId: 'gmail', role: 'send the email', exists: true, create: false }],
          reasoning: 'Task needs Gmail.',
          question: null,
        });
      },
    };
    const state = {
      intent: { type: 'command_automate' },
      message: userMessage,
      resolvedMessage: userMessage,
      llmBackend,
      mcpAdapter: adapter,
      logger: console,
      resolveAgentResult: {
        _message: userMessage,
        agents: [{ agentId: 'gmail', role: 'send the email', exists: true }],
      },
    };
    const result = await resolveAgent(state);
    const agents = result.resolveAgentResult?.agents || [];
    if (agents.length !== 1) throw new Error(`Expected 1 agent, got ${agents.length}`);
    if (agents[0].agentId !== 'gmail.agent') throw new Error(`Expected gmail.agent, got ${agents[0].agentId}`);
    const listCalls = adapter.calls.filter(c => c.service === 'command' && c.action === 'agent.list');
    if (listCalls.length !== 1) throw new Error(`Expected agent.list to be called after cache invalidation, got ${listCalls.length}`);
  });

  await it('reuses cached results with normalized agent ids', async () => {
    const userMessage = 'send a gmail message';
    const adapter = makeMcpAdapter({});
    const llmBackend = {
      async generateAnswer() { throw new Error('LLM should not be called'); },
    };
    const state = {
      intent: { type: 'command_automate' },
      message: userMessage,
      resolvedMessage: userMessage,
      llmBackend,
      mcpAdapter: adapter,
      logger: console,
      resolveAgentResult: {
        _message: userMessage,
        agents: [{ agentId: 'gmail.agent', role: 'send the email', exists: true }],
      },
    };
    const result = await resolveAgent(state);
    const agents = result.resolveAgentResult?.agents || [];
    if (agents.length !== 1) throw new Error(`Expected 1 agent, got ${agents.length}`);
    if (agents[0].agentId !== 'gmail.agent') throw new Error(`Expected gmail.agent, got ${agents[0].agentId}`);
    const listCalls = adapter.calls.filter(c => c.service === 'command' && c.action === 'agent.list');
    if (listCalls.length !== 0) throw new Error(`Expected cache hit, but agent.list was called ${listCalls.length} times`);
  });

  section('App-type create coercion');
  await it("coerces create:true type:'app' to 'browser' (deleted-agent re-create path)", async () => {
    const userMessage = "Open Figma and create a new design file called 'Church Logo Draft'";
    const adapter = makeMcpAdapter({});
    const llmBackend = {
      async generateAnswer() {
        return JSON.stringify({
          agents: [{
            agentId: 'figma.agent',
            role: 'open Figma and create a new design file',
            exists: false,
            create: true,
            type: 'app',
            service: 'figma',
          }],
          reasoning: 'Figma has a desktop app.',
          question: null,
        });
      },
    };
    const state = {
      intent: { type: 'command_automate' },
      message: userMessage,
      resolvedMessage: userMessage,
      llmBackend,
      mcpAdapter: adapter,
      logger: { info() {}, warn() {}, debug() {}, error() {} },
      _taskClassification: { taskType: 'browser', targetService: 'figma' },
    };
    const result = await resolveAgent(state);
    const agents = result.resolveAgentResult?.agents || [];
    if (agents.length !== 1) throw new Error(`Expected 1 agent, got ${agents.length}`);
    if (agents[0].type !== 'browser') throw new Error(`Expected type 'browser', got '${agents[0].type}'`);
    if (agents[0].agentId !== 'figma.agent') throw new Error(`Expected figma.agent, got ${agents[0].agentId}`);
    // New contract: runtime never resolves startUrls for unregistered
    // (create:true) specs — onboarding, including startUrl resolution, is a
    // compile-time step. The spec flows to preflight's agent_not_onboarded
    // escalation instead.
    if (agents[0].exists !== false) throw new Error(`Expected exists:false (unregistered), got ${agents[0].exists}`);
    if (agents[0].startUrl) throw new Error(`Runtime must not resolve startUrls for unregistered specs — got ${agents[0].startUrl}`);
  });

  section('Task-type guards');
  await it('skips agent selection for local_system tasks (no LLM, no fake agent)', async () => {
    const userMessage = 'check the time on my computer';
    const adapter = makeMcpAdapter({});
    const llmBackend = {
      async generateAnswer() { throw new Error('LLM should not be called for local_system tasks'); },
    };
    const state = {
      intent: { type: 'command_automate' },
      message: userMessage,
      resolvedMessage: userMessage,
      llmBackend,
      mcpAdapter: adapter,
      logger: console,
      _taskClassification: { taskType: 'local_system', isFollowUp: true, followUpTarget: 'current system time' },
    };
    const result = await resolveAgent(state);
    const agents = result.resolveAgentResult?.agents || [];
    if (agents.length !== 0) throw new Error(`Expected 0 agents for local_system, got ${agents.length}: ${JSON.stringify(agents)}`);
    if (result.resolveAgentResult?.question !== null) throw new Error('Expected question: null for local_system');
    const listCalls = adapter.calls.filter(c => c.service === 'command' && c.action === 'agent.list');
    if (listCalls.length !== 0) throw new Error(`Expected no agent.list call for local_system, got ${listCalls.length}`);
  });

  section('Multi-service mention exemption');
  // Regression: "ask grok and chatgpt this question and compare the two" was
  // collapsed to chatgpt.agent alone — the domain-mismatch guard rejected
  // grok.agent because singular targetService was 'chatgpt' (from follow-up
  // context), even though the user explicitly named both services.
  const _regAgents = [
    { id: 'grok.agent', type: 'browser', start_url: 'https://grok.com/' },
    { id: 'chatgpt.agent', type: 'browser', start_url: 'https://chatgpt.com/' },
    { id: 'notion.agent', type: 'browser', start_url: 'https://notion.so/' },
    { id: 'linear.agent', type: 'browser', start_url: 'https://linear.app/' },
  ];

  await it('keeps multiple explicitly-named agents when targetService matches only one', async () => {
    const userMessage = 'ask grok and chatgpt this question and compare the two';
    const adapter = makeMcpAdapter({ registeredAgents: _regAgents });
    const llmBackend = {
      async generateAnswer() {
        return JSON.stringify({
          agents: [
            { agentId: 'grok.agent', role: 'ask Grok the question', exists: true, create: false },
            { agentId: 'chatgpt.agent', role: 'ask ChatGPT the question', exists: true, create: false },
          ],
          reasoning: 'User named both services.',
          question: null,
        });
      },
    };
    const state = {
      intent: { type: 'command_automate' },
      message: userMessage,
      resolvedMessage: userMessage,
      llmBackend,
      mcpAdapter: adapter,
      logger: { info() {}, warn() {}, debug() {}, error() {} },
      _taskClassification: { taskType: 'browser', targetService: 'chatgpt', isFollowUp: true, followUpTarget: 'how many kids does Elon Musk have' },
    };
    const result = await resolveAgent(state);
    const ids = (result.resolveAgentResult?.agents || []).map(a => a.agentId).sort();
    if (ids.join(',') !== 'chatgpt.agent,grok.agent') {
      throw new Error(`Expected both agents kept, got ${JSON.stringify(ids)}`);
    }
  });

  await it('still rejects a wrong-service agent the user did not name', async () => {
    const userMessage = 'check my open linear tickets';
    const adapter = makeMcpAdapter({ registeredAgents: _regAgents });
    const llmBackend = {
      async generateAnswer() {
        return JSON.stringify({
          agents: [
            { agentId: 'linear.agent', role: 'list open tickets', exists: true, create: false },
            { agentId: 'notion.agent', role: 'check notion board', exists: true, create: false },
          ],
          reasoning: 'Hallucinated notion alongside linear.',
          question: null,
        });
      },
    };
    const state = {
      intent: { type: 'command_automate' },
      message: userMessage,
      resolvedMessage: userMessage,
      llmBackend,
      mcpAdapter: adapter,
      logger: { info() {}, warn() {}, debug() {}, error() {} },
      _taskClassification: { taskType: 'browser', targetService: 'linear' },
    };
    const result = await resolveAgent(state);
    const ids = (result.resolveAgentResult?.agents || []).map(a => a.agentId);
    if (!ids.includes('linear.agent')) throw new Error(`Expected linear.agent kept, got ${JSON.stringify(ids)}`);
    if (ids.includes('notion.agent')) throw new Error('notion.agent should be rejected — not named in the message');
  });

  const { _messageMentionsAgent } = resolveAgent;
  await it('_messageMentionsAgent detects explicit service names', () => {
    if (!_messageMentionsAgent('ask grok and chatgpt this question', 'grok.agent', 'grok')) throw new Error('should detect grok');
    if (!_messageMentionsAgent('ask grok and chatgpt this question', 'chatgpt.agent', 'chatgpt')) throw new Error('should detect chatgpt');
    if (_messageMentionsAgent('check my open linear tickets', 'notion.agent', 'notion')) throw new Error('should not detect notion');
  });

  // ── Local-file subject guard — misroutes that produced the Word Online auth
  // card: follow-ups about "the file" must skip service-agent selection ───────
  section('Local-file subject guard');
  const _failLlm = { async generateAnswer() { throw new Error('LLM selection should not run for a local-file subject'); } };
  const _fileAgents = [{ id: 'microsoft_word_online.agent', name: 'Word Online' }, { id: 'gmail.agent', name: 'Gmail' }];

  await it('local_file follow-up with no service mention → skips LLM selection', async () => {
    const msg = 'refering to the proofread text file';
    const result = await resolveAgent({
      message: msg, resolvedMessage: msg, llmBackend: _failLlm,
      mcpAdapter: makeMcpAdapter({ registeredAgents: _fileAgents }),
      logger: console, intent: { type: 'command_automate' },
      _taskClassification: { taskType: 'local_file', isFollowUp: true },
    });
    const agents = result.resolveAgentResult?.agents;
    if (!Array.isArray(agents) || agents.length !== 0) throw new Error(`expected no agents, got ${JSON.stringify(agents)}`);
  });

  await it('ambiguous taskType + activeDocRef:file → skips LLM selection', async () => {
    const msg = 'I need you to update the file and make it longer better explanation';
    const result = await resolveAgent({
      message: msg, resolvedMessage: msg, llmBackend: _failLlm,
      mcpAdapter: makeMcpAdapter({ registeredAgents: _fileAgents }),
      logger: console, intent: { type: 'command_automate' },
      _taskClassification: { taskType: 'ambiguous', activeDocRef: 'file', activeDocTarget: '/tmp/x.txt' },
    });
    const agents = result.resolveAgentResult?.agents;
    if (!Array.isArray(agents) || agents.length !== 0) throw new Error(`expected no agents, got ${JSON.stringify(agents)}`);
  });

  await it('[File:] tag in message → skips LLM selection', async () => {
    const msg = '[File: /Users/x/notes.txt] clean this up';
    const result = await resolveAgent({
      message: msg, resolvedMessage: msg, llmBackend: _failLlm,
      mcpAdapter: makeMcpAdapter({ registeredAgents: _fileAgents }),
      logger: console, intent: { type: 'command_automate' },
      _taskClassification: { taskType: 'ambiguous' },
    });
    const agents = result.resolveAgentResult?.agents;
    if (!Array.isArray(agents) || agents.length !== 0) throw new Error(`expected no agents, got ${JSON.stringify(agents)}`);
  });

  await it('local_file follow-up that names a service → LLM selection proceeds', async () => {
    const msg = 'email me this file via gmail';
    const result = await resolveAgent({
      message: msg, resolvedMessage: msg,
      llmBackend: {
        async generateAnswer() {
          return JSON.stringify({ agents: [{ agentId: 'gmail.agent', role: 'send the file', exists: true }], reasoning: 'gmail', question: null });
        },
      },
      mcpAdapter: makeMcpAdapter({ registeredAgents: _fileAgents }),
      logger: console, intent: { type: 'command_automate' },
      _taskClassification: { taskType: 'local_file', isFollowUp: true },
    });
    const agents = result.resolveAgentResult?.agents || [];
    if (!agents.length || !String(agents[0].agentId).includes('gmail')) {
      throw new Error(`expected gmail agent, got ${JSON.stringify(agents)}`);
    }
  });

  section('Live-page gate — unbound extension (observed incident)');
  // task_8ed46ab9: "explain to me what's on this page" on an UNBOUND Chrome
  // window. resolveReferencesV2 resolved the SERP URL into activeDocTarget via
  // the frontmost-app path, but _extConnected was false — the old gate
  // required extension connectivity, so it missed and the selection LLM asked
  // "Which page would you like me to explain?" → QuestionCard.
  const _liveAgents = [{ id: 'gmail.agent', name: 'Gmail' }, { id: 'slack.agent', name: 'Slack' }];

  await it('query + activeDocRef:url + activeDocTarget (no extension) → skips LLM selection', async () => {
    const msg = 'explain to me what\'s on this page';
    const result = await resolveAgent({
      message: msg, resolvedMessage: msg,
      llmBackend: { async generateAnswer() { throw new Error('LLM selection should not run for a resolved live-page subject'); } },
      mcpAdapter: makeMcpAdapter({ registeredAgents: _liveAgents }),
      logger: console, intent: { type: 'command_automate' },
      _taskClassification: { taskType: 'query', activeDocRef: 'url', activeDocTarget: 'https://www.google.com/search?q=chinese+MSS' },
      _extConnected: false,
      _priorScreenContext: { appName: 'Google Chrome', windowTitle: 'chinese MSS - Google Search', url: 'https://www.google.com/search?q=chinese+MSS' },
    });
    const agents = result.resolveAgentResult?.agents;
    if (!Array.isArray(agents) || agents.length !== 0) throw new Error(`expected no agents, got ${JSON.stringify(agents)}`);
    if (result.resolveAgentResult?.question !== null) throw new Error(`expected question:null, got ${JSON.stringify(result.resolveAgentResult?.question)}`);
  });

  await it('live-page task on priorScreenContext.url alone → skips LLM selection', async () => {
    const msg = 'sum up the good comments on this page';
    const result = await resolveAgent({
      message: msg, resolvedMessage: msg,
      llmBackend: { async generateAnswer() { throw new Error('LLM selection should not run'); } },
      mcpAdapter: makeMcpAdapter({ registeredAgents: _liveAgents }),
      logger: console, intent: { type: 'command_automate' },
      _taskClassification: { taskType: 'browser', activeDocRef: 'url', activeDocTarget: 'https://youtube.com/watch?v=abc' },
      _priorScreenContext: { appName: 'Google Chrome', url: 'https://youtube.com/watch?v=abc' },
    });
    if (result.resolveAgentResult?.question !== null) throw new Error('expected no question');
  });

  await it('live-page task naming a service → LLM selection still runs', async () => {
    const msg = 'post a summary of this page to slack';
    const result = await resolveAgent({
      message: msg, resolvedMessage: msg,
      llmBackend: {
        async generateAnswer() {
          return JSON.stringify({ agents: [{ agentId: 'slack.agent', role: 'post the summary', exists: true }], reasoning: 'slack named', question: null });
        },
      },
      mcpAdapter: makeMcpAdapter({ registeredAgents: _liveAgents }),
      logger: console, intent: { type: 'command_automate' },
      _taskClassification: { taskType: 'browser', activeDocRef: 'url', activeDocTarget: 'https://youtube.com/watch?v=abc', targetService: 'slack' },
      _priorScreenContext: { appName: 'Google Chrome', url: 'https://youtube.com/watch?v=abc' },
    });
    const agents = result.resolveAgentResult?.agents || [];
    if (!agents.length || !String(agents[0].agentId).includes('slack')) {
      throw new Error(`expected slack agent selected, got ${JSON.stringify(agents)}`);
    }
  });

  await it('non-resolved surface with no page evidence → LLM question still surfaces (no drop)', async () => {
    // The bug class is "asked about an already-resolved referent" — when
    // nothing is resolved the question is legitimate and must reach the user.
    const msg = 'explain the quarterly report';
    let asked = null;
    const result = await resolveAgent({
      message: msg, resolvedMessage: msg,
      llmBackend: {
        async generateAnswer() {
          return JSON.stringify({ agents: [], reasoning: 'no matching agent', question: 'Which page would you like me to explain?' });
        },
      },
      mcpAdapter: makeMcpAdapter({ registeredAgents: _liveAgents }),
      logger: console, intent: { type: 'command_automate' },
      _taskClassification: { taskType: 'query' },
      gatherAnswerCallback: async (q) => { asked = q; return null; },
    });
    if (asked !== 'Which page would you like me to explain?') {
      throw new Error(`expected the page-identity question to surface when nothing is resolved, got ${JSON.stringify(asked)}`);
    }
  });

  await it('LLM page-identity question on a resolved surface → dropped to passthrough', async () => {
    // Second safety net: even when the skip-gate misses (e.g. taskType not in
    // the gate list) and the LLM emits "which page?", the identity drop kills
    // it before the QuestionCard.
    const msg = 'tell me about the discussion here';
    let asked = null;
    const result = await resolveAgent({
      message: msg, resolvedMessage: msg,
      llmBackend: {
        async generateAnswer() {
          return JSON.stringify({ agents: [], reasoning: 'unclear', question: 'Which page are you referring to?' });
        },
      },
      mcpAdapter: makeMcpAdapter({ registeredAgents: _liveAgents }),
      logger: console, intent: { type: 'command_automate' },
      _taskClassification: { taskType: 'ambiguous', activeDocRef: 'url', activeDocTarget: 'https://news.ycombinator.com/' },
      gatherAnswerCallback: async (q) => { asked = q; return null; },
    });
    if (asked !== null) throw new Error(`expected no user-facing question, got ${JSON.stringify(asked)}`);
    if (result.resolveAgentResult?.question !== null) throw new Error('expected question:null after identity drop');
  });

  console.log(`\n${'─'.repeat(72)}`);
  if (_failed === 0) {
    console.log(`✅ All ${_passed} tests passed.`);
  } else {
    console.log(`❌ ${_passed} passed, ${_failed} failed.`);
    for (const f of _failures) {
      console.log(`   - ${f.label}: ${f.error}`);
    }
    process.exitCode = 1;
  }
}

runTests().catch((err) => {
  console.error('Test runner error:', err);
  process.exitCode = 1;
});
