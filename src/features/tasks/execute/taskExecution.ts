/**
 * Task execution logic
 */

import type { TaskRunner, TaskInfo, TaskResult, WorktreeResult } from '../../../infra/task/index.js';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import type { RunPaths } from '../../../core/workflow/run/run-paths.js';
import { advanceCiRecoveryTaskOuterStateForRun,
  readCiRecoveryTaskCompletion,
  readCiRecoveryTaskOuterStateForRun,
  recordCiRecoveryTaskCompletionFromRun } from '../../../infra/workflow/system/ci-recovery-ledger.js';
import { randomUUID } from 'node:crypto';
import type { GoalTaskResult } from '../../../infra/goals/schema.js';
import type { GitProvider } from '../../../infra/git/index.js';
import { getErrorMessage } from '../../../shared/utils/index.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import type {
  TaskExecutionOptions,
  ExecuteTaskOptions,
  WorkflowExecutionResult,
  TaskExecutionParallelOptions,
  TaskExecutionContextOverride,
  ExceededInfo,
} from './types.js';
import { resolveTaskExecution, resolveTaskIssue, type ResolveTaskExecutionOptions } from './resolveTask.js';
import { buildTraceTaskMetadata } from './traceTaskMetadata.js';
import { postExecutionFlow } from './postExecution.js';
import { GoalAbortMonitor, GoalAbortedError, GoalPausedError } from './goalAbortMonitor.js';
import { TaskStoppedError } from '../../../infra/task/taskStop.js';
import {
  buildBooleanTaskResult,
  buildTaskResult,
  persistExceededTaskResult,
  persistTaskError,
  persistPrFailedTaskResult,
  persistTaskResult,
} from './taskResultHandler.js';
import { runWorkflowExecution } from './workflowExecutionApi.js';
import { resolveTaskSpecForExecution } from './taskSpecContext.js';
import { withTaskFinishHook } from './taskFinishHook.js';
import { withTaskRuntimeAssignment } from '../../../infra/config/runtime-provider/invocation.js';
import {
  createLoopAnalysisPublicationCoordinator,
  settleLoopAnalysisPublication,
  type LoopAnalysisPublicationCoordinator,
} from './loopAnalysisPublication.js';

export type { TaskExecutionOptions, ExecuteTaskOptions };

export interface TaskCompletionResult {
  completion?: GoalTaskResult;
  runSlug?: string;
  /** The persisted attempt id; a pre-workflow pause has no runSlug but always has this (#222). */
  executionId?: string;
  success: boolean;
  failureReason?: string;
  prFailed?: boolean;
  postExecutionFailureReason?: string;
  taskResult?: TaskResult;
}

export async function executeTaskWithResult(options: ExecuteTaskOptions): Promise<WorkflowExecutionResult> {
  return runWorkflowExecution(options);
}

/**
 * Execute a single task with workflow.
 */
export async function executeTask(options: ExecuteTaskOptions): Promise<boolean> {
  const result = await executeTaskWithResult(options);
  return result.success;
}

/**
 * Execute a task: resolve clone → run workflow → auto-commit+push → remove clone → record completion.
 *
 * Shared by watch/list/retry flows to avoid duplicated
 * resolve → execute → autoCommit → complete logic.
 *
 * @returns true if the task succeeded
 */
export async function executeAndCompleteTask(
  task: TaskInfo,
  taskRunner: TaskRunner,
  cwd: string,
  taskExecutionOptions?: TaskExecutionOptions,
  parallelOptions?: TaskExecutionParallelOptions,
): Promise<boolean> {
  const result = await executeTaskAndCompleteWithDetails(
    task,
    taskRunner,
    cwd,
    executeTaskWithResult,
    taskExecutionOptions,
    parallelOptions,
  );
  return result.success;
}

