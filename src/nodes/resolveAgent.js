'use strict';

const http  = require('http');
const https = require('https');
const { formatHistoryTurns } = require('../utils/formatHistoryTurns');
const { parseLlmJson } = require('../utils/parseLlmJson');
const { fuzzyMatch } = require('../utils/fuzzyMatch');
const { _canonicalService } = require('../utils/localPlanTemplates');
const { makeAskDecision, boundedDecision } = require('../utils/askDecision');
const { _liveSurface, isIdentityResolved, isReferentIdentityQuestion } = require('../utils/liveSurface');

/**
 * resolveAgent.js — StateGraph node
 *
 * LLM-driven agent selection. Decides which registered agents should be used,
 * which new agents need to be created, or what question to ask the user when
 * the task is ambiguous. Replaces regex-based service selection in enrichIntentV2.
 *
 * State inputs:
 *   state.intent.type          — must be 'command_automate' to activate
 *   state.message              — original user request
 *   state.resolvedMessage      — entity-resolved request
 *   state.llmBackend           — LLM backend for the selection prompt
 *   state.mcpAdapter           — MCP adapter to fetch registered agents
 *   state.gatherAnswerCallback — async fn(question) that awaits user reply inline
 *   state.progressCallback     — optional progress callback for ask_user events
 *
 * State outputs:
 *   state.resolveAgentResult   — { agents, reasoning, question }
 *   state.resolveAgentAnswers  — accumulated [{question, answer}] pairs
 */

const MAX_ROUNDS = 3;

// Agent canonicalization map — maps service-specific agents to their canonical
// parent agent when they share the same authentication. This prevents the LLM
// from selecting google_docs.agent when the user already has an authenticated
// google.agent that handles all Google services.
// NOTE: gmail.agent is NOT mapped to google.agent — it has separate auth.
// Canonical source: shared/agent-canonical.cjs (also used by planRunner's
// session-group locking so same-session plan tasks serialize).
const { AGENT_CANONICAL_MAP } = require('../utils/agentCanonical.cjs');

// Generic local-resource nouns are never real services. The LLM occasionally
// nominates them for creation ("run X in the terminal" → terminal.agent,
// create:true type:cli), which sends preflight into brew-install on a
// nonexistent formula. Shell/terminal/console/file/screen tasks are handled by
// generic skills (shell.run, fs.*, app.agent, screen.capture) — drop create
// specs that name one of these.
const GENERIC_LOCAL_NOUNS = new Set([
  'terminal', 'shell', 'console', 'cmd', 'commandline', 'command_line',
  'bash', 'zsh', 'sh', 'powershell', 'terminal.app', 'iterm',
  'file', 'files', 'folder', 'folders', 'finder', 'directory',
  'desktop', 'screen', 'system', 'computer', 'machine', 'os', 'macos',
  'fs', 'filesystem', 'path', 'process', 'clipboard', 'keyboard', 'mouse',
]);

// Known service hostname aliases for verification. Smaller and more stable than a
// full URL map; the primary source of truth is discovered via web.agent.
const SERVICE_HOST_ALIASES = {
  gmail:     ['google.com', 'mail.google.com'],
  youtube:   ['youtube.com'],
  github:    ['github.com'],
  chatgpt:   ['chatgpt.com', 'openai.com'],
  openai:    ['openai.com', 'chatgpt.com', 'platform.openai.com'],
  claude:    ['claude.ai', 'anthropic.com'],
  anthropic: ['anthropic.com', 'claude.ai'],
  twitter:   ['twitter.com', 'x.com'],
  x:         ['x.com', 'twitter.com'],
  grok:      ['grok.com', 'x.ai'],
  deepseek:  ['deepseek.com', 'chat.deepseek.com'],
  perplexity:['perplexity.ai'],
  reddit:    ['reddit.com'],
  linkedin:  ['linkedin.com'],
  facebook:  ['facebook.com'],
  instagram: ['instagram.com'],
  spotify:   ['spotify.com', 'open.spotify.com'],
  netflix:   ['netflix.com'],
  amazon:    ['amazon.com'],
  ebay:      ['ebay.com'],
  notion:    ['notion.so'],
  slack:     ['slack.com'],
  discord:   ['discord.com'],
  w3schools: ['w3schools.com'],
  google:    ['google.com'],
};

const NAV_START_URL_KEY_PREFIX = 'nav-start-url:';

// Deterministic check: does the given start_url's domain contain the targetService
// tokens? Used in _normalizeAgentResult to reject wrong-service agent selections
// (e.g. notion.agent selected for a Linear task).
//
// Examples:
//   _domainsMatchService('https://app.notion.com', 'linear')        → false (mismatch)
//   _domainsMatchService('https://linear.app', 'linear')            → true
//   _domainsMatchService('https://calendar.google.com', 'google_calendar') → true
//   _domainsMatchService('https://mail.google.com', 'gmail')        → true (alias)
//
// Token matching: targetService is split into tokens (e.g. "google_calendar" →
// ["google", "calendar"]). Each service token (length >= 3) must appear in the
// domain tokens, with bidirectional substring tolerance.
function _domainsMatchService(startUrl, targetService) {
  if (!startUrl || !targetService) return false;
  let host;
  try { host = new URL(startUrl).hostname.toLowerCase(); }
  catch (_) { return false; }
  const domainTokens = host.split('.').filter(t => t && t !== 'www');
  const svcKey = targetService.toLowerCase().replace(/[^a-z0-9_]/g, '');
  // Split targetService into tokens: "google_calendar" → ["google", "calendar"]
  const svcTokens = svcKey
    .split(/[_\s]+/)
    .filter(t => t.length >= 3); // ignore short tokens
  if (svcTokens.length === 0) return false;
  // Check 1: all service tokens appear in the domain tokens (bidirectional substring)
  const tokenMatch = svcTokens.every(svcTok =>
    domainTokens.some(domTok => domTok === svcTok || domTok.includes(svcTok) || svcTok.includes(domTok))
  );
  if (tokenMatch) return true;
  // Check 2: the domain matches a known alias for the service
  // (e.g. gmail → google.com, so mail.google.com matches gmail)
  const aliases = SERVICE_HOST_ALIASES[svcKey] || [];
  const aliasMatch = aliases.some(alias => {
    const a = alias.toLowerCase().replace(/^www\./, '');
    return host === a || host.endsWith('.' + a);
  });
  return aliasMatch;
}

// Check if the user message mentions any registered agent, service name, or known
// host alias — with fuzzy tolerance for misspellings (e.g. "CatGpt" → chatgpt).
// Uses Levenshtein distance < 30% of longer token length (same threshold as
// instruction.runner.cjs _fuzzyTextMatch).
function _messageMentionsServiceOrAgent(userMessage, registeredAgents) {
  if (!userMessage) return false;
  const msg = userMessage.toLowerCase();
  const tokens = msg.match(/[a-z0-9]+/g) || [];
  if (tokens.length === 0) return false;

  // Build the set of names to check against
  const names = new Set();
  for (const a of (registeredAgents || [])) {
    if (a.id) names.add(a.id.toLowerCase().replace(/\.agent$/, '')); // "chatgpt" from "chatgpt.agent"
    if (a.service) names.add(a.service.toLowerCase());
  }
  for (const [svc, aliases] of Object.entries(SERVICE_HOST_ALIASES)) {
    names.add(svc.toLowerCase());
    for (const alias of aliases) {
      names.add(alias.toLowerCase().replace(/^www\./, '').replace(/\.[a-z]+$/, '')); // "chatgpt.com" → "chatgpt"
    }
  }

  for (const token of tokens) {
    if (token.length < 3) continue; // skip very short tokens (a, an, the)
    for (const name of names) {
      // Fuzzy matching short service names against arbitrary message words is
      // dictionary roulette — "line"~linear and "entry"~etsy (both dist 2)
      // defeated the local-file skip and let ResolveAgent invent fs.agent for
      // "append the line 'second entry' to /tmp/e2e/log.txt". A missed typo
      // only falls through to LLM selection (which still reads the message);
      // a false hit silently bypasses the skip. Exact match for short names,
      // fuzzy only for long ones where collisions are rare.
      if (token === name) return true;
      if (name.length >= 8 && fuzzyMatch(token, name)) return true;
    }
  }
  return false;
}

