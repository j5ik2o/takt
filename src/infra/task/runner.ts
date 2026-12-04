import { closeSync, fsyncSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TaskFileData, TaskFailure, TaskRecord } from './schema.js';
import type { TaskInfo, TaskResult, TaskListItem, TaskState } from './types.js';
import type { TaskStatus } from './schema.js';
import { TaskStore } from './store.js';
import type { GoalTaskSetupGuard } from './goalTaskSetupGuard.js';
import { TaskLifecycleService, type PrMergeTaskInput, type TaskClaimResult, type ObservedExecution } from './taskLifecycleService.js';
import { TaskQueryService, type PreparedPrHead } from './taskQueryService.js';
import { TaskDeletionService, type TaskDeletionCleanup } from './taskDeletionService.js';
import { TaskExceedService, type ExceedTaskOptions, type RequeueExceededTaskOptions } from './taskExceedService.js';
import type { RunResumeSource } from '../../core/workflow/run/run-meta.js';
import {
  TaskRetryService,
  type AutoRequeueResult,
  type AutoRequeueRestartCheck,
  type TaskRetryOptions,
} from './taskRetryService.js';
import type { PrExecutionContext } from '../../core/workflow/system/pr-execution-context.js';
import type { FileLockAcquisitionErrorHandler } from '../fs/file-lock.js';

export type { TaskInfo, TaskResult, TaskListItem, TaskState };

export interface TaskRunnerOptions {
  onWarning?: (warning: string) => void;
  goalTasksOnly?: boolean;
  onAcquisitionError?: FileLockAcquisitionErrorHandler;
}

export class TaskRunner {
  private readonly store: TaskStore;
  private readonly tasksFile: string;
  private readonly lifecycle: TaskLifecycleService;
  private readonly query: TaskQueryService;
  private readonly deletion: TaskDeletionService;
  private readonly exceed: TaskExceedService;
  private readonly retry: TaskRetryService;

  constructor(
    private readonly projectDir: string,
    options?: TaskRunnerOptions,
  ) {
    this.store = new TaskStore(projectDir, options?.onAcquisitionError);
    this.tasksFile = this.store.getTasksFilePath();
    this.lifecycle = new TaskLifecycleService(projectDir, this.tasksFile, this.store, options?.onWarning, options?.goalTasksOnly);
    this.query = new TaskQueryService(projectDir, this.tasksFile, this.store);
    this.deletion = new TaskDeletionService(this.store);
    this.exceed = new TaskExceedService(this.store);
    this.retry = new TaskRetryService(projectDir, this.tasksFile, this.store);
  }

  ensureDirs(): void {
    this.store.ensureDirs();
  }

  claimTask(taskName: string, workerName: string): TaskClaimResult {
    return this.lifecycle.claimTask(taskName, workerName);
  }

  /** #294: claim only the named pending tasks the caller already holds clone gates for. */
  claimTasksForClaimedClones(
    owned: readonly { readonly taskName: string; readonly clonePath: string }[],
    goalSetupGuard?: GoalTaskSetupGuard,
    onSetupFailed?: (task: TaskState) => void,
    workerName?: string,
    maxCount?: number,
  ): { claimed: TaskInfo[]; failed: TaskState[] } {
    return this.lifecycle.claimTasksForClaimedClones(owned,
      workerName === undefined ? undefined : { workerName }, goalSetupGuard, onSetupFailed, maxCount);
  }

  failUnreadableGoalTask(taskName: string): TaskState | undefined {
    return this.lifecycle.failUnreadableGoalTask(taskName);
  }

  failGoalTaskSetup(taskName: string, setupFailureReason: (task: TaskRecord) => string | undefined): TaskState | undefined {
    return this.lifecycle.failGoalTaskSetup(taskName, setupFailureReason);
  }

  setPendingWaitingReason(taskNames: readonly string[], reason: string | undefined): void {
    this.lifecycle.setPendingWaitingReason(taskNames, reason);
  }

  getTasksFilePath(): string {
    return this.tasksFile;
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
    return this.lifecycle.addTask(content, options);
  }

  startPrMergeTask(input: PrMergeTaskInput & { parentTaskName?: string }, gateLease?: unknown): TaskInfo {
    return this.lifecycle.startPrMergeTask(input, gateLease);
  }

  enqueuePrMergeTask(input: PrMergeTaskInput & { goalId: string }): TaskInfo {
    return this.lifecycle.enqueuePrMergeTask(input);
  }

