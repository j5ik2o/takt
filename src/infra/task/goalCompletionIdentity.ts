/**
 * The pure identity half of the goal-task completion contract (#287): one attempt reference,
 * one deterministic inbox id, and the durable outbox helpers. This module has no UI, event, or
 * filesystem dependency, so the daemon's reachability graph can use it safely.
 */
import { createHash } from 'node:crypto';
import type { GoalTaskResult } from '../goals/schema.js';

export type TerminalTaskStatus = 'completed' | 'failed' | 'exceeded' | 'pr_failed';

export const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set<TerminalTaskStatus>(['completed', 'failed', 'exceeded', 'pr_failed']);

export type CompletionStatus = 'pending' | 'running' | 'completed' | 'failed' | 'exceeded' | 'pr_failed';

export type CompletionAttemptRef =
  | { readonly kind: 'run'; readonly runSlug: string }
  | { readonly kind: 'execution'; readonly executionId: string };

/** One saved, not-yet-published completion snapshot (the durable outbox entry). */
export interface PendingCompletionPublication {
  readonly goal_id: string;
  readonly status: TerminalTaskStatus;
  readonly run_slug?: string;
  readonly execution_id?: string;
  readonly completion: GoalTaskResult;
}

/** The structurally minimal task record the outbox helpers need. */
export interface PendingCompletionRecord {
  readonly goal_id?: string;
  readonly status: string;
  readonly run_slug?: string;
  readonly execution_id?: string;
  readonly completion?: GoalTaskResult;
  readonly completion_publication_pending?: true;
  readonly pending_completion_publications?: readonly PendingCompletionPublication[];
}

/** The camelCase completion fields of one saved task state (`TaskState`). */
export interface TaskStateCompletionFields {
  readonly goalId?: string;
  readonly status: string;
  readonly runSlug?: string;
  readonly executionId?: string;
  readonly completion?: GoalTaskResult;
  readonly completionPublicationPending?: true;
  readonly pendingCompletionPublications?: readonly PendingCompletionPublication[];
}

/**
 * The snake_case look of the same record, so the record helpers below can read a camelCase
 * `TaskState` (#287). Reading a task state without this mapping misses every field, which makes
 * the outbox and the legacy mark look absent.
 */
export function pendingCompletionRecordFromTaskState(task: TaskStateCompletionFields): PendingCompletionRecord {
  return {
    ...(task.goalId === undefined ? {} : { goal_id: task.goalId }),
    status: task.status,
    ...(task.runSlug === undefined ? {} : { run_slug: task.runSlug }),
    ...(task.executionId === undefined ? {} : { execution_id: task.executionId }),
    ...(task.completion === undefined ? {} : { completion: task.completion }),
    ...(task.completionPublicationPending === undefined
      ? {} : { completion_publication_pending: task.completionPublicationPending }),
    ...(task.pendingCompletionPublications === undefined
      ? {} : { pending_completion_publications: task.pendingCompletionPublications }),
  };
}

export interface CompletionAttemptIds {
  readonly runSlug?: string;
  readonly executionId?: string;
}

export interface CompletionIdentity {
  readonly goalId?: string;
  readonly status?: string;
  readonly runSlug?: string;
  readonly executionId?: string;
}

export function resolveCompletionAttemptRef(ids: CompletionAttemptIds): CompletionAttemptRef | undefined {
  if (ids.runSlug !== undefined) return { kind: 'run', runSlug: ids.runSlug };
  if (ids.executionId !== undefined) return { kind: 'execution', executionId: ids.executionId };
  return undefined;
}

export function sameCompletionAttemptRef(left: CompletionAttemptRef, right: CompletionAttemptRef): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === 'run'
    ? left.runSlug === (right as Extract<CompletionAttemptRef, { kind: 'run' }>).runSlug
    : left.executionId === (right as Extract<CompletionAttemptRef, { kind: 'execution' }>).executionId;
}

export function completionAttemptKey(attempt: CompletionAttemptRef): string {
  return attempt.kind === 'run' ? `run:${attempt.runSlug}` : `execution:${attempt.executionId}`;
}

/** The run/execution fields of an attempt, ready to spread into a saved record or event. */
export function completionAttemptFields(attempt: CompletionAttemptRef): { runSlug?: string; executionId?: string } {
  return attempt.kind === 'run' ? { runSlug: attempt.runSlug } : { executionId: attempt.executionId };
}

/** The deterministic inbox event id for one completion attempt (#170, #287). */
export function completionInboxEventId(
  inboxDir: string,
  goalId: string,
  taskName: string,
  attempt: CompletionAttemptRef,
): string {
  const tag = attempt.kind === 'run' ? 'run' : 'execution';
  const id = attempt.kind === 'run' ? attempt.runSlug : attempt.executionId;
  return `goal-completion-${createHash('sha256').update(JSON.stringify([inboxDir, goalId, taskName, tag, id])).digest('hex')}`;
}