export async function executeTaskAndCompleteWithResult(
  task: TaskInfo,
  taskRunner: TaskRunner,
  cwd: string,
  taskExecutor: (options: ExecuteTaskOptions) => Promise<WorkflowExecutionResult>,
  taskExecutionOptions?: TaskExecutionOptions,
  parallelOptions?: TaskExecutionParallelOptions,
  taskContext?: TaskExecutionContextOverride,
): Promise<boolean> {
  const result = await executeTaskAndCompleteWithDetails(
    task,
    taskRunner,
    cwd,
    taskExecutor,
    taskExecutionOptions,
    parallelOptions,
    taskContext,
  );
  return result.success;
}

export async function executeTaskAndCompleteWithDetails(
  task: TaskInfo,
  taskRunner: TaskRunner,
  cwd: string,
  taskExecutor: (options: ExecuteTaskOptions) => Promise<WorkflowExecutionResult>,
  taskExecutionOptions?: TaskExecutionOptions,
  parallelOptions?: TaskExecutionParallelOptions,
  taskContext?: TaskExecutionContextOverride,
  gitProvider?: GitProvider,
): Promise<TaskCompletionResult> {
  // Every exit of a queued task — completed, failed, interrupted, errored, exceeded, pr_failed, and
  // the saved PR merge task — returns through here, so the finish hook is attached at this one place.
  // The scope installs a callback here; the hook wrapper invokes it with the hook's real outcome after the hook ran,
  // so completion evidence is issued only for a proven hook completion (or no configured hook), never earlier.
  let outerStop: { failureReason: string } | undefined;
  const result = await withTaskFinishHook(cwd, taskRunner, task.name, (onHookOutcome) => withTaskRuntimeAssignment(
    task.data?.runtime_assignment, () => executeTaskAndCompleteWithDetailsInScope(
      task, taskRunner, cwd, taskExecutor, taskExecutionOptions, parallelOptions, taskContext, gitProvider,
      onHookOutcome,
      (failureReason) => { outerStop = { failureReason }; },
    )), { emitStatusLog: parallelOptions?.outputMode !== 'silent' });
  // A stopped outer step reports a plain failure: the scope did not throw, so no failure save or hook fires for it.
  return outerStop === undefined ? result : { success: false, failureReason: outerStop.failureReason };
}

