import { sqliteLocksEnabled } from '../../shared/utils/sqlite-lock-activation.js';
import { conversationId } from '../conversations/identity.js';
import { withSqliteLocks } from './acquireAsync.js';

const GOAL_REFERENCE_LOCK_TIMEOUT_MS = 60_000;

/**
 * The goal reference lock (4) of one repository. Goal deletion and Epic member addition or replacement hold it
 * until they have saved, so a deletion and a new reference to the same repository's goals never interleave.
 * It exists only in the SQLite lock storage; the record-file locks have no counterpart.
 */
export async function withGoalReferenceLock<T>(configDirectory: string, canonicalRepository: string, signal: AbortSignal,
  action: () => Promise<T>): Promise<T> {
  if (!sqliteLocksEnabled()) throw new Error('The goal reference lock needs the SQLite lock storage');
  return withSqliteLocks(configDirectory, [{
    kind: 'goal-reference', repositoryManagerId: conversationId({ kind: 'repository', repositoryDirectory: canonicalRepository }),
  }], action, { signal, timeoutMs: GOAL_REFERENCE_LOCK_TIMEOUT_MS });
}
