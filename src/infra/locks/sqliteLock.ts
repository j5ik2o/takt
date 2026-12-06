import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { keyDatabasePath, lockKeyName, registryDatabasePath, type LockKey, type LockRoot } from './keys.js';

export type SqliteModule = typeof import('node:sqlite');

const SQLITE_BUSY = 5;
const SQLITE_CANTOPEN = 14;
export const REGISTRY_BUSY_TIMEOUT_MS = 2000;

/**
 * The lock storage cannot be trusted for this key: the root was never initialized, the key was never issued,
 * its database is missing or was replaced, or the generation changed. Nothing protected may be written;
 * the storage needs `takt locks init`, or a recovery while every TAKT process is stopped.
 */
export class LockStorageUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`${message}. Run \`takt locks init\` for a storage that was never used; if it holds data, was used before, or its history is unknown, stop every TAKT process and recover it.`, options);
  }
}

export function sqliteErrorCode(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object' || (error as { code?: unknown }).code !== 'ERR_SQLITE_ERROR') return undefined;
  const code = (error as { errcode?: unknown }).errcode;
  return typeof code === 'number' ? code & 0xff : undefined;
}

/** Opens an existing database only; `mode=rw` never creates a missing file. */
export function openExistingDatabase(sqlite: SqliteModule, path: string, timeout: number): DatabaseSync {
  try {
    return new sqlite.DatabaseSync(`${pathToFileURL(path).href}?mode=rw`, { timeout });
  } catch (error) {
    if (sqliteErrorCode(error) === SQLITE_CANTOPEN) throw new LockStorageUnavailableError(`Lock storage is missing: ${path}`, { cause: error });
    throw error;
  }
}

/** The published generation of an open registry. An empty or half-built registry is not a generation. */
export function registryGeneration(registry: DatabaseSync, root: LockRoot): string {
  let row: { value?: unknown } | undefined;
  try { row = registry.prepare('SELECT value FROM meta WHERE name = ?').get('generation') as { value?: unknown } | undefined; } catch (error) {
    throw new LockStorageUnavailableError(`Lock storage is not initialized for ${root.directory}`, { cause: error });
  }
  if (typeof row?.value !== 'string') throw new LockStorageUnavailableError(`Lock storage is not initialized for ${root.directory}`);
  return row.value;
}

export function openRegistry(sqlite: SqliteModule, root: LockRoot, busyTimeoutMs = REGISTRY_BUSY_TIMEOUT_MS): DatabaseSync {
  try { return openExistingDatabase(sqlite, registryDatabasePath(root), busyTimeoutMs); } catch (error) {
    if (error instanceof LockStorageUnavailableError) {
      throw new LockStorageUnavailableError(`Lock storage is not initialized for ${root.directory}`, { cause: error });
    }
    throw error;
  }
}

export type LockAttempt =
  | { readonly kind: 'held'; readonly lock: HeldDatabaseLock; readonly generation: string }
  | { readonly kind: 'busy'; readonly generation?: string };

export interface HeldDatabaseLock {
  readonly path: string;
  /** Rolls the empty transaction back and closes the connection; a failure keeps the connection for diagnosis. */
  release(): void;
}

const retained = new Map<string, { readonly path: string; readonly acquiredAt: string; readonly error: unknown }>();
// The connections themselves stay referenced: a collected DatabaseSync closes and would release its lock early.
const retainedConnections = new Set<DatabaseSync>();

/** Connections whose release failed. They keep holding until this process exits. */
export function retainedLockConnections(): ReadonlyArray<{ readonly path: string; readonly acquiredAt: string; readonly error: unknown }> {
  return [...retained.values()];
}

/**
 * One `BEGIN IMMEDIATE` attempt on the registered database of `key`; never waits inside SQLite.
 * The registry is read before and after the attempt, so a key taken in a replaced generation is refused.
 * `requestedGeneration` is the generation the request saw on its first attempt; a request that outlived a
 * recovery is refused instead of continuing in the new generation.
 * With a zero `registryBusyTimeoutMs`, a registry that is being written counts as a busy attempt.
 */
