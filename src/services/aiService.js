const aiClient = require('../utils/aiClient');
const CircuitBreaker = require('opossum');
const aiHelpers = require('../utils/aiHelpers');
const prompts = require('../config/prompts.json');
const { isRedisConnected } = require('../config/redis');
const logger = require('../utils/logger');

const CACHE_EXPIRATION = 86400;

const { cacheManager } = require('../middlewares/cacheMiddleware');

const getCachedIntent = async (hash, workspaceId = 'global') => {
  if (!isRedisConnected()) return null;
  const cacheKey = cacheManager.generateKey(
    workspaceId,
    'ai',
    `extract:${hash}`
  );
  const legacyKey = `ai:extract:${hash}`;

  return await cacheManager.getWithFallback(cacheKey, legacyKey);
};

const breakerOptions = {
  timeout: 30000,
  errorThresholdPercentage: 50,
  resetTimeout: 30000,
};

const aiBreaker = new CircuitBreaker(
  (messages, options) => aiClient.generateCompletion(messages, options),
  breakerOptions
);

aiBreaker.fallback(() => {
  throw new Error(
    'AI Service is currently throttled or unavailable. Please try again later.'
  );
});

aiBreaker.on('open', () =>
  logger.warn('[AI-Breaker] Circuit opened - pivoting to fallback mode')
);
aiBreaker.on('close', () =>
  logger.info('[AI-Breaker] Circuit closed - AI services restored')
);

const buildDistinctDescription = (title, rawText, type) => {
  const normalizedTitle = title.trim().toLowerCase().replace(/[.!?]+$/, '');
  const normalizedRaw = rawText.trim().toLowerCase().replace(/[.!?]+$/, '');

  // If raw text already contains substantially more context than the title, preserve it cleanly
  if (rawText.length > title.length + 15 && normalizedRaw !== normalizedTitle) {
    return rawText.trim().substring(0, 500);
  }

  if (type === 'bug') {
    return `Investigate and resolve the issue: ${title}. Identify the root cause, implement a safe fix, and verify with regression tests.`;
  }
  if (type === 'story') {
    return `Implement the requested functionality for ${title}. Define the required API/UI behavior, handle edge cases, and validate that acceptance criteria are met.`;
  }
  return `Complete the task: ${title}. Review requirements, implement the necessary changes, and verify the expected outcome.`;
};

