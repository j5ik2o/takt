import { join } from 'node:path';
import { PrivateFileLockTimeoutError, runPrivateFileExclusive } from '../../shared/utils/private-file-lock.js';
import { sqliteLocksEnabled } from '../../shared/utils/sqlite-lock-activation.js';
import { withSqliteLockSync } from '../locks/acquireSync.js';

const GOAL_EXECUTION_LOCK_TIMEOUT_MS = 10_000;

/** Pause publication must serialize with claim persistence and automatic launch. */
export function withGoalExecutionLock<Result>(cwd: string, action: () => Result): Result {
  const lockPath = join(cwd, '.takt', 'goal-execution.lock');
  if (sqliteLocksEnabled()) {
    return withSqliteLockSync(cwd, { kind: 'goal-execution' }, action, {
      timeoutMs: GOAL_EXECUTION_LOCK_TIMEOUT_MS, timeoutError: () => new PrivateFileLockTimeoutError(lockPath),
    });
  }
  return runPrivateFileExclusive(lockPath, action);
}