async function executeTaskAndCompleteWithDetailsInScope(
  task: TaskInfo,
  taskRunner: TaskRunner,
  cwd: string,
  taskExecutor: (options: ExecuteTaskOptions) => Promise<WorkflowExecutionResult>,
  taskExecutionOptions?: TaskExecutionOptions,
  parallelOptions?: TaskExecutionParallelOptions,
  taskContext?: TaskExecutionContextOverride,
  gitProvider?: GitProvider,
  onHookOutcome?: (sink: (hookOutcome: 'ran' | 'not-configured' | 'not-run' | 'failed' | 'unconfirmed') => void) => void,
  onOuterStop?: (failureReason: string) => void,
): Promise<TaskCompletionResult> {
  if (task.data?.merge_task === true) {
    const { executePersistedPrMergeTask } = await import('../../merge/index.js');
    try {
      const result = await executePersistedPrMergeTask(task, taskRunner, cwd, parallelOptions?.abortSignal, {
        outputMode: parallelOptions?.outputMode,
        taskPrefix: parallelOptions?.taskPrefix,
        taskColorIndex: parallelOptions?.taskColorIndex,
        taskDisplayLabel: parallelOptions?.taskDisplayLabel,
      }, parallelOptions?.publishesGoalCompletion);
      return { success: result.success,
        executionId: task.executionId,
        ...(result.completion === undefined ? {} : {
          completion: result.completion, runSlug: result.runSlug, failureReason: result.completion.failureReason,
        }) };
    } catch (error) {
      const saved = taskRunner.listTaskStateItems().find((item) => item.name === task.name);
      return { success: false, failureReason: getErrorMessage(error),
        executionId: task.executionId,
        ...(saved?.completion === undefined ? {} : { completion: saved.completion, runSlug: saved.runSlug }) };
    }
  }
  const startedAt = new Date().toISOString();
  let taskForPersistence = task;
  const completionExecutionId = (): string | undefined => taskForPersistence.executionId ?? task.executionId;
  const taskAbortController = new AbortController();
  const externalAbortSignal = parallelOptions?.abortSignal;
  const goalId = task.data?.goal_id;
  const taskAbortSignal = externalAbortSignal || goalId !== undefined || task.executionId !== undefined
    ? taskAbortController.signal : undefined;
  let goalAbortMonitor: GoalAbortMonitor | undefined;
  let workflowStarted = false;
  let loopAnalysisPublication: LoopAnalysisPublicationCoordinator | undefined;
  let executionCwd: string | undefined;
  let executionBranch: string | undefined;
  let workflowResult: GoalTaskResult['workflowResult'] = 'error';
  let interrupted = false;
  let taskStopError: TaskStoppedError | undefined;
  let runSlug: string | undefined;
  const snapshot = (success: boolean, failureReason?: string): GoalTaskResult | undefined => {
    if (task.data?.goal_id === undefined) {
      return taskStopError !== undefined
        ? { success, interrupted, workflowResult, failureReason }
        : undefined;
    }
    const completion: GoalTaskResult = {
      success,
      interrupted, workflowResult,
      failureReason,
      ...(executionBranch === undefined ? {} : { branch: executionBranch }),
    };
    if (executionCwd !== undefined && workflowResult !== 'error') {
      completion.branch = executionBranch;
      try {
        completion.branch ??= execFileSync('git', ['branch', '--show-current'], { cwd: executionCwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        completion.sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: executionCwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      } catch (error) {
        completion.shaUnavailableReason = sanitizeSensitiveText(getErrorMessage(error));
      }
    } else {
      completion.shaUnavailableReason = 'Workflow execution did not start';
    }
    return completion;
  };

  const onExternalAbort = (): void => {
    taskAbortController.abort(externalAbortSignal?.reason);
  };

  if (externalAbortSignal) {
    if (externalAbortSignal.aborted) {
      onExternalAbort();
    } else {
      externalAbortSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    if (task.data?.goal_id !== undefined) {
      runSlug = `setup-${randomUUID()}`;
      taskForPersistence = { ...taskForPersistence, runSlug };
      taskForPersistence = taskRunner.updateRunningTaskExecution(task.name, { runSlug });
    }
    if (goalId !== undefined || taskForPersistence.executionId !== undefined) {
      if (taskForPersistence.executionId === undefined) throw new Error(`Goal task is missing executionId: ${task.name}`);
      goalAbortMonitor = new GoalAbortMonitor(cwd, goalId, taskAbortController, {
        taskName: task.name, executionId: taskForPersistence.executionId,
      });
      taskAbortSignal?.throwIfAborted();
    }
    const emitStatusLog = parallelOptions?.outputMode !== 'silent';
    const {
      execCwd,
      workflowIdentifier,
      isWorktree,
      taskSpec: resolvedTaskSpec,
      reportDirName,
      branch,
      worktreePath,
      baseBranch,
      startStep,
      retryNote,
      resumePoint,
      restartPoint,
      resumeSource,
      sourceResumePoint,
      autoPr,
      draftPr,
      managedPr,
      shouldPublishBranchToOrigin,
      issueNumber,
      maxStepsOverride,
      initialIterationOverride,
      prNumber,
      prContext,
    } = await resolveTaskExecution(task, cwd, taskAbortSignal, {
      ...buildResolveTaskExecutionOptions(parallelOptions, taskContext),
      ...(goalId === undefined ? {} : { onCloneCreated: (clone: WorktreeResult) => {
        taskForPersistence = taskRunner.updateRunningTaskExecution(task.name, {
          runSlug: runSlug!, worktreePath: clone.path, branch: clone.branch,
        });
      } }),
    });
    executionCwd = execCwd;
    executionBranch = branch;
    goalAbortMonitor?.check();
    if (isManagedTaskInterruption(taskAbortController.signal.reason)) throw taskAbortController.signal.reason;

    runSlug = reportDirName;
    if (task.data?.goal_id !== undefined) taskForPersistence = { ...taskForPersistence, runSlug };
    const executionTask = taskRunner.updateRunningTaskExecution(task.name, {
      runSlug: reportDirName,
      ...(worktreePath ? { worktreePath } : {}),
      ...(branch ? { branch } : {}),
    });
    taskForPersistence = executionTask;
    let taskSpec = resolvedTaskSpec;
    if (taskSpec === undefined && isWorktree) {
      if (executionTask.taskDir === undefined) {
        throw new Error(`Clone task is missing task_dir: ${task.name}`);
      }
      taskSpec = resolveTaskSpecForExecution(cwd, execCwd, executionTask.taskDir, reportDirName);
    }

    const projectRootCwd = cwd;
    loopAnalysisPublication = autoPr && branch
      ? createLoopAnalysisPublicationCoordinator(branch)
      : undefined;
    workflowStarted = true;
    let taskRunResult = await taskExecutor({
      task: taskSpec?.taskPrompt ?? task.content,
      ...(taskSpec === undefined ? {} : { taskSpec }),
      cwd: execCwd,
      workflowIdentifier,
      projectCwd: projectRootCwd,
      ...(task.data?.goal_id === undefined ? {} : { goalId: task.data.goal_id }),
      agentOverrides: taskExecutionOptions,
      startStep,
      retryNote,
      resumePoint,
      restartPoint,
      resumeSource,
      sourceResumePoint,
      reportDirName,
      abortSignal: taskAbortSignal,
      handleSigint: externalAbortSignal === undefined,
      taskPrefix: parallelOptions?.taskPrefix,
      taskColorIndex: parallelOptions?.taskColorIndex,
      taskDisplayLabel: parallelOptions?.taskDisplayLabel,
      outputMode: parallelOptions?.outputMode,
      maxStepsOverride,
      initialIterationOverride,
      currentTaskIssueNumber: issueNumber,
      traceTaskMetadata: buildTraceTaskMetadata({
        task,
        taskContent: taskSpec?.taskPrompt ?? task.content,
        branch,
        baseBranch,
        worktreePath,
        issueNumber,
        prNumber,
      }),
      ...(prContext ? { prContext } : {}),
      cacciaExecutionSource: task.data?.caccia_execution_source,
      cacciaPushedHead: task.data?.caccia_pushed_head,
      ...(task.data?.caccia_execution_source === 'from_pr' ? { prMergePushRecorder: {
        record: (headSha, _previousRemoteHeadSha, context) =>
          taskRunner.recordCacciaPushedHead(task.name, headSha, context),
      } } : {}),
      ...(loopAnalysisPublication === undefined
        ? {}
        : { loopAnalysisPublication }),
    });
    goalAbortMonitor?.check();
    if (isManagedTaskInterruption(taskAbortController.signal.reason)) {
      if (taskAbortController.signal.reason instanceof TaskStoppedError) taskStopError = taskAbortController.signal.reason;
      taskRunResult = { ...taskRunResult, success: false, interrupted: true, reason: taskAbortController.signal.reason.message,
        exceeded: false, retryable: taskAbortController.signal.reason instanceof GoalPausedError };
    }
    interrupted = taskRunResult.interrupted === true;
    workflowResult = taskRunResult.setupFailed === true ? 'error'
      : taskRunResult.exceeded ? 'exceeded' : taskRunResult.success ? 'completed' : 'aborted';

    if (taskRunResult.exceeded && taskRunResult.exceededInfo) {
      const failureReason = buildExceededFailureReason(taskRunResult.exceededInfo);
      const completion = snapshot(false, failureReason);
      persistExceededTaskResult(taskRunner, executionTask, taskRunResult.exceededInfo, {
        worktreePath,
        branch,
        ...(completion === undefined ? {} : { completion }),
        ...(parallelOptions?.publishesGoalCompletion === undefined ? {} : { completionPublicationPending: parallelOptions.publishesGoalCompletion }),
      }, {
        emitStatusLog,
      });
      return {
        success: false,
        failureReason,
        ...(completion === undefined ? {} : { completion, runSlug }),
        executionId: completionExecutionId(),
      };
    }

    const completedAt = new Date().toISOString();
    // A continuation proven `not-started` by an earlier attempt resumes the normal post-processing once.
    let resumingNotStarted: RunPaths | undefined;
    // A stop here is reported as a plain failure and never re-runs any outer step: no result save, no finish hook,
    // no post-processing. It is not routed through the normal interruption catch, which would save a failure again.
    const stop = (failureReason: string): TaskCompletionResult => {
      onOuterStop?.(failureReason);
      return { success: false, failureReason };
    };
    // #292: a reused confirmed workflow result never re-enters the outer task processing. Its post-processing (result
    // save, commit/push) and finish hook already ran for the original attempt, so they must not run twice. Only
    // durable evidence of that completed outer processing for this exact request and terminal result lets us return
    // the task as done; without it the run stops instead of inventing success and instead of re-firing anything.
    if (taskRunResult.reusedConfirmedResult !== undefined) {
      const evidence = taskRunResult.reusedConfirmedResult;
      // The verified run paths carried by the execution result are the only accepted location: no project `.takt/runs`
      // guess, no caller-supplied path. A result without them cannot prove where its evidence lives.
      const verifiedPaths = taskRunResult.runPaths;
      if (verifiedPaths === undefined || verifiedPaths.slug !== evidence.targetSlug) {
        return stop('CI recovery retry stopped: the saved result has no verified run directory');
      }
      const runsDirectory = dirname(verifiedPaths.runRootAbs);
      let completed: ReturnType<typeof readCiRecoveryTaskCompletion>;
      try {
        completed = readCiRecoveryTaskCompletion({
          runsDirectory, targetSlug: evidence.targetSlug, evidence, runSlug: evidence.targetSlug,
        });
      } catch {
        return stop('CI recovery retry stopped: saved outer completion evidence could not be read');
      }
      if (completed === undefined) {
        // Only a durable `not-started` mark proves the earlier attempt failed before any commit/push effect: the one
        // state safe to resume. `started`, a missing state or a conflicting one is an unknown effect and stops.
        let outer: ReturnType<typeof readCiRecoveryTaskOuterStateForRun>;
        try {
          outer = readCiRecoveryTaskOuterStateForRun(verifiedPaths);
        } catch {
          return stop('CI recovery retry stopped: saved outer state evidence could not be read');
        }
        if (outer?.state !== 'not-started') {
          return stop('CI recovery retry stopped: the previous post-processing result is unknown or unconfirmed');
        }
        resumingNotStarted = verifiedPaths;
      } else {
        // Already fully completed by the earlier attempt: the same request is done. Nothing runs again.
        const completion = snapshot(true);
        return {
          success: true,
          taskResult: {
            ...buildTaskResult({ task: executionTask, runResult: taskRunResult, startedAt, completedAt,
              branch, worktreePath }),
            ...(completion === undefined ? {} : { completion }),
          },
          ...(completion === undefined ? {} : { completion }),
          runSlug: evidence.targetSlug,
        };
      }
    }
    const taskSuccess = taskRunResult.success;

    let prUrl: string | undefined;
    let prFailedError: string | undefined;
    let postExecutionTaskError: string | undefined;
    // #292: the outer effect's state is recorded around it. The original attempt proves `not-started` and reserves
    // `started` immediately before the effect, so a later attempt can tell "definitely not started" (resume) from
    // "started, outcome unknown" (never resend). The reservation is written before postExecutionFlow can act.
    const outerStatePaths = resumingNotStarted ?? taskRunResult.runPaths;
    let trackingOuterState = resumingNotStarted !== undefined;
    if (taskSuccess && isWorktree && outerStatePaths !== undefined) {
      try {
        // The original attempt first records that the effect has not begun; only then does it reserve the start.
        if (resumingNotStarted === undefined) {
          advanceCiRecoveryTaskOuterStateForRun({ runPaths: outerStatePaths, state: 'not-started' });
          trackingOuterState = true;
        }
        // The pre-effect failures (issue lookup, clone resolution) must leave the durable `not-started` intact; the
        // reservation to `started` happens after them and immediately before postExecutionFlow.
      } catch {
        // Not a managed continuation (no saved terminal result): there is no outer state to track.
      }
    }
    if (taskSuccess && isWorktree) {
      const issues = gitProvider === undefined
        ? resolveTaskIssue(issueNumber, projectRootCwd)
        : resolveTaskIssue(issueNumber, projectRootCwd, gitProvider);
      // Reserve the effect immediately before it can act: from here on the outcome is unknown until it returns.
      if (outerStatePaths !== undefined && trackingOuterState) {
        let claimed = false;
        try {
          claimed = advanceCiRecoveryTaskOuterStateForRun({ runPaths: outerStatePaths, state: 'started' });
        } catch {
          return stop('CI recovery post-processing stopped: could not persist started reservation');
        }
        if (!claimed) {
          return stop('CI recovery post-processing stopped: another attempt already claimed started state');
        }
      }
      const postResult = await postExecutionFlow({
        workflowHasCaccia: taskRunResult.workflowHasCaccia,
        goalId: task.data?.goal_id,
        execCwd,
        projectCwd: projectRootCwd,
        task: task.name,
        parentTaskName: task.name,
        branch,
        baseBranch,
        shouldCreatePr: autoPr,
        managedPr,
        shouldPublishBranchToOrigin,
        draftPr,
        workflowIdentifier,
        abortSignal: taskAbortSignal,
        issues,
        orderContent: taskSpec?.orderContent,
        outputMode: parallelOptions?.outputMode,
        taskPrefix: parallelOptions?.taskPrefix,
        taskColorIndex: parallelOptions?.taskColorIndex,
        taskDisplayLabel: parallelOptions?.taskDisplayLabel,
        ...(gitProvider === undefined ? {} : { gitProvider }),
      });
      prUrl = postResult.prUrl;
      if (postResult.prFailed) {
        prFailedError = postResult.prError;
      }
      if (postResult.taskFailed) {
        postExecutionTaskError = postResult.taskError;
      }
    }

    goalAbortMonitor?.check();
    if (taskRunResult.success && isManagedTaskInterruption(taskAbortController.signal.reason)) throw taskAbortController.signal.reason;

    if (postExecutionTaskError !== undefined) {
      const taskResult = buildBooleanTaskResult({
        task: executionTask,
        taskSuccess: false,
        startedAt,
        completedAt,
        successResponse: 'Task completed successfully',
        failureResponse: postExecutionTaskError,
        worktreePath,
        branch,
      });
      const completion = snapshot(false, taskResult.response);
      if (completion !== undefined) taskResult.completion = completion;
      if (parallelOptions?.publishesGoalCompletion !== undefined) taskResult.completionPublicationPending = parallelOptions.publishesGoalCompletion;
      persistTaskResult(taskRunner, taskResult, { emitStatusLog });
      return {
        success: false,
        failureReason: taskResult.response,
        taskResult,
        ...(completion === undefined ? {} : { completion, runSlug }),
        executionId: completionExecutionId(),
      };
    }

    const taskResult = buildTaskResult({
      task: executionTask,
      runResult: taskRunResult,
      startedAt,
      completedAt,
      branch,
      worktreePath,
      prUrl,
    });

    if (parallelOptions?.publishesGoalCompletion !== undefined) taskResult.completionPublicationPending = parallelOptions.publishesGoalCompletion;
    if (prFailedError !== undefined) {
      const completion = snapshot(false, prFailedError);
      if (completion !== undefined) taskResult.completion = completion;
      persistPrFailedTaskResult(taskRunner, taskResult, prFailedError, { emitStatusLog });
      return {
        success: true,
        prFailed: true,
        postExecutionFailureReason: prFailedError,
        taskResult,
        ...(completion === undefined ? {} : { completion, runSlug }),
        executionId: completionExecutionId(),
      };
    }

    const completion = snapshot(taskRunResult.success, taskRunResult.success ? undefined : taskResult.response);
    if (completion !== undefined) taskResult.completion = completion;
    persistTaskResult(taskRunner, taskResult, { emitStatusLog });
    // #292: only after the original attempt really saved its result does it record the outer completion proof, bound
    // to the workflow terminal's saved content. The finish hook runs after this scope returns, for this one attempt
    // only; a repeat finds this record and never reaches the hook. A missing record on a repeat stays a stop.
    // #292: the finish hook runs after this scope returns, so evidence is issued only once the hook's own outcome is
    // known to be `ran` or `not-configured`. Until then nothing is recorded: an unrun or unknown hook must not be
    // reported as completed, and a repeat then finds no evidence and stops instead of re-firing anything.
    if (taskRunResult.success && taskResult.success && taskRunResult.runPaths !== undefined
      && onHookOutcome !== undefined) {
      const runPaths = taskRunResult.runPaths;
      onHookOutcome((hookOutcome) => {
        if (hookOutcome !== 'ran' && hookOutcome !== 'not-configured') return;
        recordOriginalTaskCompletion({ runPaths });
      });
    }
    return {
      success: taskRunResult.success,
      ...(taskRunResult.success ? {} : { failureReason: taskResult.response }),
      taskResult,
      ...(completion === undefined ? {} : { completion, runSlug }),
      executionId: completionExecutionId(),
    };
  } catch (err) {
    const error = err instanceof TaskStoppedError ? err
      : isManagedTaskInterruption(taskAbortController.signal.reason) ? taskAbortController.signal.reason : err;
    const completedAt = new Date().toISOString();
    const saveFailure = (failure: unknown): TaskCompletionResult => {
      if (failure instanceof GoalPausedError && !workflowStarted) {
        // 準備中の識別子を再試行元の run として保存せず、返値も保存レコードと executionId に揃える (#222)。
        taskForPersistence = { ...taskForPersistence, runSlug: undefined };
        runSlug = undefined;
      }
      if (failure instanceof TaskStoppedError) taskStopError = failure;
      if (isManagedTaskInterruption(failure)) {
        interrupted = true;
        if (workflowStarted) workflowResult = 'aborted';
      }
      interrupted ||= taskAbortSignal?.aborted === true;
      const failureReason = getErrorMessage(failure);
      const completion = snapshot(false, failureReason);
      persistTaskError(taskRunner, taskForPersistence, startedAt, completedAt, failure, {
        emitStatusLog: parallelOptions?.outputMode !== 'silent',
        ...(completion === undefined ? {} : { completion }),
        ...(parallelOptions?.publishesGoalCompletion === undefined ? {} : { completionPublicationPending: parallelOptions.publishesGoalCompletion }),
      });
      return { success: false, failureReason,
        ...(completion === undefined ? {} : { completion, runSlug }),
        executionId: completionExecutionId() };
    };
    try {
      return saveFailure(error);
    } catch (terminalError) {
      if (!(terminalError instanceof TaskStoppedError)) throw terminalError;
      return saveFailure(terminalError);
    }
  } finally {
    goalAbortMonitor?.stop();
    settleLoopAnalysisPublication(loopAnalysisPublication);
    if (externalAbortSignal) {
      externalAbortSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Records the outer completion of the original, engine-backed attempt. The workflow result carries the evidence of
 * the exact saved terminal, so the record can only be written for the run that actually produced it.
 */
function recordOriginalTaskCompletion(input: {
  readonly runPaths: RunPaths;
}): void {
  try {
    recordCiRecoveryTaskCompletionFromRun(input.runPaths);
  } catch {
    // A failed evidence write must not turn a completed task into a failure; the next repeat stops instead.
  }
}

function isManagedTaskInterruption(error: unknown): error is GoalAbortedError | GoalPausedError | TaskStoppedError {
  return error instanceof GoalAbortedError || error instanceof GoalPausedError || error instanceof TaskStoppedError;
}

function buildExceededFailureReason(exceeded: ExceededInfo): string {
  return `Task exceeded iteration limit at step "${exceeded.currentStep}"`;
}

function buildResolveTaskExecutionOptions(
  parallelOptions: TaskExecutionParallelOptions | undefined,
  taskContext: TaskExecutionContextOverride | undefined,
): ResolveTaskExecutionOptions {
  return {
    ...(parallelOptions?.outputMode !== undefined ? { outputMode: parallelOptions.outputMode } : {}),
    ...(taskContext !== undefined ? { taskContext } : {}),
  };
}