// Check if the user message explicitly names ONE specific agent/service — e.g.
// "grok" in "ask grok and chatgpt this question". Used by the domain-mismatch
// guard to exempt agents the user asked for by name: the guard exists to fix
// wrong-service selections on prompts that never named a service, not to strip
// agents the user explicitly requested alongside the targetService.
function _messageMentionsAgent(userMessage, agentId, service) {
  if (!userMessage) return false;
  const tokens = (userMessage.toLowerCase().match(/[a-z0-9]+/g) || []).filter(t => t.length >= 3);
  if (tokens.length === 0) return false;
  const names = new Set();
  if (agentId) names.add(agentId.toLowerCase().replace(/\.agent$/, ''));
  if (service) names.add(service.toLowerCase());
  const svcKey = (service || (agentId || '').replace(/\.agent$/, '')).toLowerCase().replace(/[^a-z0-9_]/g, '');
  for (const alias of (SERVICE_HOST_ALIASES[svcKey] || [])) {
    names.add(alias.toLowerCase().replace(/^www\./, '').replace(/\.[a-z]+$/, ''));
  }
  for (const token of tokens) {
    for (const name of names) {
      // Same collision class as _messageMentionsServiceOrAgent — fuzzy on
      // short names matches common words ("help"~yelp). Exact for <8 chars.
      if (token === name) return true;
      if (name.length >= 8 && fuzzyMatch(token, name)) return true;
    }
  }
  return false;
}

function _fallbackStartUrl(serviceKey) {
  return `https://www.${serviceKey}.com`;
}

// Bounded edit distance (early-exits past cap) — used for typo-tolerant
// destination verification ("cacthy" vs "cathay" = 2 edits).
function _levenshtein(a, b, cap = 3) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > cap) return cap + 1;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// Typo-tolerant name match — search engines correct misspellings, so the
// canonical site can't contain the typo'd token ("cacthy" → cathaypacific.com
// fails exact matching). Every non-trivial display-name token must match a
// host label or title token exactly or within 2 edits.
function _fuzzyNameMatch(host, titleLower, displayName) {
  const dispToks = (String(displayName || '').toLowerCase().match(/[a-z0-9]{4,}/g) || []);
  if (!dispToks.length) return false;
  const hayToks = new Set([
    ...String(host || '').split(/[^a-z0-9]+/).filter(t => t.length >= 3),
    ...(String(titleLower || '').match(/[a-z0-9]{3,}/g) || []),
  ]);
  return dispToks.every(dt =>
    [...hayToks].some(ht =>
      ht.includes(dt) || dt.includes(ht)
      || (dt.length >= 5 && _levenshtein(dt, ht) <= 2)));
}

function _isParkingContent(text = '') {
  const t = text.toLowerCase();
  return /\bdomain\s+(for\s+sale|is\s+for\s+sale|available\s+for\s+sale)\b/.test(t)
    || /\bbuy\s+this\s+domain\b/.test(t)
    || /\bmake\s+an?\s+offer\b/.test(t)
    || /\bparked\s+(by|domain|page)\b/.test(t)
    || /\binquire\s+about\s+this\s+domain\b/.test(t)
    || /\bthis\s+domain\s+(may\s+be|is)\s+(for\s+sale|available)\b/.test(t)
    || /buy.*domain|domain.*sale|domain.*park|domainbroker/i.test(t);
}

async function _httpGetBody(url, maxBytes = 4096, timeoutMs = 6000, redirectDepth = 0) {
  return new Promise((resolve) => {
    if (redirectDepth > 3) return resolve({ ok: false, reason: 'too-many-redirects' });
    let parsed;
    try { parsed = new URL(url); } catch (_) { return resolve({ ok: false, reason: 'invalid-url' }); }
    const protocol = parsed.protocol === 'https:' ? https : http;
    const req = protocol.get(url, { timeout: timeoutMs }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        const loc = new URL(res.headers.location, url).toString();
        return _httpGetBody(loc, maxBytes, timeoutMs, redirectDepth + 1).then(resolve);
      }
      if (status >= 400) return resolve({ ok: false, reason: `http-${status}` });
      let body = '';
      let bytes = 0;
      res.on('data', (chunk) => {
        body += chunk;
        bytes += chunk.length;
        if (bytes >= maxBytes) {
          try { req.destroy(); } catch (_) {}
          resolve({ ok: true, body: body.slice(0, maxBytes), finalUrl: url });
        }
      });
      res.on('end', () => resolve({ ok: true, body, finalUrl: url }));
    });
    req.on('error', () => resolve({ ok: false, reason: 'network-error' }));
    req.on('timeout', () => {
      try { req.destroy(); } catch (_) {}
      resolve({ ok: false, reason: 'timeout' });
    });
  });
}

async function _verifyDiscoveredUrl(url, serviceKey, displayName) {
  let parsed;
  try { parsed = new URL(url); } catch (_) { return { ok: false, reason: 'invalid-url' }; }
  const probe = await _httpGetBody(url, 4096, 6000);
  if (!probe.ok) return probe;

  const titleMatch = probe.body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim() : '';
  if (_isParkingContent(title) || _isParkingContent(probe.body)) {
    return { ok: false, reason: 'parking-content' };
  }

  const host = parsed.hostname.toLowerCase();
  const service = serviceKey.toLowerCase();
  // Multi-word names ("cathay pacific" → key "cathaypacific") can't match a
  // spaced title or a dotted host unless both sides normalize — compare the
  // display name AND the squashed key, plus the host's root label.
  const disp = String(displayName || '').toLowerCase().trim();
  const _squash = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const acceptedHosts = [service, ...(SERVICE_HOST_ALIASES[service] || [])];
  const hostMatch = acceptedHosts.some(a => {
    const aa = String(a || '').toLowerCase().replace(/^www\./, '');
    return host === aa || host.endsWith('.' + aa) || host.split('.')[0] === _squash(aa) || _squash(host) === _squash(aa);
  });
  const titleL = title.toLowerCase();
  const bodyL = probe.body.toLowerCase();
  const textMatch = (!!service && (titleL.includes(service) || bodyL.includes(service)))
    || (!!disp && (titleL.includes(disp) || bodyL.includes(disp)))
    || (!!disp && _squash(titleL).includes(_squash(disp)));
  if (!hostMatch && !textMatch && !_fuzzyNameMatch(host, titleL, disp)) {
    return { ok: false, reason: 'domain-mismatch' };
  }

  return { ok: true, finalUrl: probe.finalUrl || url };
}

async function _discoverVerifiedStartUrl(serviceKey, mcpAdapter, logger, displayName) {
  if (!mcpAdapter) return _fallbackStartUrl(serviceKey);

  // 1. Check user-memory cache first.
  try {
    const cached = await mcpAdapter.callService('user-memory', 'profile.get', {
      key: `${NAV_START_URL_KEY_PREFIX}${serviceKey}`,
    }, { timeoutMs: 2000 }).catch(() => null);
    const cachedUrl = cached?.data?.valueRef;
    if (cachedUrl) {
      const verified = await _verifyDiscoveredUrl(cachedUrl, serviceKey, displayName);
      if (verified.ok) return cachedUrl;
      logger.info(`[Node:ResolveAgent] Cached start URL ${cachedUrl} failed verification — rediscovering ${serviceKey}`);
    }
  } catch (err) {
    logger.debug(`[Node:ResolveAgent] Cache lookup failed for ${serviceKey}: ${err.message}`);
  }

  // 2. Discover via web.agent — the display name ("cathay pacific") searches
  // better than the squashed key ("cathaypacific").
  const _q = String(displayName || '').trim() || serviceKey;
  let bestUrl = null;
  try {
    const webRes = await mcpAdapter.callService('command', 'command.automate', {
      skill: 'web.agent',
      args: {
        action: 'search_and_navigate',
        query: `${_q} official website`,
        preferDomain: serviceKey,
      },
    }, { timeoutMs: 12000 }).catch(() => null);
    bestUrl = webRes?.data?.result?.bestUrl
      || webRes?.data?.bestUrl
      || webRes?.result?.bestUrl
      || webRes?.bestUrl
      || null;
  } catch (err) {
    logger.warn(`[Node:ResolveAgent] web.agent discovery failed for ${serviceKey}: ${err.message}`);
  }

  // 3. Verify and cache.
  if (bestUrl) {
    const verified = await _verifyDiscoveredUrl(bestUrl, serviceKey, displayName);
    if (verified.ok) {
      try {
        await mcpAdapter.callService('user-memory', 'profile.set', {
          key: `${NAV_START_URL_KEY_PREFIX}${serviceKey}`,
          valueRef: bestUrl,
          service: serviceKey,
        }, { timeoutMs: 3000 }).catch(() => {});
      } catch (err) {
        logger.debug(`[Node:ResolveAgent] Cache write failed for ${serviceKey}: ${err.message}`);
      }
      return bestUrl;
    }
    logger.info(`[Node:ResolveAgent] Discovered URL ${bestUrl} failed verification — using fallback for ${serviceKey}`);
  }

  return _fallbackStartUrl(serviceKey);
}

