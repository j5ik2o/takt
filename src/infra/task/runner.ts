import type { TaskFileData, TaskFailure, TaskRecord } from './schema.js';
import type { TaskInfo, TaskResult, TaskListItem, TaskState } from './types.js';
import type { TaskStatus } from './schema.js';
import { TaskStore } from './store.js';
import type { GoalTaskSetupGuard } from './goalTaskSetupGuard.js';
import { TaskLifecycleService, type PrMergeTaskInput, type TaskClaimResult } from './taskLifecycleService.js';
import { TaskQueryService } from './taskQueryService.js';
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

  startPrMergeTask(input: PrMergeTaskInput & { parentTaskName?: string }): TaskInfo {
    return this.lifecycle.startPrMergeTask(input);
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
  ): TaskInfo[] {
    return this.lifecycle.claimNextTasks(count, goalSetupGuard, onSetupFailed);
  }

  failInterruptedRunningTasks(goalId?: string, onRecovered?: (task: TaskState) => void): number {
    return this.lifecycle.failInterruptedRunningTasks(goalId, onRecovered);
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
    options: { maxAttempts: number; restartOnlyAborts?: AutoRequeueRestartCheck },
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
