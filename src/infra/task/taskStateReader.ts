import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod/v4';
import { parseYaml } from '../../shared/utils/yaml.js';
import { RemoteAssignmentSchema } from '../../core/worker-pool/remoteProtocol.js';
import { GoalTaskResultSchema, type GoalTaskResult } from '../goals/schema.js';
import { hasCode, readEntirePrivateFile } from '../daemon/privateFile.js';
import { completionAttemptKey, resolveCompletionAttemptRef } from './goalCompletionIdentity.js';

export const TASKS_FILE_NAME = 'tasks.yaml';

// 業務側の巨大な schema 依存は持ち込まず、観測に使う列だけを検証する。
const WatchTaskSchema = z.object({
  name: z.string().min(1), status: z.enum(['pending', 'running', 'completed', 'failed', 'exceeded', 'pr_failed']),
  goal_id: z.uuid().optional(), run_slug: z.string().min(1).optional(), execution_id: z.string().min(1).optional(),
  worktree_path: z.string().optional(), task_dir: z.string().optional(),
  merge_task: z.boolean().optional(), merge_until: z.enum(['prepare', 'merge']).optional(),
  pr_number: z.number().int().positive().optional(), pr_url: z.string().optional(),
  branch: z.string().optional(), base_branch: z.string().optional(),
  completion: GoalTaskResultSchema.pick({ success: true, interrupted: true, mergeOutcome: true, preparedPrHeadSha: true }).strip().optional(),
  waiting_reason: z.string().optional(), remote_assignment: RemoteAssignmentSchema.optional(),
  owner_pid: z.number().int().positive().nullable().optional(), owner_start_time: z.string().min(1).nullable().optional(),
  created_at: z.string(), started_at: z.string().nullable(), completed_at: z.string().nullable(),
});
const TasksSchema = z.object({ tasks: z.array(WatchTaskSchema) });
export type WatchTask = z.infer<typeof WatchTaskSchema>;