function publicationMatches(entry: PendingCompletionPublication, identity: CompletionIdentity): boolean {
  if (identity.goalId !== undefined && entry.goal_id !== identity.goalId) return false;
  if (identity.status !== undefined && entry.status !== identity.status) return false;
  if (identity.runSlug !== undefined && entry.run_slug !== identity.runSlug) return false;
  if (identity.executionId !== undefined && entry.execution_id !== identity.executionId) return false;
  return true;
}

/** The legacy `completion_publication_pending: true` record, expressed as one outbox entry. */
export function legacyPendingCompletionPublication(record: PendingCompletionRecord): PendingCompletionPublication | undefined {
  if (record.completion_publication_pending !== true) return undefined;
  if (record.goal_id === undefined || record.completion === undefined) return undefined;
  if (!TERMINAL_TASK_STATUSES.has(record.status)) return undefined;
  if (record.run_slug === undefined && record.execution_id === undefined) return undefined;
  return {
    goal_id: record.goal_id,
    status: record.status as TerminalTaskStatus,
    ...(record.run_slug === undefined ? {} : { run_slug: record.run_slug }),
    ...(record.execution_id === undefined ? {} : { execution_id: record.execution_id }),
    completion: record.completion,
  };
}

/**
 * Every unpublished attempt of one record: the durable outbox first, then the legacy mark when
 * no outbox entry already carries the same attempt (the outbox is authoritative).
 */
export function listRecordPendingCompletionPublications(record: PendingCompletionRecord): readonly PendingCompletionPublication[] {
  const entries = [...(record.pending_completion_publications ?? [])];
  const legacy = legacyPendingCompletionPublication(record);
  if (legacy === undefined) return entries;
  const attempt = resolveCompletionAttemptRef({ runSlug: legacy.run_slug, executionId: legacy.execution_id });
  if (attempt === undefined) return entries;
  const key = completionAttemptKey(attempt);
  if (entries.some((entry) => {
    const entryAttempt = resolveCompletionAttemptRef({ runSlug: entry.run_slug, executionId: entry.execution_id });
    return entryAttempt !== undefined && completionAttemptKey(entryAttempt) === key;
  })) return entries;
  return [...entries, legacy];
}

export function findRecordPendingCompletionPublication(
  record: PendingCompletionRecord,
  identity: CompletionIdentity,
): PendingCompletionPublication | undefined {
  return listRecordPendingCompletionPublications(record).find((entry) => publicationMatches(entry, identity));
}

export function samePendingCompletionPublication(
  left: PendingCompletionPublication,
  right: PendingCompletionPublication,
): boolean {
  return left.goal_id === right.goal_id
    && left.status === right.status
    && left.run_slug === right.run_slug
    && left.execution_id === right.execution_id;
}

// ---------------------------------------------------------------------------------------------
// Typed public delivery results (#223)
// ---------------------------------------------------------------------------------------------

export type ManagerEventNotApplicableReason = 'goal_aborted' | 'goal_completed' | 'goal_deleted';

export type GoalCompletionNotApplicableReason =
  | 'not_goal_task'
  | 'missing_completion'
  | 'missing_attempt_identity'
  | ManagerEventNotApplicableReason;

export type GoalCompletionPublicationResult =
  | {
      readonly kind: 'published';
      readonly attempt: CompletionAttemptRef;
      readonly filePath: string;
      readonly pendingCleared: boolean;
      readonly clearError?: string;
    }
  | {
      readonly kind: 'not_applicable';
      readonly reason: GoalCompletionNotApplicableReason;
      readonly attempt?: CompletionAttemptRef;
      readonly pendingCleared: boolean;
      readonly clearError?: string;
    }
  | {
      readonly kind: 'retry_needed';
      readonly attempt: CompletionAttemptRef;
      readonly error: string;
      readonly hasDurablePending: boolean;
    };

export type ClearPendingCompletion = (taskName: string, identity: {
  goalId?: string;
  status: CompletionStatus;
  runSlug?: string;
  executionId?: string;
}) => unknown;

export interface CompletionPublicationEntry {
  readonly taskName: string;
  readonly goalId?: string;
  readonly status: CompletionStatus;
  readonly runSlug?: string;
  readonly executionId?: string;
  readonly completion?: GoalTaskResult;
  /** Whether this attempt is still persisted in tasks.yaml (so the daemon can resend it). */
  readonly durable?: boolean;
  /** Suppress all console warnings, or only delivery warnings when the caller reports its own retry. */
  readonly quiet?: true | 'delivery';
}

export function completionPublicationIdentity(
  entry: CompletionPublicationEntry,
  attempt: CompletionAttemptRef,
): { goalId?: string; status: CompletionStatus; runSlug?: string; executionId?: string } {
  const fields = completionAttemptFields(attempt);
  return {
    goalId: entry.goalId,
    status: entry.status,
    ...(fields.runSlug === undefined ? {} : { runSlug: fields.runSlug }),
    ...(fields.executionId === undefined ? {} : { executionId: fields.executionId }),
  };
}
