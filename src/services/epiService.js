const mongoose = require('mongoose');
const Task = require('../models/Task');
const Sprint = require('../models/Sprint');
const aiService = require('./aiService');
const AppError = require('../utils/appError');
const prompts = require('../config/prompts.json');
const {
  cacheManager,
  invalidateCache,
} = require('../middlewares/cacheMiddleware');
const logger = require('../utils/logger');

const ensureValidId = (id, label = 'Resource') => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError(`Invalid ${label} ID`, 400);
  }
};

const buildTaskFallbackExplanation = (task, isDelayed, blockersCount) => {
  const statusLabel = (task.status || 'todo').replace(/_/g, ' ');
  const priorityLabel = task.priority || 'medium';
  const blockerText =
    blockersCount > 0
      ? `${blockersCount} unresolved ${blockersCount === 1 ? 'dependency is' : 'dependencies are'} blocking progress`
      : 'no unresolved dependencies are currently blocking progress';
  const delayText = isDelayed
    ? 'This task is past its due date and should be prioritized immediately.'
    : task.dueDate
      ? `Target due date is ${task.dueDate.toDateString()}.`
      : 'No due date is currently scheduled.';

  return `Task "${task.title}" is currently in ${statusLabel} with ${priorityLabel} priority, and ${blockerText}. ${delayText}`;
};

const buildTaskFallbackHelp = (task) => {
  const goalText = task.sprint?.goal
    ? `aligned with sprint goal "${task.sprint.goal}"`
    : 'to meet the acceptance criteria';
  return [
    `1. **Review Scope & Requirements**: Confirm the expected behavior and edge cases for "${task.title}" ${goalText}.`,
    '2. **Prepare Implementation**: Identify the affected modules, API endpoints, and state/data models before editing.',
    '3. **Implement & Validate**: Make focused changes, add proper error handling, and verify inputs/outputs locally.',
    '4. **Test & Verify**: Run the relevant unit and integration tests and confirm no regressions before marking done.',
  ].join('\n');
};

const formatTemplate = (template, data) => {
  let result = template;
  Object.keys(data).forEach((key) => {
    result = result.replace(`{{${key}}}`, data[key]);
  });
  return result;
};

