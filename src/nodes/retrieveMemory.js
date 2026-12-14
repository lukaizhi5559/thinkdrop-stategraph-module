/**
 * Retrieve Memory Node - Extracted with graceful degradation
 * 
 * Fetches conversation history and long-term memories.
 * Works with or without MCP adapter:
 * - With MCP: Fetches from conversation and user-memory services
 * - Without MCP: Returns empty arrays
 */

const { parseDateRange, hasRelativeTimePhrase } = require('../utils/parseDateRange');
const { parseLlmJson } = require('../utils/parseLlmJson');
const { makeAskDecision, boundedDecision } = require('../utils/askDecision');
const { searchTaskJournal } = require('../utils/taskJournalSearch.cjs');
// Canonical patterns live in shared/text-patterns.cjs — update there, not here.
const {
  CONV_RECALL_QUERY_RE,
  LEGACY_RECALL_RE,
  PROFILE_QUERY_PATTERN,
  ALL_TIME_QUERY_PATTERN,
} = require('../utils/textPatterns.cjs');

// Conversation-recall queries ask about past prompts/messages themselves
// ("did I send messages about X", "list my last 8 prompts", "what did we
// discuss"). They need cross-session message fetches even without a parsed
// date range. CONV_RECALL_QUERY_RE is re-exported below for unit tests.

/**
 * Format an ISO timestamp into human-readable absolute + relative date
 * - Absolute: "March 8, 2026 at 7:04 PM"
 * - Relative: "(2 days ago)" or "(last Tuesday)"
 */
function formatTimestamp(isoTimestamp) {
  if (!isoTimestamp) return { absolute: 'Unknown date', relative: '' };
  
  const date = new Date(isoTimestamp);
  if (isNaN(date.getTime())) return { absolute: String(isoTimestamp), relative: '' };
  
  // Format absolute: "March 8, 2026 at 7:04 PM"
  const absolute = date.toLocaleString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
  
  // Calculate relative time
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHour = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHour / 24);
  const diffWeek = Math.floor(diffDay / 7);
  const diffMonth = Math.floor(diffDay / 30);
  const diffYear = Math.floor(diffDay / 365);
  
  let relative = '';
  if (diffSec < 60) {
    relative = '(just now)';
  } else if (diffMin < 60) {
    relative = `(${diffMin} minute${diffMin > 1 ? 's' : ''} ago)`;
  } else if (diffHour < 24) {
    relative = `(${diffHour} hour${diffHour > 1 ? 's' : ''} ago)`;
  } else if (diffDay < 7) {
    // Show day name for recent dates
    const dayName = date.toLocaleDateString('en-US', { weekday: 'long' });
    if (diffDay === 1) relative = '(yesterday)';
    else if (diffDay === 2) relative = `(two days ago, ${dayName})`;
    else relative = `(${diffDay} days ago, ${dayName})`;
  } else if (diffWeek < 4) {
    relative = `(${diffWeek} week${diffWeek > 1 ? 's' : ''} ago)`;
  } else if (diffMonth < 12) {
    relative = `(${diffMonth} month${diffMonth > 1 ? 's' : ''} ago)`;
  } else {
    relative = `(${diffYear} year${diffYear > 1 ? 's' : ''} ago)`;
  }
  
  return { absolute, relative, iso: isoTimestamp };
}

/**
 * Build a clean semantic search query from the message.
 * For short elliptical follow-ups ("what about yesterday", "anything today"),
 * strip temporal noise and use a generic activity query so the date filter
 * does the heavy lifting instead of semantic similarity.
 */
function buildSearchQuery(message, resolvedMessage) {
  // Attachment chips + file paths are payload, not query vocabulary — the
  // BM25 ranking once embedded a raw [File: …png] path + window titles
  // (observed: screenshot-compare prompt → retrieval polluted by temp path).
  const { instructionText, stripFilePaths } = require('../../../shared/instruction-text.cjs');
  const src = stripFilePaths(instructionText(resolvedMessage || message || '')) || (resolvedMessage || message || '');
  const q = src.toLowerCase().trim();

  // Strip pure temporal/elliptical prefixes that add no semantic value
  const stripped = q
    .replace(/^(what about|anything|how about|tell me about|show me)\s+/i, '')
    .replace(/\b(today|yesterday|this morning|this afternoon|this evening|at noon|at midnight)\b/gi, '')
    .replace(/\b(around|about|at)\s+\d{1,2}(:\d{2})?\s*(am|pm)?\b/gi, '')
    .replace(/\b(earlier|later|then|now|recently)\b/gi, '')
    .trim();

  // If nothing meaningful remains after stripping, use a broad activity query
  if (!stripped || stripped.length < 3) {
    return 'apps websites activity screen';
  }

  return src;
}

/**
 * Extract topic keywords from recent user conversation history.
 * Used to enrich vague follow-up queries (e.g. "what about the 5th") that strip
 * down to nothing, but whose topic is clear from the prior user message.
 */
function extractTopicFromHistory(conversationHistory) {
  if (!conversationHistory || conversationHistory.length === 0) return null;
  const recentUserMsgs = conversationHistory
    .filter(m => m.role === 'user')
    .slice(-5)
    .reverse();
  for (const msg of recentUserMsgs) {
    const text = (msg.content || '').toLowerCase();
    const matches = text.match(/\b(video|videos|watch|watched|watching|youtube|netflix|movie|movies|show|shows|episode|stream|streaming|music|listen|listening|song|podcast|read|reading|article|browse|browsing|twitch|spotify)\b/g);
    if (matches) return [...new Set(matches)].slice(0, 3).join(' ');
  }
  return null;
}

