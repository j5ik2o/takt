import { TaskRecordSchema, type TaskFileData, type TaskRecord, type TaskFailure } from './schema.js';
import type { TaskInfo, TaskResult, TaskState } from './types.js';
import { resolveTaskContent, toTaskInfo, toTaskState } from './mapper.js';
import { cleanupTaskSpecDirectory, prepareTaskSpecDirectory, type PreparedTaskSpecDirectory } from './enqueueService.js';
import { TaskStore, type TaskUpdateOutcome } from './store.js';
import { isFileLockTimeoutError } from '../fs/file-lock.js';
import { firstLine, nowIso } from './naming.js';
import { slugify } from '../../shared/utils/slug.js';
import { isProcessAlive, isStaleRunningTask } from './process.js';
import { readRetryMetadataByRunSlug } from '../../core/workflow/run/retry-metadata.js';
import {
  buildClaimedTaskRecord,
  type ResolvedTaskRetryMetadata,
  buildTerminalTaskRecord,
  generateTaskName,
  appendPendingCompletionPublication,
  matchesRunningTaskExecution,
} from './taskRecordMutations.js';
import { resolveCompletionAttemptRef, sameCompletionAttemptRef } from './goalCompletionContract.js';
import { findActiveTaskTargetConflict, findRunningTaskTargetConflict } from './activeTaskTarget.js';
import { TASK_RESTART_POINT_KEY, MERGE_CLONE_OPERATION_ID_PATTERN } from './taskExecutionSchemas.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { getErrorMessage } from '../../shared/utils/error.js';
import { createLogger } from '../../shared/utils/debug.js';

const log = createLogger('task-lifecycle');
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { parseGitHubPullRequestTarget } from '../github/pull-request-target.js';
import type { Goal } from '../goals/schema.js';
import { GoalStore } from '../goals/store.js';
import { isGoalPaused } from '../goals/state.js';
import { withGoalExecutionLock } from '../goals/execution-lock.js';
import { PrivateFileLockTimeoutError } from '../../shared/utils/private-file-lock.js';
import { isPublishedPrivateArtifactError } from '../../shared/utils/private-file.js';
import type { GoalTaskSetupGuard } from './goalTaskSetupGuard.js';
import type { MergeMethod } from '../../core/models/config-types.js';
import type { PrExecutionContext } from '../../core/workflow/system/pr-execution-context.js';
import { getSelfTaskProcessIdentity, getTaskProcessIdentity } from './taskProcessIdentity.js';
import { assertTaskStopHandled } from './taskStop.js';

export interface PrMergeTaskInput {
  prNumber: number; headBranch: string; baseBranch: string; headSha: string;
  prUrl?: string;
  headRepositoryUrl: string; headRepositoryPushUrls: readonly string[];
  until?: 'prepare' | 'merge';
  workflow: string; method: MergeMethod; worktreePath: string;
  threatCheckMaxDiffBytes: number;
  concurrency?: number;
  /** #294: the caller's clone gate lease; the direct entry takes it before the first store write. */
  gateLease?: unknown;
  /** #294: the sibling journal name of the planned clone; a new task refuses a used path. */
  plannedJournalPath?: string;
}

export type TaskClaimLockFailureCode = 'ENOSPC' | 'TIMEOUT';
/** The lock a claim could not take: `tasks.yaml.lock`, or `goal-execution.lock` held around it. */
export type TaskClaimLock = 'tasks.yaml' | 'goal-execution';

export class TaskClaimLockAcquisitionError extends Error {
  readonly lock: TaskClaimLock;

  constructor(
    message: string,
    readonly code: TaskClaimLockFailureCode,
    options?: ErrorOptions & { lock?: TaskClaimLock },
  ) {
    super(message, options);
    this.lock = options?.lock ?? 'tasks.yaml';
  }
}

export type TaskClaimResult =
  | { kind: 'claimed'; task: TaskInfo }
  | { kind: 'failed'; task: TaskState }
  | { kind: 'declined' };

function formatGoalList(items: readonly string[]): string {
  return items.map((item) => `- ${item.replace(/\r?\n/g, '\n  ')}`).join('\n');
}

/**
 * #294: a new merge task starts from a planned clone that is really unused. The entry already
 * holds the clone gate of the planned path, so this checks that the path, its journal, a running
 * task's reservation of it, and a journal left by an earlier failed attempt are all absent.
 */
function assertPlannedPrMergeCloneUnused(
  input: PrMergeTaskInput, tasks: readonly TaskRecord[], record: TaskRecord,
): void {
  const planned = normalizeClonePath(input.worktreePath);
  if (existsSync(input.worktreePath)) {
    throw new Error(`Planned PR merge clone path is already in use: ${input.worktreePath}`);
  }
  if (input.plannedJournalPath !== undefined && existsSync(input.plannedJournalPath)) {
    throw new Error(`Planned PR merge clone journal already exists: ${input.plannedJournalPath}`);
  }
  const reserved = tasks.find((task) => task.name !== record.name && task.worktree_path !== undefined
    && normalizeClonePath(task.worktree_path) === planned);
  if (reserved !== undefined) {
    throw new Error(`Planned PR merge clone path is saved by task ${reserved.name}`);
  }
}

/** The same path comparison everywhere: both sides are resolved against the working directory. */
export function normalizeClonePath(clonePath: string): string {
  return resolvePath(clonePath);
}

function matchesInterruptedCandidate(current: TaskRecord, candidate: TaskRecord): boolean {
  return matchesRunningTaskExecution(current, candidate)
    && (current.merge_task === true) === (candidate.merge_task === true)
    && (candidate.merge_task !== true || (
      current.worktree_path === candidate.worktree_path
      && current.merge_clone_prepared === candidate.merge_clone_prepared
      && current.merge_clone_prepared_operation_id === candidate.merge_clone_prepared_operation_id
    ));
}

/**
 * The store-only body of TaskLifecycleService.clearCompletionPublicationPending (#170, #195-#197).
 * Callers that hold a TaskStore but no TaskLifecycleService (RemoteTaskLifecycle) clear the mark
 * through this function, so the identity check stays in one place.
 */
export function clearCompletionPublicationPendingFromStore(
  store: TaskStore,
  taskName: string,
  identity: { goalId?: string; status: TaskRecord['status']; runSlug?: string; executionId?: string },
): TaskRecord | undefined {
  let cleared: TaskRecord | undefined;
  store.update((current) => {
    let changed = false;
    const tasks = current.tasks.map((task) => {
      if (task.name !== taskName || task.deletion !== undefined) return task;
      const next = removeMatchingPendingCompletion(task, identity);
      if (next === undefined) return task;
      changed = true;
      cleared = next;
      return next;
    });
    return changed ? { tasks } : undefined;
  });
  return cleared;
}

/**
 * Removes exactly the outbox entry of one attempt, and the legacy mark when it names the same
 * attempt. The task status is deliberately not compared: a late clear must still find its own
 * entry after a requeue moved the task back to `pending` (#227).
 */