exports.getSprintEPI = async (sprintId) => {
  ensureValidId(sprintId, 'sprint');
  const sprint = await Sprint.findById(sprintId);
  if (!sprint) throw new AppError('Sprint not found', 404);

  const workspaceId = sprint.workspaceId || 'global';
  const cacheKey = cacheManager.generateKey(workspaceId, 'epi', sprintId);
  const legacyKey = `epi:sprint:${sprintId}`;

  // 1. Try to get from cache (with migration fallback)
  const cachedData = await cacheManager.getWithFallback(cacheKey, legacyKey);
  if (cachedData) return { ...cachedData, cached: true };

  // 2. Concurrency Protection: Acquire lock before expensive AI computation
  const lockAcquired = await cacheManager.acquireLock(`epi:${sprintId}`, 30);
  if (!lockAcquired) {
    // If locked, wait briefly and try cache one last time, or return "computing" status
    await new Promise((r) => setTimeout(r, 2000));
    const recheck = await cacheManager.get(cacheKey);
    if (recheck) return { ...recheck, cached: true };
    throw new Error(
      'EPI Engine is currently processing this sprint. Please retry in a moment.'
    );
  }

  try {
    const tasks = await Task.find({ sprint: sprintId });

    const totalTasks = tasks.length;
    const doneTasks = tasks.filter((t) => t.status === 'done').length;
    const completionPercentage =
      totalTasks > 0 ? (doneTasks / totalTasks) * 100 : 0;
    const timeElapsedPercentage = Math.min(
      100,
      ((new Date() - sprint.startDate) / (sprint.endDate - sprint.startDate)) *
        100
    );

    const blockers = tasks.filter(
      (t) => t.dependencies?.length > 0 && t.status !== 'done'
    );
    const criticalPathSummary = [];
    for (const task of blockers) {
      const bTasks = await Task.find({
        _id: { $in: task.dependencies },
        status: { $ne: 'done' },
      });
      if (bTasks.length > 0)
        criticalPathSummary.push(
          `- "${task.title}" blocked by: ${bTasks.map((bt) => bt.title).join(', ')}`
        );
    }

    const userPrompt = formatTemplate(prompts.templates.EPI_SUMMARY, {
      name: sprint.name,
      goal: sprint.goal,
      donePercentage: completionPercentage.toFixed(1),
      timePercentage: timeElapsedPercentage.toFixed(1),
      status: sprint.status,
      healthScore: sprint.healthScore,
      blockers:
        criticalPathSummary.length > 0
          ? criticalPathSummary.join('\n')
          : 'None.',
    });

    const [narrative, predictions, suggestedActions] = await Promise.all([
      aiService
        .processPrompt(prompts.system.EPI_ENGINE, userPrompt, {
          highReasoning: false,
          temperature: 0.4,
        })
        .catch((err) => {
          logger.warn(
            `[EPI-Service] Sprint narrative AI fallback for ${sprintId}: ${err.message}`
          );
          return `${sprint.name} is ${completionPercentage.toFixed(0)}% complete with ${timeElapsedPercentage.toFixed(0)}% of sprint time elapsed (health score: ${sprint.healthScore ?? 'N/A'}). ${criticalPathSummary.length > 0 ? `Focus on clearing ${criticalPathSummary.length} active blocker(s) next.` : 'Keep progressing remaining sprint tasks toward the goal.'}`;
        }),
      getPredictiveAnalysis(sprintId, tasks, sprint),
      getSuggestedActions(sprintId, criticalPathSummary, tasks),
    ]);

    const finalResponse = {
      sprintName: sprint.name,
      metrics: {
        completionPercentage,
        timeElapsedPercentage,
        healthScore: sprint.healthScore,
      },
      criticalBlockers: criticalPathSummary,
      narrative,
      suggestedActions,
      predictions,
    };

    await cacheManager.set(cacheKey, finalResponse, 600);
    return finalResponse;
  } finally {
    await cacheManager.releaseLock(`epi:${sprintId}`);
  }
};

const getPredictiveAnalysis = async (sprintId, tasks, sprint) => {
  const doneTasks = tasks.filter((t) => t.status === 'done');
  const totalDoneEffort = doneTasks.reduce(
    (sum, t) => sum + (t.estimatedDuration || 60),
    0
  );
  const sprintDaysElapsed = Math.max(
    1,
    (new Date() - sprint.startDate) / (24 * 60 * 60 * 1000)
  );
  const velocityPerDay = totalDoneEffort / sprintDaysElapsed;
  const remainingTasks = tasks.filter((t) => t.status !== 'done');
  const totalRemainingEffort = remainingTasks.reduce(
    (sum, t) => sum + (t.estimatedDuration || 60),
    0
  );
  const remainingDays = Math.max(
    0.1,
    (sprint.endDate - new Date()) / (24 * 60 * 60 * 1000)
  );
  const requiredVelocity = totalRemainingEffort / remainingDays;
  const riskScore = velocityPerDay > 0 ? requiredVelocity / velocityPerDay : 1;

  const userPrompt = formatTemplate(prompts.templates.FORESIGHT_ANALYSIS, {
    velocity: velocityPerDay.toFixed(1),
    neededVelocity: requiredVelocity.toFixed(1),
    riskScore: riskScore.toFixed(1),
    pendingCount: remainingTasks.length,
    dependencyCount: remainingTasks.filter((t) => t.dependencies?.length > 0)
      .length,
    daysRemaining: Math.ceil(remainingDays),
  });

  const foresight = await aiService
    .processPrompt(prompts.system.FORESIGHT_ENGINE, userPrompt, {
      highReasoning: false,
      temperature: 0.1,
    })
    .catch((err) => {
      logger.warn(
        `[EPI-Service] Foresight AI fallback for ${sprintId}: ${err.message}`
      );
      return [
        `### Top 2 Risks for the Next ${Math.ceil(remainingDays)} days:`,
        `- ${remainingTasks.length} task(s) remain with ${requiredVelocity.toFixed(1)} effort units/day required vs. ${velocityPerDay.toFixed(1)} units/day current pace.`,
        `- ${remainingTasks.filter((t) => t.dependencies?.length > 0).length} pending task(s) have active dependencies that could delay delivery.`,
      ].join('\n');
    });

  return {
    riskLevel:
      riskScore > 1.5 ? 'CRITICAL' : riskScore > 1.1 ? 'MEDIUM' : 'LOW',
    foresight,
    predictedCompletionDate:
      riskScore > 1 && velocityPerDay > 0
        ? new Date(
            new Date().getTime() +
              (totalRemainingEffort / velocityPerDay) * 24 * 60 * 60 * 1000
          )
        : sprint.endDate,
  };
};

