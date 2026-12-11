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
const workerManager = require('./src/utils/workerManager');

async function startWorker() {
  const startupStart = Date.now();
  const warnings = [];

  try {
    logger.debug(`[Worker] Starting background worker process (${config.env})`);

    const connectDB = require('./src/config/db');
    const [redisResult, dbResult] = await Promise.all([
      connectRedis(),
      connectDB(),
    ]);

    if (!redisResult.ready) {
      warnings.push(
        `Redis is not ready (${redisResult.error || 'connection pending'}). Workers are waiting for Redis.`
      );
    }

    initOrchestratorQueue();
    initAiExtractionQueue();
    await initStorageQueue();

    initOrchestratorWorker();
    initAiExtractionWorker();
    initStorageWorker();

    const durationMs = Date.now() - startupStart;
    const queueStatus = isQueueConnected() ? 'ready' : 'degraded';
    const workerCount = workerManager.getWorkerCount();
    const queueCount = workerManager.getQueueCount();

    if (config.isProduction) {
      logger.info('[Worker] Background Worker Process Ready', {
        environment: config.env,
        durationMs,
        logLevel: logger.level,
        services: {
          mongodb: dbResult?.status || 'ready',
          redis: {
            status: redisResult.ready ? 'ready' : 'degraded',
            version: redisResult.version || undefined,
          },
          queues: queueStatus,
          workers: queueStatus,
        },
        queueCount,
        workerCount,
        warnings,
      });
    } else {
      const redisLabel = redisResult.version
        ? `${redisResult.ready ? 'ready' : 'degraded'} (v${redisResult.version})`
        : redisResult.ready
          ? 'ready'
          : 'degraded';
      logger.info(
        [
          `[Worker] Background Worker Process Ready (${durationMs}ms)`,
          `  Environment : ${config.env}`,
          `  Log Level   : ${logger.level}${config.logging.debug ? ' (DEBUG)' : ''}`,
          `  Services    : MongoDB=${dbResult?.status || 'ready'} | Redis=${redisLabel} | Queues=${queueCount} (${queueStatus}) | Workers=${workerCount} (${queueStatus})`,
        ].join('\n')
      );
    }

    warnings.forEach((warning) => {
      logger.warn(`[Worker Warning] ${warning}`);
    });

    const shutdown = async (signal) => {
      logger.info(`[Shutdown] Received ${signal}, closing workers...`);

      try {
        await workerManager.shutdown();

        await mongoose.connection.close();
        const redis = getRedisClient();
        if (redis) await redis.quit();

        logger.info('[Shutdown] Worker cleanup complete');
        process.exit(0);
      } catch (err) {
        logger.error(`[Shutdown] Worker cleanup failed: ${err.message}`);
        process.exit(1);
      }
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  } catch (err) {
    logger.error(`[Worker] Startup failed: ${err.message}`, {
      stack: err.stack,
    });
    process.exit(1);
  }
}

startWorker();
