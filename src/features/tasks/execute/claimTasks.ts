import type { TaskRunner, TaskInfo, TaskState } from '../../../infra/task/index.js';
import { PrivateFileLockAcquisitionError } from '../../../shared/utils/private-file-lock.js';
import {
  TaskClaimLockAcquisitionError,
  type TaskClaimLock,
  type TaskClaimLockFailureCode,
} from '../../../infra/task/taskLifecycleService.js';
import { isFileLockTimeoutError } from '../../../infra/fs/file-lock.js';
import { warn } from '../../../shared/ui/index.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import { sanitizeTerminalText } from '../../../shared/utils/text.js';
import { createRuntimeAssignmentSetupGuard } from './runtimeAssignmentGuard.js';
import { publishAndClearPendingMark } from '../../../infra/task/goalCompletionPublication.js';
import { saveManagerEvent } from '../../../infra/goals/events.js';
import { PendingSetupFailures, type PendingSetupFailure, type ReleasedSetupFailure } from './pendingSetupFailures.js';

const log = createLogger('claim-tasks');

export const CLAIM_RETRY_INTERVAL_MS = 5_000;

export class TaskClaimLockUnavailableError extends Error {
  readonly lock: TaskClaimLock;

  constructor(
    message: string,
    readonly code: TaskClaimLockFailureCode,
    options: ErrorOptions & { lock?: TaskClaimLock },
  ) {
    super(message, options);
    this.lock = options.lock ?? 'tasks.yaml';
  }
}

/**
 * Claims up to `count` pending tasks and reports the goal tasks this write set up as failed.
 *
 * `pendingSetupFailures`, when given, receives a failed manager notification for the finish hook of
 * the same save: `publishSetupFailure` reports it through this batch instead of the usual warning,
 * and the caller owns the batch until it hands it to that hook side or releases it in its `finally`.
 */
export function claimTasksWithGoalCompletions(
  taskRunner: TaskRunner, count: number, cwd: string, signal: AbortSignal,
  goalTasksOnly = false,
  pendingSetupFailures?: PendingSetupFailures,
): { tasks: TaskInfo[]; setupFailedTasks: TaskState[] } {
  if (count <= 0 || signal.aborted) return { tasks: [], setupFailedTasks: [] };
  let taskStates: TaskState[];
  try {
    taskStates = taskRunner.listTaskStateItems();
  } catch (error) {
    throw classifyClaimLockFailure(error);
  }
  const hasPending = taskStates.some((task) => task.status === 'pending'
    && (!goalTasksOnly || task.goalId !== undefined));
  try {
    // Goal tasks saved as failed while being claimed never reach an execution; the caller runs their
    // finish hook. The claim reports exactly the setup failures it saved, so tasks.yaml is not read again.
    const setupFailedTasks: TaskState[] = [];
    const tasks = taskRunner.claimNextTasks(
      count,
      createRuntimeAssignmentSetupGuard(cwd),
      (task) => {
        setupFailedTasks.push(task);
        const pending = publishSetupFailure(taskRunner, cwd, task, pendingSetupFailures);
        if (pending !== undefined) pendingSetupFailures?.add(pending);
      },
    );
    return { tasks, setupFailedTasks };
  } catch (error) {
    if (hasPending || isClaimLockTimeoutFailure(error)) throw classifyClaimLockFailure(error);
    throw error;
  }
}

function classifyClaimLockFailure(error: unknown): unknown {
  if (error instanceof TaskClaimLockAcquisitionError) {
    return new TaskClaimLockUnavailableError(error.message, error.code, { cause: error, lock: error.lock });
  }
  if (error instanceof PrivateFileLockAcquisitionError && error.code === 'ENOSPC') {
    return new TaskClaimLockUnavailableError(error.message, 'ENOSPC', { cause: error });
  }
  if (isFileLockTimeoutError(error)) {
    return new TaskClaimLockUnavailableError(error.message, 'TIMEOUT', { cause: error });
  }
  return error;
}

export function isClaimLockTimeoutFailure(error: unknown): boolean {
  const classified = classifyClaimLockFailure(error);
  return classified instanceof TaskClaimLockUnavailableError && classified.code === 'TIMEOUT';
}

const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'exceeded', 'pr_failed']);

/**
 * Notifies the manager of one finished goal task through its saved record (#216). The record of
 * the same attempt (name, goal id and execution id) is read back; when it carries the pending
 * mark, the saved completion is published through `publishAndClearPendingMark`, which clears the
 * mark on success. When no marked record of this attempt is found, or reading the records fails,
 * the notice is sent from the execution result as before and no mark is cleared. A failed notice
 * is warned about and never thrown, so the caller keeps counting the execution result as it was.
 */
