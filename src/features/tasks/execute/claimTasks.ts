import type { TaskRunner, TaskInfo, TaskState } from '../../../infra/task/index.js';
import type { TaskRecord } from '../../../infra/task/schema.js';
import { PrivateFileLockAcquisitionError } from '../../../shared/utils/private-file-lock.js';
import { isPublishedPrivateArtifactError } from '../../../shared/utils/private-file.js';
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
import {
  acquireSavedPrMergeCloneGate, isSavedPrMergeTaskState, prMergeCloneHoldReason,
} from './prMergeCloneClaimGate.js';
import { logGateHeld, tryAcquireCloneGateFile } from '../../merge/clone-swap-gate.js';
import { isQuietManagedClonePath } from './prMergeCloneQuietCheck.js';
import {
  findRecordPendingCompletionPublication,
  pendingCompletionRecordFromTaskState,
  publishAndClearPendingCompletion,
  resolveCompletionAttemptRef,
  type GoalCompletionPublicationResult,
} from '../../../infra/task/goalCompletionContract.js';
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
 * #294: the claim is synchronous when no saved PR merge task is pending, and its promise otherwise.
 * The only clone gate it must take is on a pending PR merge task, so callers that predate the gate
 * keep their refusal-before-write behaviour; a caller of a merge task awaits the claim.
 *
 * `pendingSetupFailures`, when given, receives a failed manager notification for the finish hook of
 * the same save: `publishSetupFailure` reports it through this batch instead of the usual warning,
 * and the caller owns the batch until it hands it to that hook side or releases it in its `finally`.
 */
export function claimTasksWithGoalCompletions(
  taskRunner: TaskRunner, count: number, cwd: string, signal: AbortSignal,
  goalTasksOnly = false,
  pendingSetupFailures?: PendingSetupFailures,
): { tasks: TaskInfo[]; setupFailedTasks: TaskState[] }
  | Promise<{ tasks: TaskInfo[]; setupFailedTasks: TaskState[] }> {
  if (count <= 0 || signal.aborted) return { tasks: [], setupFailedTasks: [] };
  let taskStates: TaskState[];
  try {
    taskStates = taskRunner.listTaskStateItems();
  } catch (error) {
    throw classifyClaimLockFailure(error);
  }
  const hasPending = taskStates.some((task) => task.status === 'pending'
    && (!goalTasksOnly || task.goalId !== undefined));
  // #294: only a pending saved PR merge clone inside the managed boundary owns a gate; any other
  // claimed task keeps the claim it always had.
  const hasGatedMerge = taskStates.some((task) => task.status === 'pending'
    && (!goalTasksOnly || task.goalId !== undefined) && isSavedPrMergeTaskState(task)
    && isQuietManagedClonePath(cwd, task.worktreePath!));
  if (!hasGatedMerge) return claimTasksWithoutMergeClones(taskRunner, count, cwd, hasPending, pendingSetupFailures);
  return claimTasksUnderCloneGates(taskRunner, count, cwd, hasPending, goalTasksOnly, pendingSetupFailures);
}