function removeMatchingPendingCompletion(
  task: TaskRecord,
  identity: { goalId?: string; status: TaskRecord['status']; runSlug?: string; executionId?: string },
): TaskRecord | undefined {
  const outbox = task.pending_completion_publications ?? [];
  const identityAttempt = resolveCompletionAttemptRef({ runSlug: identity.runSlug, executionId: identity.executionId });
  const retained = outbox.filter((entry) => {
    if (entry.goal_id !== identity.goalId || entry.status !== identity.status) return true;
    const entryAttempt = resolveCompletionAttemptRef({ runSlug: entry.run_slug, executionId: entry.execution_id });
    if (entryAttempt === undefined || identityAttempt === undefined) return true;
    return !sameCompletionAttemptRef(entryAttempt, identityAttempt);
  });
  const legacyAttempt = resolveCompletionAttemptRef({ runSlug: task.run_slug, executionId: task.execution_id });
  const legacyClears = task.completion_publication_pending === true
    && task.goal_id === identity.goalId
    && legacyAttempt !== undefined
    && identityAttempt !== undefined
    && sameCompletionAttemptRef(legacyAttempt, identityAttempt);
  if (retained.length === outbox.length && !legacyClears) return undefined;
  return {
    ...task,
    completion_publication_pending: legacyClears ? undefined : task.completion_publication_pending,
    pending_completion_publications: retained.length === 0 ? undefined : retained,
  };
}

export type ObservedExecution = Pick<TaskRecord, 'name' | 'goal_id' | 'status' | 'execution_id'
  | 'owner_pid' | 'owner_start_time' | 'remote_assignment' | 'merge_task' | 'worktree_path'
  | 'merge_clone_prepared' | 'merge_clone_prepared_operation_id'> & { status: 'running'; execution_id: string; owner_pid: number };

export type InterruptedExecutionSave =
  | (Omit<Extract<TaskUpdateOutcome, { kind: 'written' }>, 'kind'> & { kind: 'recovered' })
  | { kind: 'lost'; current: TaskRecord | undefined };

export type MarkClearOutcome =
  | (Omit<Extract<TaskUpdateOutcome, { kind: 'written' }>, 'kind' | 'record'> & { kind: 'cleared' })
  | { kind: 'already_absent' | 'kept_reserved' | 'record_missing' };

export class TaskLifecycleService {
  constructor(
    private readonly projectDir: string,
    private readonly tasksFile: string,
    private readonly store: TaskStore,
    private readonly onWarning?: (warning: string) => void,
    private readonly goalTasksOnly?: boolean,
  ) {}

  /**
   * #294: create the direct `takt merge` task. The caller holds the clone gate of the planned path
   * and passes its lease; the first store write then carries the claim of the same update, so the
   * task is never left pending or claimed without the gate its clone needs.
   */
  startPrMergeTask(input: PrMergeTaskInput & { parentTaskName?: string }, gateLease?: unknown): TaskInfo {
    return this.createPrMergeTask({ ...input, gateLease }, 'running');
  }

  enqueuePrMergeTask(input: PrMergeTaskInput & { goalId: string }): TaskInfo {
    return withGoalExecutionLock(this.projectDir, () => {
      const goal = new GoalStore(this.projectDir).getSync(input.goalId);
      if (isGoalPaused(goal) || goal.executionStatus === 'aborted' || goal.status !== 'awaiting_merge'
        || goal.pullRequest?.number !== input.prNumber || input.prUrl === undefined
        || parseGitHubPullRequestTarget(goal.pullRequest.url).url !== parseGitHubPullRequestTarget(input.prUrl).url
        || goal.branch !== input.headBranch || goal.integrationBranch !== input.baseBranch) {
        throw new Error('Goal is no longer available for this PR merge task');
      }
      return this.createPrMergeTask(input, 'pending', goal);
    });
  }

  private createPrMergeTask(
    input: PrMergeTaskInput & { parentTaskName?: string; goalId?: string; gateLease?: unknown },
    status: 'pending' | 'running', goal?: Goal,
  ): TaskInfo {
    const content = [
      `Evaluate pull request #${input.prNumber} using this workflow. Review the cumulative PR diff and record the outcome on the PR.`,
      ...(goal === undefined ? [] : [
        `Goal: ${goal.objective}`,
        ...(goal.outOfScope.length === 0 ? [] : [
          `Out of scope:\n${formatGoalList(goal.outOfScope)}`,
        ]),
        `Constraints:\n${formatGoalList(goal.constraints)}`,
        `Acceptance criteria:\n${formatGoalList(goal.acceptanceCriteria)}`,
      ]),
    ].join('\n\n');
    const ownerStartTime = getSelfTaskProcessIdentity()?.startTime ?? null;
    const state = this.store.update((current) => {
      const parent = input.parentTaskName === undefined ? undefined
        : current.tasks.find((task) => task.name === input.parentTaskName);
      if (input.parentTaskName !== undefined && (parent?.status !== 'running'
        || parent.owner_pid !== process.pid || parent.branch !== input.headBranch
        || parent.owner_start_time !== ownerStartTime
        || (parent.pr_number !== undefined && parent.pr_number !== input.prNumber)
        || parent.merge_task === true)) {
        throw new Error(`Linked merge parent task is no longer running on ${input.headBranch}`);
      }
      const slug = `merge-pr-${input.prNumber}`;
      const name = generateTaskName(slug, current.tasks.map((task) => task.name));
      const record = TaskRecordSchema.parse({
        name,
        slug, summary: `Merge PR #${input.prNumber}`, content,
        status, created_at: nowIso(), started_at: status === 'running' ? nowIso() : null, completed_at: null,
        owner_pid: status === 'running' ? process.pid : null,
        owner_start_time: status === 'running' ? ownerStartTime : null,
        ...(input.goalId === undefined ? {} : { goal_id: input.goalId }),
        worktree: true, worktree_path: input.worktreePath,
        source: 'pr_review', pr_number: input.prNumber, branch: input.headBranch,
        ...(input.prUrl === undefined ? {} : { pr_url: input.prUrl }),
        base_branch: input.baseBranch, workflow: input.workflow,
        merge_task: true, merge_method: input.method,
        merge_until: input.until,
        merge_threat_check_max_diff_bytes: input.threatCheckMaxDiffBytes,
        merge_concurrency: input.concurrency,
        merge_head_repository_url: input.headRepositoryUrl,
        merge_head_repository_push_urls: input.headRepositoryPushUrls,
        merge_initial_head_sha: input.headSha,
        // #294: a new task never reuses or replaces an occupied clone, so it starts unprepared and
        // with no swap record at all; the swap it performs writes its own operation ID later.
        merge_clone_prepared: false,
        auto_pr: false, should_publish_branch_to_origin: false,
      });
      assertPlannedPrMergeCloneUnused(input, current.tasks, record);
      const conflict = findActiveTaskTargetConflict(
        current.tasks.filter((task) => task.name !== parent?.name), record,
      );
      if (conflict) throw conflict;
      return { tasks: [...current.tasks, record] };
    });
    return toTaskInfo(this.projectDir, this.tasksFile, state.tasks[state.tasks.length - 1]!);
  }