const toConciseTitle = (text) => {
  const cleaned = text
    .split('\n')[0]
    .replace(/^[#*\-•\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Prefer the first sentence or clause when input is multi-sentence
  const firstClause = cleaned.split(/(?<=[.!?])\s+|\s+-\s+|\s*;\s*/)[0].trim();
  const base = (firstClause.length > 3 ? firstClause : cleaned).replace(
    /[.!?]+$/,
    ''
  );

  let title = base;
  if (title.length > 72) {
    const sliced = title.substring(0, 72);
    const lastSpace = sliced.lastIndexOf(' ');
    title = (lastSpace > 20 ? sliced.substring(0, lastSpace) : sliced).trim();
  }

  if (!title) return 'Untitled Task';
  return title.charAt(0).toUpperCase() + title.slice(1);
};

const parseAndFormatAIResponse = (text, fallbackSource = '') => {
  const parsed = aiHelpers.extractAndParseJSON(text);
  if (!parsed) return null;

  const validStatuses = ['todo', 'in_progress', 'in_review', 'done'];
  const validPriorities = ['low', 'medium', 'high', 'urgent'];
  const validTypes = ['epic', 'story', 'task', 'bug', 'spike', 'tech_debt'];

  const status = validStatuses.includes(parsed.status) ? parsed.status : 'todo';
  const priority = validPriorities.includes(parsed.priority)
    ? parsed.priority
    : 'medium';
  const type = validTypes.includes(parsed.type) ? parsed.type : 'task';

  const title = String(parsed.title || 'Untitled Task')
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, 100);
  let description = String(parsed.description || '')
    .trim()
    .substring(0, 500);

  if (
    !description ||
    description.toLowerCase().replace(/[.!?]+$/, '') ===
      title.toLowerCase().replace(/[.!?]+$/, '')
  ) {
    description = buildDistinctDescription(
      title,
      fallbackSource || description,
      type
    ).substring(0, 500);
  }

  return {
    title: title || 'Untitled Task',
    description,
    status,
    priority,
    type,
    estimatedDuration: Number.isFinite(Number(parsed.estimatedDuration))
      ? Number(parsed.estimatedDuration)
      : 30,
  };
};

const generateHeuristicTask = (text) => {
  if (!text || typeof text !== 'string') {
    return {
      title: 'Untitled Task',
      description: '',
      status: 'todo',
      priority: 'medium',
      type: 'task',
      estimatedDuration: 30,
    };
  }

  const clean = text.trim();
  const title = toConciseTitle(clean).substring(0, 100);

  const lower = clean.toLowerCase();
  const isBug =
    /\b(bug|fix|error|issue|crash|fail|broken|hotfix|leak|regression)\b/i.test(
      lower
    );
  const isUrgent =
    /\b(urgent|critical|blocker|asap|p0|high priority|severity 1)\b/i.test(
      lower
    );
  const isFeature =
    /\b(feature|add|create|implement|build|support|new)\b/i.test(lower);

  const type = isBug ? 'bug' : isFeature ? 'story' : 'task';
  const description = buildDistinctDescription(title, clean, type).substring(
    0,
    500
  );

  return {
    title: title || 'Untitled Task',
    description,
    status: 'todo',
    priority: isUrgent ? 'high' : isBug ? 'high' : 'medium',
    type,
    estimatedDuration: isBug ? 45 : 30,
  };
};

const trackUsage = async (workspaceId, usage) => {
  if (!isRedisConnected() || !usage) return;

  const date = new Date().toISOString().split('T')[0];
  const key = `ai_usage:${workspaceId}:${date}`;

  try {
    const { getRedisClient } = require('../config/redis');
    const redis = getRedisClient();
    const tokens = await redis.hincrby(
      key,
      'total_tokens',
      usage.total_tokens || 0
    );
    await redis.hincrby(key, 'call_count', 1);
    await redis.expire(key, 172800);

    if (tokens > 50000 && tokens - (usage.total_tokens || 0) <= 50000) {
      logger.warn(
        `[AI-Cost] Soft limit exceeded for workspace ${workspaceId}: ${tokens} tokens today.`
      );
    }
  } catch (err) {
    logger.warn('[AI-Cost] Failed to track usage: %s', err.message);
  }
};

exports.extractTaskFromText = async (text, signal = null) => {
  const cleanInput = aiHelpers.sanitizeInput(text);
  const chunkedInput = aiHelpers.truncateToWindow(cleanInput, 400);

  const intentHash = aiHelpers.generateHash(
    `${chunkedInput}|len:${text.length}`
  );

  const cachedResult = await getCachedIntent(intentHash);
  if (cachedResult) return cachedResult;

  const messages = [
    {
      role: 'system',
      content: `${prompts.system.TASK_EXTRACTOR}\n\n### SCHEMA\nReturn ONLY JSON:\n${prompts.templates.TASK_EXTRACTION_SCHEMA}\n\n### EXAMPLES\n${prompts.templates.FEW_SHOT_TASKS}`,
    },
    {
      role: 'user',
      content: `Context: [${chunkedInput}]\n\nAction: Synthesize task JSON.`,
    },
  ];

  try {
    const response = await aiBreaker.fire(messages, {
      signal,
      max_tokens: 900,
    });
    const result = parseAndFormatAIResponse(response.content, cleanInput);

    if (!result) {
      throw new Error('Failed to parse extracted task data');
    }

    if (isRedisConnected()) {
      const cacheKey = cacheManager.generateKey(
        'global',
        'ai',
        `extract:${intentHash}`
      );
      cacheManager.set(cacheKey, result, CACHE_EXPIRATION).catch(() => {});
      trackUsage('global', response.usage);
    }

    return result;
  } catch (err) {
    logger.warn(
      `[AI-Service] AI extraction failed (${err.message}). Falling back to heuristic parsing.`
    );
    return generateHeuristicTask(cleanInput);
  }
};

exports.processPrompt = async (systemPrompt, userPrompt, config = {}) => {
  const {
    highReasoning = false,
    temperature = 0.5,
    max_tokens = 800,
    timeout = 15000,
    workspaceId = 'global',
  } = config;

  const primaryModel = highReasoning
    ? 'llama-3.3-70b-versatile'
    : 'llama-3.1-8b-instant';
  const models = [
    primaryModel,
    ...aiClient.getFallbackModels().filter((m) => m !== primaryModel),
  ];

  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];

  const response = await aiClient.generateCompletion(messages, {
    models,
    temperature,
    max_tokens,
    timeout,
  });

  trackUsage(workspaceId, response.usage);
  return response.content;
};
