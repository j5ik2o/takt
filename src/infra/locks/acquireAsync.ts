import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { FileLockBusyError, FileLockReleaseError } from '../daemon/lock.js';
import { lockKeyName, lockKeyRank, lockKeySide, type LockKey, type LockRoot } from './keys.js';
import { markHeld, tryLockDatabase, type HeldDatabaseLock, type SqliteModule } from './sqliteLock.js';

const RETRY_MS = 10;
let sqliteModule: Promise<SqliteModule> | undefined;

export interface SqliteLockAsyncOptions {
  readonly signal: AbortSignal;
  /** How long each key may wait for its holder. */
  readonly timeoutMs: number;
  /** Try once and throw FileLockBusyError when another holder has the key. */
  readonly failIfLocked?: true;
  /** Report a deadline spent waiting for a holder as FileLockBusyError, as the record-file lock does. */
  readonly busyOnDeadline?: true;
  /** The error the caller's old lock threw at its deadline; the default is the daemon I/O deadline. */
  readonly deadlineError?: () => Error;
}

async function acquireOne(root: LockRoot, key: LockKey, options: SqliteLockAsyncOptions): Promise<HeldDatabaseLock> {
  const sqlite = await (sqliteModule ??= import('node:sqlite'));
  const deadline = Date.now() + options.timeoutMs;
  let requestedGeneration: string | undefined;
  while (true) {
    options.signal.throwIfAborted();
    // The daemon's event loop never waits inside SQLite: a busy registry or key is retried after a timer.
    const attempt = tryLockDatabase(sqlite, root, key, { registryBusyTimeoutMs: 0, requestedGeneration });
    if (attempt.kind === 'held') return attempt.lock;
    requestedGeneration ??= attempt.generation;
    if (options.failIfLocked === true) throw new FileLockBusyError();
    if (Date.now() >= deadline) {
      const timeout = options.deadlineError?.() ?? new DOMException('I/O deadline exceeded', 'TimeoutError');
      throw options.busyOnDeadline === true ? new FileLockBusyError({ cause: timeout }) : timeout;
    }
    await delay(Math.min(RETRY_MS, Math.max(1, deadline - Date.now())), undefined, { signal: options.signal });
  }
}

/** Takes every distinct key in wait order and returns one release that frees them in reverse order. */
export async function acquireSqliteLocks(directory: string, keys: readonly LockKey[], options: SqliteLockAsyncOptions):
Promise<() => Promise<void>> {
  const distinct = [...new Map(keys.map((key) => [lockKeyName(key), key])).entries()]
    .sort(([leftName, left], [rightName, right]) => lockKeyRank(left) - lockKeyRank(right) || (leftName < rightName ? -1 : 1));
  const held: Array<() => void> = [];
  const release = async (): Promise<void> => {
    const failures: unknown[] = [];
    for (const free of held.splice(0).reverse()) {
      try { free(); } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw new FileLockReleaseError(failures);
  };
  try {
    for (const [, key] of distinct) {
      const root: LockRoot = { side: lockKeySide(key), directory: resolve(directory) };
      const lock = await acquireOne(root, key, options);
      const unmark = markHeld(root, key);
      held.push(() => { unmark(); lock.release(); });
    }
    options.signal.throwIfAborted();
    return release;
  } catch (error) {
    try { await release(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'File lock acquisition and cleanup failed'); }
    throw error;
  }
}

/** Holds the keys from acquisition until `action` and every write it started have finished. */
export async function withSqliteLocks<T>(directory: string, keys: readonly LockKey[], action: () => Promise<T>,
  options: SqliteLockAsyncOptions): Promise<T> {
  const release = await acquireSqliteLocks(directory, keys, options);
  const failures: unknown[] = [];
  let value!: T;
  try { options.signal.throwIfAborted(); value = await action(); } catch (error) { failures.push(error); }
  try { await release(); } catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'File lock operation and cleanup failed');
  return value;
}
