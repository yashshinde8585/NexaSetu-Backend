const mongoose = require('mongoose');
const Comment = require('../models/Comment');
const Task = require('../models/Task');
const Project = require('../models/Project');
const Notification = require('../models/Notification');
const { getIO, EVENTS } = require('../socket');
const { getRedisClient } = require('../config/redis');
const { getProjectAccessQuery } = require('../utils/queryHelpers');
const logger = require('../utils/logger');
const AppError = require('../utils/appError');
const { sanitizeHTML } = require('../utils/sanitizer');
const { cacheManager } = require('../middlewares/cacheMiddleware');

const MAX_COMMENT_LENGTH = 5000;

const truncate = (text, max = 100) =>
  text.length > max ? text.substring(0, max) + '...' : text;

const verifyTaskAccess = async (taskId, user = null) => {
  if (!mongoose.Types.ObjectId.isValid(taskId)) {
    throw new AppError('Invalid task ID format.', 400);
  }

  const task = await Task.findById(taskId).populate('project');
  if (!task) {
    throw new AppError('Task not found', 404);
  }

  if (user) {
    const projectQuery = getProjectAccessQuery(user);
    projectQuery._id = task.project?._id || task.project;
    const hasAccess = await Project.findOne(projectQuery).select('_id').lean();
    if (!hasAccess) {
      throw new AppError('Access denied', 403);
    }
  }

  return task;
};

const invalidateCommentCaches = async (workspaceId, taskId) => {
  await cacheManager.invalidate(workspaceId, `comment:${taskId}`).catch(() => {});
  const redis = getRedisClient();
  if (redis) {
    await redis.del(`task_comments:${taskId}`).catch(() => {});
  }
};

const getTaskComments = async (taskId, user = null) => {
  const task = await verifyTaskAccess(taskId, user);
  const workspaceId = task?.workspaceId || 'global';

  const cacheKey = cacheManager.generateKey(workspaceId, 'comment', taskId);
  const legacyKey = `task_comments:${taskId}`;

  const cached = await cacheManager.getWithFallback(cacheKey, legacyKey);
  if (cached) {
    logger.debug(
      `[MEMORY GRID] Discussion signals retrieved for task: ${taskId}`
    );
    return { comments: cached, source: 'memory_grid' };
  }

  const comments = await Comment.find({ task: taskId })
    .sort('createdAt')
    .populate([
      { path: 'user', select: 'name email profilePicture role' },
      { path: 'recipient', select: 'name email profilePicture role' },
    ]);

  await cacheManager.set(cacheKey, comments);

  return { comments, source: 'primary_database' };
};

const addComment = async (user, taskId, content, recipientId = null) => {
  if (typeof content !== 'string' || !content.trim()) {
    throw new AppError('Comment message cannot be empty.', 400);
  }
  if (content.trim().length > MAX_COMMENT_LENGTH) {
    throw new AppError(
      `Comment cannot exceed ${MAX_COMMENT_LENGTH} characters.`,
      400
    );
  }

  const task = await verifyTaskAccess(taskId, user);
  const workspaceId = task.workspaceId || user.workspaceId;
  const sanitizedContent = sanitizeHTML(content.trim());

  if (!sanitizedContent || !sanitizedContent.trim()) {
    throw new AppError('Comment message cannot be empty.', 400);
  }

  const members = await Task.db
    .model('User')
    .find({ workspaceId: user.workspaceId, status: { $ne: 'Deactivated' } })
    .select('_id name');

  let validRecipientId = null;
  if (recipientId) {
    if (!mongoose.Types.ObjectId.isValid(recipientId)) {
      throw new AppError('Invalid recipient ID format.', 400);
    }
    const matchingMember = members.find(
      (m) => m?._id?.toString() === String(recipientId)
    );
    if (!matchingMember) {
      throw new AppError(
        'Selected chat recipient is not an active member of this workspace.',
        404
      );
    }
    if (matchingMember._id.toString() !== user._id.toString()) {
      validRecipientId = matchingMember._id;
    }
  }

  const comment = await Comment.create({
    task: taskId,
    user: user._id,
    recipient: validRecipientId,
    content: sanitizedContent,
    type: 'user_comment',
  });

  await invalidateCommentCaches(workspaceId, taskId);

  const snippet = truncate(sanitizedContent);
  const notifiedUsers = new Set([user._id.toString()]);

  if (validRecipientId && !notifiedUsers.has(validRecipientId.toString())) {
    const notification = await Notification.create({
      recipient: validRecipientId,
      sender: user._id,
      type: 'COMMENT_ADDED',
      title: user.name || 'Team Member',
      message: snippet,
      link: `/task/${task._id}`,
      workspaceId: user.workspaceId,
    });

    try {
      getIO()
        .to(validRecipientId.toString())
        .emit(EVENTS.NOTIFICATION_RECEIVED, notification);
    } catch (_err) {}

    notifiedUsers.add(validRecipientId.toString());
  }

  for (const member of members) {
    if (!member?.name || notifiedUsers.has(member._id.toString())) continue;

    const escapedName = member.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mentionRegex = new RegExp(
      `(?:^|\\s)@${escapedName}(?=$|\\s|[.,!?;:])`,
      'i'
    );

    if (mentionRegex.test(sanitizedContent)) {
      const notification = await Notification.create({
        recipient: member._id,
        sender: user._id,
        type: 'COMMENT_ADDED',
        title: user.name || 'Team Member',
        message: snippet,
        link: `/task/${task._id}`,
        workspaceId: user.workspaceId,
      });

      try {
        getIO()
          .to(member._id.toString())
          .emit(EVENTS.NOTIFICATION_RECEIVED, notification);
      } catch (_err) {}

      notifiedUsers.add(member._id.toString());
    }
  }

  if (task.assignedUser && !notifiedUsers.has(task.assignedUser.toString())) {
    const notification = await Notification.create({
      recipient: task.assignedUser,
      sender: user._id,
      type: 'COMMENT_ADDED',
      title: user.name || 'Team Member',
      message: snippet,
      link: `/task/${task._id}`,
      workspaceId: user.workspaceId,
    });

    try {
      getIO()
        .to(task.assignedUser.toString())
        .emit(EVENTS.NOTIFICATION_RECEIVED, notification);
    } catch (_err) {}
  }

  const populatedComment = await Comment.findById(comment._id).populate([
    { path: 'user', select: 'name email profilePicture role' },
    { path: 'recipient', select: 'name email profilePicture role' },
  ]);

  try {
    const io = getIO();
    io.to(taskId.toString()).emit(EVENTS.NEW_SIGNAL, populatedComment);
  } catch (err) {
    logger.warn(
      `[REAL-TIME HUB] Failed to broadcast comment for task ${taskId}: ${err.message}`
    );
  }

  return populatedComment;
};

const logActivity = async (taskId, userId, content) => {
  try {
    await Comment.create({
      task: taskId,
      user: userId,
      content,
      type: 'system_log',
    });

    const task = await Task.findById(taskId);
    const workspaceId = task?.workspaceId || 'global';
    await invalidateCommentCaches(workspaceId, taskId);
  } catch (err) {
    logger.error(
      `[ACTIVITY-LOG] Failed to log system activity: ${err.message}`
    );
  }
};

module.exports = {
  getTaskComments,
  addComment,
  logActivity,
};