async function _resolveStartUrlForService(service, userMessage, mcpAdapter, logger) {
  if (!service) return null;
  const key = service.toLowerCase().replace(/[^a-z0-9_]/g, '');
  // If the user typed a bare hostname (e.g. "w3schools.com"), use it directly.
  const hostMatch = String(userMessage || '').match(/(?:https?:\/\/)?([a-z0-9][a-z0-9-]*\.[a-z]{2,})/i);
  if (hostMatch) {
    const host = hostMatch[1].toLowerCase();
    return `https://${host}`;
  }
  return _discoverVerifiedStartUrl(key, mcpAdapter, logger, service);
}

const SYSTEM_PROMPT = `You are an agent selection assistant for a desktop automation system.

Given the user's task and the list of registered agents, decide which agents should be used, which new agents need to be created, or what concise question to ask the user if the task is ambiguous.

Registered agents are tools the system can use. Each has:
- id: e.g., "gmail.agent", "github.agent", "notion.agent"
- type: "cli" (command-line/API), "browser" (web automation), "app" (desktop app), "api_key", "bearer", or "basic" (REST credential agents)
- service: the service name, e.g., "gmail", "github", "notion"
- capabilities: list of actions the agent can perform
- status: "healthy", "degraded", "needs_update", etc.

Reason top-down:
1. What kind of execution does the task need? (CLI/API, browser, app, credential REST, or a mix)
2. Which registered agents, if any, can accomplish the task or part of it? Partial fits are allowed.
3. Prefer CLI/API agents first, then browser/app agents, then credential agents, when multiple can do the same thing.
4. For any gaps where no registered agent fits and the task maps to a browser or REST service, emit create: true.
5. If the task is ambiguous and no clear service/domain can be inferred, output a concise question to ask the user.

Respond with ONLY a single valid JSON object. No markdown, no prose, no code fences, no explanation before or after. The response must be parseable by JSON.parse().

Use this exact shape:
{
  "agents": [
    { "agentId": "gmail.agent", "role": "send the email", "exists": true, "create": false },
    { "agentId": "foo.agent", "role": "fetch the report", "exists": false, "create": true, "type": "browser", "service": "foo", "startUrl": "https://www.foo.com" }
  ],
  "reasoning": "The task requires sending an email, so gmail.agent is the right fit.",
  "question": null
}

Rules:
- If the user explicitly mentions an agent, service, or provider by name (e.g., "my gmail agent", "via gmail", "use notion"), select it.
- If the task clearly maps to one or more registered agents, return them in the "agents" array and set "question" to null.
- If the task clearly maps to a browser service but no matching agent is registered, emit "create": true, "type": "browser", and include "startUrl". For REST credential services, use "type": "api_key"/"bearer"/"basic" and include "startUrl". Do NOT ask the user "Would you like to create an agent?".
- For "create": true agents, only use types "browser", "cli", "api_key", "bearer", or "basic" — never "app". Desktop-app control is handled by the generic app.agent skill and does not need a per-service agent, even when the service has a desktop app (e.g. Figma, Slack, Spotify).
- If the task is ambiguous and the service/domain cannot be inferred (e.g., "send an email" without naming a provider), return a concise question like "Which email service should I use?" and leave "agents" empty.
- Only ask the user for clarification when the service is genuinely unknown or ambiguous. Never ask for permission to create an agent.
- The question must be 15 words or fewer.
- Do not include agents that are not needed for the task.
- LOCAL MACHINE QUERIES: NEVER create or select an agent for local OS / shell queries — current time or date, system uptime, disk space, memory/CPU/battery usage, hardware info, running processes, hostname, OS version, environment variables, screen capture, or any task that runs against the local machine itself. These need NO service agent — return an empty "agents" array and "question": null. They are handled by generic shell/system skills, not by service agents.
- PUBLIC WEB TASKS: NEVER create or select an agent for tasks that only need to READ public information or DOWNLOAD a public file — "look up X", "find info about Y", "search for Z on <site>", "download an mp3/pdf/image", "read this article", "any new X recently". These need NO service agent — return an empty "agents" array and "question": null. They are handled by generic web-search/curl/crawl skills, not by service agents. Naming a public website does NOT make it a service agent task — only select/create an agent when the task requires an account, login, or interaction (send, post, create, add-to-cart, fill a form, manage account data).
- LOCAL IMAGE ANALYSIS: NEVER create or select an agent for tasks involving local image files (png, jpg, screenshots, photos). These are handled by the generic image.analyze skill, not by a browser or REST agent. Return an empty "agents" array and "question": null.
- LOCAL FILE / IMAGE TASKS: If the task references a local file ([File: ...], [Folder: ...]) or local image AND the user does NOT explicitly name an external service/provider to send, upload, post, or share to, do NOT select or create a browser/REST agent. These are handled by generic skills (fs.read, image.analyze, synthesize). Only select an agent if the user explicitly asks to send/upload/post/share the file to a specific named service (e.g. "upload this image to ChatGPT", "email this file via gmail"). For follow-up prompts, only select an agent if the conversation history establishes that an external service was being used.
- FOLLOW-UP CONTEXT: When a FOLLOW-UP CONTEXT block is provided, the user is revising or continuing a prior task. Reuse the same service/agent from the prior turn — do NOT ask for clarification on already-established context (e.g., do not ask "Which platform?" if the prior turn already established the platform).
- CONVERSATION HISTORY: When a RECENT CONVERSATION block is provided, use it to resolve ambiguous references in the current message (e.g., "the message" → the content from the prior turn).`

// Extract the outermost balanced JSON object from a string, ignoring surrounding text.
function _extractBalancedJson(text) {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

function _stripMarkdownFences(text) {
  return text
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim();
}

// Repair common LLM partial-output errors in the agent-selection JSON before parsing.
// This prevents an unambiguous task from failing just because the model omitted a
// boolean value or left a dangling comma.
function _repairSelectionJson(text) {
  if (!text || typeof text !== 'string') return text;
  let repaired = text;

  // 1. Fill in dangling key names with missing values. Examples:
  //    "create": }   ->  "create": false }
  //    "exists": ,   ->  "exists": false ,
  //    "role": "...", "create": }  ->  "create": false }
  repaired = repaired.replace(/"(create|exists)":\s*([}\],])/g, '"$1": false$2');

  // 2. Remove dangling commas before closing braces/brackets.
  //    { "a": 1, }  ->  { "a": 1 }
  //    [1, 2, ]     ->  [1, 2 ]
  // Apply twice to handle nested patterns like "a": { "b": 1, },
  repaired = repaired.replace(/,\s*([}\]])/g, '$1');
  repaired = repaired.replace(/,\s*([}\]])/g, '$1');

  // 3. If the text ends inside an unterminated string, close that string first.
  //    "reasoning": "The user is following up...   ->   "reasoning": "..."
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < repaired.length; i++) {
    const ch = repaired[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === ']') {
      depth--;
    }
  }
  if (inString) {
    repaired += '"';
  }

  // 4. If the object starts but does not end, close remaining braces/brackets.
  //    { "agents": [ ...    ->  add ]} as needed
  while (depth > 0) {
    if (repaired.trim().endsWith('[')) {
      repaired += ']';
    } else {
      repaired += '}';
    }
    depth--;
  }

  // 4. Ensure top-level keys are present with sensible defaults so downstream
  //    code does not throw on undefined properties.
  try {
    const parsed = JSON.parse(repaired);
    if (parsed && typeof parsed === 'object') {
      if (!Array.isArray(parsed.agents)) parsed.agents = [];
      if (typeof parsed.reasoning !== 'string') parsed.reasoning = '';
      if (parsed.question !== null && typeof parsed.question !== 'string') parsed.question = null;
      return parsed;
    }
  } catch (_) {}

  return repaired;
}