/**
 * Build a cleaned keyword query for episodic BM25 ranking.
 * Strips temporal phrases, pronouns, articles and filler so that only
 * content-bearing keywords remain (e.g. "watch videos").  The date
 * filtering is handled separately by startDate/endDate in the WHERE
 * clause — this only affects relevance *ranking* within that window.
 */
// Common abbreviations the user types that won't stem-match their full forms
// in the FTS index ('appts' → 'appt' ≠ 'appoint'). Expansions are appended so
// BM25 OR-matching can hit either surface form.
const EPISODIC_ABBREV_EXPANSIONS = {
  appt: 'appointment', appts: 'appointment appointments',
  mtg: 'meeting', mtgs: 'meeting meetings',
  doc: 'document', docs: 'document documents',
  msg: 'message', msgs: 'message messages',
  pic: 'picture photo', pics: 'picture photo pictures photos',
  cal: 'calendar', addr: 'address', acct: 'account',
  pw: 'password', rx: 'prescription',
  info: 'information', conf: 'conference', convo: 'conversation',
};

function buildEpisodicSearchQuery(query) {
  let q = (query || '').toLowerCase().trim();
  q = q
    .replace(/\b(over|during|in|for)\s+(the\s+)?(past|last|next)\s+(\d+\s+)?(days?|weeks?|months?|hours?)\b/gi, '')
    .replace(/\b(the\s+)?(past|last|next)\s+(week|month|few\s+days?|couple\s+(of\s+)?days?)\b/gi, '')
    .replace(/\b(today|yesterday|this\s+(morning|afternoon|evening|week|month)|last\s+night|recently|lately)\b/gi, '')
    // Relative date expressions — the dateRange scopes these already
    .replace(/\b(in\s+)?\d+\s+(days?|weeks?|months?|years?)\s+(from\s+now|ago|later)\b/gi, '')
    .replace(/\b(a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+(days?|weeks?|months?|years?)\s+(from\s+now|ago|later)\b/gi, '')
    // Month/day names are scoped by startDate/endDate — strip them from the
    // BM25 terms so they don't dilute ranking.
    .replace(/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\b/gi, '')
    .replace(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\b/gi, '')
    .replace(/\b(did|do|have|has|was|were|am|is|are)\s+i\b/gi, '')
    .replace(/\b(i|me|my|any|some|the|a|an|on|at|to|of|it|that|this|what|about|nothing|anything|something)\b/gi, '')
    .replace(/[?.!,]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Drop dangling prepositions left object-less by the strips above
  // ("appts for november" → "appts").
  q = q.replace(/\b(for|in|at|on|with|from|by)\b(?=\s*$)/g, '').trim();
  q = q.replace(/\b(for|in|at|on|with|from|by)\s+(?=\b(?:for|in|at|on|with|from|by)\b)/g, '').trim();

  // Expand abbreviations — append the full form(s) alongside the original so
  // BM25 matches either spelling in OCR text.
  const tokens = q.split(/\s+/).filter(Boolean);
  const expanded = [];
  for (const t of tokens) {
    expanded.push(t);
    const exp = EPISODIC_ABBREV_EXPANSIONS[t];
    if (exp) expanded.push(...exp.split(/\s+/));
  }
  q = [...new Set(expanded)].join(' ');

  if (!q || q.length < 3) return 'activity screen apps websites';

  return q;
}

/**
 * LLM-driven personal attribute detection.
 * Replaces the old regex + if/else chain with a single LLM call that can handle
 * any phrasing the user might use.
 * Only called on short messages containing "my" or "your" to avoid LLM calls on every message.
 * Returns the normalized attribute name (e.g. 'name', 'email', 'phone') or null.
 */
async function _llmDetectPersonalAttribute(message, llmBackend, logger, askDecision) {
  const q = (message || '').trim();

  // Quick pre-filter: only run LLM on short messages with possessive pronouns
  if (!/\b(my|your)\b/i.test(q) || q.split(/\s+/).length > 15) {
    return null;
  }

  const ATTRIBUTES = ['name', 'email', 'phone', 'birthday', 'location', 'timezone', 'company', 'occupation', 'github', 'username', 'address', 'language'];
  if ((!llmBackend || !llmBackend.generateAnswer) && typeof askDecision !== 'function') return null;

  return boundedDecision({
    site: 'retrieveMemory.personalAttribute',
    askDecision,
    questions: [{
      id: 'attribute', type: 'choice',
      question: 'Which personal attribute does this short message ask about? Pick "none" if no personal attribute is mentioned.',
      options: [...ATTRIBUTES, 'none'],
    }],
    state: `Message: "${q}"`,
    local: (a) => {
      const i = a.attribute?.index;
      return (i != null && i < ATTRIBUTES.length) ? ATTRIBUTES[i] : null;
    },
    remote: async () => {
      if (!llmBackend || !llmBackend.generateAnswer) return null;
      // Single-number pattern: LLM returns index 0–11 or -1 for no attribute.
      const numberedList = ATTRIBUTES.map((a, i) => `${i}: ${a}`).join('\n');
      const systemPrompt = `You extract personal attributes from short messages. Return ONLY a single number — nothing else:
  -1 = no personal attribute mentioned
  0..11 = the index of the attribute from this list:
${numberedList}`;
      const prompt = `Message: "${q}"\n\nAttribute index (0–11 or -1):`;
      try {
        const raw = await llmBackend.generateAnswer(prompt, {
          query: prompt,
          context: { systemInstructions: systemPrompt },
        }, { maxTokens: 5, temperature: 0, fastMode: true, taskType: 'classification' });
        if (!raw) return null;
        const numMatch = (raw || '').trim().match(/-?\d+/);
        const idx = numMatch ? parseInt(numMatch[0], 10) : -1;
        if (idx >= 0 && idx < ATTRIBUTES.length) {
          logger.debug(`[Node:RetrieveMemory] LLM detected personal attribute: ${ATTRIBUTES[idx]} (index ${idx})`);
          return ATTRIBUTES[idx];
        }
        return null;
      } catch (e) {
        logger.debug(`[Node:RetrieveMemory] LLM personal attribute detection failed: ${e.message}`);
        return null;
      }
    },
    logger,
  });
}

/**
 * Detect whether a message is asking about past screen activity / content consumption.
 * Covers any platform — YouTube, Netflix, Twitch, Spotify, Apple Music, podcasts, news, reading, browsing.
 * No platform names hardcoded; relies on generic activity verbs and nouns.
 */
function _isActivityQuery(message) {
  const q = (message || '').toLowerCase().trim();
  return /\b(watch|watched|watching|video|videos|stream|streaming|movie|movies|show|shows|episode|play|playing|listen|listening|music|song|podcast|read|reading|article|news|browse|browsing|what\s+did\s+i\s+do|what\s+was\s+i\s+doing|activity|screen)\b/i.test(q);
}

/**
 * Lightweight LLM fallback to extract a date range when regex and decompose LLM both return null.
 * Uses minimal tokens (maxTokens: 100, temperature: 0) to keep latency low.
 */
// Relative-time phrasings mean the range MUST end at/around "now". The LLM
// fallback has no true sense of "today" (even with the anchor), so when it
// hallucinates a stale window (observed: "last couple days" → Oct 2023) the
// entire recall silently searches an empty window. Guard: if the message is
// relative-phrased and the returned endDate predates today, discard it.
async function _llmDateFallback(message, llmBackend, logger) {
  if (!llmBackend || !llmBackend.generateAnswer) return null;
  const nowStr = new Date().toLocaleString('en-CA', { hour12: false });
  const prompt = `CURRENT DATE AND TIME: ${nowStr} (local time). Extract a date range from this message. Return ONLY JSON {"startDate":"YYYY-MM-DD HH:MM:SS","endDate":"YYYY-MM-DD HH:MM:SS"} or null if no date reference. For relative ranges like "past week" or "last 7 days", startDate = 7 days ago at 00:00:00, endDate = today at 23:59:59. For single days like "a specific date", both start and end are that day. All dates MUST use the current year unless the message explicitly names a different year. Message: "${message}"`;
  try {
    const raw = await llmBackend.generateAnswer(prompt, {
      query: prompt,
      context: { systemInstructions: 'You extract date ranges. Return only JSON or null.' },
    }, { maxTokens: 100, temperature: 0, fastMode: true, taskType: 'classification' });
    if (!raw) return null;
    const parsed = parseLlmJson(raw, logger, 'Node:RetrieveMemory:dateFallback');
    if (parsed && parsed.startDate && parsed.endDate) {
      // Sanity guard: relative-time phrasing must resolve to a window ending
      // at/after today's start. A stale endDate means the LLM hallucinated the
      // year — discard so the caller falls back to a broad fetch instead of
      // searching an empty window.
      if (hasRelativeTimePhrase(message)) {
        const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
        if (new Date(parsed.endDate) < todayStart) {
          logger.warn(`[Node:RetrieveMemory] Discarding stale LLM dateRange ${JSON.stringify(parsed)} for relative-phrased query`);
          return null;
        }
      }
      logger.debug(`[Node:RetrieveMemory] LLM fallback dateRange: ${JSON.stringify(parsed)}`);
      return parsed;
    }
    return null;
  } catch (e) {
    logger.debug(`[Node:RetrieveMemory] LLM date fallback failed: ${e.message}`);
    return null;
  }
}

/**
 * DB-driven app name discovery.
 * Queries episodic_memory for distinct app names the user has actually used,
 * then matches the user's message against them (case-insensitive substring).
 * Falls back to null on error — same as the old hardcoded list returning null.
 */
async function _extractAppNameFilter(message, mcpAdapter, dateRange, context, logger) {
  const q = (message || '').toLowerCase();
  if (!mcpAdapter) return null;

  // Use the date range if available, otherwise default to 30 days for activity queries
  let startDate = null;
  let endDate = null;
  if (dateRange) {
    startDate = dateRange.startDate;
    endDate = dateRange.endDate;
  } else {
    const s = new Date(); s.setDate(s.getDate() - 30);
    const pad = n => String(n).padStart(2, '0');
    startDate = `${s.getFullYear()}-${pad(s.getMonth() + 1)}-${pad(s.getDate())} 00:00:00`;
    endDate = `${new Date().getFullYear()}-${pad(new Date().getMonth() + 1)}-${pad(new Date().getDate())} 23:59:59`;
  }

  try {
    const result = await mcpAdapter.callService('user-memory', 'episodic.apps', {
      startDate,
      endDate,
      userId: context?.userId,
    }, { timeoutMs: 5000 });
    const data = result?.data || result;
    const apps = data?.apps || [];
    for (const appName of apps) {
      if (appName && q.includes(appName.toLowerCase())) {
        logger.debug(`[Node:RetrieveMemory] DB-driven app filter matched: ${appName}`);
        return appName;
      }
    }
    return null;
  } catch (e) {
    logger.debug(`[Node:RetrieveMemory] episodic.apps lookup failed: ${e.message}`);
    return null;
  }
}

/**
 * Map a normalized personal attribute to the structured user_profile key(s)
 * that storeMemory.js writes. Order matters — try the most specific first.
 */
function _profileKeysForAttribute(attribute) {
  switch (attribute) {
    case 'name':
      return ['self:name', 'self:first_name'];
    case 'email':
      return ['self:email'];
    case 'phone':
      return ['self:phone'];
    case 'address':
      return ['self:address', 'self:work_address'];
    case 'birthday':
      return ['self:birthday'];
    case 'location':
      return ['self:location'];
    case 'timezone':
      return ['self:timezone'];
    case 'company':
      return ['self:company', 'self:occupation'];
    case 'occupation':
      return ['self:occupation', 'self:company'];
    case 'github':
      return ['self:github'];
    case 'language':
      return ['self:language'];
    case 'username':
      return ['self:username'];
    default:
      return [`self:${attribute}`];
  }
}

module.exports = retrieveMemory;
module.exports.CONV_RECALL_QUERY_RE = CONV_RECALL_QUERY_RE;
module.exports._llmDateFallback = _llmDateFallback;
module.exports._buildSearchQuery = buildSearchQuery;
module.exports._buildEpisodicSearchQuery = buildEpisodicSearchQuery;

async function retrieveMemory(state) {
  const { mcpAdapter, message, resolvedMessage, context, intent } = state;
  const logger = state.logger || console;

  logger.debug('[Node:RetrieveMemory] Fetching context...');

  // Check if MCP adapter is available
  if (!mcpAdapter) {
    logger.warn('[Node:RetrieveMemory] No MCP adapter - skipping memory retrieval');
    return {
      ...state,
      conversationHistory: [],
      sessionFacts: [],
      sessionEntities: [],
      memories: [],
      rawMemoriesCount: 0
    };
  }

  const now = new Date();

  try {
    // ── Layer 1: Use dateRange from decomposePromptV2 LLM call (zero latency) ──
    let dateRange = state._llmDateRange || null;
    logger.debug(`[Node:RetrieveMemory] Layer 1 - _llmDateRange from state: ${dateRange ? JSON.stringify(dateRange) : 'null'}`);
    logger.debug(`[Node:RetrieveMemory] State keys: ${Object.keys(state).filter(k => k.includes('Date') || k.includes('date')).join(', ')}`);
    
    // ── Layer 2: Regex fast-path ──
    if (!dateRange) {
      dateRange = parseDateRange(resolvedMessage || message);
      logger.debug(`[Node:RetrieveMemory] Layer 2 - parseDateRange result: ${dateRange ? JSON.stringify(dateRange) : 'null'}`);
    }

    // ── Layer 3: LLM fallback when both layers return null ──
    if (!dateRange && state.llmBackend) {
      dateRange = await _llmDateFallback(resolvedMessage || message, state.llmBackend, logger);
    }

    // If no dateRange and this is a short continuation, inherit the dateRange from the
    // most recent prior user message that had one. This keeps follow-ups in the same
    // temporal context (e.g. "can you give me times" after "yesterday what did I do").
    //
    // Guards — do NOT inherit for:
    //   1. Profile/personality queries: "what's my name", "what type of person am I"
    //      These should search all history, not be limited to a prior time window.
    //   2. All-time / earliest-memory queries: "what's the first memory you have of me"
    //   3. Messages longer than 12 words — they carry enough context for their own parse.
    const msgWords = (resolvedMessage || message).trim().split(/\s+/).filter(Boolean).length;
    // Skip dateRange inheritance for entity follow-ups (e.g. "how many believe in him"
    // after "Jesus") — they have no temporal intent and inheriting a bogus range from
    // a prior message (e.g. "around 2" parsed as 2 o'clock) pollutes the retrieval window.
    // Also skip for conversation-recall meta-questions — they should use their own parsed
    // range or search broadly, not a random inherited window.
    const _isFollowUp = !!state._taskClassification?.isFollowUp;
    const _isConvRecall = !!state._taskClassification?.isConversationRecall;
    const isRecallQuery = _isConvRecall || CONV_RECALL_QUERY_RE.test(resolvedMessage || message || '');
    // The intent classifier already decided this is a recall turn — the
    // regex/LLM flags above only tune window sizes and sort order. Retrieval
    // breadth must NOT depend on them: natural phrasings ("remember when I
    // asked you about X", "that time we chatted about Y") miss every pattern.
    const _isMemoryRetrieveIntent = intent?.type === 'memory_retrieve';
    if (!dateRange && msgWords <= 12 && context?.sessionId &&
        !_isFollowUp && !_isConvRecall &&
        !PROFILE_QUERY_PATTERN.test(resolvedMessage || message) &&
        !ALL_TIME_QUERY_PATTERN.test(resolvedMessage || message)) {
      try {
        const histResult = await mcpAdapter.callService('conversation', 'message.list', {
          sessionId: context.sessionId,
          limit: 10,
          direction: 'DESC'
        });
        const histData = histResult.data || histResult;
        const recentMsgs = (histData.messages || [])
          .filter(m => m.sender === 'user')
          .slice(0, 5); // most recent first (DESC)
        for (const m of recentMsgs) {
          const inherited = parseDateRange(m.text || m.content || '');
          if (inherited) {
            dateRange = inherited;
            logger.debug(`[Node:RetrieveMemory] Inherited dateRange from prior message: "${m.text || m.content}" → ${JSON.stringify(dateRange)}`);
            break;
          }
        }
      } catch (histErr) {
        logger.debug('[Node:RetrieveMemory] Could not fetch history for dateRange inheritance:', histErr.message);
      }
    }

    // Prefer LLM-based activity classification from classifyTask (state._taskClassification)
    // over the regex fallback — the LLM understands "what have I been working on" etc.
    // without needing every verb hardcoded in a regex.
    const isActivityQuery = state._taskClassification?.isActivityQuery ?? _isActivityQuery(resolvedMessage || message);
    const searchQuery = buildSearchQuery(message, resolvedMessage);

    // If the query stripped down to the generic fallback, try to enrich it with the
    // topic from the prior user message (e.g. "what about the 5th" after "videos I watched")
    const isGenericFallback = searchQuery === 'apps websites activity screen';
    let enrichedSearchQuery = searchQuery;
    if (isGenericFallback && state.conversationHistory && state.conversationHistory.length > 0) {
      const topicFromHistory = extractTopicFromHistory(state.conversationHistory);
      if (topicFromHistory) {
        enrichedSearchQuery = topicFromHistory;
        logger.debug(`[Node:RetrieveMemory] Enriched vague query with topic from history: "${topicFromHistory}"`);
      }
    }

    const minSimilarity = (dateRange || isActivityQuery) ? 0.1 : 0.25;

    logger.debug(`[Node:RetrieveMemory] Search query: "${enrichedSearchQuery}" | dateRange: ${dateRange ? JSON.stringify(dateRange) : 'none'} | isActivityQuery: ${isActivityQuery} | minSimilarity: ${minSimilarity}`);

    // Kick off the app-name extraction NOW — it is independent of the
    // profile lookup and both are LLM calls; serializing them stacks their
    // latencies on every retrieval (see await site below).
    const _episodicAppNameP = _extractAppNameFilter(resolvedMessage || message, mcpAdapter, dateRange, context, logger)
      .catch(e => { logger.debug(`[Node:RetrieveMemory] app-name extraction failed: ${e.message}`); return null; });

    // ── Primary profile lookup for personal-attribute queries ───────────────
    // Before running noisy semantic search across thousands of screen captures,
    // check the structured user_profile KV store for known personal attributes.
    let profileFallback = null;
    const personalAttribute = await _llmDetectPersonalAttribute(resolvedMessage || message, state.llmBackend, logger, makeAskDecision(state.mcpAdapter));
    if (personalAttribute && !dateRange) {
      const profileKeys = _profileKeysForAttribute(personalAttribute);
      for (const key of profileKeys) {
        try {
          const profileRes = await mcpAdapter.callService('user-memory', 'profile.get', {
            key,
            userId: context?.userId,
          }, { timeoutMs: 4000 });
          const profileData = profileRes?.data || profileRes;
          if (profileData?.valueRef) {
            profileFallback = { key, value: profileData.valueRef, attribute: personalAttribute };
            logger.info(`[Node:RetrieveMemory] Profile primary hit: ${key} = "${profileData.valueRef}"`);
            break;
          }
        } catch (e) {
          logger.debug(`[Node:RetrieveMemory] profile.get "${key}" failed: ${e.message}`);
        }
      }
    }

    // Parallel fetch: current session history + cross-session date query + long-term memories
    // For multi-intent pipelines (step 2+), reduce the history limit so prior steps'
    // logged answers don't bleed into the current step's LLM context.
    // Each completed step adds ~2 messages (user + assistant); subtract them from the limit.
    const completedIntentSteps = (state.isMultiIntent && Array.isArray(state.intentResults))
      ? state.intentResults.length
      : 0;
    const conversationHistoryLimit = Math.max(4, 20 - completedIntentSteps * 2);
    if (completedIntentSteps > 0) {
      logger.debug(`[Node:RetrieveMemory] Multi-intent step ${completedIntentSteps + 1}: capping history to ${conversationHistoryLimit} msgs (avoids prior-step answer bleed)`);
    }

    // Extract a canonical app name from the query so episodic search can filter
    // exactly when the user asks about a specific app (e.g. "VS Code yesterday").
    // Now DB-driven: queries episodic_memory for actual app names the user has used.
    // Independent of the profile lookup above — race them instead of
    // serializing two LLM calls on every retrieval (observed: 60s+ simple
    // fact lookups with sequential per-call latency stacking up).
    const episodicAppName = await _episodicAppNameP;

    // ── DB keyword enrichment for BM25 ──────────────────────────────────────
    // Fetch top app/window pairs from the date range to enrich the BM25 query
    // with the actual vocabulary present in the data. This replaces hardcoded
    // platform names (YouTube, Netflix, etc.) with dynamic discovery.
    // Wide-window episodic recall: a memory_retrieve query with no date range
    // ("remember that appointment months ago", "that time we did X") still needs
    // screen-capture coverage — scope it to the past year. Skipped when a
    // personal-attribute profile lookup applies (episodic noise hurts those).
    const _isWideEpisodicRecall = _isMemoryRetrieveIntent && !dateRange && !isActivityQuery && !personalAttribute;

    let dbKeywords = [];
    try {
      const episodicDateRangeForKeywords = dateRange || (isActivityQuery ? (() => {
        const s = new Date(now); s.setDate(s.getDate() - 30);
        const pad = n => String(n).padStart(2, '0');
        const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        const e = new Date(now); e.setHours(23, 59, 59, 999);
        return { startDate: iso(s), endDate: iso(e) };
      })() : (_isWideEpisodicRecall ? (() => {
        const s = new Date(now); s.setDate(s.getDate() - 365);
        const pad = n => String(n).padStart(2, '0');
        const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        const e = new Date(now); e.setHours(23, 59, 59, 999);
        return { startDate: iso(s), endDate: iso(e) };
      })() : null));
      if (episodicDateRangeForKeywords) {
        const kwResult = await mcpAdapter.callService('user-memory', 'episodic.keywords', {
          startDate: episodicDateRangeForKeywords.startDate,
          endDate: episodicDateRangeForKeywords.endDate,
          userId: context?.userId,
          limit: 20,
        }, { timeoutMs: 5000 });
        const kwData = kwResult?.data || kwResult;
        dbKeywords = (kwData?.keywords || []).map(k => [k.appName, k.windowTitle]).flat().filter(Boolean);
      }
    } catch (e) {
      logger.debug(`[Node:RetrieveMemory] episodic.keywords lookup failed: ${e.message}`);
    }

    const [conversationResult, crossSessionResult, memoriesResult, episodicResult] = await Promise.all([
      // Current session conversation history
      context?.sessionId
        ? mcpAdapter.callService('conversation', 'message.list', {
            sessionId: context.sessionId,
            limit: conversationHistoryLimit,
            direction: 'DESC'
          }).catch(err => {
            logger.warn('[Node:RetrieveMemory] Conversation fetch failed:', err.message);
            return { messages: [] };
          })
        : Promise.resolve({ messages: [] }),

      // Cross-session messages: within an explicit date range, or — for
      // conversation-recall queries with no date range — the newest messages
      // across ALL sessions (indexed created_at DESC scan; cheap at any table
      // size). Recall queries get DESC so a >30-message window keeps the newest.
      dateRange
        ? mcpAdapter.callService('conversation', 'message.listByDate', {
            startDate: dateRange.startDate,
            endDate: dateRange.endDate,
            limit: 30,
            sortOrder: isRecallQuery ? 'DESC' : 'ASC',
            userId: context?.userId
          }).catch(err => {
            logger.warn('[Node:RetrieveMemory] Cross-session fetch failed:', err.message);
            return { messages: [] };
          })
        : ((isRecallQuery || _isMemoryRetrieveIntent)
            ? mcpAdapter.callService('conversation', 'message.listByDate', {
                limit: 100,
                userId: context?.userId
              }).catch(err => {
                logger.warn('[Node:RetrieveMemory] Cross-session recall fetch failed:', err.message);
                return { messages: [] };
              })
            : Promise.resolve({ messages: [] })),

      // Semantic memory search (skip for meta-questions; screen captures live in episodic_memory)
      // For personal-attribute queries, exclude screen_capture noise so the
      // semantic search only scans user-declared facts.
      intent?.type !== 'context_query'
        ? mcpAdapter.callService('user-memory', 'memory.search', {
            query: enrichedSearchQuery,
            limit: 10,
            userId: context?.userId,
            minSimilarity,
            filters: personalAttribute
              ? { excludeTypes: ['screen_capture'] }
              : {}
          }).catch(err => {
            logger.warn('[Node:RetrieveMemory] Memory search failed:', err.message);
            return { results: [] };
          })
        : Promise.resolve({ results: [] }),

      // Episodic memory search for date-range activity / screen capture queries
      // Also fires for activity queries (watch, listen, read, browse, etc.) with a 30-day default
      // window when no explicit dateRange was found — ensures content-consumption recall works
      // even when temporal phrasing isn't parsed by any layer.
      (() => {
        if (intent?.type === 'context_query') return Promise.resolve({ results: [] });
        // Transcript-meta questions ("remember what", "what did I just ask") are
        // answered from conversation history — a screen-capture dump only
        // injects irrelevant activity noise into the answer prompt.
        if (_isConvRecall) return Promise.resolve({ results: [] });
        const episodicDateRange = dateRange || (isActivityQuery ? (() => {
          const s = new Date(now); s.setDate(s.getDate() - 30);
          const pad = n => String(n).padStart(2, '0');
          const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
          const e = new Date(now); e.setHours(23, 59, 59, 999);
          return { startDate: iso(s), endDate: iso(e) };
        })() : (_isWideEpisodicRecall ? (() => {
          const s = new Date(now); s.setDate(s.getDate() - 365);
          const pad = n => String(n).padStart(2, '0');
          const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
          const e = new Date(now); e.setHours(23, 59, 59, 999);
          return { startDate: iso(s), endDate: iso(e) };
        })() : null));
        if (!episodicDateRange) return Promise.resolve({ results: [] });
        // For activity queries, use a broad query so BM25 doesn't filter out relevant captures.
        // The answer LLM will classify which captures match the user's intent (video, music, etc.)
        // from source_text, appName, windowTitle, and url — no keyword enumeration needed.
        const cleanedQuery = buildEpisodicSearchQuery(enrichedSearchQuery);
        const episodicQuery = isActivityQuery
          ? 'activity screen apps websites browser video music read'
          : (dbKeywords.length > 0 ? `${cleanedQuery} ${dbKeywords.join(' ')}` : cleanedQuery);
        const rangeMs = new Date(episodicDateRange.endDate) - new Date(episodicDateRange.startDate);
        const isWideRange = rangeMs > 86400000; // > 1 day
        // "today" to a user means "recently" — the literal 5am→5am window drops
        // last-night's sessions (observed: audio journals at 22:37–23:36 local
        // cut by a Nov-6 10:00 UTC window start). Pad short activity windows
        // back ~30h for the fetch; rangeMs/isWideRange keep the pre-pad values
        // so a padded "today" doesn't inherit the multi-day limit/diverseDays.
        // Copy, never mutate — episodicDateRange may alias state.dateRange.
        const queryRange = (isActivityQuery && rangeMs > 0 && rangeMs < 36 * 3600 * 1000)
          ? (() => {
              const s = new Date(episodicDateRange.startDate); s.setHours(s.getHours() - 30);
              const pad = n => String(n).padStart(2, '0');
              const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
              return { ...episodicDateRange, startDate: iso(s) };
            })()
          : episodicDateRange;
        let episodicLimit = 10;
        if (_isWideEpisodicRecall) {
          episodicLimit = 50;
        } else if (isActivityQuery) {
          const rangeDays = isWideRange ? Math.ceil(rangeMs / 86400000) : 0;
          if (rangeDays === 0) episodicLimit = 10;
          else if (rangeDays <= 7) episodicLimit = 100;  // Increased from 50 to ensure multi-day coverage
          else if (rangeDays <= 30) episodicLimit = 150; // Increased from 50
          else if (rangeDays <= 90) episodicLimit = 200; // Increased from 75
          else if (rangeDays <= 365) episodicLimit = 300; // Increased from 100
          else episodicLimit = 500; // Increased from 200
        }
        logger.debug(`[Node:RetrieveMemory] Episodic dateRange: start=${queryRange.startDate} end=${queryRange.endDate} | rangeMs=${rangeMs} (${Math.round(rangeMs/86400000)} days) | wideRange=${isWideRange} | limit=${episodicLimit}${queryRange !== episodicDateRange ? ' | startDate padded' : ''}`);
        logger.debug(`[Node:RetrieveMemory] Episodic BM25 query: "${episodicQuery}" | limit: ${episodicLimit} | wideRange: ${isWideRange}`);
        return mcpAdapter.callService('user-memory', 'episodic.search', {
          query: episodicQuery,
          limit: episodicLimit,
          userId: context?.userId,
          startDate: queryRange.startDate,
          endDate: queryRange.endDate,
          filters: {
            // screen_capture + audio_journal — ambient audio transcripts are
            // chunked into the same episodic store; "what did that video/
            // podcast/call say" recall needs them alongside screen rows.
            type: ['screen_capture', 'audio_journal'],
            // excludeOverlay was removed: the overlay's rect is masked before
            // OCR now, and the old loose signature had tainted nearly every
            // historic capture — excluding them emptied all date-range results.
            ...(episodicAppName ? { appName: episodicAppName } : {})
          },
          dedup: true,
          diverseDays: isWideRange
        }).then(async result => {
          // Log temporal diversity of retrieved memories
          if (result && result.data && result.data.results) {
            const uniqueDates = new Set();
            result.data.results.forEach(mem => {
              if (mem.created_at) {
                const date = mem.created_at.split(' ')[0]; // Extract YYYY-MM-DD
                uniqueDates.add(date);
              }
            });
            logger.debug(`[Node:RetrieveMemory] Retrieved ${result.data.results.length} memories spanning ${uniqueDates.size} unique dates: ${Array.from(uniqueDates).sort().join(', ')}`);
          }
          // Boilerplate BM25 + a small limit drowns transcript-type rows under
          // the screen-capture flood (thousands/day vs a handful of journals —
          // transcripts matching zero boilerplate terms score 0 and rank last).
          // Fetch audio journals on their own type filter with the real query
          // terms and merge, so the answer LLM can actually see them.
          if (isActivityQuery) {
            try {
              const audioRes = await mcpAdapter.callService('user-memory', 'episodic.search', {
                query: cleanedQuery,
                limit: 20,
                userId: context?.userId,
                startDate: queryRange.startDate,
                endDate: queryRange.endDate,
                filters: {
                  type: ['audio_journal'],
                  ...(episodicAppName ? { appName: episodicAppName } : {})
                },
                dedup: true
              });
              const audioRows = audioRes?.data?.results || audioRes?.results || [];
              if (audioRows.length) {
                const bucket = (result && (result.data || result)) || {};
                bucket.results = Array.isArray(bucket.results) ? bucket.results : [];
                const seen = new Set(bucket.results.map(m => m.id));
                let added = 0;
                for (const a of audioRows) {
                  if (!seen.has(a.id)) { bucket.results.push(a); seen.add(a.id); added++; }
                }
                if (added) logger.debug(`[Node:RetrieveMemory] audio_journal side-fetch merged ${added} row(s) (${audioRows.length} fetched)`);
              }
            } catch (e) {
              logger.warn('[Node:RetrieveMemory] audio_journal side-fetch failed:', e.message);
            }
          }
          return result;
        }).catch(err => {
          logger.warn('[Node:RetrieveMemory] Episodic search failed:', err.message);
          return { results: [] };
        });
      })()
    ]);

    // MCP protocol wraps responses in 'data' field
    const conversationData = conversationResult.data || conversationResult;
    const crossSessionData = crossSessionResult.data || crossSessionResult;
    const memoriesData = memoriesResult.data || memoriesResult;
    const episodicData = episodicResult.data || episodicResult;

    // Merge episodic screen captures into memory results for date-range queries
    if (episodicData?.results?.length > 0) {
      const seenIds = new Set((memoriesData.results || []).map(m => m.id));
      for (const e of episodicData.results) {
        if (!seenIds.has(e.id)) {
          (memoriesData.results || []).push(e);
          seenIds.add(e.id);
        }
      }
    }

    if (crossSessionData.messages?.length > 0) {
      logger.debug(`[Node:RetrieveMemory] Cross-session fetch: ${crossSessionData.messages.length} messages from date range`);
    }

    // When a date range is detected, use cross-session messages as the primary history.
    // If listByDate returned nothing, fall back to current session so the answer node
    // has at least the recent conversation to work with.
    const crossSessionMessages = crossSessionData.messages || [];
    const currentSessionMessages = conversationData.messages || [];
    const primaryMessages = dateRange
      ? (crossSessionMessages.length > 0 ? crossSessionMessages : currentSessionMessages)
      : (() => {
          // No date range: merge current session + any cross-session, deduplicate
          const allMessages = [
            ...(conversationData.messages || []),
            ...(crossSessionData.messages || [])
          ];
          const seenIds = new Set();
          return allMessages.filter(msg => {
            if (seenIds.has(msg.id)) return false;
            seenIds.add(msg.id);
            return true;
          });
        })();

    // Process conversation history with formatted timestamps
    // Preserve role:'system' for system-injected messages (e.g. skill deletions)
    // so downstream nodes (answer, planSkills) can surface them at highest priority.
    const conversationHistory = primaryMessages
      .map(msg => {
        const formattedDate = formatTimestamp(msg.timestamp);
        return {
          id: msg.id,
          role: msg.sender === 'user' ? 'user' : (msg.sender === 'system' ? 'system' : 'assistant'),
          content: msg.text,
          timestamp: msg.timestamp,
          formattedDate
        };
      })
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))
      // Recall queries fetched the newest 100 across all sessions — keep them
      // all so answer.js's RECENT USER PROMPTS section can reach ~50 prompts.
      // Everything else stays at 30 for date-range queries.
      .slice(isRecallQuery ? -100 : -30);

    // Process memories with formatted timestamps
    const memories = (memoriesData.results || []).map(mem => {
      const formattedDate = formatTimestamp(mem.created_at);
      return {
        id: mem.id,
        type: mem.type,
        text: mem.text,
        similarity: mem.similarity,
        entities: mem.entities || [],
        metadata: mem.metadata || {},
        created_at: mem.created_at,
        formattedDate
      };
    });

    logger.debug(`[Node:RetrieveMemory] Loaded ${conversationHistory.length} messages, ${memories.length} memories`);

    // ── Cross-session semantic message search ──────────────────────────────────
    // Conversation-recall queries always search all sessions for relevant
    // messages (complements the newest-N fetch — catches topical matches beyond
    // the recent window). The old narrow fallback ("conversation about X" with
    // no memories) is preserved for non-recall phrasings.
    //
    // Retrieval is unconditional for memory_retrieve: the intent classifier is
    // the detector — re-gating on phrasing regexes or the LLM's
    // isConversationRecall flag re-introduced silent misses ("remember when I
    // asked you about X" matched none of them). scanAllSessions bypasses the
    // tier-1 topic_embedding filter, which can zero out the scan when session
    // topics drift (the embedding is seeded once from the first message).
    let crossSessionSearchResults = [];
    const shouldSearchAllSessions = _isMemoryRetrieveIntent || isRecallQuery ||
      (memories.length === 0 && !dateRange && !profileFallback &&
       LEGACY_RECALL_RE.test(resolvedMessage || message || ''));
    if (shouldSearchAllSessions) {
      try {
        const searchRes = await mcpAdapter.callService('conversation', 'message.search', {
          query: searchQuery,
          limit: 15,
          userId: context?.userId,
          // Cross-session recall requires searchAllSessions — the endpoint 500s
          // without a sessionId otherwise. Passing both lets Tier-1 always
          // include the current session regardless of topic score.
          sessionId: context?.sessionId,
          searchAllSessions: true,
          scanAllSessions: true,
          includeRecent: 0,
          minSimilarity: 0.25,
        });
        const searchData = searchRes?.data || searchRes;
        crossSessionSearchResults = (searchData?.messages || searchData?.results || []).map(msg => ({
          id: msg.id,
          role: msg.sender === 'user' ? 'user' : 'assistant',
          content: msg.text || msg.content,
          timestamp: msg.timestamp,
          formattedDate: formatTimestamp(msg.timestamp),
          sessionId: msg.sessionId,
          // Keep the markers — classifyTask's semanticCtx filter and the
          // answer.js matched-messages block depend on them (previously dropped
          // in this map, so hits were indistinguishable from fetched history).
          source: 'semantic',
          similarity: typeof msg.similarity === 'number' ? msg.similarity : null,
          sessionTitle: msg.sessionTitle || null,
        }));
        if (crossSessionSearchResults.length > 0) {
          logger.debug(`[Node:RetrieveMemory] Cross-session search found ${crossSessionSearchResults.length} messages`);
        }
      } catch (e) {
        logger.debug(`[Node:RetrieveMemory] message.search fallback failed: ${e.message}`);
      }
    }

    // The user's current prompt may already be persisted (comms-graph logs the
    // user turn before the handoff runs) — it self-matches at similarity ~1.0.
    // Exclude it and anything <60s old so recall surfaces actual history.
    const _nowMs = Date.now();
    const _currentMsgText = (resolvedMessage || message || '').trim().toLowerCase();
    const semanticMatches = crossSessionSearchResults.filter(m => {
      const t = (m.content || '').trim().toLowerCase();
      if (t && t === _currentMsgText) return false;
      const ts = new Date(m.timestamp).getTime();
      if (!isNaN(ts) && Math.abs(_nowMs - ts) < 60 * 1000) return false;
      return true;
    });

    // ── Task journal (queue) search ────────────────────────────────────────────
    // comms-graph journals every handoff task's prompt/result/status to
    // ~/.thinkdrop/task-journal.json — recall queries should see queued and
    // completed work, not just chat messages.
    let taskMatches = [];
    if (_isMemoryRetrieveIntent || isRecallQuery) {
      try {
        taskMatches = searchTaskJournal(resolvedMessage || message, { limit: 8 });
        if (taskMatches.length > 0) {
          logger.debug(`[Node:RetrieveMemory] Task journal matched ${taskMatches.length} tasks`);
        }
      } catch (e) {
        logger.debug(`[Node:RetrieveMemory] Task journal search failed: ${e.message}`);
      }
    }

    // Merge semantic search hits into the history (dedupe by message id,
    // chronological sort). Recall keeps up to 100; everything else newest 30.
    let finalHistory = conversationHistory;
    if (crossSessionSearchResults.length > 0) {
      const seenIds = new Set(conversationHistory.map(m => m.id).filter(Boolean));
      const merged = [...conversationHistory];
      for (const m of crossSessionSearchResults) {
        if (m.id && seenIds.has(m.id)) continue;
        if (m.id) seenIds.add(m.id);
        merged.push(m);
      }
      finalHistory = merged
        .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))
        .slice(isRecallQuery ? -100 : -30);
    }

    return {
      ...state,
      conversationHistory: finalHistory,
      sessionFacts: [],
      sessionEntities: [],
      memories,
      filteredMemories: memories,
      rawMemoriesCount: memories.length,
      semanticMatches,
      taskMatches,
      ...(profileFallback ? { _profileFallback: profileFallback } : {}),
    };
  } catch (error) {
    logger.error('[Node:RetrieveMemory] Failed:', error.message);
    
    // Return empty arrays on error
    return {
      ...state,
      conversationHistory: [],
      sessionFacts: [],
      sessionEntities: [],
      memories: [],
      rawMemoriesCount: 0,
      error: error.message
    };
  }
};
