const { Server } = require('socket.io');
const { createAdapter } = require('@socket.io/redis-adapter');
const { Emitter } = require('@socket.io/redis-emitter');
const jwt = require('jsonwebtoken');
const cookie = require('cookie');
const config = require('./config/config');
const logger = require('./utils/logger');
const { createClient, waitForClientReady } = require('./config/redis');

let io;
let emitter;
let socketPubClient;
let socketSubClient;

const EVENTS = {
  CONNECTION: 'connection',
  DISCONNECT: 'disconnect',
  JOIN_TASK: 'join_task',
  LEAVE_TASK: 'leave_task',
  JOIN_PROJECT: 'join_project',
  LEAVE_PROJECT: 'leave_project',
  JOIN_WORKSPACE: 'join_workspace',
  LEAVE_WORKSPACE: 'leave_workspace',
  USER_UPDATED: 'USER_UPDATED',
  TEAM_UPDATED: 'TEAM_UPDATED',
  NEW_SIGNAL: 'new_signal',
  TASK_UPDATED: 'task_updated',
  AGENT_ACTIVITY: 'AGENT_ACTIVITY',
  AI_EXTRACTION_COMPLETE: 'AI_EXTRACTION_COMPLETE',
  MAGICBAR_COMPLETE: 'MAGICBAR_COMPLETE',
  NOTIFICATION_RECEIVED: 'NOTIFICATION_RECEIVED',
  ERROR: 'error',
};

const init = (server) => {
  try {
    socketPubClient = createClient('SocketPub', {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });
    socketSubClient = createClient('SocketSub', {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });

    const pubClient = socketPubClient;
    const subClient = socketSubClient;

    emitter = new Emitter(pubClient);

    io = new Server(server, {
      cors: {
        origin:
          config.env === 'development'
            ? 'http://localhost:5173'
            : config.clientUrl,
        methods: ['GET', 'POST'],
        credentials: true,
      },
      pingTimeout: 60000,
      pingInterval: 25000,
      transports: ['websocket', 'polling'],
    });

    io.adapter(createAdapter(pubClient, subClient));

    io.use(async (socket, next) => {
      try {
        const useClerk = process.env.USE_CLERK_AUTH === 'true';
        const cookies = socket.handshake.headers.cookie;
        const tokenFromCookie = cookies
          ? cookie.parse(cookies).accessToken
          : null;
        const authHeader =
          socket.handshake.auth?.token ||
          socket.handshake.headers.authorization;
        const finalToken =
          tokenFromCookie ||
          (authHeader?.startsWith('Bearer ')
            ? authHeader.split(' ')[1]
            : authHeader);

        if (!finalToken) {
          logger.warn(
            `[SOCKET-AUTH] Connection denied: Missing token for ${socket.id}`
          );
          return next(new Error('Authentication failed: Missing token'));
        }

        let decoded;
        let userId;

        if (useClerk) {
          const { createClerkClient } = require('@clerk/clerk-sdk-node');
          const clerkClient = createClerkClient({
            secretKey: process.env.CLERK_SECRET_KEY,
          });
          const verified = await clerkClient.verifyToken(finalToken);
          userId = verified.sub;

          const User = require('./models/User');
          let user = await User.findOne({ clerkUserId: userId }).select(
            '_id workspaceId role jobTitle'
          );

          if (!user) {
            const clerkUser = await clerkClient.users.getUser(userId);
            const email = clerkUser?.emailAddresses?.[0]?.emailAddress;
            if (email) {
              user = await User.findOne({ email }).select(
                '_id workspaceId role jobTitle'
              );
              if (user) {
                user.clerkUserId = userId;
                await user.save();
              }
            }
          }

          if (!user) {
            logger.warn(
              `[SOCKET-AUTH] User ${userId} verified by Clerk but not found in local DB.`
            );
            return next(
              new Error(
                'Authentication failed: Profile synchronization pending'
              )
            );
          }

          if (user.status === 'Deactivated') {
            return next(
              new Error('Authentication failed: Account has been deactivated')
            );
          }

          socket.user = {
            id: user._id,
            workspaceId: user.workspaceId,
            role: user.role,
            jobTitle: user.jobTitle,
          };
        } else {
          decoded = jwt.verify(finalToken, config.jwt.secret);
          if (!decoded.id)
            return next(
              new Error('Authentication failed: Invalid token payload')
            );

          const User = require('./models/User');
          const user = await User.findById(decoded.id).select(
            '_id workspaceId role jobTitle status'
          );

          if (!user)
            return next(
              new Error('Authentication failed: User no longer exists')
            );

          if (user.status === 'Deactivated') {
            return next(
              new Error('Authentication failed: Account has been deactivated')
            );
          }

          socket.user = {
            id: user._id,
            workspaceId: user.workspaceId,
            role: user.role,
            jobTitle: user.jobTitle,
          };
        }

        next();
      } catch (err) {
        logger.error(`[SOCKET-AUTH] Token validation failed: ${err.message}`);
        return next(new Error('Authentication failed: Invalid session'));
      }
    });

    const { registerHandlers } = require('./socket/socketHandlers');

    io.on(EVENTS.CONNECTION, (socket) => {
      logger.debug(`[Socket] Connected: ${socket.user?.id || socket.id}`);

      if (socket.user?.id) {
        socket.join(socket.user.id.toString());
      }

      // Register decoupled handlers for room join/leave logic
      registerHandlers(socket);

      socket.on(EVENTS.DISCONNECT, (reason) => {
        logger.debug(`[Socket] Disconnected: ${socket.id} (${reason})`);
      });

      socket.on(EVENTS.ERROR, (err) => {
        logger.error(`[Socket] Error for ${socket.id}: ${err.message}`);
      });
    });

    logger.debug('[Socket] Real-time server initialized');
    return io;
  } catch (err) {
    logger.error(`[Socket] Initialization failed: ${err.message}`);
    throw err;
  }
};

const getIO = () => {
  if (!io) {
    throw new Error(
      'Socket.io hub has not been initialized. Call init(server) first.'
    );
  }
  return io;
};

const getEmitter = () => {
  if (emitter) return emitter;

  logger.debug('[Socket] Initializing Redis emitter for worker process');
  const pubClient = createClient('WorkerEmitter', {
    maxRetriesPerRequest: null,
  });
  emitter = new Emitter(pubClient);
  return emitter;
};

const close = async () => {
  if (io) {
    logger.info('[Socket] Closing real-time server...');
    await new Promise((resolve) => {
      io.close(() => {
        logger.info('[Socket] Real-time server closed');
        resolve();
      });
    });
  }
};

const waitForSocketReady = async (timeoutMs = 3000) => {
  if (!io) {
    return { ready: false, error: 'Socket.IO not initialized' };
  }
  const [pubStatus, subStatus] = await Promise.all([
    waitForClientReady(socketPubClient, timeoutMs),
    waitForClientReady(socketSubClient, timeoutMs),
  ]);
  const ready = pubStatus.ready && subStatus.ready;
  return {
    ready,
    error: pubStatus.error || subStatus.error || null,
  };
};

module.exports = {
  init,
  getIO,
  getEmitter,
  waitForSocketReady,
  close,
  EVENTS,
};
