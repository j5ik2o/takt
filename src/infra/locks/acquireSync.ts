import { resolve } from 'node:path';
import { lockKeySide, type LockKey, type LockRoot } from './keys.js';
import { isHeldInThisProcess, markHeld, tryLockDatabase, type HeldDatabaseLock, type SqliteModule } from './sqliteLock.js';

const RETRY_MS = 10;
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

function loadSqlite(): SqliteModule {
  return process.getBuiltinModule('node:sqlite') as SqliteModule;
}

export interface SqliteLockSyncOptions {
  readonly timeoutMs: number;
  /** The error the caller's old lock threw when it gave up waiting, so callers keep their handling. */
  readonly timeoutError: () => Error;
  readonly onAcquisitionError?: (error: unknown) => never;
}

function acquire(root: LockRoot, key: LockKey, options: SqliteLockSyncOptions): HeldDatabaseLock {
  const sqlite = loadSqlite();
  const deadline = Date.now() + options.timeoutMs;
  let requestedGeneration: string | undefined;
  while (true) {
    if (isHeldInThisProcess(root, key)) throw options.timeoutError();
    const attempt = tryLockDatabase(sqlite, root, key, { requestedGeneration });
    if (attempt.kind === 'held') return attempt.lock;
    requestedGeneration ??= attempt.generation;
    if (Date.now() >= deadline) throw options.timeoutError();
    Atomics.wait(waitBuffer, 0, 0, Math.min(RETRY_MS, Math.max(1, deadline - Date.now())));
  }
}

/** Holds `key` from acquisition until `action` and its writes return, waiting synchronously like the record-file locks. */
export function withSqliteLockSync<Result>(directory: string, key: LockKey, action: () => Result, options: SqliteLockSyncOptions): Result {
  const root: LockRoot = { side: lockKeySide(key), directory: resolve(directory) };
  let lock: HeldDatabaseLock;
  try { lock = acquire(root, key, options); } catch (error) {
    options.onAcquisitionError?.(error);
    throw error;
  }
  const unmark = markHeld(root, key);
  let result!: Result;
  let actionFailed = false;
  let actionError: unknown;
  try { result = action(); } catch (error) { actionFailed = true; actionError = error; }
  unmark();
  try { lock.release(); } catch (releaseError) {
    if (actionFailed) throw new AggregateError([actionError, releaseError], 'Lock action and release both failed');
    throw releaseError;
  }
  if (actionFailed) throw actionError;
  return result;
}
