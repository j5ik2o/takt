import { sqliteLocksEnabled } from '../../shared/utils/sqlite-lock-activation.js';
import { canonicalRepositoryLockId } from '../conversations/assignmentLock.js';
import { withSqliteLocks } from './acquireAsync.js';

const GOAL_REFERENCE_LOCK_TIMEOUT_MS = 60_000;

/**
 * The goal reference lock (4) of one repository, reserved with 2b and 3. No caller takes it yet: #78 wraps goal
 * deletion and Epic member addition or replacement in it from their check until they have saved. Until then it
 * protects nothing. It exists only in the SQLite lock storage; the record-file locks have no counterpart.
 */
export async function withGoalReferenceLock<T>(configDirectory: string, repositoryDirectory: string, signal: AbortSignal,
  action: () => Promise<T>): Promise<T> {
  if (!sqliteLocksEnabled()) throw new Error('The goal reference lock needs the SQLite lock storage');
  const { managerId } = await canonicalRepositoryLockId(repositoryDirectory);
  return withSqliteLocks(configDirectory, [{ kind: 'goal-reference', repositoryManagerId: managerId }], action,
    { signal, timeoutMs: GOAL_REFERENCE_LOCK_TIMEOUT_MS });
}
