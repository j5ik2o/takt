import { randomUUID } from 'node:crypto';
import type { WatchObservation } from '../../core/daemon/events.js';
import { TaskStore } from '../../infra/task/store.js';
import { getTaskProcessIdentity } from '../../infra/task/taskProcessIdentity.js';
import { withGoalExecutionLock } from '../../infra/goals/execution-lock.js';
import { saveManagerEvent } from '../../infra/goals/events.js';
import type { GoalTaskResult } from '../../infra/goals/schema.js';
import type { PendingCompletionPublication } from '../../infra/task/goalCompletionIdentity.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';

const log = createLogger('reconcile-lost-run');

function recordedProcessLost(pid: number, startTime: string | null): boolean {
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  if (startTime === null) return false;
  const actual = getTaskProcessIdentity(pid);
  return actual !== undefined && actual.startTime !== startTime;
}

function attemptKey(runSlug: unknown, executionId: unknown): string | undefined {
  return typeof runSlug === 'string' ? `run:${runSlug}`
    : typeof executionId === 'string' ? `execution:${executionId}` : undefined;
}

export function reconcileLostRun(observation: Extract<WatchObservation, { kind: 'run_process_lost' }>, signal: AbortSignal): boolean {
  const { task: reference } = observation;
  const failureReason = 'Execution process stopped before saving its result';
  const result: GoalTaskResult = { success: false, interrupted: true, workflowResult: 'error', failureReason,
    shaUnavailableReason: failureReason };
  let recovered = false;
  let written = false;
  let releaseError: unknown;
  let resolvedExecutionId: string | undefined;
  try {
    withGoalExecutionLock(reference.repositoryDirectory, () => {
      new TaskStore(reference.repositoryDirectory).update((current) => {
        signal.throwIfAborted();
        const task = current.tasks.find((task) => task.name === reference.taskName);
        if (task === undefined || task.status !== 'running' || task.goal_id !== reference.goalId || task.run_slug !== reference.runSlug
          || task.execution_id !== reference.executionId || task.owner_pid !== observation.pid || (task.owner_start_time ?? null) !== observation.startTime
          || !recordedProcessLost(observation.pid, observation.startTime)) return undefined;
        recovered = true;
        // A task that died before its execution was recorded has no attempt identifier yet;
        // give it one so the pending completion is valid and the daemon can resend the notice (#170).
        resolvedExecutionId = task.execution_id ?? (task.run_slug === undefined ? randomUUID() : undefined);
        return { tasks: current.tasks.map((value) => value !== task ? value : {
          ...value, status: 'failed' as const, completed_at: new Date().toISOString(), owner_pid: null, owner_start_time: null,
          failure: { error: failureReason }, completion: result,
          completion_publication_pending: true as const,
          pending_completion_publications: appendLostRunPublication(value, task, reference.goalId, result, resolvedExecutionId),
          ...(resolvedExecutionId === undefined || resolvedExecutionId === task.execution_id
            ? {} : { execution_id: resolvedExecutionId }),
        }) };
      }, { onWritten: () => { written = true; } });
    });
  } catch (error) {
    if (!written) throw error;
    // The reconciliation is saved in tasks.yaml; a lock release failure after the write must
    // not lose it (#169). The event is still saved below, and the release failure is thrown
    // only afterwards, so the caller sees the failure without losing the recovery.
    releaseError = error;
  }
  if (!recovered) return false;
  const executionId = reference.executionId ?? resolvedExecutionId;
  const delivery = deliverLostRunCompletion(reference, executionId, result);
  if (delivery.kind === 'retry_needed') {
    if (releaseError !== undefined) {
      throw new AggregateError([new Error(delivery.error), releaseError],
        'Lost-run completion notification and lock release both failed');
    }
    log.error('Lost-run completion notification failed; the daemon will resend it', {
      taskName: reference.taskName, goalId: reference.goalId, error: delivery.error,
    });
    return true;
  }
  clearLostRunPublication(reference.repositoryDirectory, reference.taskName, reference.goalId, reference.runSlug, executionId);
  if (releaseError !== undefined) throw releaseError;
  return true;
}

function appendLostRunPublication(
  value: { readonly pending_completion_publications?: readonly PendingCompletionPublication[] },
  task: { readonly run_slug?: string; readonly execution_id?: string },
  goalId: string,
  completion: GoalTaskResult,
  executionId: string | undefined,
): PendingCompletionPublication[] {
  const entries = [...(value.pending_completion_publications ?? [])];
  const entry: PendingCompletionPublication = {
    goal_id: goalId,
    status: 'failed',
    ...(task.run_slug === undefined ? {} : { run_slug: task.run_slug }),
    ...(executionId === undefined ? {} : { execution_id: executionId }),
    completion,
  };
  const attempt = attemptKey(task.run_slug, executionId);
  const exists = entries.some((candidate) => attemptKey(candidate.run_slug, candidate.execution_id) === attempt);
  return exists ? entries : [...entries, entry];
}

function deliverLostRunCompletion(
  reference: Extract<WatchObservation, { kind: 'run_process_lost' }>['task'],
  executionId: string | undefined,
  result: GoalTaskResult,
): { kind: 'published' } | { kind: 'not_applicable' } | { kind: 'retry_needed'; error: string } {
  try {
    saveManagerEvent(reference.repositoryDirectory, { kind: 'completion', goalId: reference.goalId,
      taskName: reference.taskName, runSlug: reference.runSlug,
      ...(executionId === undefined ? {} : { executionId }), result });
    return { kind: 'published' };
  } catch (error) {
    // A corrupt goal.json or a full disk is retryable; the outbox entry stays.
    return { kind: 'retry_needed', error: getErrorMessage(error) };
  }
}

function clearLostRunPublication(
  repositoryDirectory: string,
  taskName: string,
  goalId: string,
  runSlug: string | undefined,
  executionId: string | undefined,
): void {
  try {
    new TaskStore(repositoryDirectory).update((current) => {
      let changed = false;
      const tasks = current.tasks.map((task) => {
        if (task.name !== taskName || task.goal_id !== goalId || task.deletion !== undefined) return task;
        const outbox = task.pending_completion_publications ?? [];
        const attempt = attemptKey(runSlug, executionId);
        const retained = outbox.filter((entry) => (
          entry.goal_id !== goalId || entry.status !== 'failed'
          || attemptKey(entry.run_slug, entry.execution_id) !== attempt
        ));
        const legacyClears = task.completion_publication_pending === true
          && attemptKey(task.run_slug, task.execution_id) === attemptKey(runSlug, executionId);
        if (retained.length === outbox.length && !legacyClears) return task;
        changed = true;
        return {
          ...task,
          completion_publication_pending: legacyClears ? undefined : task.completion_publication_pending,
          pending_completion_publications: retained.length === 0 ? undefined : retained,
        };
      });
      return changed ? { tasks } : undefined;
    });
  } catch (error) {
    log.error('Clearing the completion publication record after a lost-run notification failed; the daemon will resend it', {
      taskName, goalId, error: getErrorMessage(error),
    });
  }
}
