import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { acquireFileLocks, withFileLocks } from '../daemon/fileLocks.js';
import type { FileLockContentionOptions } from '../daemon/lock.js';
import { sqliteLocksEnabled } from '../../shared/utils/sqlite-lock-activation.js';
import { acquireSqliteLocks, withSqliteLocks } from '../locks/acquireAsync.js';
import type { LockKey } from '../locks/keys.js';
import { conversationId } from './identity.js';

const ASSIGNMENT_LOCK_TIMEOUT_MS = 5000;

async function assignmentLockPaths(configDirectory: string, repositories: readonly string[]): Promise<string[]> {
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  const directory = await realpath(configDirectory);
  return repositories.map((repositoryDirectory) => join(directory, 'conversations', 'assignment-locks',
    `${conversationId({ kind: 'repository', repositoryDirectory })}.lock`));
}

/**
 * The repository manager ID that names a repository's 2b, 3 and 4 lock keys. The path is resolved to its real
 * path first, so an alias of the same repository (a symbolic link, /tmp and /private/tmp) names the same keys.
 */
export async function canonicalRepositoryLockId(repositoryDirectory: string): Promise<{ repository: string; managerId: string }> {
  const repository = await realpath(repositoryDirectory);
  return { repository, managerId: conversationId({ kind: 'repository', repositoryDirectory: repository }) };
}

async function assignmentKeys(repositories: readonly string[]): Promise<LockKey[]> {
  return Promise.all(repositories.map(async (repositoryDirectory) => ({
    kind: 'repository-assignment' as const, repositoryManagerId: (await canonicalRepositoryLockId(repositoryDirectory)).managerId,
  })));
}

export async function acquireRepositoryAssignmentLocks(configDirectory: string, canonicalRepositories: readonly string[],
  signal: AbortSignal): Promise<() => Promise<void>> {
  if (sqliteLocksEnabled()) {
    return acquireSqliteLocks(configDirectory, await assignmentKeys(canonicalRepositories), { signal, timeoutMs: ASSIGNMENT_LOCK_TIMEOUT_MS });
  }
  return acquireFileLocks(await assignmentLockPaths(configDirectory, canonicalRepositories), signal);
}

export async function withRepositoryAssignmentLocks<T>(configDirectory: string, canonicalRepositories: readonly string[],
  signal: AbortSignal, action: () => Promise<T>, options?: FileLockContentionOptions): Promise<T> {
  if (sqliteLocksEnabled()) {
    return withSqliteLocks(configDirectory, await assignmentKeys(canonicalRepositories), action,
      { signal, timeoutMs: ASSIGNMENT_LOCK_TIMEOUT_MS, ...options });
  }
  return withFileLocks(await assignmentLockPaths(configDirectory, canonicalRepositories), signal, action, options);
}
