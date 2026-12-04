import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { WorkflowRestartPoint, WorkflowResumePoint } from '../../core/models/index.js';
import type { RunResumeSource } from '../../core/workflow/run/run-meta.js';
import { nowIso } from './naming.js';
import { getSelfTaskProcessIdentity } from './taskProcessIdentity.js';
import type { TaskRecord, TaskStatus } from './schema.js';
import { TASK_RESTART_POINT_KEY } from './taskExecutionSchemas.js';
import {
  TERMINAL_TASK_STATUSES,
  completionAttemptKey,
  resolveCompletionAttemptRef,
  type PendingCompletionPublication,
} from './goalCompletionIdentity.js';

export interface ResolvedTaskRetryMetadata {
  startStep?: string;
  resumePoint?: WorkflowResumePoint;
  currentIteration?: number;
  preserveExisting?: boolean;
}

export interface ExceededTaskRecordUpdates {
  completion?: import('../goals/schema.js').GoalTaskResult;
  currentStep: string;
  newMaxSteps: number;
  currentIteration: number;
  resumePoint?: WorkflowResumePoint;
  worktreePath?: string;
  branch?: string;
}

type TerminalTaskUpdates = Omit<
  Partial<TaskRecord>,
  'start_step' | 'resume_point' | 'source_resume_point' | typeof TASK_RESTART_POINT_KEY | 'exceeded_current_iteration' | 'exceeded_max_steps'
>;

type ClearedRetryTaskRecord = Omit<
  TaskRecord,
  'start_step' | 'resume_point' | 'source_resume_point' | typeof TASK_RESTART_POINT_KEY | 'exceeded_current_iteration' | 'exceeded_max_steps'
>;

interface RetryTaskRecordOptions {
  startStep?: string;
  retryNote?: string;
  resumePoint?: WorkflowResumePoint;
  workflow?: string;
  runtimeAssignment?: string;
  taskDir?: string;
  resumeSource?: RunResumeSource;
  restartPoint?: WorkflowRestartPoint;
  sourceResumePoint?: WorkflowResumePoint;
  /**
   * #294: the clone gate already held when a retry is written. The entry that re-queues takes it
   * before this write; the value is not part of the saved retry record.
   */
  cloneGate?: unknown;
}

export function matchesRunningTaskExecution(current: TaskRecord, observed: Pick<TaskRecord, 'status' | 'name' | 'goal_id' | 'execution_id' | 'owner_pid' | 'owner_start_time' | 'remote_assignment'>): boolean {
  return current.status === 'running'
    && observed.status === 'running'
    && current.name === observed.name
    && current.goal_id === observed.goal_id
    && current.execution_id === observed.execution_id
    && current.owner_pid === observed.owner_pid
    && current.owner_start_time === observed.owner_start_time
    && current.remote_assignment === undefined
    && observed.remote_assignment === undefined;
}

export function buildClaimedTaskRecord(task: TaskRecord): TaskRecord {
  const pending = preservePendingCompletionPublications(task);
  return {
    ...task,
    status: 'running',
    execution_id: randomUUID(),
    stop_request: undefined,
    started_at: nowIso(),
    owner_pid: process.pid,
    owner_start_time: getSelfTaskProcessIdentity()?.startTime ?? null,
    run_slug: undefined,
    completion: undefined,
    completion_publication_pending: undefined,
    ...outboxField(pending),
  };
}

function outboxField(
  entries: readonly PendingCompletionPublication[],
): { pending_completion_publications?: readonly PendingCompletionPublication[] } {
  return entries.length === 0 ? {} : { pending_completion_publications: entries };
}

/** Every unpublished attempt of a record, including a promoted legacy mark (#227). */
export function preservePendingCompletionPublications(task: TaskRecord): readonly PendingCompletionPublication[] {
  const entries = [...(task.pending_completion_publications ?? [])];
  const legacy = legacyEntry(task);
  if (legacy === undefined) return entries;
  if (entries.some((entry) => sameCompletionAttempt(entry, legacy))) return entries;
  return [...entries, legacy];
}

