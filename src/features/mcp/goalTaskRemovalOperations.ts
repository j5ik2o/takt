import { join } from 'node:path';
import { GoalStore } from '../../infra/goals/store.js';
import { GoalWorkLogInputSchema } from '../../infra/goals/schema.js';
import { appendGoalWorkLog } from '../../infra/goals/workLog.js';
import { hasUnpublishedPrWork, isGoalCommitIncluded, resolveGoalBranchSha } from '../../infra/goals/git-command.js';
import { TaskRunner } from '../../infra/task/runner.js';
import { TaskDeletionService } from '../../infra/task/taskDeletionService.js';
import { TaskStore } from '../../infra/task/store.js';
import type { CloneRetirement } from '../../infra/task/clone.js';
import { resolveConfigValue } from '../../infra/config/index.js';
import { lstatIfExists } from '../../shared/utils/pathBoundary.js';
import { assertReusableWorktreePath } from '../tasks/execute/reusedWorktree.js';
import { deleteTaskResourcesWithRetirement } from '../tasks/list/taskDeleteActions.js';
import { deleteBranch } from '../tasks/list/taskBranchLifecycleActions.js';
import { keptCloneCheckLines, keptCloneFirstLine } from '../tasks/list/keptCloneNotice.js';
import { goalWrite } from './goalWrite.js';
import type { McpOperationDependencies } from './operations.js';
import type { RemoveGoalTaskInput } from './goalTaskRemovalSchemas.js';

const REMOVAL_FAILED_MESSAGE = 'The task could not be removed. Check its state with takt_list_tasks before retrying.';
const WORK_LOG_ERROR_MESSAGE = 'The task record was removed and its work clone is kept, but the goal work log could not be saved.';
const WORK_LOG_ERROR_MESSAGE_NO_CLONE = 'The task record was removed, but the goal work log could not be saved.';
const WORK_LOG_SUMMARY_MAX_BYTES = 128 * 1024;

type KeptClone = { path: string } | { pathUnverified: true; ownershipUnverified?: true };

function keptClone(retirement: CloneRetirement): KeptClone | undefined {
  if (retirement.outcome === 'none') return undefined;
  if (retirement.outcome === 'kept-ownership-unknown') return { pathUnverified: true, ownershipUnverified: true };
  return retirement.location.verified ? { path: retirement.location.path } : { pathUnverified: true };
}

function keptCloneSuffix(retirement: CloneRetirement): string {
  if (retirement.outcome === 'none') return '';
  if (retirement.outcome === 'kept-ownership-unknown') {
    return ' Kept a work clone, but could not confirm that it belongs to this task, so the location is not recorded.';
  }
  return retirement.location.verified
    ? ` Kept its work clone ${retirement.location.name} in the worktree directory; check its contents before deleting it.`
    : ' Kept its work clone, but could not verify its location, so the location is not recorded.';
}

function removalSummaryPrefix(taskName: string, discardUnmerged: boolean): string {
  return `Removed ${taskName}${discardUnmerged ? ' (discardUnmerged: true)' : ''}: `;
}

function removalSummary(prefix: string, reason: string, suffix: string): string {
  if (suffix === '') return prefix + reason;
  if (Buffer.byteLength(prefix + reason + suffix) <= WORK_LOG_SUMMARY_MAX_BYTES) return prefix + reason + suffix;
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const budget = WORK_LOG_SUMMARY_MAX_BYTES - Buffer.byteLength(prefix + '…' + suffix);
  let bytes = 0;
  let end = 0;
  for (const { segment, index } of segmenter.segment(reason)) {
    const segmentBytes = Buffer.byteLength(segment);
    if (bytes + segmentBytes > budget) break;
    bytes += segmentBytes;
    end = index + segment.length;
  }
  return prefix + reason.slice(0, end) + '…' + suffix;
}