  clearCompletedPrMergeWorktree(taskName: string): void {
    this.lifecycle.clearCompletedPrMergeWorktree(taskName);
  }

  recordPrMergeClonePrepared(taskName: string): void {
    this.lifecycle.recordPrMergeClonePrepared(taskName);
  }

  /**
   * #294: record `merge_clone_prepared` and its clone swap operation ID in one store update.
   * The update compares the saved task, PR, clone path and running execution, waits for the
   * write to complete, and reads the same record back.
   */
  recordPrMergeClonePreparedForOperation(
    taskName: string,
    operation: {
      readonly operationId: string; readonly prNumber: number; readonly cwd: string;
      readonly executionId?: string; readonly swapIntentOperationId?: string;
    },
  ): { readonly prepared: boolean; readonly operationId: string | undefined } {
    return this.lifecycle.recordPrMergeClonePrepared(taskName, operation);
  }

  /** #294: the saved clone swap record of one task, read without changing it. */
  readPrMergeCloneSwapRecord(taskName: string): {
    readonly prepared: boolean | undefined;
    readonly operationId: string | undefined;
    readonly status: string;
    readonly prNumber: number | undefined;
    readonly cwd: string | undefined;
  } | undefined {
    const task = this.store.read().tasks.find((candidate) => candidate.name === taskName);
    if (task === undefined) return undefined;
    return { prepared: task.merge_clone_prepared,
      operationId: task.merge_clone_prepared_operation_id,
      status: task.status, prNumber: task.pr_number, cwd: task.worktree_path };
  }

  recordPrMergeKnownRemoteHead(taskName: string, headSha: string): void {
    this.lifecycle.recordPrMergeKnownRemoteHead(taskName, headSha);
  }

  recordPrMergePushedHead(
    taskName: string, headSha: string, previousRemoteHeadSha: string,
    source: NonNullable<TaskFileData['merge_push_source']>,
  ): void {
    this.lifecycle.recordPrMergePushedHead(taskName, headSha, previousRemoteHeadSha, source);
  }

  recordCacciaPushedHead(taskName: string, headSha: string, context: PrExecutionContext): void {
    this.lifecycle.recordCacciaPushedHead(taskName, headSha, context);
  }

  listTasks(): TaskInfo[] {
    return this.query.listTasks();
  }

  listTasksForProviderPreflight(): TaskInfo[] {
    return this.query.listTasksForProviderPreflight();
  }

  claimNextTasks(
    count: number,
    goalSetupGuard?: GoalTaskSetupGuard,
    onSetupFailed?: (task: TaskState) => void,
    excludeTaskNames?: ReadonlySet<string>,
  ): TaskInfo[] {
    return this.lifecycle.claimNextTasks(count, goalSetupGuard, onSetupFailed, excludeTaskNames);
  }

  failInterruptedRunningTasks(goalId?: string, onRecovered?: (task: TaskState) => void): number {
    return this.lifecycle.failInterruptedRunningTasks(goalId, onRecovered);
  }

  /** #294: the stale running tasks a caller may re-check under their clone gates before saving. */
  staleInterruptedTaskCandidates(goalId?: string): TaskRecord[] {
    return this.lifecycle.staleInterruptedTaskCandidates(goalId);
  }

  isStaleInterruptedCandidateCurrent(candidate: TaskRecord): boolean {
    return this.lifecycle.isStaleInterruptedCandidateCurrent(candidate);
  }

  saveInterruptedRunningTasks(candidates: readonly TaskRecord[], onRecovered?: (task: TaskState) => void): number {
    return this.lifecycle.saveInterruptedRunningTasks(candidates, onRecovered);
  }

  saveInterruptedExecution(observed: ObservedExecution, reason: string) {
    return this.lifecycle.saveInterruptedExecution(observed, reason);
  }

  clearCompletionPublicationPendingOnly(
    taskName: string, identity: Parameters<TaskLifecycleService['clearCompletionPublicationPendingOnly']>[1],
  ) {
    return this.lifecycle.clearCompletionPublicationPendingOnly(taskName, identity);
  }

  clearCompletionPublicationPending(
    taskName: string,
    identity: { goalId?: string; status: TaskState['status']; runSlug?: string; executionId?: string },
  ) {
    return this.lifecycle.clearCompletionPublicationPending(taskName, identity);
  }

  invalidatePendingGoalTasks(goalId: string, onInvalidated?: (task: TaskState) => void): void {
    this.lifecycle.invalidatePendingGoalTasks(goalId, onInvalidated);
  }