/** The claim exactly as it was for a batch without a saved PR merge task. */
function claimTasksWithoutMergeClones(
  taskRunner: TaskRunner, count: number, cwd: string, hasPending: boolean,
  pendingSetupFailures?: PendingSetupFailures,
): { tasks: TaskInfo[]; setupFailedTasks: TaskState[] } {
  try {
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

async function claimTasksUnderCloneGates(
  taskRunner: TaskRunner, count: number, cwd: string, hasPending: boolean, goalTasksOnly: boolean,
  pendingSetupFailures?: PendingSetupFailures,
): Promise<{ tasks: TaskInfo[]; setupFailedTasks: TaskState[] }> {
  try {
    // Goal tasks saved as failed while being claimed never reach an execution; the caller runs their
    // finish hook. The claim reports exactly the setup failures it saved, so tasks.yaml is not read again.
    const setupFailedTasks: TaskState[] = [];
    // #294: a saved PR merge clone's gate is taken before the provider path check and the setup
    // failure save. A competing candidate stays pending; the claim never moves on to an ungated merge task.
    const { ownedGates, ungatedMergeTaskNames } = takeSavedCloneGates(taskRunner, cwd, goalTasksOnly);
    try {
      const reportSetupFailure = (task: TaskState): void => {
        setupFailedTasks.push(task);
        const pending = publishSetupFailure(taskRunner, cwd, task, pendingSetupFailures);
        if (pending !== undefined) pendingSetupFailures?.add(pending);
      };
      const tasks = ownedGates.length === 0
        ? taskRunner.claimNextTasks(
          count,
          createRuntimeAssignmentSetupGuard(cwd),
          reportSetupFailure,
          ungatedMergeTaskNames.size > 0 ? ungatedMergeTaskNames : undefined,
        )
        : taskRunner.claimTasksForClaimedClones(
          ownedGates.map((gate) => ({ taskName: gate.taskName, clonePath: gate.clonePath })),
          createRuntimeAssignmentSetupGuard(cwd),
          reportSetupFailure,
          undefined,
          count,
        ).claimed;
      return { tasks, setupFailedTasks };
    } finally {
      for (const gate of ownedGates) await gate.release();
    }
  } catch (error) {
    if (hasPending || isClaimLockTimeoutFailure(error)) throw classifyClaimLockFailure(error);
    throw error;
  }
}

/** A clone gate held by this process while the claim runs; released after the store write. */
interface HeldClaimGate {
  readonly taskName: string;
  readonly clonePath: string;
  readonly lease: unknown;
  readonly release: () => Promise<void>;
}

/**
 * Take each pending saved PR merge clone's gate without waiting and in one batch. A candidate whose
 * gate another execution holds, or whose saved swap cannot be checked, stays pending and is not
 * reported as a setup failure.
 */
function takeSavedCloneGates(
  taskRunner: TaskRunner, cwd: string, goalTasksOnly: boolean,
): { readonly ownedGates: HeldClaimGate[]; readonly ungatedMergeTaskNames: Set<string> } {
  if (typeof taskRunner.listTaskStateItems !== 'function') {
    return { ownedGates: [], ungatedMergeTaskNames: new Set() };
  }
  const pending = taskRunner.listTaskStateItems().filter((task) => task.status === 'pending'
    && (!goalTasksOnly || task.goalId !== undefined));
  const ownedGates: HeldClaimGate[] = [];
  const ungatedMergeTaskNames = new Set<string>();
  const syncReleases: (() => void)[] = [];
  try {
    for (const task of pending) {
      if (!isSavedPrMergeTaskState(task)) continue;
      const clonePath = task.worktreePath!;
      if (!isQuietManagedClonePath(cwd, clonePath)) continue;
      const reason = prMergeCloneHoldReason(cwd, clonePath);
      if (reason !== undefined) {
        logGateHeld(reason);
        ungatedMergeTaskNames.add(task.name);
        continue;
      }
      const gate = tryAcquireCloneGateFile(cwd, clonePath);
      if (gate.outcome !== 'acquired') {
        logGateHeld(gate.reason, undefined);
        ungatedMergeTaskNames.add(task.name);
        continue;
      }
      const postAcquireReason = prMergeCloneHoldReason(cwd, clonePath);
      if (postAcquireReason !== undefined) {
        gate.release();
        logGateHeld(postAcquireReason);
        ungatedMergeTaskNames.add(task.name);
        continue;
      }
      syncReleases.push(gate.release);
      ownedGates.push({
        taskName: task.name, clonePath, lease: gate.key,
        release: async () => { gate.release(); },
      });
    }
  } catch (error) {
    for (const release of syncReleases) {
      try {
        release();
      } catch {
        // Best-effort cleanup of already-acquired gates when a later gate acquisition fails.
      }
    }
    throw error;
  }
  return { ownedGates, ungatedMergeTaskNames };
}

/**
 * #294: run a snapshot decision of stale running tasks with each saved PR merge clone's gate
 * held. A task whose gate another execution holds is left out of the snapshot, so its recovery
 * is decided again on a later run instead of being saved under a gate this process never held.
 */
export async function withStaleSwapCloneGates<Result>(
  taskRunner: TaskRunner, cwd: string, decide: (candidates: readonly TaskRecord[]) => Promise<Result>,
): Promise<Result> {
  // A runner without the snapshot port has no saved PR merge recovery to protect.
  if (typeof taskRunner.staleInterruptedTaskCandidates !== 'function') return decide([]);
  const candidates = taskRunner.staleInterruptedTaskCandidates();
  const gates: HeldClaimGate[] = [];
  const saveable: TaskRecord[] = [];
  try {
    for (const candidate of candidates) {
      if (candidate.merge_task !== true) {
        saveable.push(candidate);
        continue;
      }
      const gate = await acquireSavedPrMergeCloneGate(cwd, {
        merge_task: true, worktree_path: candidate.worktree_path,
        ...(candidate.merge_clone_prepared === undefined ? {} : { merge_clone_prepared: candidate.merge_clone_prepared }),
        ...(candidate.merge_clone_prepared_operation_id === undefined
          ? {} : { merge_clone_prepared_operation_id: candidate.merge_clone_prepared_operation_id }),
      });
      if (gate.outcome !== 'acquired') continue;
      gates.push({ taskName: candidate.name, clonePath: candidate.worktree_path ?? '',
        lease: gate.key, release: gate.release });
      // #294: the same saved record is read again under the gate before its failure is saved.
      if (taskRunner.isStaleInterruptedCandidateCurrent(candidate)) saveable.push(candidate);
    }
    return await decide(saveable);
  } finally {
    for (const gate of gates) await gate.release();
  }
}

function classifyClaimLockFailure(error: unknown): unknown {
  if (isPublishedPrivateArtifactError(error)) {
    return error;
  }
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
  result: {
    runSlug?: string;
    executionId?: string;
    completion?: import('../../../infra/goals/schema.js').GoalTaskResult;
  },
): GoalCompletionPublicationResult {
  const clear = (taskName: string, identity: {
    goalId?: string; status: TaskState['status']; runSlug?: string; executionId?: string;
  }) => taskRunner.clearCompletionPublicationPending(taskName, identity);

  let saved: TaskState | undefined;
  let readError: unknown;
  let readFailed = false;
  try {
    saved = taskRunner.listTaskStateItems().find((item) => item.name === task.name && item.goalId === task.goalId);
  } catch (error) {
    readFailed = true;
    readError = error;
  }

  const attempt = resolveCompletionAttemptRef({
    ...(result.runSlug === undefined ? {} : { runSlug: result.runSlug }),
    executionId: task.executionId ?? result.executionId,
  });
  const entry = saved === undefined || attempt === undefined ? undefined
    : findRecordPendingCompletionPublication(pendingCompletionRecordFromTaskState(saved), {
      goalId: task.goalId,
      ...(attempt.kind === 'run' ? { runSlug: attempt.runSlug } : { executionId: attempt.executionId }),
    });
  if (entry !== undefined) {
    const outcome = publishAndClearPendingCompletion(clear, cwd, {
      taskName: task.name,
      goalId: entry.goal_id,
      status: entry.status,
      ...(entry.run_slug === undefined ? {} : { runSlug: entry.run_slug }),
      ...(entry.execution_id === undefined ? {} : { executionId: entry.execution_id }),
      completion: entry.completion,
      durable: true,
    });
    warnUnreadableRecord(task, result, readFailed, readError, outcome);
    return outcome;
  }

  if (result.completion === undefined || attempt === undefined) {
    const reason = result.completion === undefined ? 'missing_completion' : 'missing_attempt_identity';
    const outcome: GoalCompletionPublicationResult = { kind: 'not_applicable', reason, pendingCleared: false };
    warnUnreadableRecord(task, result, readFailed, readError, outcome);
    return outcome;
  }

  // Without a read-back there is no saved attempt to clear; the daemon will resend the saved
  // entry and deduplicate it by its deterministic eventId in the meantime.
  const outcome = publishAndClearPendingCompletion(saved === undefined ? undefined : clear, cwd, {
    taskName: task.name,
    goalId: task.goalId,
    status: saved?.status ?? 'failed',
    ...(attempt.kind === 'run' ? { runSlug: attempt.runSlug } : { executionId: attempt.executionId }),
    completion: result.completion,
    durable: saved?.completionPublicationPending === true,
  });
  warnUnreadableRecord(task, result, readFailed, readError, outcome);
  return outcome;
}

function warnUnreadableRecord(
  task: { name: string; goalId: string },
  result: { runSlug?: string },
  readFailed: boolean,
  readError: unknown,
  outcome: GoalCompletionPublicationResult,
): void {
  if (!readFailed || outcome.kind !== 'published') return;
  const detail = sanitizeSensitiveText(getErrorMessage(readError));
  warn(`Goal task ${sanitizeTerminalText(task.name)} (goal ${task.goalId}, run ${result.runSlug ?? 'unknown'}) finished and the manager was notified, but its saved record could not be read back to clear its completion publication record; the daemon resends it if the record still holds the attempt: ${detail}`);
  log.error('Reading the saved goal task record back failed', { taskName: task.name, goalId: task.goalId, error: detail });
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
  const outcome = publishAndClearPendingMark(
    (taskName, identity) => taskRunner.clearCompletionPublicationPending(taskName, identity), cwd, task, { quiet: 'delivery' });
  if (outcome.kind !== 'retry_needed') return undefined;
  const detail = outcome.error;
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

/** The usual manager warning of one failed notification that no hook side turned into the aggregated one. */
export function showSetupFailureWarning(failure: ReleasedSetupFailure): void {
  if (failure.claimed) return;
  try {
    warn(failure.managerWarning);
  } catch {
    // A failed notice must never lose the saved claim.
  }
}

export async function failInterruptedTasksWithGoalEvents(taskRunner: TaskRunner, cwd: string): Promise<number> {
  const report = (task: TaskState): void => {
    const outcome = publishAndClearPendingMark(
      (taskName, identity) => taskRunner.clearCompletionPublicationPending(taskName, identity), cwd, task);
    if (outcome.kind !== 'retry_needed') return;
    warn(`Goal task ${sanitizeTerminalText(task.name)} (goal ${task.goalId ?? 'unknown'}) was recovered as failed in .takt/tasks.yaml, but the manager was not notified: ${outcome.error}`);
    log.error('Recovered goal task completion notification failed', { taskName: task.name, goalId: task.goalId, error: outcome.error });
  };
  // #294: each stale saved PR merge task is re-checked under its clone gate before its failure is
  // saved. A task another execution holds, or whose clone check fails, stays as it is.
  if (typeof taskRunner.staleInterruptedTaskCandidates !== 'function') {
    return taskRunner.failInterruptedRunningTasks(undefined, report);
  }
  return await withStaleSwapCloneGates(taskRunner, cwd, async (saveable) =>
    taskRunner.saveInterruptedRunningTasks(saveable, report));
}