  clearCompletedPrMergeWorktree(taskName: string): void {
    this.store.update((current) => ({ tasks: current.tasks.map((task) =>
      task.name === taskName && task.merge_task === true && task.status === 'completed'
        ? { ...task, worktree_path: undefined } : task),
    }));
  }

  /**
   * #294: save the failure of one running attempt. The same store update compares the saved status
   * and execution ID as the failure is written, so a failure for an attempt that already ended or
   * was replaced is never recorded on another attempt.
   */
  failRunningTaskExecution(
    taskName: string,
    executionId: string | undefined,
    reason: string,
  ): TaskState | undefined {
    const failure = { error: reason };
    let failedRecord: TaskRecord | undefined;
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName);
      if (index === -1) return undefined;
      const task = current.tasks[index]!;
      // #294: a caller that names no execution may save only when the stored record names none
      // either; it never replaces the state of another attempt that has one.
      if (task.status !== 'running' || task.execution_id !== executionId) return undefined;
      const failed = appendPendingCompletionPublication(buildTerminalTaskRecord(task, {
        status: 'failed',
        completed_at: nowIso(),
        owner_pid: null,
        failure,
        ...(task.goal_id === undefined ? {} : {
          ...(task.run_slug === undefined && task.execution_id === undefined
            ? { run_slug: `setup-${randomUUID()}` } : {}),
          completion: {
            success: false, interrupted: false, workflowResult: 'aborted',
            branch: task.branch, failureReason: reason, mergeOutcome: 'unresolved',
          },
        }),
      }), task.goal_id !== undefined);
      failedRecord = failed;
      const tasks = [...current.tasks];
      tasks[index] = failed;
      return { tasks };
    });
    return failedRecord === undefined ? undefined : toTaskState(this.tasksFile, failedRecord);
  }

  /**
   * #294: persist `merge_clone_prepared` for the running task. Without `operation` this is the
   * initial clone path: the flag becomes true and carries no swap operation. With `operation` the
   * same store update checks the saved running execution, PR and clone path, accepts only `false`,
   * an unset value, or the same operation's `true`, writes the flag and the operation ID together,
   * and reads the same record back from this process's own read of the store.
   */
  recordPrMergeClonePrepared(
    taskName: string,
    operation?: {
      readonly operationId: string; readonly prNumber: number; readonly cwd: string; readonly executionId?: string;
      /**
       * #294: the swap intent the running attempt wrote under the gate. Only an unprepared value
       * that equals it is replaced; a value left by an earlier attempt is never overwritten.
       */
      readonly swapIntentOperationId?: string;
    },
  ): { readonly prepared: boolean; readonly operationId: string | undefined } {
    if (operation === undefined) {
      // #294: the initial clone is recorded as prepared only by the running attempt that owns it,
      // and only while its own record still says it is not prepared.
      let written: string | undefined;
      this.store.update((current) => {
        const index = current.tasks.findIndex((task) => task.name === taskName);
        const task = current.tasks[index];
        if (task?.status !== 'running' || task.merge_task !== true) {
          throw new Error(`Running PR merge task not found: ${taskName}`);
        }
        if (task.merge_clone_prepared !== false) {
          throw new Error(`Clone preparation cannot be recorded for a task that is not a fresh run: ${taskName}`);
        }
        const tasks = [...current.tasks];
        tasks[index] = { ...task, merge_clone_prepared: true };
        written = '';
        return { tasks };
      });
      if (written === undefined) throw new Error(`Clone preparation record did not reach the store for ${taskName}`);
      return { prepared: true, operationId: written };
    }
    if (!MERGE_CLONE_OPERATION_ID_PATTERN.test(operation.operationId)) {
      throw new Error(`Clone swap operation ID is malformed: ${operation.operationId}`);
    }
    let written = false;
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName);
      const task = current.tasks[index];
      if (task?.status !== 'running' || task.merge_task !== true) {
        throw new Error(`Running PR merge task not found: ${taskName}`);
      }
      if (operation.executionId !== undefined && task.execution_id !== operation.executionId) {
        throw new Error(`Clone swap prepared write is for another execution of ${taskName}`);
      }
      if (task.pr_number !== operation.prNumber) {
        throw new Error(`Clone swap prepared write is for another PR of ${taskName}`);
      }
      if (task.worktree_path === undefined || normalizeClonePath(task.worktree_path) !== normalizeClonePath(operation.cwd)) {
        throw new Error(`Clone swap prepared write is for another clone path of ${taskName}`);
      }
      const savedOperationId = task.merge_clone_prepared_operation_id;
      // #294: the only unprepared value a swap may replace is the intent its own swap attempt saved
      // under the gate; a value left by an earlier attempt is never overwritten.
      const allowedPrior = savedOperationId === undefined ? task.merge_clone_prepared === false
        : task.merge_clone_prepared !== true && operation.swapIntentOperationId !== undefined
          && savedOperationId === operation.swapIntentOperationId;
      const alreadySameOperation = task.merge_clone_prepared === true && savedOperationId === operation.operationId;
      if (!alreadySameOperation && !allowedPrior) {
        throw new Error(`Clone swap prepared write conflicts with the saved value of ${taskName}`);
      }
      const tasks = [...current.tasks];
      tasks[index] = {
        ...task, merge_clone_prepared: true, merge_clone_prepared_operation_id: operation.operationId,
      };
      written = true;
      return { tasks };
    }, { onWritten: () => { written = true; } });
    if (!written) throw new Error(`Clone swap prepared write did not reach the store for ${taskName}`);
    // #294: the store's publication syncs the file and its parent directory; this read-back is the
    // same record after that durable write, so a place that cannot sync it throws and the swap
    // stays incomplete instead of pretending the write survived a crash.
    const saved = this.store.read().tasks.find((task) => task.name === taskName);
    if (saved?.merge_clone_prepared !== true || saved.merge_clone_prepared_operation_id !== operation.operationId) {
      throw new Error(`Clone swap prepared record could not be read back for ${taskName}`);
    }
    return { prepared: true, operationId: saved.merge_clone_prepared_operation_id };
  }

  recordPrMergeKnownRemoteHead(taskName: string, headSha: string): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName);
      const task = current.tasks[index];
      if (task?.status !== 'running' || task.merge_task !== true) {
        throw new Error(`Running PR merge task not found: ${taskName}`);
      }
      const tasks = [...current.tasks];
      tasks[index] = { ...task, merge_known_remote_head_sha: headSha };
      return { tasks };
    });
  }

  recordPrMergePushedHead(
    taskName: string, headSha: string, previousRemoteHeadSha: string,
    source: NonNullable<TaskFileData['merge_push_source']>,
  ): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName);
      const task = current.tasks[index];
      if ((task?.status !== 'running' && task?.status !== 'failed') || task.merge_task !== true) {
        throw new Error(`Active or failed PR merge task not found: ${taskName}`);
      }
      const tasks = [...current.tasks];
      tasks[index] = { ...task, merge_known_remote_head_sha: headSha, merge_pushed_head_sha: headSha,
        merge_push_base_head_sha: previousRemoteHeadSha, merge_push_source: source };
      return { tasks };
    });
  }

  recordCacciaPushedHead(taskName: string, headSha: string, context: PrExecutionContext): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName);
      const task = current.tasks[index];
      if (task?.status !== 'running' || task.caccia_execution_source !== 'from_pr'
        || task.merge_task === true || task.pr_number !== context.prNumber
        || task.branch !== context.headBranch) {
        throw new Error(`Matching running from_pr task not found: ${taskName}`);
      }
      const tasks = [...current.tasks];
      tasks[index] = { ...task, caccia_pushed_head: {
        headSha, baseBranch: context.baseBranch, headRepositoryUrl: context.headRepositoryUrl,
        headRepositoryPushUrls: [...context.headRepositoryPushUrls],
      } };
      return { tasks };
    });
  }

  addTask(
    content: string,
    options?: Omit<TaskFileData, 'task'> & {
      content_file?: string;
      task_dir?: string;
      worktree_path?: string;
      slug?: string;
      summary?: string;
      deduplicateActiveTargets?: boolean;
      onWritten?: () => void;
    },
  ): TaskInfo {
    const { deduplicateActiveTargets, onWritten, ...recordOptions } = options ?? {};
    const state = this.store.update((current) => {
      const slug = options?.slug ?? slugify(firstLine(content));
      const name = generateTaskName(slug, current.tasks.map((task) => task.name));
      const contentValue = options?.task_dir ? undefined : content;
      const record: TaskRecord = TaskRecordSchema.parse({
        name,
        slug,
        summary: options?.summary,
        status: 'pending',
        content: contentValue,
        created_at: nowIso(),
        started_at: null,
        completed_at: null,
        owner_pid: null,
        ...recordOptions,
      });
      if (deduplicateActiveTargets === true) {
        const conflict = findActiveTaskTargetConflict(current.tasks, record);
        if (conflict) {
          throw conflict;
        }
      }
      return { tasks: [...current.tasks, record] };
    }, { onWritten });

    const created = state.tasks[state.tasks.length - 1];
    if (!created) {
      throw new Error('Failed to create task.');
    }
    return toTaskInfo(this.projectDir, this.tasksFile, created);
  }

  /**
   * Claims up to `count` pending tasks in one tasks.yaml write. A goal task that `goalSetupGuard`
   * rejects is saved as failed instead, and passed to `onSetupFailed` after the write. The claimed
   * tasks are always returned once the write is done: an error from `onSetupFailed` is warned and
   * never escapes, and only a failure before the write becomes a retryable
   * `TaskClaimLockAcquisitionError`.
   */
  claimNextTasks(
    count: number,
    goalSetupGuard?: GoalTaskSetupGuard,
    onSetupFailed?: (task: TaskState) => void,
    excludeTaskNames?: ReadonlySet<string>,
  ): TaskInfo[] {
    return this.claimPendingTasksForClaim(count, undefined, goalSetupGuard, onSetupFailed, excludeTaskNames).claimed;
  }

  claimTask(taskName: string, workerName: string): TaskClaimResult {
    const result = this.claimPendingTasksForClaim(1, { taskName, workerName });
    if (result.claimed[0] !== undefined) return { kind: 'claimed', task: result.claimed[0] };
    if (result.failed[0] !== undefined) return { kind: 'failed', task: result.failed[0] };
    return { kind: 'declined' };
  }

  /**
   * #294: claim only the named pending tasks whose clone gates the caller already holds. The store
   * update re-checks the pending status, the deletion mark, the saved clone path and, for a saved
   * swap, that the prepared flag and its operation ID still agree. A task that no longer matches
   * stays pending for the next read; the claim never moves on to a task the caller did not name.
   */
  claimTasksForClaimedClones(
    owned: readonly { readonly taskName: string; readonly clonePath: string; readonly lease?: unknown }[],
    selection?: { readonly workerName: string },
    goalSetupGuard?: GoalTaskSetupGuard,
    onSetupFailed?: (task: TaskState) => void,
    maxCount?: number,
  ): { claimed: TaskInfo[]; failed: TaskState[] } {
    if (maxCount !== undefined && maxCount <= 0) {
      return { claimed: [], failed: [] };
    }
    const ownedByTask = new Map(owned.map((entry) => [entry.taskName, normalizeClonePath(entry.clonePath)]));
    const claimed: TaskInfo[] = [];
    const setupFailures: TaskRecord[] = [];
    const failed = new Set<string>();
    let written = false;
    let saved: { tasks: TaskRecord[] } | undefined;
    try {
      saved = withGoalExecutionLock(this.projectDir, () => this.store.update((current) => {
        const goalStore = new GoalStore(this.projectDir);
        const blockedByGoal = new Map<string, boolean>();
        const runningTasks: TaskRecord[] = current.tasks.filter((task) => task.status === 'running');
        let changed = false;
        const tasks = current.tasks.map((task) => {
          if (maxCount !== undefined && claimed.length >= maxCount) return task;
          const ownedPath = ownedByTask.get(task.name);
          if (ownedPath === undefined) return task;
          if (task.status !== 'pending' || task.deletion !== undefined || task.remote_assignment !== undefined) {
            return task;
          }
          if (task.worktree_path === undefined || normalizeClonePath(task.worktree_path) !== ownedPath) return task;
          if (task.goal_id !== undefined) {
            try {
              let blocked = blockedByGoal.get(task.goal_id);
              if (blocked === undefined) {
                const goal = goalStore.getSync(task.goal_id);
                blocked = isGoalPaused(goal) || goal.executionStatus === 'aborted';
                blockedByGoal.set(task.goal_id, blocked);
              }
              if (blocked) return task;
            } catch (error) {
              this.onWarning?.(`Cannot read goal for task ${task.name}: ${sanitizeSensitiveText(getErrorMessage(error))}`);
              return task;
            }
          }
          if (findRunningTaskTargetConflict(runningTasks, task) !== undefined) return task;
          const next = selection === undefined
            ? buildClaimedTaskRecord(task)
            : { ...buildClaimedTaskRecord(task), worker_name: selection.workerName, waiting_reason: undefined };
          let info: TaskInfo;
          try {
            info = toTaskInfo(this.projectDir, this.tasksFile, next);
          } catch (error) {
            if (task.goal_id === undefined) throw error;
            failed.add(task.name);
            const record = this.buildSetupFailedTaskRecord(task, next, sanitizeSensitiveText(getErrorMessage(error)));
            setupFailures.push(record);
            changed = true;
            return record;
          }
          if (task.goal_id !== undefined) {
            const reason = goalSetupGuard?.setupFailureReason(info);
            if (reason !== undefined) {
              this.onWarning?.(`Task ${task.name} cannot run: ${sanitizeSensitiveText(reason)}`);
              failed.add(task.name);
              const record = this.buildSetupFailedTaskRecord(task, next, reason);
              setupFailures.push(record);
              changed = true;
              return record;
            }
          }
          claimed.push(info);
          runningTasks.push(next);
          changed = true;
          return next;
        });
        return changed ? { tasks } : undefined;
      }, { onWritten: () => { written = true; } }));
    } catch (error) {
      if (!written) throw error;
      this.warnLockReleaseAfterWrite(error);
    }
    for (const task of setupFailures) {
      try {
        onSetupFailed?.(toTaskState(this.tasksFile, task));
      } catch (error) {
        this.warnSetupFailureReport(task.name, error);
      }
    }
    return {
      claimed,
      failed: (saved?.tasks ?? []).filter((task) => failed.has(task.name)).map((task) => toTaskState(this.tasksFile, task)),
    };
  }

  failUnreadableGoalTask(taskName: string): TaskState | undefined {
    let failed = false;
    const saved = withGoalExecutionLock(this.projectDir, () => this.store.update((current) => {
      const tasks = current.tasks.map((task) => {
        if (task.name !== taskName || task.status !== 'pending' || task.deletion !== undefined || task.goal_id === undefined) return task;
        let goal: Goal;
        try { goal = new GoalStore(this.projectDir).getSync(task.goal_id); }
        catch (error) {
          this.onWarning?.(`Cannot read goal for task ${task.name}: ${sanitizeSensitiveText(getErrorMessage(error))}`);
          return task;
        }
        if (isGoalPaused(goal) || goal.executionStatus === 'aborted') return task;
        try { resolveTaskContent(this.projectDir, task); return task; }
        catch (error) { failed = true; return this.buildGoalTaskSetupFailure(task, sanitizeSensitiveText(getErrorMessage(error))); }
      });
      return failed ? { tasks } : undefined;
    }));
    return failed ? toTaskState(this.tasksFile, saved.tasks.find((task) => task.name === taskName)!) : undefined;
  }

  failGoalTaskSetup(taskName: string, setupFailureReason: (task: TaskRecord) => string | undefined): TaskState | undefined {
    let failed = false;
    const saved = withGoalExecutionLock(this.projectDir, () => this.store.update((current) => {
      const tasks = current.tasks.map((task) => {
        if (task.name !== taskName || task.status !== 'pending' || task.deletion !== undefined || task.goal_id === undefined) return task;
        let goal: Goal;
        try { goal = new GoalStore(this.projectDir).getSync(task.goal_id); }
        catch (error) {
          this.onWarning?.(`Cannot read goal for task ${task.name}: ${sanitizeSensitiveText(getErrorMessage(error))}`);
          return task;
        }
        if (isGoalPaused(goal) || goal.executionStatus === 'aborted') return task;
        const rawReason = setupFailureReason(task);
        if (rawReason === undefined) return task;
        const reason = sanitizeSensitiveText(rawReason);
        this.onWarning?.(`Task ${task.name} cannot run: ${reason}`);
        failed = true;
        return this.buildGoalTaskSetupFailure(task, reason);
      });
      return failed ? { tasks } : undefined;
    }));
    return failed ? toTaskState(this.tasksFile, saved.tasks.find((task) => task.name === taskName)!) : undefined;
  }

  private buildGoalTaskSetupFailure(task: TaskRecord, reason: string, record = task): TaskRecord {
    return appendPendingCompletionPublication(buildTerminalTaskRecord(record, {
      status: 'failed', started_at: record.started_at ?? nowIso(), completed_at: nowIso(), owner_pid: null,
      failure: { error: reason }, run_slug: `setup-${randomUUID()}`,
      completion: { success: false, interrupted: false, workflowResult: 'error', branch: task.branch,
        failureReason: reason, shaUnavailableReason: 'Workflow execution did not start' },
    }, this.readTerminalRetryMetadata(task)), true);
  }

  setPendingWaitingReason(taskNames: readonly string[], reason: string | undefined): void {
    const selected = new Set(taskNames);
    this.store.update((current) => {
      let changed = false;
      const tasks = current.tasks.map((task) => {
        if (task.status !== 'pending' || task.deletion !== undefined || task.goal_id === undefined
          || !selected.has(task.name) || task.waiting_reason === reason) return task;
        changed = true;
        return { ...task, waiting_reason: reason };
      });
      return changed ? { tasks } : undefined;
    });
  }

  private claimPendingTasksForClaim(
    count: number,
    selection?: { taskName: string; workerName: string },
    goalSetupGuard?: GoalTaskSetupGuard,
    onSetupFailed?: (task: TaskState) => void,
    excludeTaskNames?: ReadonlySet<string>,
  ): { claimed: TaskInfo[]; failed: TaskState[] } {
    if (count <= 0) {
      return { claimed: [], failed: [] };
    }

    const claimed: TaskInfo[] = [];
    const setupFailures: TaskRecord[] = [];
    const recordSetupFailure = (task: TaskRecord, next: TaskRecord, reason: string): TaskRecord => {
      const failed = this.buildSetupFailedTaskRecord(task, next, reason);
      setupFailures.push(failed);
      return failed;
    };
    const failed = new Set<string>();
    let writeStarted = false;
    let written = false;

    let saved: { tasks: TaskRecord[] } | undefined;
    try {
      saved = withGoalExecutionLock(this.projectDir, () => this.store.update((current) => {
        writeStarted = true;
        let remaining = count;
        const goalStore = new GoalStore(this.projectDir);
        const blockedByGoal = new Map<string, boolean>();
        const runningTasks: TaskRecord[] = current.tasks.filter((task) => task.status === 'running');
        const tasks = current.tasks.map((task) => {
          if (remaining > 0 && task.status === 'pending' && task.deletion === undefined && task.remote_assignment === undefined
            && !excludeTaskNames?.has(task.name)
            && (selection === undefined || selection.taskName === task.name)
            && (this.goalTasksOnly !== true || task.goal_id !== undefined)) {
            if (task.goal_id !== undefined) {
              try {
                let blocked = blockedByGoal.get(task.goal_id);
                if (blocked === undefined) {
                  const goal = goalStore.getSync(task.goal_id);
                  blocked = isGoalPaused(goal) || goal.executionStatus === 'aborted';
                  blockedByGoal.set(task.goal_id, blocked);
                }
                if (blocked) return task;
              } catch (error) {
                this.onWarning?.(`Cannot read goal for task ${task.name}: ${sanitizeSensitiveText(getErrorMessage(error))}`);
                return task;
              }
            }
            if (findRunningTaskTargetConflict(runningTasks, task) !== undefined) return task;
            const next = selection === undefined
              ? buildClaimedTaskRecord(task)
              : { ...buildClaimedTaskRecord(task), worker_name: selection.workerName, waiting_reason: undefined };
            let info: TaskInfo;
            try {
              info = toTaskInfo(this.projectDir, this.tasksFile, next);
            } catch (error) {
              if (task.goal_id === undefined) throw error;
              failed.add(task.name);
              return recordSetupFailure(task, next, sanitizeSensitiveText(getErrorMessage(error)));
            }
            if (task.goal_id !== undefined) {
              const reason = goalSetupGuard?.setupFailureReason(info);
              if (reason !== undefined) {
                this.onWarning?.(`Task ${task.name} cannot run: ${sanitizeSensitiveText(reason)}`);
                failed.add(task.name);
                return recordSetupFailure(task, next, reason);
              }
            }
            claimed.push(info);
            runningTasks.push(next);
            remaining--;
            return next;
          }
          return task;
        });
        return { tasks };
      }, {
        onWritten: () => { written = true; },
        onAcquisitionError: (error) => {
          if (isPublishedPrivateArtifactError(error)) {
            throw error;
          }
          if (error instanceof Error && 'code' in error && error.code === 'ENOSPC') {
            throw new TaskClaimLockAcquisitionError(error.message, 'ENOSPC', { cause: error });
          }
          if (isFileLockTimeoutError(error)) {
            throw new TaskClaimLockAcquisitionError(error.message, 'TIMEOUT', { cause: error });
          }
          throw error;
        },
      }));
    } catch (error) {
      if (written || (writeStarted && isPublishedPrivateArtifactError(error))) {
        // The claim is saved; a lock release or post-publication sync failure must not lose it (#169).
        this.warnLockReleaseAfterWrite(error);
      } else if (!writeStarted && error instanceof PrivateFileLockTimeoutError) {
        // Nothing is written before the update callback starts, so only then is a goal-execution.lock
        // timeout safe to retry. After that, an error never becomes a retry: the claim may be saved.
        throw new TaskClaimLockAcquisitionError(error.message, 'TIMEOUT', { cause: error, lock: 'goal-execution' });
      } else {
        throw error;
      }
    }

    for (const task of setupFailures) {
      try {
        onSetupFailed?.(toTaskState(this.tasksFile, task));
      } catch (error) {
        this.warnSetupFailureReport(task.name, error);
      }
    }
    return {
      claimed,
      failed: (saved?.tasks ?? []).filter((task) => failed.has(task.name)).map((task) => toTaskState(this.tasksFile, task)),
    };
  }

  private warnLockReleaseAfterWrite(error: unknown): void {
    const detail = error instanceof AggregateError
      ? error.errors.map((entry) => sanitizeSensitiveText(getErrorMessage(entry))).join('; ')
      : sanitizeSensitiveText(getErrorMessage(error));
    const warning = `Saved .takt/tasks.yaml, but releasing a lock afterwards failed: ${detail}. `
      + 'This process removes the lock file the next time it takes that lock; until then other TAKT processes wait for it.';
    try {
      log.warn(warning);
    } catch {
      // Logging must not lose a saved result.
    }
    try {
      this.onWarning?.(warning);
    } catch {
      // The saved result must be returned even when the warning sink throws.
    }
  }

  private warnSetupFailureReport(taskName: string, error: unknown): void {
    try {
      this.onWarning?.(`Task ${taskName} was saved as failed during setup, but reporting it failed: ${sanitizeSensitiveText(getErrorMessage(error))}`);
    } catch (warningError) {
      // The claim is already saved and must be returned; a warning sink that throws is dropped.
      void warningError;
    }
  }

  private buildSetupFailedTaskRecord(task: TaskRecord, next: TaskRecord, reason: string): TaskRecord {
    return appendPendingCompletionPublication(buildTerminalTaskRecord(next, {
      status: 'failed', completed_at: nowIso(), owner_pid: null,
      failure: { error: reason },
      run_slug: `setup-${randomUUID()}`,
      completion: {
        success: false, interrupted: false, workflowResult: 'error',
        branch: task.branch, failureReason: reason,
        shaUnavailableReason: 'Workflow execution did not start',
      },
    }, this.readTerminalRetryMetadata(task)), true);
  }

  invalidatePendingGoalTasks(goalId: string, onInvalidated?: (task: TaskState) => void): void {
    const invalidated: TaskRecord[] = [];
    let written = false;
    let releaseError: unknown;
    let releaseFailed = false;
    try {
      withGoalExecutionLock(this.projectDir, () => this.store.update((current) => ({
        tasks: current.tasks.map((task) => {
          if (task.goal_id === goalId && task.status !== 'running' && task.remote_assignment !== undefined) {
            const released = { ...task, remote_assignment: { ...task.remote_assignment, retryReservation: false } };
            if (task.status !== 'pending') return released;
            const failed = buildTerminalTaskRecord(released, {
              status: 'failed', owner_pid: null,
              failure: { error: `Goal ${goalId} was aborted`, retryable: false },
            });
            invalidated.push(failed);
            return failed;
          }
          if (task.status !== 'pending' || task.goal_id !== goalId) return task;
          const failed = buildTerminalTaskRecord(task, {
            status: 'failed', owner_pid: null,
            failure: { error: `Goal ${goalId} was aborted`, retryable: false },
          });
          invalidated.push(failed);
          return failed;
        }),
      }), { onWritten: () => { written = true; } }));
    } catch (error) {
      if (!written) throw error;
      releaseError = error;
      releaseFailed = true;
    }
    for (const task of invalidated) {
      onInvalidated?.(toTaskState(this.tasksFile, task));
    }
    if (releaseFailed) throw releaseError;
  }

  /**
   * #294: pick the stale running tasks before any write. The caller takes each saved PR merge
   * clone's gate and re-checks this snapshot under it, then saves the failures through
   * `saveInterruptedRunningTasks`.
   */
  staleInterruptedTaskCandidates(goalId?: string): TaskRecord[] {
    return this.store.read().tasks.filter((task) => task.status === 'running'
      && (this.goalTasksOnly !== true || task.goal_id !== undefined)
      && (goalId === undefined || task.goal_id === goalId)
      && this.isRunningTaskStale(task));
  }

  /**
   * #294: re-read one stale candidate under its clone gate. A different status, owner or saved
   * swap value means the snapshot no longer describes the task, and nothing is saved for it.
   */
  isStaleInterruptedCandidateCurrent(candidate: TaskRecord): boolean {
    const current = this.store.read().tasks.find((task) => task.name === candidate.name);
    return current !== undefined && matchesInterruptedCandidate(current, candidate);
  }

  /** Fail only the executions that still match the snapshots originally judged stale. */
  saveInterruptedRunningTasks(
    candidates: readonly TaskRecord[], onRecovered?: (task: TaskState) => void,
  ): number {
    if (candidates.length === 0) return 0;
    const candidateByName = new Map(candidates.map((task) => [task.name, task]));
    const recovered: TaskRecord[] = [];
    let written = false;
    try {
      this.store.update((current) => {
        const tasks = current.tasks.map((task) => {
          const candidate = candidateByName.get(task.name);
          if (candidate === undefined || !matchesInterruptedCandidate(task, candidate)) return task;
          const reason = 'Task was interrupted before this TAKT run started. Requeue it explicitly to run again.';
          const completed = this.buildInterruptedRecord(task, reason);
          recovered.push(completed);
          return completed;
        });
        return recovered.length === 0 ? undefined : { tasks };
      }, { onWritten: () => { written = true; } });
    } catch (error) {
      if (!written) throw error;
      this.warnLockReleaseAfterWrite(error);
    }
    for (const task of recovered) {
      try {
        onRecovered?.(toTaskState(this.tasksFile, task));
      } catch (error) {
        this.onWarning?.(sanitizeSensitiveText(`Recovered task ${task.name} was saved as failed, but reporting it failed: ${getErrorMessage(error)}`));
      }
    }
    return recovered.length;
  }

  failInterruptedRunningTasks(goalId?: string, onRecovered?: (task: TaskState) => void): number {
    return this.saveInterruptedRunningTasks(this.staleInterruptedTaskCandidates(goalId), onRecovered);
  }

  /**
   * Clears the completion publication mark of exactly one attempt (#170). The record is only
   * rewritten when every identity field still matches, so a late clear never removes the mark
   * of a requeued attempt. Returns the updated record, or undefined when nothing matched.
   */
  clearCompletionPublicationPending(
    taskName: string,
    identity: { goalId?: string; status: TaskRecord['status']; runSlug?: string; executionId?: string },
  ): TaskRecord | undefined {
    return clearCompletionPublicationPendingFromStore(this.store, taskName, identity);
  }

  saveInterruptedExecution(observed: ObservedExecution, reason: string): InterruptedExecutionSave {
    const outcome = this.store.updateTask(observed.name, (current) => {
      if (current === undefined || !matchesRunningTaskExecution(current, observed)
        || current.merge_task !== observed.merge_task
        || current.worktree_path !== observed.worktree_path
        || current.merge_clone_prepared !== observed.merge_clone_prepared
        || current.merge_clone_prepared_operation_id !== observed.merge_clone_prepared_operation_id) {
        return undefined;
      }
      return this.buildInterruptedRecord(current, reason);
    });
    return outcome.kind === 'written'
      ? { ...outcome, kind: 'recovered' } : { kind: 'lost', current: outcome.current };
  }

  clearCompletionPublicationPendingOnly(
    taskName: string, identity: Parameters<typeof removeMatchingPendingCompletion>[1],
  ): MarkClearOutcome {
    const outcome = this.store.updateTask(taskName, (task) =>
      task === undefined || task.deletion !== undefined ? undefined : removeMatchingPendingCompletion(task, identity));
    if (outcome.kind === 'written') {
      return { kind: 'cleared', persistence: outcome.persistence, warnings: outcome.warnings };
    }
    if (outcome.current === undefined) return { kind: 'record_missing' };
    return { kind: outcome.current.deletion === undefined ? 'already_absent' : 'kept_reserved' };
  }

  private buildInterruptedRecord(task: TaskRecord, reason: string): TaskRecord {
    let retryMetadata: ResolvedTaskRetryMetadata;
    try {
      retryMetadata = this.readTerminalRetryMetadata(task);
    } catch (error) {
      // 補助情報の読込失敗で回復を止めず、保存済みの再試行情報を保持する。
      retryMetadata = { preserveExisting: true };
      this.onWarning?.(sanitizeSensitiveText(`Cannot read retry metadata for interrupted task ${task.name}: ${getErrorMessage(error)}`));
    }
    return appendPendingCompletionPublication(buildTerminalTaskRecord(task, {
      status: 'failed',
      completed_at: nowIso(),
      owner_pid: null,
      failure: { error: reason },
      ...(task.goal_id === undefined ? {} : {
        run_slug: task.run_slug ?? `setup-${randomUUID()}`,
        completion: {
          success: false, interrupted: true, workflowResult: 'error',
          branch: task.branch, failureReason: reason,
          shaUnavailableReason: 'Execution process stopped before saving its result',
        },
      }),
    }, retryMetadata), task.goal_id !== undefined);
  }

  private readTerminalRetryMetadata(task: TaskRecord): ResolvedTaskRetryMetadata {
    if (!task.run_slug) {
      return hasInheritedRetryCheckpoint(task) ? { preserveExisting: true } : {};
    }

    const retryMetadata = readRetryMetadataByRunSlug(
      task.merge_task === true ? this.projectDir : task.worktree_path ?? this.projectDir,
      task.run_slug,
      this.onWarning,
    );
    if (retryMetadata.preserveExisting) {
      return retryMetadata;
    }

    if (retryMetadata.resumePoint) {
      return retryMetadata;
    }

    if (retryMetadata.startStep) {
      return {
        startStep: retryMetadata.startStep,
        ...(retryMetadata.currentIteration !== undefined
          ? { currentIteration: retryMetadata.currentIteration }
          : {}),
      };
    }

    if (hasInheritedRetryCheckpoint(task)) {
      return { preserveExisting: true };
    }

    return {};
  }

  requestTaskStop(goalId: string | undefined, taskName: string, executionId: string): NonNullable<TaskRecord['stop_request']> {
    const state = this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName);
      const task = current.tasks[index];
      if (task === undefined) throw new Error(`Task name does not match a saved task: ${taskName}`);
      if (task.goal_id !== goalId) throw new Error('Task does not belong to this goal');
      if (task.execution_id !== executionId) throw new Error('Task executionId does not match the saved execution');
      if (task.status !== 'running') throw new Error(`Task is not running: ${task.status}`);
      if (task.remote_assignment !== undefined) {
        if (task.remote_assignment.executionId !== executionId || task.remote_assignment.leaseExpiresAt <= Date.now()) {
          throw new Error('Remote task execution has ended or its lease has expired');
        }
      } else if (task.owner_pid == null || !isProcessAlive(task.owner_pid)) {
        throw new Error('Task execution has ended: its owner is not alive');
      }
      if (task.remote_assignment === undefined && task.owner_start_time != null && task.owner_pid != null) {
        const ownerIdentity = getTaskProcessIdentity(task.owner_pid);
        if (ownerIdentity === undefined) {
          throw new Error('Cannot verify task execution owner: current owner start time is unavailable');
        }
        if (ownerIdentity.startTime !== task.owner_start_time) {
          throw new Error('Task execution has ended or its owner no longer matches');
        }
      }
      if (task.stop_request?.execution_id === executionId) return undefined;
      const tasks = [...current.tasks];
      tasks[index] = { ...task, stop_request: { execution_id: executionId, requested_at: nowIso() } };
      return { tasks };
    });
    return state.tasks.find((task) => task.name === taskName)!.stop_request!;
  }

  completeTask(result: TaskResult): string {
    if (!result.success) {
      throw new Error('Cannot complete a failed task. Use failTask() instead.');
    }

    this.store.update((current) => {
      const index = this.findActiveTaskIndex(current.tasks, result.task.name);
      if (index === -1) {
        throw new Error(`Task not found: ${result.task.name}`);
      }

      const target = current.tasks[index]!;
      assertTaskStopHandled(target, result.completion);
      const updated = appendPendingCompletionPublication(buildTerminalTaskRecord(target, {
        status: 'completed',
        started_at: result.startedAt,
        completed_at: result.completedAt,
        owner_pid: null,
        failure: undefined,
        branch: result.branch ?? target.branch,
        worktree_path: result.worktreePath ?? target.worktree_path,
        pr_url: result.prUrl ?? target.pr_url,
        ...(result.completion === undefined ? {} : { completion: result.completion }),
      }), result.completionPublicationPending);
      const tasks = [...current.tasks];
      tasks[index] = updated;
      return { tasks };
    });
    return this.tasksFile;
  }

  failTask(result: TaskResult): string {
    const failure: TaskFailure = {
      step: result.failureStep,
      error: result.response,
      last_message: result.failureLastMessage ?? result.executionLog[result.executionLog.length - 1],
      retryable: result.failureRetryable,
    };

    this.store.update((current) => {
      const index = this.findActiveTaskIndex(current.tasks, result.task.name);
      if (index === -1) {
        throw new Error(`Task not found: ${result.task.name}`);
      }

      const target = current.tasks[index]!;
      assertTaskStopHandled(target, result.completion);
      const updated = appendPendingCompletionPublication(buildTerminalTaskRecord(target, {
        status: 'failed',
        started_at: result.startedAt,
        completed_at: result.completedAt,
        owner_pid: null,
        failure,
        branch: result.branch ?? target.branch,
        worktree_path: result.worktreePath ?? target.worktree_path,
        ...(result.completion === undefined ? {} : { completion: result.completion }),
        ...(target.goal_id === undefined || result.completion === undefined ? {} : { run_slug: result.task.runSlug }),
      }, this.readTerminalRetryMetadata(target)), result.completionPublicationPending);
      const tasks = [...current.tasks];
      tasks[index] = updated;
      return { tasks };
    });
    return this.tasksFile;
  }

  forceFailRunningTask(taskName: string, failure: TaskFailure): string {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName && task.status === 'running');
      if (index === -1) {
        throw new Error(`Running task not found for force-fail: ${taskName}`);
      }

      const target = current.tasks[index]!;
      const updated = buildTerminalTaskRecord(target, {
        status: 'failed',
        completed_at: nowIso(),
        owner_pid: null,
        failure,
      }, this.readTerminalRetryMetadata(target));
      const tasks = [...current.tasks];
      tasks[index] = updated;
      return { tasks };
    });

    return this.tasksFile;
  }

  updateRunningTaskExecution(
    taskName: string,
    execution: {
      runSlug: string;
      worktreePath?: string;
      branch?: string;
      /**
       * #294: the attempt a re-run keeps. A saved unprepared swap keeps its own execution ID so
       * its replacement has a proven owner; a new task keeps the ID its claim assigned.
       */
      executionId?: string;
    },
  ): TaskInfo {
    let found: TaskRecord | undefined;
    let preparedSpec: PreparedTaskSpecDirectory | undefined;
    try {
      this.store.update((current) => {
        const index = current.tasks.findIndex((task) => task.name === taskName && task.status === 'running');
        if (index === -1) {
          throw new Error(`Running task not found for execution update: ${taskName}`);
        }

        const target = current.tasks[index]!;
        let summary = target.summary;
        if (target.task_dir === undefined && (target.merge_task === true
          || (execution.worktreePath !== undefined && target.worktree !== false))) {
          const content = resolveTaskContent(this.projectDir, target);
          preparedSpec = prepareTaskSpecDirectory(this.projectDir, content);
          summary ??= firstLine(content);
        }
        const updated: TaskRecord = {
          ...target,
          ...(preparedSpec === undefined ? {} : {
            content: undefined,
            content_file: undefined,
            task_dir: preparedSpec.taskDirRelative,
            summary,
          }),
          run_slug: execution.runSlug,
          worktree_path: execution.worktreePath ?? target.worktree_path,
          branch: execution.branch ?? target.branch,
          ...(execution.executionId === undefined ? {} : { execution_id: execution.executionId }),
        };

        found = updated;
        const tasks = [...current.tasks];
        tasks[index] = updated;
        return { tasks };
      });
    } catch (error) {
      if (preparedSpec !== undefined) cleanupTaskSpecDirectory(preparedSpec.taskDir);
      throw error;
    }

    return toTaskInfo(this.projectDir, this.tasksFile, found!);
  }

  prFailTask(result: TaskResult, prError: string): string {
    const failure: TaskFailure = {
      error: `PR creation failed: ${prError}`,
    };

    this.store.update((current) => {
      const index = this.findActiveTaskIndex(current.tasks, result.task.name);
      if (index === -1) {
        throw new Error(`Task not found: ${result.task.name}`);
      }

      const target = current.tasks[index]!;
      assertTaskStopHandled(target, result.completion);
      const updated = appendPendingCompletionPublication(buildTerminalTaskRecord(target, {
        status: 'pr_failed',
        started_at: result.startedAt,
        completed_at: result.completedAt,
        owner_pid: null,
        failure,
        branch: result.branch ?? target.branch,
        worktree_path: result.worktreePath ?? target.worktree_path,
        pr_url: result.prUrl ?? target.pr_url,
        ...(result.completion === undefined ? {} : { completion: result.completion }),
      }, this.readTerminalRetryMetadata(target)), result.completionPublicationPending);
      const tasks = [...current.tasks];
      tasks[index] = updated;
      return { tasks };
    });
    return this.tasksFile;
  }

  completePublishedTask(taskName: string, prUrl: string | undefined, publishedSha?: string): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName && task.status === 'pr_failed');
      if (index === -1) {
        throw new Error(`Publish-failed task not found: ${taskName}`);
      }

      const target = current.tasks[index]!;
      const tasks = [...current.tasks];
      tasks[index] = buildTerminalTaskRecord(target, {
        status: 'completed',
        failure: undefined,
        pr_url: prUrl ?? target.pr_url,
        ...(publishedSha === undefined ? {} : {
          completion: {
            ...target.completion,
            success: true,
            interrupted: false,
            workflowResult: 'completed',
            branch: target.branch ?? target.completion?.branch,
            sha: publishedSha,
            shaUnavailableReason: undefined,
            failureReason: undefined,
          },
        }),
      });
      return { tasks };
    });
  }

  private findActiveTaskIndex(tasks: TaskRecord[], name: string): number {
    return tasks.findIndex((task) => task.name === name && (task.status === 'running' || task.status === 'pending'));
  }

  private isRunningTaskStale(task: TaskRecord): boolean {
    if (task.remote_assignment !== undefined) return false;
    return isStaleRunningTask(task.owner_pid ?? undefined, task.owner_start_time ?? undefined);
  }
}

function hasInheritedRetryCheckpoint(task: TaskRecord): boolean {
  return task.resume_mode !== undefined
    && (
      task.start_step !== undefined
      || task.resume_point !== undefined
      || task[TASK_RESTART_POINT_KEY] !== undefined
    );
}
