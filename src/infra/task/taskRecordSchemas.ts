import { z } from 'zod/v4';
import { GoalTaskResultSchema } from '../goals/schema.js';
import { isValidTaskDir } from '../../shared/utils/taskPaths.js';
import { TaskExecutionConfigObjectSchema } from './taskExecutionSchemas.js';
import { buildTaskSchema, serializeTaskConfig } from './taskConfigSerialization.js';
import { RUN_RESUME_MODES } from '../../core/workflow/run/run-meta.js';
import { boundPersistedFailureText } from '../../shared/utils/persistedFailureText.js';
import { RemoteAssignmentSchema } from '../../core/worker-pool/remoteProtocol.js';
import { RemoteArtifactsSchema } from '../../core/worker-pool/remoteExecutionProtocol.js';
import { createLogger, sanitizeTerminalText } from '../../shared/utils/index.js';
import {
  TERMINAL_TASK_STATUSES,
  completionAttemptKey,
  resolveCompletionAttemptRef,
  type PendingCompletionPublication,
} from './goalCompletionIdentity.js';

const log = createLogger('task-record-schema');

export type { PendingCompletionPublication } from './goalCompletionIdentity.js';

/**
 * The four conditions under which a `completion_publication_pending` mark is valid (#170):
 * a goal task, in a terminal status, with a saved completion and an attempt identifier.
 * Anything else is normalized away on read instead of rejecting the whole tasks.yaml.
 */
export function isValidCompletionPublicationPending(record: unknown): boolean {
  if (typeof record !== 'object' || record === null) return false;
  const value = record as Record<string, unknown>;
  return value.goal_id !== undefined
    && value.completion !== undefined
    && typeof value.status === 'string' && TERMINAL_TASK_STATUSES.has(value.status)
    && (value.run_slug !== undefined || value.execution_id !== undefined);
}

/** One immutable, not-yet-published completion snapshot inside a task record (#227). */
export const PendingCompletionPublicationSchema = z.object({
  goal_id: z.uuid(),
  status: z.enum(['completed', 'failed', 'exceeded', 'pr_failed']),
  run_slug: z.string().min(1).optional(),
  execution_id: z.string().min(1).optional(),
  completion: GoalTaskResultSchema,
}).refine(
  (value) => value.run_slug !== undefined || value.execution_id !== undefined,
  { message: 'A pending completion publication needs a run_slug or an execution_id.' },
);

/**
 * Normalizes the outbox of one record: only entries of the same goal with a valid attempt are
 * kept, one per attempt. An invalid entry is dropped with a warning instead of rejecting the
 * whole tasks.yaml (#227, review-r1 #5).
 */
function normalizePendingCompletionPublications(
  value: unknown,
  goalId: string | undefined,
  taskName: unknown,
): PendingCompletionPublication[] {
  if (goalId === undefined || !Array.isArray(value)) return [];
  const kept: PendingCompletionPublication[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const parsed = PendingCompletionPublicationSchema.safeParse(raw);
    if (!parsed.success || parsed.data.goal_id !== goalId) {
      log.warn(`Dropping an invalid pending completion publication for task ${sanitizeTerminalText(String(taskName))}: it must name this goal and carry a run_slug or execution_id.`);
      continue;
    }
    const attempt = resolveCompletionAttemptRef({ runSlug: parsed.data.run_slug, executionId: parsed.data.execution_id });
    if (attempt === undefined) continue;
    const key = completionAttemptKey(attempt);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({
      goal_id: parsed.data.goal_id,
      status: parsed.data.status,
      ...(parsed.data.run_slug === undefined ? {} : { run_slug: parsed.data.run_slug }),
      ...(parsed.data.execution_id === undefined ? {} : { execution_id: parsed.data.execution_id }),
      completion: parsed.data.completion,
    });
  }
  return kept;
}