function legacyEntry(task: TaskRecord): PendingCompletionPublication | undefined {
  if (task.completion_publication_pending !== true) return undefined;
  if (task.goal_id === undefined || task.completion === undefined) return undefined;
  if (!TERMINAL_TASK_STATUSES.has(task.status)) return undefined;
  if (task.run_slug === undefined && task.execution_id === undefined) return undefined;
  return {
    goal_id: task.goal_id,
    status: task.status as PendingCompletionPublication['status'],
    ...(task.run_slug === undefined ? {} : { run_slug: task.run_slug }),
    ...(task.execution_id === undefined ? {} : { execution_id: task.execution_id }),
    completion: task.completion,
  };
}

function sameCompletionAttempt(
  left: PendingCompletionPublication,
  right: PendingCompletionPublication,
): boolean {
  const leftAttempt = resolveCompletionAttemptRef({ runSlug: left.run_slug, executionId: left.execution_id });
  const rightAttempt = resolveCompletionAttemptRef({ runSlug: right.run_slug, executionId: right.execution_id });
  return leftAttempt !== undefined && rightAttempt !== undefined
    && completionAttemptKey(leftAttempt) === completionAttemptKey(rightAttempt);
}

export function buildTerminalTaskRecord(
  task: TaskRecord,
  updates: TerminalTaskUpdates,
  retryMetadata?: ResolvedTaskRetryMetadata,
): TaskRecord {
  const nextTask = retryMetadata?.preserveExisting ? { ...task } : clearRetryMetadata(task);
  const nextRetryMetadata = retryMetadata?.preserveExisting ? undefined : retryMetadata;
  // Every terminal transition of a remote assignment releases the worker slot while keeping the
  // work location (#239): the clone stays reusable if the task is requeued later.
  const nextRemoteAssignment = updates.remote_assignment ?? nextTask.remote_assignment;

  return {
    ...nextTask,
    ...updates,
    ...(nextRemoteAssignment === undefined ? {} : {
      remote_assignment: { ...nextRemoteAssignment, retryReservation: false, retryReady: false, retryWaitUntil: undefined },
    }),
    waiting_reason: undefined,
    owner_start_time: null,
    ...(nextRetryMetadata?.startStep ? { start_step: nextRetryMetadata.startStep } : {}),
    ...(nextRetryMetadata?.resumePoint ? { resume_point: nextRetryMetadata.resumePoint } : {}),
    ...(nextRetryMetadata?.currentIteration !== undefined
      ? { exceeded_current_iteration: nextRetryMetadata.currentIteration }
      : {}),
  };
}

export function buildExceededTaskRecord(
  task: TaskRecord,
  updates: ExceededTaskRecordUpdates,
): TaskRecord {
  return {
    ...clearRetryMetadata(task),
    status: 'exceeded',
    completed_at: nowIso(),
    owner_pid: null,
    owner_start_time: null,
    failure: undefined,
    ...(updates.completion === undefined ? {} : { completion: updates.completion }),
    start_step: updates.currentStep,
    exceeded_max_steps: updates.newMaxSteps,
    exceeded_current_iteration: updates.currentIteration,
    ...(updates.resumePoint === undefined ? {} : { resume_point: updates.resumePoint }),
    ...(updates.worktreePath ? { worktree_path: updates.worktreePath } : {}),
    ...(updates.branch ? { branch: updates.branch } : {}),
  };
}

/**
 * Whether a record is a retry that resumes a run saved on this machine (#209): it has no remote
 * assignment, and it carries one of the fields that tie it to the previous run. These are the
 * same fields the remote retry-state path clears when it restarts from the original SHA.
 */
export function resumesLocalRun(task: TaskRecord): boolean {
  return task.remote_assignment === undefined
    && (task.source_run_slug !== undefined
      || task.resume_mode !== undefined
      || task.start_step !== undefined
      || task.resume_point !== undefined
      || task[TASK_RESTART_POINT_KEY] !== undefined
      || task.source_resume_point !== undefined);
}

/**
 * Adds this attempt's completion snapshot to the record's durable outbox (#287, #227). The old
 * single boolean mark is still mirrored for readers that predate the outbox; the outbox is what
 * the publication path, the daemon resend, and the late clear all use.
 */
