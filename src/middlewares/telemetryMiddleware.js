const crypto = require('crypto');
const logger = require('../utils/logger');
const { runWithContext } = require('../utils/context');

/**
 * Unified API request, context, and performance telemetry middleware.
 * Assigns a correlation requestId, runs the request inside AsyncLocalStorage
 * context, and emits a single structured log entry when the response finishes
 * or closes.
 */
const requestLogger = (req, res, next) => {
  const requestId = req.headers['x-request-id'] || crypto.randomUUID();
  req.id = requestId;

  if (!res.headersSent) {
    res.setHeader('X-Request-Id', requestId);
  }

  const start = process.hrtime();
  const startMemory = process.memoryUsage().heapUsed;

  runWithContext({ requestId }, () => {
    let logged = false;

    const logRequest = () => {
      if (logged) return;
      logged = true;

      const diff = process.hrtime(start);
      const durationMs = Number((diff[0] * 1000 + diff[1] / 1e6).toFixed(2));
      const memoryDeltaMb = Number(
        (
          (process.memoryUsage().heapUsed - startMemory) /
          1024 /
          1024
        ).toFixed(2)
      );
      const statusCode = res.statusCode;
      const finished = res.writableFinished || res.finished;
      const aborted = !finished;
      const slow = durationMs > 500;
      const role = req.user?.role || 'ANON';
      const url = logger.redactString(req.originalUrl || req.url);
      const memSign = memoryDeltaMb >= 0 ? '+' : '';

      const message = `[API] ${req.method} ${url} ${statusCode} ${durationMs}ms | role=${role} mem=${memSign}${memoryDeltaMb}MB${slow ? ' [SLOW]' : ''}${aborted ? ' (aborted)' : ''}`;

      const meta = {
        requestId,
        method: req.method,
        url,
        statusCode,
        durationMs,
        role,
        memoryDeltaMb,
        ...(slow ? { slow: true } : {}),
        ...(aborted ? { aborted: true } : {}),
      };

      if (statusCode >= 500) {
        logger.error(message, meta);
      } else if (slow || aborted || statusCode >= 400) {
        logger.warn(message, meta);
      } else {
        logger.info(message, meta);
      }
    };

    res.on('finish', logRequest);
    res.on('close', logRequest);

    next();
  });
};

module.exports = requestLogger;