export async function readWatchTasks(cwd: string): Promise<readonly WatchTask[]> {
  const path = join(cwd, '.takt', TASKS_FILE_NAME);
  let stat;
  try { stat = await lstat(path); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe tasks.yaml');
  const text = await readFile(path, 'utf8');
  const watchTasks = parseYaml(text, { maxAliasCount: 0, warningPolicy: 'suppress' });
  return TasksSchema.parse(watchTasks).tasks;
}

export async function hasTaskDirectory(repositoryDirectory: string, directory: string): Promise<boolean> {
  const target = resolve(repositoryDirectory, directory);
  const tasks = await readWatchTasks(repositoryDirectory);
  return tasks.some((task) => task.task_dir !== undefined
    && resolve(repositoryDirectory, task.task_dir) === target);
}

export const WatchTaskDeletionSchema = z.object({
  id: z.uuid(),
  owner_pid: z.number().int().positive(),
  owner_start_time: z.string().min(1).optional(),
});
export type WatchTaskDeletion = z.infer<typeof WatchTaskDeletionSchema>;

/** A saved goal task completion whose manager notice is still unpublished (#170, #227). */
export interface PendingGoalTaskCompletion {
  name: string;
  goalId: string;
  status: 'completed' | 'failed' | 'exceeded' | 'pr_failed';
  completion: GoalTaskResult;
  runSlug?: string;
  executionId?: string;
  deletion?: WatchTaskDeletion;
}

/** The report record shared by the daemon's watch tick and `hasWork`: one report per unchanged record. */
export interface PendingCompletionReports {
  invalid(key: string, error: unknown): Promise<void> | void;
  valid(key: string): void;
}

const PendingGoalTaskCompletionSchema = z.object({
  name: z.string().min(1),
  status: z.enum(['completed', 'failed', 'exceeded', 'pr_failed']),
  goal_id: z.uuid(),
  completion: GoalTaskResultSchema,
  run_slug: z.string().min(1).optional(),
  execution_id: z.string().min(1).optional(),
  deletion: WatchTaskDeletionSchema.optional(),
}).refine((value) => value.run_slug !== undefined || value.execution_id !== undefined, {
  message: 'A pending completion needs a run_slug or an execution_id.',
});

/** One element of the immutable `pending_completion_publications` outbox (#227). */
const PendingOutboxEntrySchema = z.object({
  goal_id: z.uuid(),
  status: z.enum(['completed', 'failed', 'exceeded', 'pr_failed']),
  run_slug: z.string().min(1).optional(),
  execution_id: z.string().min(1).optional(),
  completion: GoalTaskResultSchema,
}).refine((value) => value.run_slug !== undefined || value.execution_id !== undefined, {
  message: 'A pending completion publication needs a run_slug or an execution_id.',
});

function recordName(record: unknown, index: number): string {
  if (typeof record === 'object' && record !== null && 'name' in record) {
    const name = (record as { name: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return `index-${index}`;
}

function recordDeletion(record: Record<string, unknown>): WatchTaskDeletion | undefined {
  const parsed = WatchTaskDeletionSchema.safeParse(record.deletion);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Reads every unpublished goal task completion from tasks.yaml (#287): the durable outbox of any
 * record (terminal or not), plus the promoted legacy `completion_publication_pending: true` mark
 * when no outbox entry already names the same attempt. A record without either mark is skipped
 * without its completion being parsed; an invalid entry is reported once (per unchanged content)
 * and skipped, so one bad entry never stops the valid ones in the same file. A file that cannot
 * be read at all is reported once and yields no completions.
 */
export async function readPendingGoalTaskCompletions(
  repositoryDirectory: string,
  reports: PendingCompletionReports,
): Promise<readonly PendingGoalTaskCompletion[]> {
  const path = join(repositoryDirectory, '.takt', TASKS_FILE_NAME);
  let text: string;
  try {
    const content = await readEntirePrivateFile(path);
    if (content === undefined) return [];
    text = content.toString('utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return [];
    await reports.invalid(`${path}##file`, new Error(`Cannot read pending goal task completions from ${path}: ${error instanceof Error ? error.message : String(error)}`));
    return [];
  }
  let rawTasks: unknown;
  try {
    const value = parseYaml(text, { maxAliasCount: 0, warningPolicy: 'suppress' }) as { tasks?: unknown } | null;
    if (value === null || typeof value !== 'object' || !Array.isArray(value.tasks)) {
      throw new Error('tasks.yaml does not hold a tasks list');
    }
    rawTasks = value.tasks;
  } catch (error) {
    await reports.invalid(`${path}##file`, new Error(`Cannot read pending goal task completions from ${path}: ${error instanceof Error ? error.message : String(error)}`));
    return [];
  }
  const completions: PendingGoalTaskCompletion[] = [];
  const reported = new Set<string>();
  const records = rawTasks as unknown[];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (typeof record !== 'object' || record === null) continue;
    const fields = record as Record<string, unknown>;
    const name = recordName(record, index);
    const goalId = typeof fields.goal_id === 'string' ? fields.goal_id : undefined;
    const deletion = recordDeletion(fields);
    const attempts = new Set<string>();

    const reportInvalid = async (stampSource: unknown, error: Error): Promise<void> => {
      const stamp = createHash('sha256').update(JSON.stringify(stampSource)).digest('hex');
      const key = `${path}#${name}#${stamp}`;
      if (reported.has(key)) return;
      reported.add(key);
      await reports.invalid(key, error);
    };

    if (Array.isArray(fields.pending_completion_publications)) {
      for (const element of fields.pending_completion_publications) {
        const parsed = PendingOutboxEntrySchema.safeParse(element);
        if (!parsed.success || parsed.data.goal_id !== goalId) {
          await reportInvalid(element, new Error(`Skipped an invalid pending completion publication in ${path} for task ${name}: the entry must name the task goal and carry a run_slug or execution_id.`));
          continue;
        }
        const attempt = resolveCompletionAttemptRef({ runSlug: parsed.data.run_slug, executionId: parsed.data.execution_id });
        if (attempt === undefined) continue;
        const key = completionAttemptKey(attempt);
        if (attempts.has(key)) continue;
        attempts.add(key);
        reports.valid(`${path}#${name}#${key}`);
        completions.push({
          name,
          goalId: parsed.data.goal_id,
          status: parsed.data.status,
          completion: parsed.data.completion,
          ...(parsed.data.run_slug === undefined ? {} : { runSlug: parsed.data.run_slug }),
          ...(parsed.data.execution_id === undefined ? {} : { executionId: parsed.data.execution_id }),
          ...(deletion === undefined ? {} : { deletion }),
        });
      }
    }

    if (fields.completion_publication_pending !== true) continue;
    const parsedLegacy = PendingGoalTaskCompletionSchema.safeParse(record);
    if (!parsedLegacy.success) {
      await reportInvalid(record, new Error(`Skipped an invalid pending goal task completion in ${path} for task ${name}: ${parsedLegacy.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`));
      continue;
    }
    const legacyAttempt = resolveCompletionAttemptRef({
      runSlug: parsedLegacy.data.run_slug,
      executionId: parsedLegacy.data.execution_id,
    });
    const legacyKey = legacyAttempt === undefined ? undefined : completionAttemptKey(legacyAttempt);
    if (legacyKey !== undefined && attempts.has(legacyKey)) continue;
    if (legacyKey !== undefined) {
      attempts.add(legacyKey);
      reports.valid(`${path}#${name}#${legacyKey}`);
    }
    completions.push({
      name: parsedLegacy.data.name,
      goalId: parsedLegacy.data.goal_id,
      status: parsedLegacy.data.status,
      completion: parsedLegacy.data.completion,
      ...(parsedLegacy.data.run_slug === undefined ? {} : { runSlug: parsedLegacy.data.run_slug }),
      ...(parsedLegacy.data.execution_id === undefined ? {} : { executionId: parsedLegacy.data.execution_id }),
      ...(parsedLegacy.data.deletion === undefined ? {} : { deletion: parsedLegacy.data.deletion }),
    });
  }
  return completions;
}
