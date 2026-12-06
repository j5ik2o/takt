import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDirectory } from '../../shared/utils/private-file.js';
import { assertSafePath } from '../../shared/utils/private-path-identity.js';
import { PrivateFileLockTimeoutError, runPrivateFileExclusiveAsync } from '../../shared/utils/private-file-lock.js';
import { sqliteLocksEnabled } from '../../shared/utils/sqlite-lock-activation.js';
import { withSqliteLocks } from '../locks/acquireAsync.js';
import { EpicIdSchema } from './schema.js';

const EPIC_LOCK_TIMEOUT_MS = 60_000;

export async function withWorkspaceEpicLock<T>(configDirectory: string, workspaceId: string, action: () => Promise<T>): Promise<T> {
  const path = join(configDirectory, 'workspaces', EpicIdSchema.parse(workspaceId));
  if (sqliteLocksEnabled()) {
    return withSqliteLocks(configDirectory, [{ kind: 'workspace-epics', workspaceId }], action, {
      signal: new AbortController().signal, timeoutMs: EPIC_LOCK_TIMEOUT_MS,
      deadlineError: () => new PrivateFileLockTimeoutError(join(path, 'epics.lock')),
    });
  }
  assertSafePath(path, true);
  ensurePrivateDirectory(path);
  const canonical = await realpath(path);
  return runPrivateFileExclusiveAsync(join(canonical, 'epics.lock'), action, { timeoutMs: EPIC_LOCK_TIMEOUT_MS });
}