export function appendPendingCompletionPublication(record: TaskRecord, requested?: boolean): TaskRecord {
  if (requested !== true) return record;
  if (record.goal_id === undefined || record.completion === undefined) return record;
  if (!TERMINAL_TASK_STATUSES.has(record.status)) return record;
  const attempt = resolveCompletionAttemptRef({ runSlug: record.run_slug, executionId: record.execution_id });
  if (attempt === undefined) return record;
  const entry = legacyEntry({ ...record, completion_publication_pending: true })!;
  const entries = preservePendingCompletionPublications(record);
  const next = entries.some((candidate) => sameCompletionAttempt(candidate, entry)) ? entries : [...entries, entry];
  return { ...record, completion_publication_pending: true, ...outboxField(next) };
}

/** @deprecated use `appendPendingCompletionPublication`; kept for callers that only mark a save. */
export function markNormalCompletionPublicationPending(record: TaskRecord, requested?: boolean): TaskRecord {
  return appendPendingCompletionPublication(record, requested);
}

export function buildRetryTaskRecord(
  task: TaskRecord,
  status: Extract<TaskStatus, 'pending' | 'running'>,
  options: RetryTaskRecordOptions,
): TaskRecord {
  if (options.resumePoint !== undefined && options.restartPoint !== undefined) {
    throw new Error('Retry task cannot own both resume_point and restart_point');
  }
  if (options.startStep !== undefined && options.restartPoint !== undefined) {
    throw new Error('Retry task cannot own both start_step and restart_point');
  }
  const baseTask = options.resumePoint === undefined
    ? clearRetryMetadata(task)
    : { ...task, [TASK_RESTART_POINT_KEY]: undefined };
  delete baseTask.source_run_slug;
  const taskSpecSource = options.taskDir
    ? { content: undefined, content_file: undefined, task_dir: options.taskDir }
    : {};
  const pending = preservePendingCompletionPublications(task);

  return {
    ...baseTask,
    ...(options.workflow ? { workflow: options.workflow } : {}),
    ...(options.runtimeAssignment === undefined ? {} : { runtime_assignment: options.runtimeAssignment }),
    ...taskSpecSource,
    status,
    worker_name: task.remote_assignment?.workerName,
    remote_assignment: task.remote_assignment === undefined ? undefined : { ...task.remote_assignment,
      retryReservation: status === 'pending' && task.remote_assignment.workLocation !== null,
      retryReady: false, retryWaitUntil: undefined },
    waiting_reason: undefined,
    execution_id: status === 'running' ? randomUUID() : undefined,
    stop_request: undefined,
    started_at: status === 'running' ? nowIso() : null,
    completed_at: null,
    owner_pid: status === 'running' ? process.pid : null,
    owner_start_time: status === 'running' ? getSelfTaskProcessIdentity()?.startTime ?? null : null,
    run_slug: undefined,
    completion: undefined,
    completion_publication_pending: undefined,
    ...outboxField(pending),
    ...(options.resumeSource?.sourceRunSlug
      ? { source_run_slug: options.resumeSource.sourceRunSlug }
      : {}),
    resume_mode: options.resumeSource?.resumeMode,
    failure: undefined,
    start_step: options.startStep,
    retry_note: options.retryNote,
    resume_point: options.resumePoint,
    source_resume_point: options.sourceResumePoint,
    ...(options.restartPoint === undefined
      ? {}
      : { [TASK_RESTART_POINT_KEY]: options.restartPoint }),
  };
}

export function normalizeTaskRef(taskRef: string): string {
  if (!taskRef.includes(path.sep)) {
    return taskRef;
  }

  const base = path.basename(taskRef);
  if (base.includes('_')) {
    return base.slice(base.indexOf('_') + 1);
  }

  return base;
}

export function generateTaskName(slug: string, existingNames: string[]): string {
  const base = slug || `task-${Date.now()}`;
  let candidate = base;
  let counter = 1;
  while (existingNames.includes(candidate)) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  return candidate;
}

function clearRetryMetadata(task: TaskRecord): ClearedRetryTaskRecord {
  const retryMetadataKeys = new Set<string>([
    'start_step',
    'resume_point',
    'source_resume_point',
    TASK_RESTART_POINT_KEY,
    'exceeded_current_iteration',
    'exceeded_max_steps',
  ]);
  return Object.fromEntries(
    Object.entries(task).filter(([key]) => !retryMetadataKeys.has(key)),
  ) as ClearedRetryTaskRecord;
}
