import { dirname } from 'node:path';
import type { TaskListItem } from '../../../infra/task/types.js';
import { retireClone, type CloneRetirement } from '../../../infra/task/clone.js';
import { acquireSavedPrMergeCloneGate } from '../execute/prMergeCloneClaimGate.js';
import * as taskDeleteActions from './taskDeleteActions.js';

export interface TaskDeletionResult {
  task: TaskListItem;
  success: boolean;
  error?: unknown;
  retirement?: CloneRetirement;
}

/** One saved task whose deletion waits for the clone gate, or one that is simply deleted. */
interface GatedDeletion {
  readonly task: TaskListItem;
  readonly projectDir: string;
  readonly release?: () => Promise<void>;
  readonly heldReason?: string;
}

/**
 * #294: take the clone gate of every saved PR merge task before any classification or removal. A
 * clone whose swap cannot be checked keeps the clone and is not deleted.
 */
async function prepareDeletions(tasks: readonly TaskListItem[]): Promise<GatedDeletion[]> {
  const prepared: GatedDeletion[] = [];
  try {
    for (const task of tasks) {
      const projectDir = dirname(dirname(task.filePath));
      if (task.data?.merge_task !== true) {
        prepared.push({ task, projectDir });
        continue;
      }
      const gate = await acquireSavedPrMergeCloneGate(projectDir, {
        merge_task: true, worktree_path: task.worktreePath,
        ...(task.data.merge_clone_prepared === undefined ? {} : { merge_clone_prepared: task.data.merge_clone_prepared }),
        ...(task.data.merge_clone_prepared_operation_id === undefined
          ? {} : { merge_clone_prepared_operation_id: task.data.merge_clone_prepared_operation_id }),
      });
      if (gate.outcome === 'held') {
        prepared.push({ task, projectDir, heldReason: gate.reason });
        continue;
      }
      prepared.push({ task, projectDir, release: gate.release });
    }
    return prepared;
  } catch (error) {
    for (const entry of prepared) await entry.release?.();
    throw error;
  }
}

export async function executeTaskDeletion(tasks: readonly TaskListItem[]): Promise<TaskDeletionResult[]> {
  const prepared = await prepareDeletions(tasks);
  const results: TaskDeletionResult[] = [];
  try {
    for (const entry of prepared) {
      if (entry.heldReason !== undefined) {
        results.push({ task: entry.task, success: false,
          error: new Error(`PR merge clone is kept: ${entry.heldReason}`) });
        continue;
      }
      try {
        const retirement = retireClone({ projectDir: entry.projectDir, task: entry.task });
        const success = taskDeleteActions.deleteTaskResources(entry.task, { quiet: true });
        results.push({ task: entry.task, success, retirement });
      } catch (error) {
        results.push({ task: entry.task, success: false, error });
      }
    }
  } finally {
    for (const entry of prepared) await entry.release?.();
  }
  return results;
}