export const TaskStatusSchema = z.enum(['pending', 'running', 'completed', 'failed', 'exceeded', 'pr_failed']);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskFailureSchema = z.object({
  step: z.string().optional(),
  // Bounded (not rejected) so an oversized upstream error normalizes instead of
  // breaking existing tasks.yaml records on read. See issue #1273.
  error: z.string().min(1).transform(boundPersistedFailureText),
  last_message: z.string().optional(),
  retryable: z.boolean().optional(),
}).strict();
export type TaskFailure = z.infer<typeof TaskFailureSchema>;

const TaskRecordObjectSchema = buildTaskSchema(
  TaskExecutionConfigObjectSchema.extend({
    name: z.string().min(1),
    status: TaskStatusSchema,
    deletion: z.object({
      remote_ack: z.boolean().optional(),
      remote_retained: z.boolean().optional(),
      id: z.string().uuid(),
      owner_pid: z.number().int().positive(),
      owner_start_time: z.string().min(1).optional(),
    }).optional(),
    slug: z.string().optional(),
    run_slug: z.string().min(1).optional(),
    execution_id: z.string().min(1).optional(),
    worker_name: z.string().min(1).optional(),
    remote_assignment: RemoteAssignmentSchema.optional(),
    remote_artifacts: RemoteArtifactsSchema.optional(),
    assignment_generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    waiting_reason: z.string().min(1).optional(),
    stop_request: z.object({
      execution_id: z.string().min(1),
      requested_at: z.iso.datetime(),
    }).strict().optional(),
    source_run_slug: z.string().min(1).optional(),
    resume_mode: z.enum(RUN_RESUME_MODES).optional(),
    summary: z.string().optional(),
    worktree_path: z.string().optional(),
    pr_url: z.string().optional(),
    content: z.string().min(1).optional(),
    content_file: z.string().min(1).optional(),
    task_dir: z.string().optional(),
    created_at: z.string().min(1),
    started_at: z.string().nullable(),
    completed_at: z.string().nullable(),
    owner_pid: z.number().int().positive().nullable().optional(),
    owner_start_time: z.string().min(1).nullable().optional(),
    failure: TaskFailureSchema.optional(),
    completion: GoalTaskResultSchema.optional(),
    completion_publication_pending: z.unknown().optional(),
    pending_completion_publications: z.unknown().optional(),
    auto_requeue_count: z.number().int().min(0).optional(),
  }),
).superRefine((value, ctx) => {
  const sourceFields = [value.content, value.content_file, value.task_dir].filter((field) => field !== undefined);
  if (sourceFields.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['content'],
      message: 'Either content, content_file, or task_dir is required.',
    });
  }
  if (sourceFields.length > 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['content'],
      message: 'Exactly one of content, content_file, or task_dir must be set.',
    });
  }
  if (value.task_dir !== undefined && !isValidTaskDir(value.task_dir)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['task_dir'],
      message: 'task_dir must match .takt/tasks/<slug> format.',
    });
  }
  if (value.source_run_slug !== undefined && value.resume_mode === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['resume_mode'],
      message: 'resume_mode is required when source_run_slug is set.',
    });
  }

  const hasFailure = value.failure !== undefined;
  const hasOwnerPid = typeof value.owner_pid === 'number';
  if (value.owner_start_time != null && (value.status !== 'running' || !hasOwnerPid)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['owner_start_time'],
      message: 'owner_start_time requires a running task with owner_pid.',
    });
  }

  if (value.status === 'pending') {
    if (value.started_at !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'Pending task must not have started_at.',
      });
    }
    if (value.completed_at !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'Pending task must not have completed_at.',
      });
    }
    if (hasFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['failure'],
        message: 'Pending task must not have failure.',
      });
    }
    if (hasOwnerPid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['owner_pid'],
        message: 'Pending task must not have owner_pid.',
      });
    }
  }

  if (value.status === 'running') {
    if (value.started_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'Running task requires started_at.',
      });
    }
    if (value.completed_at !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'Running task must not have completed_at.',
      });
    }
    if (hasFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['failure'],
        message: 'Running task must not have failure.',
      });
    }
  }

  if (value.status === 'completed') {
    if (value.started_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'Completed task requires started_at.',
      });
    }
    if (value.completed_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'Completed task requires completed_at.',
      });
    }
    if (hasFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['failure'],
        message: 'Completed task must not have failure.',
      });
    }
    if (hasOwnerPid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['owner_pid'],
        message: 'Completed task must not have owner_pid.',
      });
    }
  }

  if (value.status === 'failed') {
    const isUnstartedGoalFailure = value.goal_id !== undefined
      && value.failure?.retryable === false
      && value.started_at === null
      && value.completed_at === null;
    if (value.started_at === null && !isUnstartedGoalFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'Failed task requires started_at.',
      });
    }
    if (value.completed_at === null && !isUnstartedGoalFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'Failed task requires completed_at.',
      });
    }
    if (!hasFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['failure'],
        message: 'Failed task requires failure.',
      });
    }
    if (hasOwnerPid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['owner_pid'],
        message: 'Failed task must not have owner_pid.',
      });
    }
  }

  if (value.status === 'exceeded') {
    if (value.started_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'Exceeded task requires started_at.',
      });
    }
    if (value.completed_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'Exceeded task requires completed_at.',
      });
    }
    if (hasFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['failure'],
        message: 'Exceeded task must not have failure.',
      });
    }
    if (hasOwnerPid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['owner_pid'],
        message: 'Exceeded task must not have owner_pid.',
      });
    }
    const hasExceededMax = value.exceeded_max_steps !== undefined;
    const hasExceededIter = value.exceeded_current_iteration !== undefined;
    if (hasExceededMax !== hasExceededIter) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['exceeded_max_steps'],
        message: 'exceeded_max_steps and exceeded_current_iteration must both be set or both be absent.',
      });
    }
  }

  if (value.status === 'pr_failed') {
    if (value.started_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'PR-failed task requires started_at.',
      });
    }
    if (value.completed_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'PR-failed task requires completed_at.',
      });
    }
    if (hasOwnerPid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['owner_pid'],
        message: 'PR-failed task must not have owner_pid.',
      });
    }
  }
});

