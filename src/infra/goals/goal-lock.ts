import { join } from 'node:path';
import { fileLockTimeoutError, FILE_LOCK_TIMEOUT_MS, withFileLock } from '../fs/file-lock.js';
import { sqliteLocksEnabled } from '../../shared/utils/sqlite-lock-activation.js';
import { withSqliteLockSync } from '../locks/acquireSync.js';

/** The per-goal lock that GoalStore.update and GoalStore.delete hold outside the goal execution lock. */
export function withGoalRecordLock<Result>(cwd: string, goalId: string, action: () => Result): Result {
  const lockPath = join(cwd, '.takt', 'goals', goalId, 'goal.json.lock');
  if (sqliteLocksEnabled()) {
    return withSqliteLockSync(cwd, { kind: 'goal', goalId }, action, {
      timeoutMs: FILE_LOCK_TIMEOUT_MS, timeoutError: () => fileLockTimeoutError(lockPath),
    });
  }
  return withFileLock(lockPath, action);
}