export function tryLockDatabase(sqlite: SqliteModule, root: LockRoot, key: LockKey, options: {
  readonly registryBusyTimeoutMs?: number;
  readonly requestedGeneration?: string;
} = {}): LockAttempt {
  const registryBusyTimeoutMs = options.registryBusyTimeoutMs ?? REGISTRY_BUSY_TIMEOUT_MS;
  const name = lockKeyName(key);
  const registry = openRegistry(sqlite, root, registryBusyTimeoutMs);
  try {
    let generation: string;
    let row: { token?: unknown } | undefined;
    try {
      generation = registryGeneration(registry, root);
      row = registry.prepare('SELECT token FROM keys WHERE name = ?').get(name) as { token?: unknown } | undefined;
    } catch (error) {
      if (sqliteErrorCode(error) === SQLITE_BUSY || sqliteErrorCode((error as { cause?: unknown }).cause) === SQLITE_BUSY) {
        return options.requestedGeneration === undefined ? { kind: 'busy' } : { kind: 'busy', generation: options.requestedGeneration };
      }
      throw error;
    }
    if (options.requestedGeneration !== undefined && generation !== options.requestedGeneration) {
      throw new LockStorageUnavailableError(`Lock storage was recovered into a new generation while this request waited: ${root.directory}`);
    }
    if (typeof row?.token !== 'number') throw new LockStorageUnavailableError(`Lock key ${name} was never issued in ${root.directory}`);
    const path = keyDatabasePath(root, generation, name);
    const db = openExistingDatabase(sqlite, path, 0);
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      db.close();
      if (sqliteErrorCode(error) === SQLITE_BUSY) return { kind: 'busy', generation };
      throw error;
    }
    const acquiredAt = new Date().toISOString();
    const release = (): void => {
      try {
        db.exec('ROLLBACK');
        db.close();
      } catch (error) {
        retained.set(`${path}#${acquiredAt}`, { path, acquiredAt, error });
        retainedConnections.add(db);
        throw error;
      }
    };
    const version = (db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.user_version;
    if (version !== row.token) {
      release();
      throw new LockStorageUnavailableError(`Lock database was replaced after it was issued: ${path}`);
    }
    // Read the registry again through its path, not the connection opened before: a registry recreated by a
    // recovery while this attempt ran has a new generation, and the old connection would still see the old one.
    let current: string | undefined;
    try {
      const fresh = openRegistry(sqlite, root, registryBusyTimeoutMs);
      try { current = registryGeneration(fresh, root); } finally { fresh.close(); }
    } catch (error) {
      release();
      if (sqliteErrorCode(error) === SQLITE_BUSY || sqliteErrorCode((error as { cause?: unknown }).cause) === SQLITE_BUSY) return { kind: 'busy', generation };
      throw error;
    }
    if (current !== generation) {
      release();
      throw new LockStorageUnavailableError(`Lock storage generation changed while acquiring: ${root.directory}`);
    }
    return { kind: 'held', lock: { path, release }, generation };
  } finally { registry.close(); }
}

const heldInProcess = new Map<string, number>();

function heldKey(root: LockRoot, key: LockKey): string {
  return `${root.side}\0${root.directory}\0${lockKeyName(key)}`;
}

/** A synchronous caller cannot wait for a holder in its own event loop, so it checks this before waiting. */
export function isHeldInThisProcess(root: LockRoot, key: LockKey): boolean {
  return heldInProcess.has(heldKey(root, key));
}

export function markHeld(root: LockRoot, key: LockKey): () => void {
  const id = heldKey(root, key);
  heldInProcess.set(id, (heldInProcess.get(id) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const count = (heldInProcess.get(id) ?? 1) - 1;
    if (count === 0) heldInProcess.delete(id); else heldInProcess.set(id, count);
  };
}