  completeTask(result: TaskResult): string {
    return this.lifecycle.completeTask(result);
  }

  requestTaskStop(goalId: string | undefined, taskName: string, executionId: string) {
    return this.lifecycle.requestTaskStop(goalId, taskName, executionId);
  }

  /**
   * #294: make every saved write durable: the store file is synced by its publication and the
   * parent directory is synced here. A place that cannot sync throws to the caller.
   */
  syncTaskStoreFile(): void {
    const descriptor = openSync(dirname(this.tasksFile), 'r');
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  }

  /** #294: save the failure of one running attempt, compared with its status and execution ID. */
  failRunningTaskExecution(taskName: string, executionId: string | undefined, reason: string): TaskState | undefined {
    return this.lifecycle.failRunningTaskExecution(taskName, executionId, reason);
  }

  failTask(result: TaskResult): string {
    return this.lifecycle.failTask(result);
  }

  forceFailRunningTask(taskName: string, failure: TaskFailure): string {
    return this.lifecycle.forceFailRunningTask(taskName, failure);
  }

  updateRunningTaskExecution(
    taskName: string,
    execution: {
      runSlug: string;
      worktreePath?: string;
      branch?: string;
      executionId?: string;
    },
  ): TaskInfo {
    return this.lifecycle.updateRunningTaskExecution(taskName, execution);
  }

  prFailTask(result: TaskResult, prError: string): string {
    return this.lifecycle.prFailTask(result, prError);
  }

  completePublishedTask(taskName: string, prUrl: string | undefined, publishedSha?: string): void {
    this.lifecycle.completePublishedTask(taskName, prUrl, publishedSha);
  }

  listPendingTaskItems(): TaskListItem[] {
    return this.query.listPendingTaskItems();
  }

  listAllTaskItems(): TaskListItem[] {
    return this.query.listAllTaskItems();
  }

  listTaskStateItems(): TaskState[] {
    return this.query.listTaskStateItems();
  }

  hasPreparedPrHead(target: PreparedPrHead): boolean {
    return this.query.hasPreparedPrHead(target);
  }

  listFailedTasks(): TaskListItem[] {
    return this.query.listFailedTasks();
  }

  listExceededTasks(): TaskListItem[] {
    return this.query.listExceededTasks();
  }

  requeueFailedTask(taskRef: string, startStep?: string, retryNote?: string): string {
    return this.retry.requeueFailedTask(taskRef, startStep, retryNote);
  }

  autoRequeueFailedTask(
    taskRef: string,
    options: { maxAttempts: number; restartOnlyAborts?: AutoRequeueRestartCheck; cloneGate?: unknown },
  ): AutoRequeueResult {
    return this.retry.autoRequeueFailedTask(taskRef, options);
  }

  isAutoRequeueEligible(taskRef: string, maxAttempts: number, restartOnlyAborts?: AutoRequeueRestartCheck): boolean {
    return this.retry.isAutoRequeueEligible(taskRef, maxAttempts, restartOnlyAborts);
  }

  requeueTask(
    taskRef: string,
    allowedStatuses: readonly TaskStatus[],
    options: TaskRetryOptions = {},
  ): string {
    return this.retry.requeueTask(taskRef, allowedStatuses, options);
  }

  startReExecution(
    taskRef: string,
    allowedStatuses: readonly TaskStatus[],
    resumeMode: RunResumeSource['resumeMode'],
    options: TaskRetryOptions = {},
  ): TaskInfo {
    return this.retry.startReExecution(taskRef, allowedStatuses, resumeMode, options);
  }

  deleteTask(
    name: string,
    kind: 'pending' | 'failed' | 'completed' | 'exceeded' | 'pr_failed',
    cleanup?: TaskDeletionCleanup,
  ): void {
    this.deletion.deleteTaskByNameAndStatus(name, kind, cleanup);
  }

  deleteTaskWithCleanup(
    name: string,
    kind: 'pending' | 'failed' | 'completed' | 'exceeded' | 'pr_failed',
    cleanup: () => boolean,
  ): boolean {
    return this.deletion.deleteTaskWithCleanup(name, kind, cleanup);
  }

  deleteFinishedGoalTasks(goalId: string): void {
    this.deletion.deleteFinishedGoalTasks(goalId);
  }

  exceedTask(taskName: string, options: ExceedTaskOptions): void {
    this.exceed.exceedTask(taskName, options);
  }

  requeueExceededTask(taskName: string, options?: RequeueExceededTaskOptions): void {
    this.exceed.requeueExceededTask(taskName, options);
  }
}