const getSuggestedActions = async (sprintId, pathSummary, tasks) => {
  const actions = [];
  if (pathSummary.length > 0) {
    actions.push({
      type: 'priority_bump',
      title: 'Clear Delivery Obstacles',
      description: 'Upgrade blocking items to Urgent priority.',
      impact: 'high',
      metadata: { sprintId },
    });
  }
  const userLoads = {};
  tasks
    .filter((t) => t.assignedUser && t.status !== 'done')
    .forEach((t) => {
      userLoads[t.assignedUser] = (userLoads[t.assignedUser] || 0) + 1;
    });
  const overloadedUser = Object.keys(userLoads).find(
    (uid) => userLoads[uid] > 3
  );
  if (overloadedUser) {
    const freeUser = Object.keys(userLoads).find((uid) => userLoads[uid] < 2);
    if (freeUser && overloadedUser !== freeUser) {
      const taskToMove = tasks.find(
        (t) =>
          t.assignedUser?.toString() === overloadedUser && t.status === 'todo'
      );
      if (taskToMove) {
        actions.push({
          type: 'reassign',
          title: 'Balance Work Distribution',
          description: `Hand off "${taskToMove.title}" to available capacity.`,
          impact: 'medium',
          metadata: { taskId: taskToMove._id, toUserId: freeUser },
        });
      }
    }
  }
  return actions;
};

exports.executeAction = async (actionType, metadata) => {
  if (actionType === 'reassign') {
    const task = await Task.findByIdAndUpdate(
      metadata.taskId,
      { assignedUser: metadata.toUserId },
      { new: true }
    );
    if (task) {
      await invalidateCache(task.workspaceId, 'task');
      await invalidateCache(task.workspaceId, 'epi');
    }
    return { success: true };
  }
  if (actionType === 'priority_bump') {
    const sprint = await Sprint.findById(metadata.sprintId);
    await Task.updateMany(
      {
        sprint: metadata.sprintId,
        status: { $ne: 'done' },
        dependencies: { $exists: true, $ne: [] },
      },
      { priority: 'urgent' }
    );
    if (sprint) {
      await invalidateCache(sprint.workspaceId, 'task');
      await invalidateCache(sprint.workspaceId, 'epi');
    }
    return { success: true };
  }
  throw new Error('Unsupported action type');
};

