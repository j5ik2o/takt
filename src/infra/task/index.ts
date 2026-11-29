/**
 * Task execution module
 */

// Types
export type {
  TaskInfo,
  TaskResult,
  WorktreeOptions,
  WorktreeResult,
  BranchInfo,
  BranchListItem,
  SummarizeOptions,
  TaskListItem,
  TaskState,
} from './types.js';

// Classes
export { CloneManager } from './clone.js';
export { AutoCommitter } from './autoCommit.js';
export { BranchManager } from './branchList.js';

export { TaskRunner } from './runner.js';
export type { GoalTaskSetupGuard } from './goalTaskSetupGuard.js';
export type {
  AutoRequeueResult,
  AutoRequeueSkipReason,
  AutoRequeueRestartCheck,
  TaskRetryOptions,
} from './taskRetryService.js';
export { buildAutoRequeueNote } from './retryNote.js';

export { showTaskList } from './display.js';
export {
  serializeTaskListItemForJson,
  type JsonTaskData,
  type JsonTaskFailure,
  type JsonTaskListItem,
} from './listSerializer.js';

export {
  TaskFileSchema,
  type TaskFileData,
  TaskExecutionConfigSchema,
  TaskStatusSchema,
  type TaskStatus,
  TaskFailureSchema,
  type TaskFailure,
  TaskRecordSchema,
  type TaskRecord,
  TasksFileSchema,
  type TasksFileData,
  resolveTaskWorkflowValue,
  resolveTaskStartStepValue,
} from './schema.js';
export {
  createSharedClone,
  createSharedCloneAbortable,
  retireClone,
  discardFreshClone,
  type CloneRetirement,
  type CloneRetirementRequest,
  type FreshClone,
  createTempCloneForBranch,
  saveCloneMeta,
  removeCloneMeta,
  createBaseBranchIfMissing,
  resolveBaseBranch,
  resolveBaseBranchName,
  resolveCloneBaseDir,
  branchExists,
  localBranchExists,
  remoteBranchExists,
  type CreateBaseBranchIfMissingConfig,
} from './clone.js';
export {
  detectDefaultBranch,
  listTaktBranches,
  parseTaktBranches,
  getFilesChanged,
  extractTaskSlug,
  getOriginalInstruction,
  buildListItems,
} from './branchList.js';
export {
  stageAndCommit,
  getCurrentBranch,
  pushBranch,
  publishTaskBranch,
  checkoutBranch,
  materializePullRequestBase,
  relayPushCloneToOrigin,
  materializeCloneHeadToRootBranch,
} from './git.js';
export { buildTaskInstruction } from './instruction.js';
export {
  autoCommitAndPush,
  resolveAutoCommitOptions,
  type AutoCommitResult,
} from './autoCommit.js';
export { summarizeTaskName } from './summarize.js';
export { isStaleRunningTask } from './process.js';
export {
  assertCentralWorktreeOwnership,
  CentralWorktreeOwnershipError,
  type CentralWorktreeOwnership,
} from './centralWorktreeOwnership.js';
