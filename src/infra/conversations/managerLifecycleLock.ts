import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { withFileLocks } from '../daemon/fileLocks.js';
import type { FileLockContentionOptions } from '../daemon/lock.js';
import { sqliteLocksEnabled } from '../../shared/utils/sqlite-lock-activation.js';
import { withSqliteLocks } from '../locks/acquireAsync.js';
import { ConversationIdSchema } from './schema.js';

const LIFECYCLE_LOCK_TIMEOUT_MS = 5000;

export async function withManagerLifecycleLock<T>(configDirectory: string, managerId: string, signal: AbortSignal,
  action: () => Promise<T>, options?: FileLockContentionOptions): Promise<T> {
  return withManagerLifecycleLocks(configDirectory, [managerId], signal, action, options);
}

export async function withManagerLifecycleLocks<T>(configDirectory: string, managerIds: readonly string[], signal: AbortSignal,
  action: () => Promise<T>, options?: FileLockContentionOptions): Promise<T> {
  const ids = [...new Set(managerIds.map((id) => ConversationIdSchema.parse(id)))].sort();
  if (sqliteLocksEnabled()) {
    return withSqliteLocks(configDirectory, ids.map((managerId) => ({ kind: 'manager-lifecycle' as const, managerId })), action,
      { signal, timeoutMs: LIFECYCLE_LOCK_TIMEOUT_MS, ...options });
  }
  const directory = await realpath(configDirectory);
  return withFileLocks(ids.map((id) => join(directory, 'conversations', 'manager-locks', `${id}.lock`)), signal, action, options);
}