exports.getTaskEPI = async (taskId) => {
  ensureValidId(taskId, 'task');
  const task = await Task.findById(taskId).populate('dependencies');
  if (!task) throw new AppError('Task not found', 404);
  const blockersCount = task.dependencies.filter(
    (d) => d.status !== 'done'
  ).length;
  const isDelayed =
    Boolean(task.dueDate && new Date() > task.dueDate && task.status !== 'done');

  const userPrompt = formatTemplate(prompts.templates.TASK_EXPLANATION, {
    title: task.title,
    description: task.description || 'No detailed description provided.',
    status: task.status,
    priority: task.priority,
    dueDate: task.dueDate ? task.dueDate.toDateString() : 'None',
    blockerCount: blockersCount,
    history: JSON.stringify(task.timelineHistory?.slice(-3)),
  });

  let explanation;
  let fallback = false;
  try {
    explanation = await aiService.processPrompt(
      prompts.system.ROOT_CAUSE_ANALYST,
      userPrompt,
      { highReasoning: false, temperature: 0.3 }
    );
  } catch (err) {
    logger.warn(
      `[EPI-Service] Task EPI AI fallback for ${taskId}: ${err.message}`
    );
    explanation = buildTaskFallbackExplanation(task, isDelayed, blockersCount);
    fallback = true;
  }

  return {
    taskId: task._id,
    isDelayed,
    blockersCount,
    explanation,
    ...(fallback ? { fallback: true } : {}),
  };
};

exports.getTaskImplementationHelp = async (taskId) => {
  ensureValidId(taskId, 'task');
  const task = await Task.findById(taskId).populate('sprint');
  if (!task) throw new AppError('Task not found', 404);

  const userPrompt = formatTemplate(prompts.templates.IMPLEMENTATION_HELP, {
    title: task.title,
    description: task.description || 'No detailed description provided.',
    goal: task.sprint?.goal || 'General project delivery',
  });

  let help;
  let fallback = false;
  try {
    help = await aiService.processPrompt(
      prompts.system.IMPLEMENTATION_ADVISOR ||
        'You are a Senior Technical Consultant helping a developer finish a task.',
      userPrompt,
      { highReasoning: true, temperature: 0.3 }
    );
  } catch (err) {
    logger.warn(
      `[EPI-Service] Task implementation help AI fallback for ${taskId}: ${err.message}`
    );
    help = buildTaskFallbackHelp(task);
    fallback = true;
  }

  return {
    taskId: task._id,
    implementationPlan: help,
    ...(fallback ? { fallback: true } : {}),
  };
};

exports.generateNarrativeReport = async (
  sprintId,
  stakeholderType = 'EXECUTIVE'
) => {
  ensureValidId(sprintId, 'sprint');
  const sprint = await Sprint.findById(sprintId);
  if (!sprint) throw new AppError('Sprint not found', 404);
  const tasks = await Task.find({ sprint: sprintId });

  const doneCount = tasks.filter((t) => t.status === 'done').length;
  const riskCount = tasks.filter(
    (t) => t.dueDate && new Date() > t.dueDate && t.status !== 'done'
  ).length;

  const userPrompt = formatTemplate(prompts.templates.STAKEHOLDER_REPORT, {
    name: sprint.name,
    doneCount,
    totalCount: tasks.length,
    riskCount,
    goal: sprint.goal,
  });

  const systemPrompt =
    prompts.system.STAKEHOLDER_BRIEFING[stakeholderType] ||
    prompts.system.STAKEHOLDER_BRIEFING.EXECUTIVE;

  let content;
  let fallback = false;
  try {
    content = await aiService.processPrompt(systemPrompt, userPrompt, {
      highReasoning: true,
      temperature: 0.7,
    });
  } catch (err) {
    logger.warn(
      `[EPI-Service] Narrative report AI fallback for ${sprintId}: ${err.message}`
    );
    content = `${sprint.name} (${stakeholderType} summary): ${doneCount} of ${tasks.length} tasks are completed, with ${riskCount} item(s) past due. Sprint goal: ${sprint.goal || 'Deliver committed sprint scope'}.`;
    fallback = true;
  }

  return {
    sprint: sprint.name,
    type: stakeholderType,
    content,
    summary: {
      total: tasks.length,
      done: doneCount,
    },
    generatedAt: new Date(),
    ...(fallback ? { fallback: true } : {}),
  };
};
