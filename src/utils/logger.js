const winston = require('winston');
const config = require('../config/config');
const { getRequestId } = require('./context');

const VALID_LOG_LEVELS = new Set([
  'error',
  'warn',
  'info',
  'http',
  'verbose',
  'debug',
  'silly',
]);

const SENSITIVE_KEY_PATTERN =
  /^(password|passwd|pwd|secret|token|access_?token|refresh_?token|id_?token|auth_?token|api_?key|apikey|authorization|cookie|set-cookie|x-csrf-token|csrf_?token|encryption_?key|private_?key|service_?role_?key|clerk_?secret_?key|jwt_?secret|groq_?api_?key|hf_?key|credentials|rawBody)$/i;

const redactString = (value) => {
  if (typeof value !== 'string' || !value) return value;

  return value
    // Mask credentials in connection URIs (mongodb, redis, http, etc.)
    .replace(
      /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:/@\s]+):([^/@\s]+)@/g,
      '$1***:***@'
    )
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/):([^/@\s]+)@/g, '$1:***@')
    // Mask Bearer / Basic auth headers
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    // Mask JWTs
    .replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
      '[REDACTED_JWT]'
    )
    // Mask sensitive query parameters
    .replace(
      /([?&](?:token|access_token|refresh_token|api_key|apikey|secret|password|passwd|auth|key|code|signature)=)[^&\s]+/gi,
      '$1[REDACTED]'
    );
};

const redactValue = (val, seen = new WeakSet()) => {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return redactString(val);
  if (typeof val !== 'object') return val;

  if (val instanceof Date || val instanceof RegExp) return val;
  if (seen.has(val)) return '[Circular]';
  seen.add(val);

  if (Array.isArray(val)) {
    return val.map((item) => redactValue(item, seen));
  }

  if (val instanceof Error) {
    return {
      name: val.name,
      message: redactString(val.message),
      code: val.code,
      stack: redactString(val.stack),
    };
  }

  const sanitized = {};
  for (const [key, v] of Object.entries(val)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = '[REDACTED]';
    } else {
      sanitized[key] = redactValue(v, seen);
    }
  }
  return sanitized;
};

const resolveLevel = () => {
  const configured = config.logging?.level;
  if (configured && VALID_LOG_LEVELS.has(configured)) {
    return configured;
  }
  return config.isProduction ? 'info' : 'debug';
};

const contextEnricher = winston.format((info) => {
  const requestId = getRequestId();
  if (requestId && !info.requestId) {
    info.requestId = requestId;
  }
  return info;
});

const sanitizeFormat = winston.format((info) => {
  if (typeof info.message === 'string') {
    info.message = redactString(info.message);
  }
  if (typeof info.stack === 'string') {
    info.stack = redactString(info.stack);
  }

  const seen = new WeakSet();
  for (const key of Object.keys(info)) {
    if (
      key === 'level' ||
      key === 'message' ||
      key === 'timestamp' ||
      key === 'stack' ||
      key === 'service'
    ) {
      continue;
    }
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      info[key] = '[REDACTED]';
    } else {
      info[key] = redactValue(info[key], seen);
    }
  }

  return info;
});

const baseFormats = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.splat(),
  contextEnricher(),
  sanitizeFormat()
);

const devConsoleFormat = winston.format.combine(
  winston.format.colorize(),
  winston.format.printf((info) => {
    const reqPart = info.requestId ? ` [${info.requestId}]` : '';
    const stackPart = info.stack ? `\n${info.stack}` : '';
    return `[${info.timestamp}] ${info.level}${reqPart}: ${info.message}${stackPart}`;
  })
);

const prodConsoleFormat = winston.format.json();

const configuredLevel = config.logging?.level;
const effectiveLevel = resolveLevel();

const logger = winston.createLogger({
  level: effectiveLevel,
  format: baseFormats,
  defaultMeta: { service: 'nexasetu-backend' },
  transports: [
    new winston.transports.Console({
      format: config.isProduction ? prodConsoleFormat : devConsoleFormat,
    }),
  ],
  exitOnError: false,
});

if (configuredLevel && !VALID_LOG_LEVELS.has(configuredLevel)) {
  logger.warn(
    `[Logger] Invalid LOG_LEVEL "${configuredLevel}", falling back to "${effectiveLevel}"`
  );
}

if (config.isProduction) {
  const fs = require('fs');
  const path = require('path');
  const logDir = path.join(process.cwd(), 'logs');

  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }

  logger.add(
    new winston.transports.File({
      filename: 'logs/error.log',
      level: 'error',
      format: winston.format.json(),
    })
  );
  logger.add(
    new winston.transports.File({
      filename: 'logs/combined.log',
      format: winston.format.json(),
    })
  );
}

logger.redactString = redactString;
logger.redactValue = redactValue;

module.exports = logger;
