/**
 * The single goal-task completion contract shared by persistence, the first notification, the
 * daemon resend, and the inbox deduplication (#287, #222, #223, #227).
 *
 * The identity half lives in `goalCompletionIdentity.ts` (pure, daemon-safe). This module adds
 * the typed delivery result and its user-facing warnings.
 */
import { saveManagerEvent, type ManagerEventInput, type ManagerEventSaveResult } from '../goals/events.js';
import type { GoalTaskResult } from '../goals/schema.js';
import { warn } from '../../shared/ui/index.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { sanitizeTerminalText } from '../../shared/utils/text.js';
import {
  completionPublicationIdentity,
  resolveCompletionAttemptRef,
  type ClearPendingCompletion,
  type CompletionAttemptRef,
  type CompletionPublicationEntry,
  type GoalCompletionPublicationResult,
  type ManagerEventNotApplicableReason,
} from './goalCompletionIdentity.js';

export * from './goalCompletionIdentity.js';

const log = createLogger('goal-completion-contract');

/** One completion manager event, carrying whichever attempt identifiers the record holds. */
export function buildGoalCompletionEventInput(
  taskName: string,
  entry: { goalId: string; runSlug?: string; executionId?: string; completion: GoalTaskResult },
): Extract<ManagerEventInput, { kind: 'completion' }> {
  return {
    kind: 'completion',
    goalId: entry.goalId,
    taskName,
    ...(entry.runSlug === undefined ? {} : { runSlug: entry.runSlug }),
    ...(entry.executionId === undefined ? {} : { executionId: entry.executionId }),
    result: entry.completion,
  };
}

/** The delivery half of the contract: one manager event save, typed and never thrown. */
export function deliverGoalCompletion(
  cwd: string,
  entry: CompletionPublicationEntry,
): ManagerEventSaveResult | { kind: 'retry_needed'; error: string } {
  try {
    const saved = saveManagerEvent(cwd, buildGoalCompletionEventInput(entry.taskName, {
      goalId: entry.goalId!,
      ...(entry.runSlug === undefined ? {} : { runSlug: entry.runSlug }),
      ...(entry.executionId === undefined ? {} : { executionId: entry.executionId }),
      completion: entry.completion!,
    }));
    // A legacy test double may still return undefined; treat that as a successful write.
    return saved ?? { kind: 'published', filePath: '' };
  } catch (error) {
    return { kind: 'retry_needed', error: sanitizeSensitiveText(getErrorMessage(error)) };
  }
}

/**
 * Turns one delivery outcome and one clear outcome into the typed publication result. The warning
 * text never claims the manager was notified for an inactive goal (#223).
 */
export function finishGoalCompletionPublication(
  entry: CompletionPublicationEntry,
  attempt: CompletionAttemptRef,
  delivery: ManagerEventSaveResult | { kind: 'retry_needed'; error: string },
  clear: { readonly ok: true } | { readonly ok: false; readonly error: string },
): GoalCompletionPublicationResult {
  if (delivery.kind === 'retry_needed') {
    if (entry.quiet === undefined) {
      warn(`Goal task ${sanitizeTerminalText(entry.taskName)} (goal ${entry.goalId ?? 'unknown'}, run ${entry.runSlug ?? 'unknown'}) was saved as ${entry.status} in .takt/tasks.yaml, but the manager was not notified: ${delivery.error}; ${entry.durable === true ? 'its completion record stays and the daemon will resend it' : 'no durable record was kept for a resend'}`);
    }
    log.error('Goal task completion notification failed', { taskName: entry.taskName, goalId: entry.goalId, error: delivery.error });
    return { kind: 'retry_needed', attempt, error: delivery.error, hasDurablePending: entry.durable === true };
  }
  if (delivery.kind === 'published') {
    if (!clear.ok) {
      if (entry.quiet !== true) {
        warn(`Goal task ${sanitizeTerminalText(entry.taskName)} (goal ${entry.goalId ?? 'unknown'}) was saved as ${entry.status} in .takt/tasks.yaml and the manager was notified, but clearing its completion publication record failed; the daemon will resend it: ${clear.error}`);
      }
      log.error('Clearing the completion publication record failed', { taskName: entry.taskName, goalId: entry.goalId, error: clear.error });
    }
    return {
      kind: 'published',
      attempt,
      filePath: delivery.filePath,
      pendingCleared: clear.ok,
      ...(clear.ok ? {} : { clearError: clear.error }),
    };
  }
  if (!clear.ok) {
    if (entry.quiet !== true) {
      warn(`Goal task ${sanitizeTerminalText(entry.taskName)} (goal ${entry.goalId ?? 'unknown'}) saved as ${entry.status} in .takt/tasks.yaml does not need a manager notice (the goal is aborted, completed, or deleted), but clearing its completion publication record failed; the daemon will clean it up: ${clear.error}`);
    }
    log.error('Clearing the inactive-goal completion publication record failed', { taskName: entry.taskName, goalId: entry.goalId, reason: delivery.reason, error: clear.error });
  } else {
    log.info('Skipped a completion notice for an inactive goal', { taskName: entry.taskName, goalId: entry.goalId, reason: delivery.reason });
  }
  return {
    kind: 'not_applicable',
    reason: delivery.reason,
    attempt,
    pendingCleared: clear.ok,
    ...(clear.ok ? {} : { clearError: clear.error }),
  };
}

/**
 * Publishes one saved completion and clears its publication record in the same call. A failed
 * clear never undoes a successful publication: the daemon resends with its deterministic eventId.
 */
export function publishAndClearPendingCompletion(
  clear: ClearPendingCompletion | undefined,
  cwd: string,
  entry: CompletionPublicationEntry,
): GoalCompletionPublicationResult {
  if (entry.goalId === undefined) {
    return { kind: 'not_applicable', reason: 'not_goal_task', pendingCleared: false };
  }
  if (entry.completion === undefined) {
    return { kind: 'not_applicable', reason: 'missing_completion', pendingCleared: false };
  }
  const attempt = resolveCompletionAttemptRef({ runSlug: entry.runSlug, executionId: entry.executionId });
  if (attempt === undefined) {
    return { kind: 'not_applicable', reason: 'missing_attempt_identity', pendingCleared: false };
  }
  const delivery = deliverGoalCompletion(cwd, entry);
  if (delivery.kind === 'retry_needed') return finishGoalCompletionPublication(entry, attempt, delivery, { ok: true });
  let clearOutcome: { ok: true } | { ok: false; error: string } = { ok: true };
  if (clear !== undefined) {
    try {
      clear(entry.taskName, completionPublicationIdentity(entry, attempt));
    } catch (error) {
      clearOutcome = { ok: false, error: sanitizeSensitiveText(getErrorMessage(error)) };
    }
  }
  return finishGoalCompletionPublication(entry, attempt, delivery, clearOutcome);
}

export type { ManagerEventNotApplicableReason };
