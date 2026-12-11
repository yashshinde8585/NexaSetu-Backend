const http = require('http');
const mongoose = require('mongoose');
const config = require('./src/config/config');
const logger = require('./src/utils/logger');
const {
  connectRedis,
  getRedisClient,
  isQueueConnected,
} = require('./src/config/redis');
const {
  initOrchestratorQueue,
  initOrchestratorWorker,
} = require('./src/jobs/orchestratorQueue');
const {
  initAiExtractionQueue,
  initAiExtractionWorker,
} = require('./src/jobs/aiExtractionQueue');
const {
  initStorageQueue,
  initStorageWorker,
} = require('./src/jobs/storageQueue');
const {
  initMagicBarQueue,
  initMagicBarWorker,
} = require('./src/jobs/magicBarQueue');
const { initCronQueue, initCronWorker } = require('./src/jobs/cronQueue');
const workerManager = require('./src/utils/workerManager');
const { notify } = require('./src/utils/notify');

const logStartupSummary = ({
  durationMs,
  serverUrl,
  services,
  workerCount,
  queueCount,
  warnings,
}) => {
  if (config.isProduction) {
    logger.info('[Startup] NexaSetu Backend Ready', {
      environment: config.env,
      serverUrl,
      durationMs,
      logLevel: logger.level,
      services,
      queueCount,
      workerCount,
      warnings,
    });
  } else {
    const redisLabel = services.redis.version
      ? `${services.redis.status} (v${services.redis.version})`
      : services.redis.status;
    const workerLabel =
      workerCount > 0 ? `${workerCount} ${services.workers}` : '0 (disabled)';

    const lines = [
      `[Startup] NexaSetu Backend Ready (${durationMs}ms)`,
      `  Environment : ${config.env}`,
      `  Server URL  : ${serverUrl}`,
      `  Log Level   : ${logger.level}${config.logging.debug ? ' (DEBUG)' : ''}`,
      `  Services    : MongoDB=${services.mongodb} | Redis=${redisLabel} | Socket.IO=${services.socket} | Queues=${queueCount} (${services.queues}) | Workers=${workerLabel}`,
    ];
    logger.info(lines.join('\n'));
  }

  warnings.forEach((warning) => {
    logger.warn(`[Startup Warning] ${warning}`);
  });
};

async function bootstrap() {
  const startupStart = Date.now();
  const warnings = [];

  try {
    logger.debug(`[Startup] Bootstrapping backend (${config.env})`);

    const connectDB = require('./src/config/db');
    const [redisResult, dbResult] = await Promise.all([
      connectRedis(),
      connectDB(),
    ]);

    if (!redisResult.ready) {
      warnings.push(
        `Redis is not ready (${redisResult.error || 'connection pending'}). Cache, rate limiting, and queues are running in degraded mode.`
      );
    }

    initOrchestratorQueue();
    initAiExtractionQueue();
    initMagicBarQueue();
    await initCronQueue();
    await initStorageQueue();

    const workersEnabled = process.env.RUN_WORKERS === 'true';
    let workersStatus = 'disabled';

    if (workersEnabled) {
      initOrchestratorWorker();
      initAiExtractionWorker();
      initStorageWorker();
      initMagicBarWorker();
      initCronWorker();
      workersStatus = isQueueConnected() ? 'ready' : 'degraded';
    } else {
      warnings.push(
        'Background workers are disabled in this process (RUN_WORKERS !== "true").'
      );
    }

    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      warnings.push(
        'Supabase credentials missing; storage cleanup jobs will fail if triggered.'
      );
    }

    const app = require('./src/app');
    const socketIO = require('./src/socket');
    const cronService = require('./src/services/cronService');

    const server = http.createServer(app);

    server.timeout = 30000;
    server.headersTimeout = 31000;
    server.keepAliveTimeout = 5000;
    logger.debug('[Startup] HTTP server timeouts configured');

    socketIO.init(server);
    const socketStatus = await socketIO.waitForSocketReady();
    if (!socketStatus.ready) {
      warnings.push(
        `Socket.IO Redis adapter is degraded (${socketStatus.error || 'not ready'}).`
      );
    }

    cronService.start();

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const durationMs = Date.now() - startupStart;
    const serverUrl =
      process.env.SERVER_URL ||
      process.env.RENDER_EXTERNAL_URL ||
      `http://localhost:${config.port}`;

    logStartupSummary({
      durationMs,
      serverUrl,
      services: {
        mongodb: dbResult?.status || 'ready',
        redis: {
          status: redisResult.ready ? 'ready' : 'degraded',
          version: redisResult.version || undefined,
        },
        socket: socketStatus.ready ? 'ready' : 'degraded',
        queues: isQueueConnected() ? 'ready' : 'degraded',
        workers: workersStatus,
      },
      queueCount: workerManager.getQueueCount(),
      workerCount: workerManager.getWorkerCount(),
      warnings,
    });

    const shutdown = async (signal) => {
      logger.info(`[Shutdown] Received ${signal}, closing connections...`);

      server.close(async () => {
        try {
          await socketIO.close();
          await workerManager.shutdown();

          await mongoose.connection.close();
          const redis = getRedisClient();
          if (redis) await redis.quit();

          logger.info('[Shutdown] All connections closed');
          process.exit(0);
        } catch (err) {
          logger.error(`[Shutdown] Cleanup failed: ${err.message}`);
          process.exit(1);
        }
      });

      setTimeout(() => {
        logger.error('[Shutdown] Force exit after timeout');
        process.exit(1);
      }, 10000);
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  } catch (err) {
    logger.error(`[Startup] Bootstrap failed: ${err.message}`, {
      stack: err.stack,
    });
    process.exit(1);
  }
}

process.on('unhandledRejection', (reason, _promise) => {
  logger.error(
    '[UNHANDLED-REJECTION] Promise rejection unhandled: %s',
    reason?.stack || reason
  );
  notify('CRITICAL', 'Unhandled Rejection detected', {
    reason: reason?.message || reason,
    stack: reason?.stack,
  }).catch((err) => {
    logger.error('Failed to send unhandled rejection alert: %s', err.message);
  });
});

process.on('uncaughtException', async (err) => {
  logger.error(`[UNCAUGHT-EXCEPTION] ${err.message}`, { stack: err.stack });
  await notify('CRITICAL', `Uncaught Exception: ${err.message}`, {
    stack: err.stack,
  }).catch(() => {});
  process.exit(1);
});

bootstrap();
