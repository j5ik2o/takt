import { dirname } from 'node:path';
import type { TaskListItem } from '../../../infra/task/types.js';
import { retireClone, type CloneRetirement } from '../../../infra/task/clone.js';
import * as taskDeleteActions from './taskDeleteActions.js';

export interface TaskDeletionResult {
  task: TaskListItem;
  success: boolean;
  error?: unknown;
  retirement?: CloneRetirement;
}

export function executeTaskDeletion(tasks: readonly TaskListItem[]): TaskDeletionResult[] {
  return tasks.map((task) => {
    try {
      const retirement = retireClone({ projectDir: dirname(dirname(task.filePath)), task });
      const success = taskDeleteActions.deleteTaskResources(task, { quiet: true });
      return { task, success, retirement };
    } catch (error) {
      return { task, success: false, error };
    }
  });
}