export function removeTaktGoalTask(input: RemoveGoalTaskInput, deps: McpOperationDependencies, signal: AbortSignal) {
  return goalWrite(input, deps, signal, async () => {
    const store = new GoalStore(input.cwd);
    const goal = await store.get(input.goalId);
    const runner = new TaskRunner(input.cwd);
    const target = runner.listTaskStateItems().find((task) => task.name === input.taskName);
    const result: Record<string, unknown> = { taskName: input.taskName, tasksFile: join(input.cwd, '.takt', 'tasks.yaml'), status: 'removed' };
    if (target === undefined) return result;
    if (target.goalId !== goal.id) throw new Error('Task does not belong to this goal');
    if (target.status === 'running') throw new Error('Cannot remove a running task');
    if (target.mergeTask === true && input.discardUnmerged !== true
      && target.worktreePath !== undefined && lstatIfExists(target.worktreePath) !== null) {
      try {
        assertReusableWorktreePath(input.cwd, target.worktreePath);
      } catch {
        throw new Error(REMOVAL_FAILED_MESSAGE);
      }
      if (target.branch === undefined) throw new Error('PR merge task branch is missing');
      if (await hasUnpublishedPrWork(target.worktreePath, target.branch, undefined, signal)) {
        throw new Error('PR merge task has unpublished changes. Use discardUnmerged to remove the task record. The local work clone is kept.');
      }
    }
    const hasResult = target.status === 'completed' || target.status === 'pr_failed'
      || target.completion?.sha !== undefined || target.completion?.workflowResult === 'completed';
    if (hasResult && target.mergeTask !== true && input.discardUnmerged !== true) {
      const sha = target.completion?.sha;
      const goalSha = await resolveGoalBranchSha(input.cwd, goal.branch, signal);
      if (sha === undefined || !await isGoalCommitIncluded(input.cwd, sha, goalSha, signal)) {
        throw new Error('Completed task has not been merged into the goal; use discardUnmerged to discard it explicitly');
      }
    }
    if (target.status === 'pending' && goal.status !== 'created'
      && !(target.mergeTask === true && goal.status === 'awaiting_merge')) {
      throw new Error('Pending tasks can only be cancelled for a created goal');
    }
    const summaryPrefix = removalSummaryPrefix(input.taskName, input.discardUnmerged === true);
    GoalWorkLogInputSchema.parse({ summary: summaryPrefix + input.reason });
    signal.throwIfAborted();
    const task = runner.listAllTaskItems().find((item) => item.name === input.taskName);
    if (task === undefined || task.kind !== target.status) throw new Error('Task is not available for removal');
    const language = resolveConfigValue(input.cwd, 'language');
    let retirement: CloneRetirement = { outcome: 'none' };
    let remoteRetained = false;
    if (task.remoteAssignment !== undefined) {
      try {
        remoteRetained = await new TaskDeletionService(new TaskStore(input.cwd)).deleteRemoteTask(task.name, task.kind, signal, () => {
          if (task.branch !== undefined && !deleteBranch(input.cwd, { ...task, worktreePath: undefined },
            { quiet: true, requireCleanupSuccess: true, resume: true })) throw new Error('Task branch cleanup failed');
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Task branch cleanup failed') throw error;
        throw new Error(REMOVAL_FAILED_MESSAGE);
      }
    } else {
      try {
        const deletion = deleteTaskResourcesWithRetirement(task, { quiet: true, requireCleanupSuccess: true });
        if (!deletion.success) throw new Error('Task branch cleanup failed');
        retirement = deletion.retirement;
      } catch (error) {
        if (error instanceof Error && error.message === 'Task branch cleanup failed') throw error;
        throw new Error(REMOVAL_FAILED_MESSAGE);
      }
    }
    const kept = keptClone(retirement);
    if (kept !== undefined) {
      result.worktreeKept = kept;
      const firstLine = keptCloneFirstLine(retirement, language);
      if (firstLine !== undefined) result.keptCloneNotes = [firstLine, ...keptCloneCheckLines(language)];
    } else if (remoteRetained) {
      result.worktreeKept = { remoteWorker: true };
      result.keptCloneNotes = ['The work clone is kept in the remote worker\'s workspace. Check its contents on the worker before deleting it.'];
    }
    const workLog = GoalWorkLogInputSchema.parse({
      summary: removalSummary(summaryPrefix, input.reason, keptCloneSuffix(retirement)),
    });
    try {
      await store.update(goal.id, (current) => appendGoalWorkLog(current, workLog));
    } catch {
      if (kept === undefined) return { ...result, workLogError: WORK_LOG_ERROR_MESSAGE_NO_CLONE };
      const hiddenKept: KeptClone = 'path' in kept ? { pathUnverified: true } : kept;
      const firstLineRetirement: CloneRetirement = retirement.outcome === 'kept' && retirement.location.verified
        ? { outcome: 'kept', location: { verified: false } }
        : retirement;
      return {
        taskName: input.taskName, tasksFile: result.tasksFile, status: 'removed',
        worktreeKept: hiddenKept,
        keptCloneNotes: [keptCloneFirstLine(firstLineRetirement, language) ?? '', ...keptCloneCheckLines(language)],
        workLogError: WORK_LOG_ERROR_MESSAGE,
      };
    }
    return result;
  }, 'Goal task removal failed', 'remove');
}
