import { join } from 'node:path';
import { withFileLock } from '../fs/file-lock.js';

/** The per-goal lock that GoalStore.update and GoalStore.delete hold outside the goal execution lock. */
export function withGoalRecordLock<Result>(cwd: string, goalId: string, action: () => Result): Result {
  return withFileLock(join(cwd, '.takt', 'goals', goalId, 'goal.json.lock'), action);
}
