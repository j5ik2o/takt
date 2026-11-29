import { dirname } from 'node:path';
import { lstatSync } from 'node:fs';
import type { TaskListItem } from '../../../infra/task/index.js';
import { TaskRunner } from '../../../infra/task/index.js';
import { retireClone, type CloneRetirement } from '../../../infra/task/clone.js';
import { resolveConfigValue } from '../../../infra/config/index.js';
import { confirm, selectMultipleOptions } from '../../../shared/prompt/index.js';
import { success, error as logError } from '../../../shared/ui/index.js';
import { createLogger, getErrorMessage, sanitizeTerminalText } from '../../../shared/utils/index.js';
import { deleteBranch } from './taskActions.js';
import type { DeleteBranchOptions } from './taskBranchLifecycleActions.js';
import { assertReusableWorktreePath } from '../execute/reusedWorktree.js';
import { formatTaskStatusLabel } from './taskStatusLabel.js';
import { keptCloneCheckLines, keptCloneFirstLine } from './keptCloneNotice.js';

const log = createLogger('list-tasks');

function getProjectDir(task: TaskListItem): string {
  return dirname(dirname(task.filePath));
}

function cleanupBranchIfPresent(task: TaskListItem, projectDir: string, options?: DeleteBranchOptions): boolean {
  if (task.data?.merge_task === true) {
    if (task.worktreePath !== undefined) {
      let exists = true;
      try {
        lstatSync(task.worktreePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        exists = false;
      }
      if (exists) {
        assertReusableWorktreePath(projectDir, task.worktreePath);
      }
    }
    return true;
  }
  if (task.data?.worktree === false || !task.branch) {
    return true;
  }
  const branchOptions: [] | [DeleteBranchOptions] = options === undefined ? [] : [options];
  return deleteBranch(projectDir, task, ...branchOptions);
}

export interface TaskResourceDeletion {
  success: boolean;
  retirement: CloneRetirement;
}

function deleteTaskResourcesCore(task: TaskListItem, options?: DeleteBranchOptions): boolean {
  if (task.kind === 'running') throw new Error(`Cannot delete running task "${task.name}"`);
  if (task.remoteAssignment !== undefined) throw new Error('Remove remote tasks through takt_remove_goal_task to acknowledge workspace cleanup');
  const projectDir = getProjectDir(task);
  return new TaskRunner(projectDir).deleteTaskWithCleanup(task.name, task.kind,
    () => cleanupBranchIfPresent(task, projectDir, options));
}

export function deleteTaskResources(task: TaskListItem, options?: DeleteBranchOptions): boolean {
  return deleteTaskResourcesCore(task, options);
}

export function deleteTaskResourcesWithRetirement(task: TaskListItem, options?: DeleteBranchOptions): TaskResourceDeletion {
  if (task.kind === 'running') throw new Error(`Cannot delete running task "${task.name}"`);
  if (task.remoteAssignment !== undefined) throw new Error('Remove remote tasks through takt_remove_goal_task to acknowledge workspace cleanup');
  const projectDir = getProjectDir(task);
  const retirement = retireClone({ projectDir, task });
  const success = deleteTaskResourcesCore(task, options);
  return { success, retirement };
}

export async function deleteTaskByKind(task: TaskListItem): Promise<boolean> {
  if (task.kind === 'running') throw new Error(`Cannot delete running task "${task.name}"`);
  const confirmed = await confirm(`Delete ${task.kind} task "${sanitizeTerminalText(task.name)}"?`, false);
  if (!confirmed) return false;
  try {
    if (!deleteTaskResources(task)) return false;
  } catch (err) {
    const msg = getErrorMessage(err);
    logError(`Failed to delete task: ${sanitizeTerminalText(task.name)}`);
    log.error('Failed to delete task', { name: task.name, kind: task.kind, filePath: task.filePath, error: msg });
    return false;
  }
  success(`Deleted ${task.kind} task: ${sanitizeTerminalText(task.name)}`);
  log.info('Deleted task', { name: task.name, kind: task.kind, filePath: task.filePath });
  return true;
}

type DeletableTask = TaskListItem & { kind: 'pending' | 'failed' | 'completed' | 'exceeded' | 'pr_failed' };

export async function deleteAllTasks(tasks: TaskListItem[]): Promise<boolean> {
  const deletable = tasks.filter((t): t is DeletableTask => t.kind !== 'running');
  if (deletable.length === 0) return false;

  const confirmed = await confirm(`Delete all ${deletable.length} tasks?`, false);
  if (!confirmed) return false;

  const deletedCount = deleteConfirmedTasks(deletable);
  if (deletedCount > 0) {
    success(`Deleted ${deletedCount} of ${deletable.length} tasks.`);
  }
  return deletedCount > 0;
}

export async function deleteSelectedTasks(tasks: TaskListItem[]): Promise<boolean> {
  const deletable = tasks.filter((task): task is DeletableTask => task.kind !== 'running');
  if (deletable.length === 0) return false;

  const candidates = deletable.map((task, index) => ({ task, value: String(index) }));
  const selectedValues = await selectMultipleOptions(
    'Select tasks to delete',
    candidates.map(({ task, value }) => ({ label: formatTaskStatusLabel(task), value })),
    [],
  );
  if (selectedValues === null || selectedValues.length === 0) return false;

  const selected = candidates.filter(({ value }) => selectedValues.includes(value)).map(({ task }) => task);
  const confirmed = await confirm(`Delete ${selected.length} selected tasks?`, false);
  if (!confirmed) return false;

  const deletedCount = deleteConfirmedTasks(selected);
  success(`Deleted ${deletedCount} of ${selected.length} tasks.`);
  return deletedCount > 0;
}

function deleteConfirmedTasks(tasks: DeletableTask[]): number {
  let deletedCount = 0;
  let keptCloneLanguage: 'en' | 'ja' | undefined;
  let printedKeptClone = false;
  for (const task of tasks) {
    try {
      const { success: deleted, retirement } = deleteTaskResourcesWithRetirement(task);
      if (!deleted) {
        logError(`Failed to delete task: ${sanitizeTerminalText(task.name)}`);
        log.error('Branch cleanup failed, skipping task', { name: task.name, kind: task.kind });
        continue;
      }
      deletedCount++;
      const language = resolveConfigValue(getProjectDir(task), 'language');
      const firstLine = keptCloneFirstLine(retirement, language);
      if (firstLine !== undefined) {
        success(firstLine);
        printedKeptClone = true;
        keptCloneLanguage = language;
      }
      log.info('Deleted task in bulk delete', { name: task.name, kind: task.kind });
    } catch (err) {
      const msg = getErrorMessage(err);
      logError(`Failed to delete task: ${sanitizeTerminalText(task.name)}`);
      log.error('Failed to delete task in bulk delete', { name: task.name, kind: task.kind, error: msg });
    }
  }
  if (printedKeptClone) {
    for (const line of keptCloneCheckLines(keptCloneLanguage ?? 'en')) success(line);
  }

  return deletedCount;
}
