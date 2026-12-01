import { DaemonPersistedFiles, inspectDeletionOwner } from '../../infra/daemon/persistedFiles.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import type { PendingGoalTaskCompletion } from '../../infra/task/taskStateReader.js';
import {
  resolveCompletionAttemptRef,
  type CompletionAttemptRef,
  type CompletionPublicationEntry,
  type GoalCompletionNotApplicableReason,
  type GoalCompletionPublicationResult,
  type ManagerEventNotApplicableReason,
} from '../../infra/task/goalCompletionIdentity.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { getErrorMessage } from '../../shared/utils/error.js';

export type PendingGoalTaskCompletionWithRepository = PendingGoalTaskCompletion & {
  repositoryDirectory: string;
};

/**
 * Resends the pending goal task completions the daemon found in tasks.yaml (#170, #287), one by
 * one. The resend shares the contract's typed outcomes with the first notification: `published`
 * writes the inbox record and clears the outbox entry, `not_applicable` leaves the inbox alone
 * and clears the entry, and `retry_needed` keeps the entry and reports the error so the next tick
 * can resend it. One failure never stops the remaining completions.
 *
 * The daemon writes its own inbox record instead of calling `saveManagerEvent`, because it must
 * classify the goal through its watch reader (which may be a projection) rather than re-reading
 * the goal synchronously. The classification and the result type are the same as `saveManagerEvent`
 * produces (#223, review-r1 #1).
 */
export async function publishPendingGoalTaskCompletions(
  configDirectory: string,
  completions: readonly PendingGoalTaskCompletionWithRepository[],
  readGoal: (repositoryDirectory: string, goalId: string) => Promise<{ status: string; executionStatus: string }>,
  onError: (error: unknown) => void,
): Promise<GoalCompletionPublicationResult[]> {
  const files = new DaemonPersistedFiles(configDirectory);
  const outcomes: GoalCompletionPublicationResult[] = [];
  for (const completion of completions) {
    try {
      if (completion.deletion !== undefined && (await inspectDeletionOwner(completion.deletion)) !== 'dead') {
        // A live owner finishes or cancels the deletion first; an unknown owner is left
        // alone (and already reported by the watch source) instead of being waited on.
        continue;
      }
      const entry: CompletionPublicationEntry = {
        taskName: completion.name,
        goalId: completion.goalId,
        status: completion.status,
        ...(completion.runSlug === undefined ? {} : { runSlug: completion.runSlug }),
        ...(completion.executionId === undefined ? {} : { executionId: completion.executionId }),
        completion: completion.completion,
        durable: true,
      };
      const attempt = resolveCompletionAttemptRef({ runSlug: entry.runSlug, executionId: entry.executionId });
      if (attempt === undefined) continue;
      const delivery = await deliverFromWatch(completion, readGoal, files);
      if (delivery.kind === 'retry_needed') {
        // The outbox entry stays; the next watch tick retries it.
        outcomes.push({ kind: 'retry_needed', attempt, error: delivery.error, hasDurablePending: true });
        onError(new Error(delivery.error));
        continue;
      }
      let clear: { ok: true } | { ok: false; error: string } = { ok: true };
      try {
        await files.markGoalTaskCompletionPublished(completion.repositoryDirectory, {
          goalId: completion.goalId,
          taskName: completion.name,
          status: completion.status,
          ...(completion.runSlug === undefined ? {} : { runSlug: completion.runSlug }),
          ...(completion.executionId === undefined ? {} : { executionId: completion.executionId }),
        });
      } catch (error) {
        clear = { ok: false, error: sanitizeSensitiveText(getErrorMessage(error)) };
      }
      outcomes.push(finishOutcome(attempt, delivery, clear));
    } catch (error) {
      onError(error);
    }
  }
  return outcomes;
}

/** The daemon's result has the same shape as the caller's, without terminal warnings. */
function finishOutcome(
  attempt: CompletionAttemptRef,
  delivery: { kind: 'published'; filePath: string } | { kind: 'not_applicable'; reason: ManagerEventNotApplicableReason },
  clear: { ok: true } | { ok: false; error: string },
): GoalCompletionPublicationResult {
  if (delivery.kind === 'published') {
    return {
      kind: 'published',
      attempt,
      filePath: delivery.filePath,
      pendingCleared: clear.ok,
      ...(clear.ok ? {} : { clearError: clear.error }),
    };
  }
  const reason: GoalCompletionNotApplicableReason = delivery.reason;
  return {
    kind: 'not_applicable',
    reason,
    attempt,
    pendingCleared: clear.ok,
    ...(clear.ok ? {} : { clearError: clear.error }),
  };
}

/** The daemon's delivery step: the same three outcomes as `saveManagerEvent` (#223). */
async function deliverFromWatch(
  completion: PendingGoalTaskCompletionWithRepository,
  readGoal: (repositoryDirectory: string, goalId: string) => Promise<{ status: string; executionStatus: string }>,
  files: DaemonPersistedFiles,
): Promise<
  | { kind: 'published'; filePath: string }
  | { kind: 'not_applicable'; reason: 'goal_aborted' | 'goal_completed' | 'goal_deleted' }
  | { kind: 'retry_needed'; error: string }
> {
  let goal: { status: string; executionStatus: string };
  try {
    goal = await readGoal(completion.repositoryDirectory, completion.goalId);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return { kind: 'not_applicable', reason: 'goal_deleted' };
    return { kind: 'retry_needed', error: sanitizeSensitiveText(getErrorMessage(error)) };
  }
  if (goal.executionStatus === 'aborted') return { kind: 'not_applicable', reason: 'goal_aborted' };
  if (goal.status === 'completed') return { kind: 'not_applicable', reason: 'goal_completed' };
  try {
    await files.saveGoalTaskCompletion(completion.repositoryDirectory, {
      goalId: completion.goalId,
      taskName: completion.name,
      ...(completion.runSlug === undefined ? {} : { runSlug: completion.runSlug }),
      ...(completion.executionId === undefined ? {} : { executionId: completion.executionId }),
      result: completion.completion,
    });
    return { kind: 'published', filePath: '' };
  } catch (error) {
    return { kind: 'retry_needed', error: sanitizeSensitiveText(getErrorMessage(error)) };
  }
}