export function publishTaskCompletion(
  taskRunner: TaskRunner, cwd: string,
  task: { name: string; goalId: string; executionId?: string },
  result: { runSlug?: string; completion?: import('../../../infra/goals/schema.js').GoalTaskResult },
): void {
  let saved: TaskState | undefined;
  let readError: unknown;
  let readFailed = false;
  try {
    saved = taskRunner.listTaskStateItems().find((item) => item.name === task.name
      && item.goalId === task.goalId
      && item.executionId === task.executionId
      && item.completionPublicationPending === true
      && TERMINAL_TASK_STATUSES.has(item.status));
  } catch (error) {
    readFailed = true;
    readError = error;
  }
  if (saved !== undefined) {
    try {
      publishAndClearPendingMark((taskName, identity) => taskRunner.clearCompletionPublicationPending(taskName, identity), cwd, saved);
    } catch (error) {
      const detail = sanitizeSensitiveText(getErrorMessage(error));
      warn(`Goal task ${sanitizeTerminalText(task.name)} (goal ${task.goalId}, run ${saved.runSlug ?? result.runSlug ?? 'unknown'}) finished and is saved in .takt/tasks.yaml, but the manager was not notified: ${detail}; the daemon will resend it from its completion mark`);
      log.error('Goal task completion notification failed', { taskName: task.name, goalId: task.goalId, error: detail });
    }
    return;
  }
  if (result.completion === undefined || result.runSlug === undefined) return;
  try {
    saveManagerEvent(cwd, { kind: 'completion', goalId: task.goalId, taskName: task.name, runSlug: result.runSlug, result: result.completion });
  } catch (error) {
    const detail = sanitizeSensitiveText(getErrorMessage(error));
    warn(`Goal task ${sanitizeTerminalText(task.name)} (goal ${task.goalId}, run ${result.runSlug}) finished and is saved in .takt/tasks.yaml, but the manager was not notified: ${detail}`);
    log.error('Goal task completion notification failed', { taskName: task.name, goalId: task.goalId, error: detail });
    return;
  }
  if (readFailed) {
    const detail = sanitizeSensitiveText(getErrorMessage(readError));
    warn(`Goal task ${sanitizeTerminalText(task.name)} (goal ${task.goalId}, run ${result.runSlug}) finished and the manager was notified, but its saved record could not be read back to clear its completion publication mark; the daemon resends it if the record is marked: ${detail}`);
    log.error('Reading the saved goal task record back failed', { taskName: task.name, goalId: task.goalId, error: detail });
  }
}

/**
 * The setup failure is already saved in tasks.yaml, so a failed manager notification must not lose
 * the claim. It is shown on the terminal: a manager auto run writes it to its run log only.
 *
 * Returns the failed notification for the finish hook of the same save when `report` is given; the
 * caller then shows it, alone or together with the lost hook. Without `report`, the usual manager
 * warning is shown here. Never throws: the claim is saved before this runs.
 */
export function publishSetupFailure(
  taskRunner: TaskRunner, cwd: string, task: TaskState, report?: PendingSetupFailures,
): PendingSetupFailure | undefined {
  try {
    publishAndClearPendingMark((taskName, identity) => taskRunner.clearCompletionPublicationPending(taskName, identity), cwd, task);
    return undefined;
  } catch (error) {
    const detail = sanitizeSensitiveText(getErrorMessage(error));
    const managerWarning = `Goal task ${sanitizeTerminalText(task.name)} (goal ${task.goalId ?? 'unknown'}) failed during setup and is saved as failed in .takt/tasks.yaml, but the manager was not notified: ${detail}`;
    // Without a batch the warning is shown here. With one, the save's owner shows it if no hook side
    // speaks for the save, so it is not shown twice.
    if (report === undefined) {
      try {
        warn(managerWarning);
      } catch {
        // A failed notice must never lose the saved claim.
      }
    }
    log.error('Goal task setup failure notification failed', { taskName: task.name, goalId: task.goalId, error: detail });
    return { taskName: task.name, runSlug: task.runSlug, reason: detail, managerWarning };
  }
}

/** The usual manager warning of one failed notification that no hook side turned into the aggregated one. */
export function showSetupFailureWarning(failure: ReleasedSetupFailure): void {
  if (failure.claimed) return;
  try {
    warn(failure.managerWarning);
  } catch {
    // A failed notice must never lose the saved claim.
  }
}

export function failInterruptedTasksWithGoalEvents(taskRunner: TaskRunner, cwd: string): number {
  return taskRunner.failInterruptedRunningTasks(undefined, (task) => {
    try {
      publishAndClearPendingMark((taskName, identity) => taskRunner.clearCompletionPublicationPending(taskName, identity), cwd, task);
    } catch (error) {
      const detail = sanitizeSensitiveText(getErrorMessage(error));
      warn(`Goal task ${sanitizeTerminalText(task.name)} (goal ${task.goalId ?? 'unknown'}) was recovered as failed in .takt/tasks.yaml, but the manager was not notified: ${detail}`);
      log.error('Recovered goal task completion notification failed', { taskName: task.name, goalId: task.goalId, error: detail });
    }
  });
}