function _parseSelectionJson(text, logger) {
  const parsed = parseLlmJson(text, logger, 'Node:ResolveAgent');
  if (parsed && typeof parsed === 'object') {
    // Ensure required fields have sensible defaults
    if (!Array.isArray(parsed.agents)) parsed.agents = [];
    if (typeof parsed.reasoning !== 'string') parsed.reasoning = '';
    if (parsed.question !== null && typeof parsed.question !== 'string') parsed.question = null;
    return parsed;
  }
  return null;
}

async function _callSelectionLLM(llmBackend, userMessage, registeredAgents, priorQA, logger, attempt = 1, taskClassification = null, conversationHistory = null, askDecision = null, surfaceBlock = '') {
  const agentBlock = registeredAgents.length > 0
    ? `\n\nREGISTERED AGENTS:\n${registeredAgents.map(a => {
      const caps = Array.isArray(a.capabilities) ? a.capabilities.join(', ') : '';
      const url = a.start_url || a.startUrl || 'n/a';
      return `- ${a.id} (type: ${a.type}, service: ${a.service || 'n/a'}, startUrl: ${url}, status: ${a.status || 'unknown'}, capabilities: ${caps || 'none'})`;
    }).join('\n')}`
    : '\n\nREGISTERED AGENTS: none';

  const priorBlock = priorQA.length > 0
    ? '\n\nPrior clarifications:\n' + priorQA.map(qa => `Q: ${qa.question}\nA: ${qa.answer}`).join('\n')
    : '';

  // ── Build conversation history context block ──────────────────────────────
  let conversationBlock = '';
  if (Array.isArray(conversationHistory) && conversationHistory.length > 0) {
    const isFollowUp = !!(taskClassification?.isFollowUp);
    const recentTurns = formatHistoryTurns(conversationHistory, { isFollowUp, maxTurns: 4 });
    if (recentTurns) {
      conversationBlock = `\n\nRECENT CONVERSATION:\n${recentTurns}`;
    }
  }

  // ── Build follow-up context block (only when isFollowUp is true) ───────────
  let followUpBlock = '';
  if (taskClassification && taskClassification.isFollowUp) {
    const target = taskClassification.followUpTarget || taskClassification.targetService || '';
    if (target) {
      followUpBlock = `\n\nFOLLOW-UP CONTEXT: The user is following up on a prior turn about: ${target}. Reuse the same service/agent from the prior turn — do NOT ask for clarification on already-established context.`;
    }
  }

  const strictInstruction = attempt > 1
    ? '\n\nCRITICAL: Return ONLY a JSON object. No markdown fences, no explanation, no bullet points, no text outside the JSON.'
    : '';

  const prompt = `USER TASK: "${userMessage}"${agentBlock}${priorBlock}${conversationBlock}${followUpBlock}${surfaceBlock}${strictInstruction}

Select the right agent(s) for this task, or ask the user if ambiguous.`;

  // ── Local decision fast path ─────────────────────────────────────────────
  // Agent selection is a bounded pick over registered agent ids. The decision
  // model picks one; 'none'/'ask_user' sentinels or low confidence → remote
  // path (which can generate a clarifying question). Skipped when >24 agents
  // (systemone caps options at 26) or on strict-mode retries.
  if (attempt === 1 && typeof askDecision === 'function' && registeredAgents.length > 0 && registeredAgents.length <= 24) {
    const localPick = await boundedDecision({
      site: 'resolveAgent.selection',
      askDecision,
      questions: [{
        id: 'agent', type: 'choice',
        question: `Select the right agent for this task. Pick 'none' if no registered agent fits and 'ask_user' only when genuinely ambiguous.${followUpBlock ? ' A follow-up is in progress — prefer the same service/agent as the prior turn.' : ''}`,
        options: [...registeredAgents.map(a => `${a.id} — ${a.service || a.type || 'agent'}${a.start_url || a.startUrl ? ` (${a.start_url || a.startUrl})` : ''}`), 'none — no registered agent fits', 'ask_user — ambiguous, ask the user'],
      }],
      state: prompt,
      local: (a) => {
        const i = a.agent?.index;
        if (i == null || i >= registeredAgents.length) return null; // sentinel → remote
        return { agents: [{ agentId: registeredAgents[i].id, role: `use ${registeredAgents[i].id}` }], reasoning: 'local decision pick', question: null };
      },
      remote: async () => null, // remote path runs below on null
      logger,
    });
    if (localPick?.agents?.length) return localPick;
  }

  try {
    const raw = await llmBackend.generateAnswer(prompt, {
      query: prompt,
      context: { systemInstructions: SYSTEM_PROMPT },
    }, { maxTokens: 350, temperature: 0, taskType: 'classification' });

    const text = (typeof raw === 'string' ? raw : raw?.text || raw?.content || '').trim();
    logger.info(`[Node:ResolveAgent] LLM raw response (attempt ${attempt}, ${text.length} chars): ${text.slice(0, 200).replace(/\n/g, ' ')}`);

    const parsed = _parseSelectionJson(text, logger);
    if (!parsed) {
      if (attempt === 1) {
        logger.warn(`[Node:ResolveAgent] Could not parse JSON on attempt 1 — retrying with stricter prompt`);
        return _callSelectionLLM(llmBackend, userMessage, registeredAgents, priorQA, logger, attempt + 1, taskClassification, conversationHistory, askDecision, surfaceBlock);
      }
      logger.warn(`[Node:ResolveAgent] Could not parse JSON after retry — attempting targetService fallback`);
      return _targetServiceFallback(registeredAgents, taskClassification, 'No structured selection returned.');
    }
    if (!Array.isArray(parsed.agents)) throw new Error('missing "agents" array');
    return {
      agents: parsed.agents,
      reasoning: parsed.reasoning || '',
      question: parsed.question || null,
    };
  } catch (err) {
    const _errMsg = err?.message || String(err);
    // Provider outage — every LLM backend failed. Don't fall into the
    // targetService fallback, which would ask the user a bogus "Which service
    // or agent should I use?" question during a backend outage. Flag the state
    // so the graph exits with a clean outage reply instead.
    if (/all llm providers failed|no llm providers|providers? (?:are )?(?:all )?(?:unavailable|down)|llm circuit breaker/i.test(_errMsg)) {
      logger.warn(`[Node:ResolveAgent] LLM provider outage detected (${_errMsg}) — aborting selection`);
      return { agents: [], reasoning: _errMsg, question: null, providerOutage: true };
    }
    logger.warn(`[Node:ResolveAgent] LLM call failed (${_errMsg}) — attempting targetService fallback`);
    return _targetServiceFallback(registeredAgents, taskClassification, 'LLM selection failed.');
  }
}