/**
 * The read-side record shape: a single object type whose mark is `true` when present.
 * The transform below returns this shape on both paths, so readers and writers never
 * face a union of a with-mark record and a without-mark record.
 */
export type TaskRecord =
  Omit<z.infer<typeof TaskRecordObjectSchema>, 'completion_publication_pending' | 'pending_completion_publications'> & {
    completion_publication_pending?: true;
    pending_completion_publications?: readonly PendingCompletionPublication[];
  };

export const TaskRecordSchema = TaskRecordObjectSchema.transform((value): TaskRecord => {
  const mark = value.completion_publication_pending;
  const {
    completion_publication_pending: _dropped,
    pending_completion_publications: rawOutbox,
    ...rest
  } = value;
  void _dropped;
  const outbox = normalizePendingCompletionPublications(rawOutbox, value.goal_id, value.name);
  const outboxFields = outbox.length === 0 ? {} : { pending_completion_publications: outbox };
  if (mark === true && isValidCompletionPublicationPending(value)) {
    return { ...rest, ...outboxFields, completion_publication_pending: true };
  }
  if (mark !== undefined) {
    log.warn(`Dropping invalid completion_publication_pending for task ${sanitizeTerminalText(String(value.name))}: the mark is only valid on a terminal goal task with a completion and a run_slug or execution_id.`);
  }
  return { ...rest, ...outboxFields };
});

export const TasksFileSchema = z.object({
  tasks: z.array(TaskRecordSchema),
});
export type TasksFileData = z.infer<typeof TasksFileSchema>;

export function serializeTaskRecord(record: TaskRecord): Record<string, unknown> {
  return serializeTaskConfig(record as Record<string, unknown>);
}

export function serializeTasksFileData(state: TasksFileData): { tasks: Record<string, unknown>[] } {
  return {
    tasks: state.tasks.map(serializeTaskRecord),
  };
}
