import type { TaskState } from './types.js';
import {
  findRecordPendingCompletionPublication,
  pendingCompletionRecordFromTaskState,
  publishAndClearPendingCompletion,
  type ClearPendingCompletion,
  type CompletionPublicationEntry,
  type GoalCompletionPublicationResult,
} from './goalCompletionContract.js';

export type ClearCompletionPublicationPending = ClearPendingCompletion;

function savedEntry(task: TaskState) {
  const entries = task.pendingCompletionPublications ?? [];
  const byRun = task.runSlug === undefined ? undefined
    : entries.find((entry) => entry.goal_id === task.goalId && entry.run_slug === task.runSlug);
  const byExecution = task.executionId === undefined ? undefined
    : entries.find((entry) => entry.goal_id === task.goalId && entry.execution_id === task.executionId);
  return byRun ?? byExecution ?? findRecordPendingCompletionPublication(pendingCompletionRecordFromTaskState(task), {
    ...(task.goalId === undefined ? {} : { goalId: task.goalId }),
    ...(task.runSlug === undefined ? {} : { runSlug: task.runSlug }),
    ...(task.executionId === undefined ? {} : { executionId: task.executionId }),
  });
}

/**
 * Publishes the completion of one task state through the shared typed contract (#287). The saved
 * outbox entry of the same attempt is preferred over the task's top-level fields, so a late
 * rewrite of the record cannot change which completion is delivered.
 */
export function publishGoalCompletion(cwd: string, task: TaskState): GoalCompletionPublicationResult {
  return publishAndClearPendingCompletion(undefined, cwd, publicationEntry(task));
}

/**
 * Publishes one saved completion and then clears its publication record. A failed clear never
 * undoes the publication: the daemon resends with a deterministic eventId. The caller supplies
 * the clearing function, because the worker pool's remote path holds a TaskStore rather than a
 * TaskRunner.
 */
export function publishAndClearPendingMark(
  clearMark: ClearPendingCompletion, cwd: string, task: TaskState,
  options?: { readonly quiet?: boolean },
): GoalCompletionPublicationResult {
  const entry = publicationEntry(task);
  return publishAndClearPendingCompletion(clearMark, cwd, options?.quiet === true ? { ...entry, quiet: true } : entry);
}

function publicationEntry(task: TaskState): CompletionPublicationEntry {
  const entry = savedEntry(task);
  if (entry !== undefined) {
    return {
      taskName: task.name,
      goalId: entry.goal_id,
      status: entry.status,
      ...(entry.run_slug === undefined ? {} : { runSlug: entry.run_slug }),
      ...(entry.execution_id === undefined ? {} : { executionId: entry.execution_id }),
      completion: entry.completion,
      durable: true,
    };
  }
  return {
    taskName: task.name,
    ...(task.goalId === undefined ? {} : { goalId: task.goalId }),
    status: task.status,
    ...(task.runSlug === undefined ? {} : { runSlug: task.runSlug }),
    ...(task.executionId === undefined ? {} : { executionId: task.executionId }),
    ...(task.completion === undefined ? {} : { completion: task.completion }),
    durable: task.completionPublicationPending === true,
  };
}