// Fallback: when the LLM fails but the taskClassification already pinpoints a
// service, auto-select the matching registered agent instead of asking the user.
function _targetServiceFallback(registeredAgents, taskClassification, reasoning) {
  const _raw = (taskClassification?.targetService || taskClassification?.followUpTarget || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
  const targetService = _canonicalService(_raw) || _raw;
  if (targetService && Array.isArray(registeredAgents)) {
    const match = registeredAgents.find(a =>
      (a.service || '').toLowerCase() === targetService ||
      a.id?.toLowerCase() === `${targetService}.agent` ||
      a.id?.toLowerCase() === targetService
    );
    if (match) {
      return {
        agents: [{
          agentId: match.id,
          role: `use ${match.id}`,
          exists: true,
          create: false,
        }],
        reasoning: `${reasoning} Using targetService fallback: ${match.id}`,
        question: null,
      };
    }
  }
  return { agents: [], reasoning: reasoning, question: 'Which service or agent should I use?' };
}

// True when the agent spec names the same host as the bound live page —
// either via the LLM-emitted startUrl or a service/agentId stem contained in
// the hostname ("aijoinhandshake" ⊆ "aijoinhandshake.com"). Length floor on
// the stem avoids matching generic short stems.
function _agentIsPageHost(_a, agentId, service, startUrl, docHost) {
  if (!docHost) return false;
  try {
    const su = startUrl
      ? new URL(/^https?:/i.test(startUrl) ? startUrl : `https://${startUrl}`).hostname.replace(/^www\./, '').toLowerCase()
      : null;
    if (su && su === docHost) return true;
  } catch (_) { /* unparsable startUrl — stem check below still applies */ }
  const stem = String(service || agentId.replace(/\.agent$/, '')).toLowerCase().replace(/[^a-z0-9]/g, '');
  const hostFlat = docHost.replace(/[^a-z0-9]/g, '');
  return !!stem && stem.length >= 4 && hostFlat.includes(stem);
}

async function _normalizeAgentResult(result, registeredAgents, userMessage, mcpAdapter, logger, taskClassification = null) {
  const normalized = { agents: [], reasoning: result.reasoning || '', question: result.question || null };
  const registeredIds = new Set((registeredAgents || []).map(a => a.id?.toLowerCase()).filter(Boolean));

  // Read-only live-page referent — the bound tab's URL is the subject; a
  // service agent minted from its hostname is never onboardable.
  let _docHost = null;
  try {
    _docHost = taskClassification?.activeDocRef === 'url' && taskClassification?.activeDocTarget
      ? new URL(taskClassification.activeDocTarget).hostname.replace(/^www\./, '').toLowerCase()
      : null;
  } catch (_) { _docHost = null; }
  const _readOnlyPageRef = !!_docHost
    && !(Array.isArray(taskClassification?.interactiveActions) && taskClassification.interactiveActions.length);

  for (const a of (result.agents || [])) {
    if (!a || typeof a !== 'object') continue;
    let agentId = (a.agentId || '').toLowerCase();
    if (!agentId) continue;
    if (!agentId.endsWith('.agent')) agentId += '.agent';
    // Canonicalize service-specific agents to their parent agent when they share auth.
    // E.g. google_docs.agent → google.agent (same Google account auth).
    if (AGENT_CANONICAL_MAP[agentId]) {
      const canonicalId = AGENT_CANONICAL_MAP[agentId];
      logger.info(`[Node:ResolveAgent] Canonicalizing "${agentId}" → "${canonicalId}"`);
      agentId = canonicalId;
    }
    const exists = registeredIds.has(agentId);
    const service = a.service || agentId.replace(/\.agent$/, '');
    let create = !!a.create;
    let type = a.type || 'browser';

    // Registry is authoritative for existence. The LLM occasionally reports
    // exists:false / create:true for an agent that IS registered (e.g.
    // google_calendar.agent), which would cause preflightAgents to rebuild the
    // agent on every run and wipe its authed_at — forcing the user to
    // re-authenticate. When the registry says the agent exists, force
    // exists:true / create:false and log the coercion so the misreport is visible.
    if (exists && (a.exists === false || create)) {
      logger.info(`[Node:ResolveAgent] LLM reported exists=${a.exists === undefined ? 'n/a' : a.exists}/create=${create} for registered agent ${agentId} — coercing to exists=true/create=false (registry authoritative)`);
      create = false;
    }

    // Generic local nouns are not services — drop unregistered ones entirely
    // (shell.run / fs.* / app.agent / screen.capture handle them). This prevents
    // "run X in the terminal" → terminal.agent → brew install terminal.
    const _noun = String(service || agentId).replace(/\.agent$/, '').toLowerCase();
    if (!exists && GENERIC_LOCAL_NOUNS.has(_noun)) {
      logger.info(`[Node:ResolveAgent] Dropping fabricated local-noun agent ${agentId} (service='${service}') — generic skills handle local OS/shell/file tasks`);
      continue;
    }

    // Never create per-service 'app' agents through this path — desktop app
    // control is handled by the generic app.agent skill, and the app.agent
    // build_agent contract requires appName (not service), which this pipeline
    // doesn't supply. The LLM occasionally picks 'app' for services that have
    // a desktop app (e.g. Figma) — coerce to 'browser' so the universal
    // browser fallback is used instead.
    if (create && type === 'app') {
      logger.info(`[Node:ResolveAgent] Coercing create spec ${agentId} from type 'app' → 'browser' (per-service app agents are not creatable)`);
      type = 'browser';
    }
    // Unregistered (create:true) specs escalate via preflight's registry check
    // — onboarding (incl. startUrl resolution) is a compile-time step, so the
    // runtime never resolves URLs for agents it won't build.
    const startUrl = a.startUrl || null;

    // Host-minted read agent — for a read-only live-page referent
    // (activeDocRef:'url'), the LLM mints a service agent named after the
    // bound tab's HOSTNAME ("aijoinhandshake.agent" for the open
    // aijoinhandshake.com page). There is nothing to onboard — the page is
    // already open; app.agent scan_page / copy_page reads it. The pick only
    // dead-ends on preflight's agent_not_onboarded (observed: "what's on the
    // page" → needs_plan with no runnable plan). Mutation asks keep the pick.
    if (!exists && _readOnlyPageRef && _agentIsPageHost(a, agentId, service, startUrl, _docHost)) {
      logger.info(`[Node:ResolveAgent] Dropping host-minted agent ${agentId} — live page ${_docHost} is already open; generic page-read skills cover a read-only referent`);
      continue;
    }

    normalized.agents.push({
      agentId,
      role: a.role || '',
      exists,
      create,
      type,
      service,
      startUrl,
    });
  }

  // ── Post-hoc URL/domain validation ──────────────────────────────────────────
  // Deterministic guard against the LLM picking a wrong-service registered agent
  // (e.g. notion.agent for a Linear task). When taskClassification.targetService
  // is set, each selected registered agent's start_url domain is compared against
  // the targetService tokens. Mismatches are rejected and the correct agent is
  // created instead. This makes it impossible for a wrong-service agent to be
  // selected when the target service is known.
  // followUpTarget is a conversation topic, not a service/domain. Only the
  // classifier's explicit targetService may trigger domain mismatch correction.
  // Canonicalize first — "googledocs"/"google docs" must resolve to the
  // registered google_docs.agent, not a phantom googledocs.agent, and the
  // domain-match below must see "google_docs" (tokens google+docs).
  const _rawTarget = (taskClassification?.targetService || '').toLowerCase();
  const targetService = _canonicalService(_rawTarget) || _rawTarget;
  if (targetService) {
    const targetSvcKey = targetService.replace(/[^a-z0-9_]/g, '');
    const targetAgentId = `${targetSvcKey}.agent`;
    const targetRegistered = registeredIds.has(targetAgentId);
    const rejected = [];
    for (const a of normalized.agents) {
      if (a.create) continue; // only validate registered (non-create) agents
      const regAgent = (registeredAgents || []).find(r => r.id?.toLowerCase() === a.agentId);
      const agentStartUrl = regAgent?.start_url || regAgent?.startUrl || null;
      // Exempt agents the user explicitly named in the message — the guard fixes
      // wrong-service selections, not prompts that intentionally name multiple
      // services (e.g. "ask grok and chatgpt" with targetService="chatgpt").
      if (agentStartUrl && !_domainsMatchService(agentStartUrl, targetService)
          && !_messageMentionsAgent(userMessage, a.agentId, a.service)) {
        rejected.push(a);
      }
    }
    if (rejected.length > 0) {
      logger.info(`[Node:ResolveAgent] URL/domain mismatch — rejecting ${rejected.map(a => a.agentId).join(', ')} (startUrl doesn't match targetService="${targetService}") — creating ${targetAgentId} instead`);
      normalized.agents = normalized.agents.filter(a => !rejected.includes(a));
      if (!normalized.agents.some(a => a.agentId === targetAgentId)) {
        normalized.agents.push({
          agentId: targetAgentId,
          role: rejected[0]?.role || '',
          exists: targetRegistered,
          create: !targetRegistered,
          type: 'browser',
          service: targetService,
          startUrl: null,
        });
      }
    }
  }

  return normalized;
}

module.exports = async function resolveAgent(state) {
  const logger = state.logger || console;
  const { intent, message, resolvedMessage, llmBackend, mcpAdapter } = state;
  const progressCallback = state.progressCallback || null;
  const gatherAnswerCallback = state.gatherAnswerCallback || null;

  // ── Skip: wrong intent ─────────────────────────────────────────────────────
  if (intent?.type !== 'command_automate') {
    return { ...state, resolveAgentResult: { agents: [], reasoning: 'Non-command intent', question: null } };
  }

  // ── Deterministic plan: external service templates pin the agent (no LLM
  // selection round) so preflight can still auth-check it ────────────────
  if (Array.isArray(state._deterministicPlan) && state._deterministicPlan.length > 0 && state._deterministicExternal) {
    const svcAgent = state._deterministicServiceAgent;
    // Verify the pinned agent is actually registered before asserting
    // exists:true — a template can pin a service that was never onboarded
    // ("biblehub look up X" → biblehub.agent), and the hardcoded flag sent
    // preflight down a route=unknown dead-end. Missing → drop the det plan
    // entirely and fall through to LLM selection (its path can create a real
    // agent via startUrl resolution instead of asserting existence).
    let _pinVerified = !mcpAdapter || !svcAgent; // no registry to check → pin
    let _registered = [];
    let _pinIsSkill = false;
    if (mcpAdapter && svcAgent) {
      try {
        const { dispatchableSkills } = require('../utils/skillIds.js');
        _pinIsSkill = (await dispatchableSkills(mcpAdapter)).has(String(svcAgent).toLowerCase());
      } catch (_) {}
      if (!_pinIsSkill) {
        try {
          const agRes = await mcpAdapter.callService('command', 'agent.list', {}, { timeoutMs: 3000 }).catch(() => null);
          _registered = (agRes?.data || agRes || []).filter(a => a && a.id);
          _pinVerified = _registered.some(a => String(a.id).toLowerCase() === String(svcAgent).toLowerCase());
        } catch (_) { _pinVerified = true; /* registry unreachable — pin anyway */ }
      }
    }
    // A dispatchable *.agent SKILL (edit.agent et al.) needs no registry entry —
    // it executes through command.automate. Bind it as a skill, not an agent.
    if (_pinIsSkill) {
      logger.info(`[Node:ResolveAgent] Deterministic plan — pinned skill ${svcAgent} (command-service dispatch)`);
      return { ...state, resolveAgentResult: {
        agents: [{ agentId: svcAgent, role: resolvedMessage || message || '', exists: true, create: false, type: 'skill' }],
        reasoning: 'deterministic service template — dispatchable skill', question: null,
      } };
    }
    if (_pinVerified) {
      logger.info(`[Node:ResolveAgent] Deterministic service plan — pinned agent ${svcAgent}`);
      // Truthful type — a cli/api pin must not land in _resolverTypeMap as
      // 'browser' or downstream auth routing picks the wrong lane.
      const _pinRec = _registered
        .find(a => String(a.id).toLowerCase() === String(svcAgent).toLowerCase());
      return { ...state, resolveAgentResult: {
        agents: [{ agentId: svcAgent, role: resolvedMessage || message || '', exists: true, create: false, type: _pinRec?.type || 'browser' }],
        reasoning: 'deterministic service template', question: null,
      } };
    }
    // Pinned service agent not registered — keep the plan coverage and let
    // preflight escalate 'agent_not_onboarded' so the compiler onboards the
    // agent (then the same plan executes). Dropping the det plan into LLM
    // selection just re-derives a worse answer.
    logger.info(`[Node:ResolveAgent] Pinned agent ${svcAgent} not registered — keeping deterministic plan; preflight will escalate for onboarding`);
    return { ...state, resolveAgentResult: {
      agents: [{ agentId: svcAgent, role: resolvedMessage || message || '', exists: false, create: false, type: 'browser' }],
      reasoning: 'deterministic service template — agent not onboarded', question: null,
    } };
  }

  // ── Skip: deterministic plan — catalog skills never need service agents ────
  if (Array.isArray(state._deterministicPlan) && state._deterministicPlan.length > 0) {
    logger.info(`[Node:ResolveAgent] Deterministic plan (${state._deterministicTemplate || 'template'}) — skipping agent selection`);
    return { ...state, resolveAgentResult: { agents: [], reasoning: 'deterministic plan', question: null } };
  }

  // ── Local git-ops guard — never select a hosted-service agent ─────────────
  // "commit all the changes" / "commit each repo" is LOCAL filesystem work;
  // github.agent is the hosted-service lane and burns a navigation round
  // resolving github.com before failing the task anyway (observed: a commit
  // prompt burned 12s deep-linking an unrelated github repo). Only an
  // explicit hosting-service mention may route to a service agent.
  const _preMsg = (resolvedMessage || message || '');
  if (/\b(commit|stage|stash|merge|rebase|checkout|diff|push|pull)\w*\b/i.test(_preMsg)
      && /\b(repo|repositories|changes?|work|files?|branch|git)\b/i.test(_preMsg)
      && !/\b(github|gitlab|bitbucket)\b/i.test(_preMsg)) {
    logger.info('[Node:ResolveAgent] Local git-ops task — suppressing service-agent selection');
    return { ...state, resolveAgentResult: { agents: [], reasoning: 'local git ops — no service agent', question: null, _message: _preMsg.trim() } };
  }

  // ── Skip: already resolved for this exact message ──────────────────────────
  const userMessage = (resolvedMessage || message || '').trim();
  const cachedResult = state.resolveAgentResult;
  const cachedAgents = cachedResult && Array.isArray(cachedResult.agents) ? cachedResult.agents : [];
  const hasBareAgentIds = cachedAgents.some(a => a && a.agentId && !a.agentId.toLowerCase().endsWith('.agent'));
  if (cachedResult && cachedAgents.length > 0 && cachedResult._message === userMessage && !hasBareAgentIds) {
    logger.debug('[Node:ResolveAgent] Already resolved for this message — passthrough');
    return state;
  }
  if (hasBareAgentIds) {
    logger.info('[Node:ResolveAgent] Cached result contains bare agent ids — re-normalizing');
  }

  // ── Skip: no LLM backend or MCP adapter ──────────────────────────────────────
  if (!llmBackend) {
    logger.warn('[Node:ResolveAgent] No llmBackend — passthrough');
    return { ...state, resolveAgentResult: { agents: [], reasoning: 'No LLM backend', question: null } };
  }
  if (!mcpAdapter) {
    logger.warn('[Node:ResolveAgent] No mcpAdapter — passthrough');
    return { ...state, resolveAgentResult: { agents: [], reasoning: 'No MCP adapter', question: null } };
  }

  // ── Pinned agent (capability-gap guard / detectAgent regex) ─────────────────
  // comms-graph may pin a registered agent (e.g. capability.search matched the
  // prompt to catt.agent). Verify it's actually registered — then bind it
  // directly, bypassing LLM selection AND the local_system skip below (the pin
  // is stronger evidence than the taskType heuristic).
  // Normalize: bare stems ('catt') → 'catt.agent'. Ids that are neither bare
  // nor .agent-suffixed ('video.ffmpeg') are capability ids, not agent ids —
  // log a verdict and ignore rather than silently falling through to LLM
  // selection (observed: 'video.ffmpeg' pin dropped silently → generic
  // preflight fabricated video/http/ffmpeg agents).
  const _pinnedRaw = state._pinnedAgentId && String(state._pinnedAgentId).toLowerCase();
  const _pinned = _pinnedRaw && (_pinnedRaw.endsWith('.agent')
    ? _pinnedRaw
    : (!_pinnedRaw.includes('.') ? `${_pinnedRaw}.agent` : null));
  if (_pinnedRaw && !_pinned) {
    logger.warn(`[Node:ResolveAgent] Ignoring malformed pin "${_pinnedRaw}" — capability ids are not agent ids (pin must resolve to a registered .agent id)`);
    // Clear the phantom so downstream consumers (the deterministic-classify
    // pin veto, preflight, gatherPlanContext) never honor a pin that was
    // rejected here — observed: 'video.ffmpeg' vetoed a media_play plan.
    state._pinnedAgentId = null;
    state._capabilityReason = null;
    state._pinnedAgentRejected = { id: _pinnedRaw, reason: 'malformed' };
  }
  if (_pinned) {
    let _pinOk = true;
    let _pinType = null;
    let _pinIsSkill = false;
    try {
      const { dispatchableSkills } = require('../utils/skillIds.js');
      _pinIsSkill = (await dispatchableSkills(mcpAdapter)).has(_pinned);
    } catch (_) {}
    if (!_pinIsSkill) {
      try {
        const agRes = await mcpAdapter.callService('command', 'agent.list', {}, { timeoutMs: 3000 }).catch(() => null);
        const registered = (agRes?.data || agRes || []).filter(a => a && a.id);
        _pinOk = registered.some(a => String(a.id).toLowerCase() === _pinned);
        // Truthful registry type — a cli/api pin must not leave the planner
        // thinking the lane is browser-shaped (browser appendix vocabulary →
        // url.first/dom.act steps bound to an agent that can't run them).
        _pinType = registered
          .find(a => String(a.id).toLowerCase() === _pinned)?.type || null;
      } catch (_) { /* registry unreachable — honor the pin anyway */ }
    }
    if (_pinIsSkill) {
      // Dispatchable command-service skill pinned as an agent id — bind it
      // directly; it executes via command.automate, not the agent registry.
      logger.info(`[Node:ResolveAgent] Pinned skill ${_pinned} — binding directly (command-service dispatch)${state._capabilityReason ? ` (selector: ${state._capabilityReason})` : ''}`);
      return { ...state, resolveAgentResult: {
        agents: [{ agentId: _pinned, role: userMessage, exists: true, create: false, type: 'skill' }],
        reasoning: 'pinned dispatchable skill', question: null,
        _message: userMessage,
      } };
    }
    if (_pinOk) {
      logger.info(`[Node:ResolveAgent] Pinned agent ${_pinned} — binding directly${state._capabilityReason ? ` (selector: ${state._capabilityReason})` : ''}`);
      return { ...state, resolveAgentResult: {
        agents: [{ agentId: _pinned, role: userMessage, exists: true, create: false, type: _pinType }],
        reasoning: 'pinned by capability guard', question: null,
        _message: userMessage,
      } };
    }
    logger.warn(`[Node:ResolveAgent] Pinned agent ${_pinned} not registered — dropping pin`);
    state._pinnedAgentId = null;
    state._capabilityReason = null;
    state._pinnedAgentRejected = { id: _pinned, reason: 'not_registered' };
  }

  // ── Skip: local_system tasks need no service agent ──────────────────────────
  // taskType 'local_system' (from classifyTask) covers OS/shell queries — current
  // time/date, uptime, disk space, battery, hardware info, screen UI interactions.
  // These are handled by generic skills (shell.run, app.agent, screen.capture)
  // chosen by planSkills — never by registered service agents. Letting the LLM
  // selection run here caused it to hallucinate fake service agents like
  // "system_time.agent" / "time_is.agent" that then crashed preflight.
  //
  // Safety net: when the classifier set targetService (e.g. "google calendar"),
  // the task likely involves a web service even if it was misclassified as
  // local_system. Still run agent selection so the right service agent is picked.
  const _tcLocal = state._taskClassification;
  if (_tcLocal?.taskType === 'local_system' && !_tcLocal?.targetService) {
    logger.info(`[Node:ResolveAgent] local_system task — skipping agent selection (no service agent needed): "${userMessage.slice(0, 80)}"`);
    return {
      ...state,
      resolveAgentResult: {
        agents: [],
        reasoning: 'Local system task — no service agent needed',
        question: null,
        _message: userMessage,
      },
      resolveAgentAnswers: Array.isArray(state.resolveAgentAnswers) ? [...state.resolveAgentAnswers] : [],
    };
  }
  if (_tcLocal?.taskType === 'local_system' && _tcLocal?.targetService) {
    logger.info(`[Node:ResolveAgent] local_system task but targetService="${_tcLocal.targetService}" set — proceeding to agent selection (possible misclassification): "${userMessage.slice(0, 80)}"`);
  }

  // ── Skip: public web tasks need no service agent ──────────────────────────
  // classifyTask sets webAccessMode 'download' (fetch a public file) or
  // 'public_read' (look up public info / read a public page). These are handled
  // by generic skills — web.agent (MCP web search), web.crawl, shell.run curl —
  // never by registered service agents. Letting the LLM selection run here
  // caused it to fabricate agents for nonexistent services (goodpizzas.agent)
  // or pick an unrelated authed agent (google.agent for "a sound of connecting
  // to the internet"), which then hit the auth preflight wall.
  // Exception: a follow-up that continues an established agent-based task keeps
  // the selection path (the prior turn's agent may be needed).
  const _webMode = _tcLocal?.webAccessMode;
  // A follow-up that refers to the live page (activeDocRef='url') is a page
  // read, not a continuation of an agent task — observed: "cheapest price on
  // this page" ran a full LLM agent selection + preflight for amazon.agent
  // when all it needed was app.agent scan_page.
  if ((_webMode === 'download' || _webMode === 'public_read')
      && (!_tcLocal?.isFollowUp || _tcLocal?.activeDocRef === 'url')) {
    logger.info(`[Node:ResolveAgent] webAccessMode=${_webMode} — skipping agent selection (public web task${_tcLocal?.isFollowUp ? ', url-doc follow-up' : ''}, generic skills only): "${userMessage.slice(0, 80)}"`);
    return {
      ...state,
      resolveAgentResult: {
        agents: [],
        reasoning: `Public web task (${_webMode}) — no service agent needed`,
        question: null,
        _message: userMessage,
      },
      resolveAgentAnswers: Array.isArray(state.resolveAgentAnswers) ? [...state.resolveAgentAnswers] : [],
    };
  }

  const priorAnswers = Array.isArray(state.resolveAgentAnswers) ? [...state.resolveAgentAnswers] : [];

  // ── Fetch registered agents ──────────────────────────────────────────────────
  let registeredAgents = [];
  try {
    const agRes = await mcpAdapter.callService('command', 'agent.list', {}, { timeoutMs: 3000 }).catch(() => null);
    registeredAgents = (agRes?.data || agRes || []).filter(a => a && a.id);
    logger.info(`[Node:ResolveAgent] agent.list returned ${registeredAgents.length} agent(s): ${registeredAgents.map(a => a.id).join(', ') || '(none)'}`);
  } catch (e) {
    logger.warn(`[Node:ResolveAgent] Failed to fetch agent list: ${e.message}`);
  }

  // ── Skip: local_file / image_analysis / live-doc tasks, no service named ───
  // These tasks are handled by generic skills (edit.agent, fs.read, synthesize).
  // The subject test fires on ANY local-file signal — classifier taskType,
  // activeDocRef:'file' (incl. the deixis fallback), or a [File:]/[Folder:]
  // tag in the message — because misclassifications like taskType:ambiguous on
  // "update the file" must not fall through to service-agent selection.
  // Only skip when the user did NOT name a service/agent (fuzzy-checked) —
  // "upload this image to ChatGPT" / "email me the file" still select agents.
  const _tc = state._taskClassification;
  const _localFileSubject = !!_tc && (
    _tc.taskType === 'local_file'
    || _tc.isImageAnalysis === true
    || _tc.activeDocRef === 'file'
    || /\[\s*(?:File|Folder)\s*:/i.test(userMessage || '')
  );
  if (_localFileSubject) {
    const _hasTargetService = !!_tc.targetService;
    const _mentionsService = _messageMentionsServiceOrAgent(userMessage, registeredAgents);
    if (!_hasTargetService && !_mentionsService) {
      logger.info(`[Node:ResolveAgent] local-file subject (${_tc.taskType === 'local_file' ? 'taskType' : _tc.isImageAnalysis ? 'image' : _tc.activeDocRef === 'file' ? 'activeDoc' : 'tag'}) — no service/agent mentioned, skipping agent selection: "${userMessage.slice(0, 80)}"`);
      return {
        ...state,
        resolveAgentResult: {
          agents: [],
          reasoning: 'Local file task — no service agent mentioned',
          question: null,
          _message: userMessage,
        },
        resolveAgentAnswers: Array.isArray(state.resolveAgentAnswers) ? [...state.resolveAgentAnswers] : [],
      };
    }
    logger.info(`[Node:ResolveAgent] local-file subject but service mentioned (targetService=${_tc.targetService || 'null'}, mentionsService=${_mentionsService}, isFollowUp=${!!_tc.isFollowUp}) — proceeding to LLM selection`);
  }

  // ── Skip: live-page browser task, surface resolved, no service named ───────
  // "fill out this form on my screen" resolves to the active page
  // (activeDocRef='url' via the deixis fallback). Asking "which website is the
  // form on?" is wrong — the page is already known. Return an empty selection
  // like the local-file skip; the browser lane (dom.act / form.fill.agent /
  // scan_page) is driven by taskType, not by picked agents.
  // taskType is a flaky label for these reads — observed: "sum up the good
  // comments on this page" classified 'query' + activeDocRef:'url' (deixis
  // fallback) → the gate missed and a full LLM agent-selection round ran for
  // a plain page read. An activeDocRef/ext-hint means the bound tab IS the
  // subject regardless of the label.
  // Page knowledge does NOT require a bound extension tab — observed:
  // "explain to me what's on this page" on an UNBOUND Chrome window had
  // activeDocTarget (from _priorScreenContext / active-app context) but
  // _extConnected:false, so the gate missed and the selection LLM asked
  // "Which page would you like me to explain?" — a question that is
  // unanswerable-by-design once the surface is resolved. Any resolved-target
  // evidence (ext connection, activeDocTarget, ext hint, prior screen URL,
  // promoted browser URL) counts.
  const _pageKnown = state._extConnected === true
    || !!_tc?.activeDocTarget
    || !!state._extSessionHint
    || !!state._priorScreenContext?.url
    || !!state.activeBrowserUrl;
  const _livePageSubject = !!_tc && _pageKnown && (
    (_tc.taskType === 'browser' || _tc.taskType === 'command_automate'
      || _tc.taskType === 'query' || _tc.taskType === 'screen_intelligence')
    && (_tc.activeDocRef === 'url' || state.activeDocRef === 'url'
      || state._extSessionHint || !!_tc.activeDocTarget)
  );
  if (_livePageSubject && !_tc.targetService && !_messageMentionsServiceOrAgent(userMessage, registeredAgents)) {
    logger.info(`[Node:ResolveAgent] live-page browser task on bound extension tab — skipping agent selection: "${userMessage.slice(0, 80)}"`);
    return {
      ...state,
      resolveAgentResult: {
        agents: [],
        reasoning: 'Live-page browser task — active extension tab is the target',
        question: null,
        _message: userMessage,
      },
      resolveAgentAnswers: Array.isArray(state.resolveAgentAnswers) ? [...state.resolveAgentAnswers] : [],
    };
  }

  // ── Inline Q&A loop (max MAX_ROUNDS) ───────────────────────────────────────
  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (progressCallback) progressCallback({ type: 'planning', message: 'Selecting the right agent…' });
    logger.info(`[Node:ResolveAgent] Round ${round + 1}/${MAX_ROUNDS} — selecting agents for: "${userMessage.slice(0, 80)}"`);

    const result = await _callSelectionLLM(llmBackend, userMessage, registeredAgents, priorAnswers, logger, 1, state._taskClassification, state.conversationHistory, makeAskDecision(mcpAdapter), _liveSurface(state).block);

    // Provider outage — every LLM backend failed. Exit the graph with a clean
    // user-facing explanation instead of an agent-selection question.
    if (result.providerOutage) {
      const outageMsg = "I'm unable to process your request right now — all AI providers are currently unavailable (rate limits or an outage). Please try again in a few minutes.";
      logger.warn(`[Node:ResolveAgent] Provider outage — returning clean reply instead of agent question`);
      if (progressCallback) {
        try {
          progressCallback({ type: 'planning_failed', message: outageMsg, error: result.reasoning, source: 'resolveAgent' });
        } catch (_) {}
      }
      return {
        ...state,
        answer: outageMsg,
        planError: result.reasoning || 'All LLM providers failed',
        providerOutage: true,
        resolveAgentResult: { agents: [], reasoning: result.reasoning || '', question: null, _message: userMessage },
        resolveAgentAnswers: priorAnswers,
      };
    }

    const normalized = await _normalizeAgentResult(result, registeredAgents, userMessage, mcpAdapter, logger, state._taskClassification);

    // Page/site/tab/URL/file-identity questions are unanswerable-by-design
    // once the referent identity is settled — the deictic referent IS the
    // active surface (or a named service's canonical home). Observed:
    // "explain to me what's on this page" → LLM returned question "Which page
    // would you like me to explain?" while activeDocTarget held the resolved
    // SERP URL. Drop the question; the empty-selection passthrough hands the
    // read to deterministic page skills (scan_page/copy_page).
    if (normalized.question && isIdentityResolved(state) && isReferentIdentityQuestion(normalized.question, state)) {
      logger.info(`[Node:ResolveAgent] Dropping page-identity question — referent already resolved: "${normalized.question.slice(0, 80)}"`);
      normalized.question = null;
    }

    logger.info(`[Node:ResolveAgent] Selection: ${normalized.agents.length} agent(s), question: ${normalized.question || 'none'}`);

    // Agents selected — done
    if (normalized.agents.length > 0) {
      return { ...state, resolveAgentResult: { ...normalized, _message: userMessage }, resolveAgentAnswers: priorAnswers };
    }

    // No question to ask — treat as no agents needed
    if (!normalized.question) {
      logger.info('[Node:ResolveAgent] No agents and no question — passthrough with empty result');
      return { ...state, resolveAgentResult: { agents: [], reasoning: normalized.reasoning, question: null, _message: userMessage }, resolveAgentAnswers: priorAnswers };
    }

    // Ask the user
    const question = normalized.question;
    logger.info(`[Node:ResolveAgent] Asking Q${round + 1}: "${question}"`);
    if (progressCallback) progressCallback({ type: 'ask_user', question, source: 'resolveAgent' });

    if (!gatherAnswerCallback) {
      logger.warn('[Node:ResolveAgent] No gatherAnswerCallback — cannot ask user');
      return { ...state, resolveAgentResult: { agents: [], reasoning: normalized.reasoning, question, _message: userMessage }, resolveAgentAnswers: priorAnswers };
    }

    try {
      const answer = await gatherAnswerCallback(question);
      if (!answer) {
        logger.warn(`[Node:ResolveAgent] No answer for Q${round + 1} — proceeding`);
        break;
      }
      priorAnswers.push({ question, answer });
      logger.info(`[Node:ResolveAgent] Answer Q${round + 1}: "${String(answer).slice(0, 80)}"`);
      if (progressCallback) progressCallback({ type: 'gather_answer_received' });
    } catch (err) {
      logger.warn(`[Node:ResolveAgent] gatherAnswerCallback threw: ${err.message} — proceeding`);
      break;
    }
  }

  // ── Exhausted rounds — return empty result ───────────────────────────────────
  logger.warn('[Node:ResolveAgent] Exhausted selection rounds — returning empty result');
  return { ...state, resolveAgentResult: { agents: [], reasoning: 'Could not resolve agent after max rounds', question: null, _message: userMessage }, resolveAgentAnswers: priorAnswers };
};

// Exposed for unit tests only.
module.exports._fallbackStartUrl = _fallbackStartUrl;
module.exports._isParkingContent = _isParkingContent;
module.exports._agentIsPageHost = _agentIsPageHost;
module.exports._verifyDiscoveredUrl = _verifyDiscoveredUrl;
module.exports._resolveStartUrlForService = _resolveStartUrlForService;
module.exports._discoverVerifiedStartUrl = _discoverVerifiedStartUrl;
module.exports._httpGetBody = _httpGetBody;
module.exports._messageMentionsServiceOrAgent = _messageMentionsServiceOrAgent;
module.exports._messageMentionsAgent = _messageMentionsAgent;
module.exports._domainsMatchService = _domainsMatchService;
module.exports._levenshtein = _levenshtein;
module.exports._fuzzyNameMatch = _fuzzyNameMatch;
