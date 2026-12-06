import { randomInt, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { conversationId } from '../conversations/identity.js';
import { canonicalRepositoryLockId } from '../conversations/assignmentLock.js';
import {
  generationDirectory, keyDatabasePath, lockKeyName, lockKeySide, lockStorageDirectory, registryDatabasePath,
  type LockKey, type LockRoot, type LockRootSide,
} from './keys.js';
import {
  LockStorageUnavailableError, openExistingDatabase, openRegistry, registryGeneration, REGISTRY_BUSY_TIMEOUT_MS, type SqliteModule,
} from './sqliteLock.js';

const WINNER_WAIT_MS = 5000;
const issuing = new Map<string, Promise<unknown>>();

async function loadSqlite(): Promise<SqliteModule> {
  return import('node:sqlite');
}

function rootOf(side: LockRootSide, directory: string): LockRoot {
  return { side, directory: resolve(directory) };
}

/** Creates an empty file only when nothing is at `path`; returns false when something already is. */
async function createEmptyFile(path: string): Promise<boolean> {
  try { await (await open(path, 'wx', 0o600)).close(); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

function inTransaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Runs one registry change at a time per root in this process; SQLite waits for a busy registry on this thread. */
async function serialized<T>(root: LockRoot, action: () => Promise<T>): Promise<T> {
  const id = lockStorageDirectory(root);
  const current = (issuing.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
  const settled = current.catch(() => {});
  issuing.set(id, settled);
  try { return await current; } finally { if (issuing.get(id) === settled) issuing.delete(id); }
}

async function waitUntil(check: () => boolean, failure: () => Error): Promise<void> {
  const deadline = Date.now() + WINNER_WAIT_MS;
  while (!check()) {
    if (Date.now() >= deadline) throw failure();
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

interface IssuedName { readonly name: string; readonly attachment: string | null }

/** Creates a new database with a fresh identity token for each name; a name whose file already exists is contended. */
async function prepareKeyDatabases(sqlite: SqliteModule, root: LockRoot, generation: string, names: readonly string[]):
Promise<{ created: Array<{ name: string; token: number }>; contended: string[] }> {
  const created: Array<{ name: string; token: number }> = [];
  const contended: string[] = [];
  for (const name of names) {
    const path = keyDatabasePath(root, generation, name);
    if (!await createEmptyFile(path)) { contended.push(name); continue; }
    const token = randomInt(1, 2 ** 31 - 1);
    const db = openExistingDatabase(sqlite, path, 0);
    try { db.exec(`PRAGMA user_version = ${token}`); } finally { db.close(); }
    created.push({ name, token });
  }
  return { created, contended };
}

async function issueInRoot(root: LockRoot, keys: readonly LockKey[], attachment: string | undefined): Promise<void> {
  for (const key of keys) {
    if (lockKeySide(key) !== root.side) throw new Error(`Lock key ${key.kind} does not belong to the ${root.side} root`);
  }
  await issueNamesInRoot(root, keys.map((key) => ({ name: lockKeyName(key), attachment: attachment ?? null })));
}

async function issueNamesInRoot(root: LockRoot, entries: readonly IssuedName[]): Promise<void> {
  const attachments = new Map(entries.map(({ name, attachment }) => [name, attachment]));
  const sqlite = await loadSqlite();
  const names = [...attachments.keys()];
  const read = (): { generation: string; registered: Set<string> } => {
    const registry = openRegistry(sqlite, root);
    try {
      const query = registry.prepare('SELECT 1 FROM keys WHERE name = ?');
      return { generation: registryGeneration(registry, root), registered: new Set(names.filter((name) => query.get(name) !== undefined)) };
    } finally { registry.close(); }
  };
  const { generation, registered } = read();
  // Each new key gets its own new file first; the registry transaction that follows stays synchronous.
  const { created, contended } = await prepareKeyDatabases(sqlite, root, generation, names.filter((value) => !registered.has(value)));
  if (created.length > 0) {
    const registry = openRegistry(sqlite, root);
    try {
      inTransaction(registry, () => {
        if (registryGeneration(registry, root) !== generation) {
          throw new LockStorageUnavailableError(`Lock storage generation changed while issuing keys: ${root.directory}`);
        }
        const insert = registry.prepare('INSERT INTO keys (name, token, issued_at, attachment) VALUES (?, ?, ?, ?)');
        for (const { name, token } of created) insert.run(name, token, new Date().toISOString(), attachments.get(name) ?? null);
      });
    } finally { registry.close(); }
  }
  // Another process created the same file first. It registers it in a moment, or it failed and left it unregistered.
  if (contended.length > 0) {
    let missing = contended;
    await waitUntil(() => {
      const now = read();
      missing = contended.filter((name) => !now.registered.has(name));
      return now.generation === generation && missing.length === 0;
    }, () => new LockStorageUnavailableError(`Lock files exist without a registration: ${missing.join(', ')} in ${root.directory}`));
  }
}

/**
 * Issues `keys` in an initialized root. Each new key gets a new, empty database carrying an identity token, and
 * one registry transaction records them. A key already issued is reused as it is. A missing database or an
 * unregistered file is never recreated here, so a lost database stays refused until recovery.
 */
export async function issueLockKeys(root: LockRoot, keys: readonly LockKey[], attachment?: string): Promise<void> {
  await serialized(root, () => issueInRoot(root, keys, attachment));
}

// IF NOT EXISTS lets a later run finish a registry whose creation stopped before its schema was committed.
const SCHEMA = `CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS keys (name TEXT PRIMARY KEY, token INTEGER NOT NULL, issued_at TEXT NOT NULL, attachment TEXT) STRICT;`;

const generationName = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function directoryEntries(directory: string): Promise<string[]> {
  try { return await readdir(directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Every key database of every generation this root has ever had. */
async function existingKeyDatabases(root: LockRoot): Promise<string[]> {
  const storage = lockStorageDirectory(root);
  const generations = (await directoryEntries(storage)).filter((name) => generationName.test(name));
  const files = await Promise.all(generations.map(async (generation) =>
    (await directoryEntries(join(storage, generation))).filter((name) => name.endsWith('.db')).map((name) => join(storage, generation, name))));
  return files.flat();
}

/**
 * Takes every existing key database at once, without waiting, and keeps them until `action` has published the new
 * generation. A database another process still holds means the root is in use, and the recovery is refused.
 */
async function withEveryOldKeyHeld<T>(sqlite: SqliteModule, root: LockRoot, action: () => Promise<T>): Promise<T> {
  const held: DatabaseSync[] = [];
  try {
    for (const path of await existingKeyDatabases(root)) {
      const db = openExistingDatabase(sqlite, path, 0);
      try { db.exec('BEGIN IMMEDIATE'); } catch (error) {
        db.close();
        throw new LockStorageUnavailableError(`A lock of the old generation is still held, so a TAKT process still uses ${root.directory}`, { cause: error });
      }
      held.push(db);
    }
    return await action();
  } finally {
    for (const db of held.reverse()) {
      db.exec('ROLLBACK');
      db.close();
    }
  }
}

/**
 * Creates the registry of a never-used root and publishes its first generation in one transaction. A registry left
 * empty by a creation that stopped before its commit is finished here; one that already published is reused.
 */
async function createRegistry(root: LockRoot): Promise<'initialized' | 'reused'> {
  await mkdir(lockStorageDirectory(root), { recursive: true, mode: 0o700 });
  const sqlite = await loadSqlite();
  if ((await existingKeyDatabases(root)).length > 0 && !await isPublished(sqlite, root)) {
    // Key databases without a published registry: this root was used and lost its registry. Only a recovery,
    // run while every TAKT process is stopped, may create a registry here again.
    throw new LockStorageUnavailableError(`The lock registry of ${root.directory} is missing although its lock databases exist`);
  }
  const generation = randomUUID();
  await mkdir(generationDirectory(root, generation), { mode: 0o700 });
  await createEmptyFile(registryDatabasePath(root));
  const registry = openExistingDatabase(sqlite, registryDatabasePath(root), REGISTRY_BUSY_TIMEOUT_MS);
  let outcome: 'initialized' | 'reused';
  try {
    outcome = inTransaction(registry, () => {
      registry.exec(SCHEMA);
      if (registry.prepare('SELECT 1 FROM meta WHERE name = ?').get('generation') !== undefined) return 'reused' as const;
      registry.prepare('INSERT INTO meta (name, value) VALUES (?, ?), (?, ?)').run('generation', generation, 'side', root.side);
      return 'initialized' as const;
    });
  } finally { registry.close(); }
  if (outcome === 'reused') await rmdir(generationDirectory(root, generation));
  return outcome;
}

async function isPublished(sqlite: SqliteModule, root: LockRoot): Promise<boolean> {
  try {
    const registry = openRegistry(sqlite, root);
    try { registryGeneration(registry, root); return true; } finally { registry.close(); }
  } catch (error) {
    if (error instanceof LockStorageUnavailableError) return false;
    throw error;
  }
}

export type LockRootInitialization = 'initialized' | 'reused';

/**
 * Initializes a root that was never used, or one whose existing data is being migrated while every TAKT process
 * is stopped, and issues `baseKeys`. A root that already published a generation is reused as it is.
 */
export async function initializeLockRoot(side: LockRootSide, directory: string, baseKeys: readonly LockKey[]): Promise<LockRootInitialization> {
  const root = rootOf(side, directory);
  return serialized(root, async () => {
    const outcome = await createRegistry(root);
    await issueInRoot(root, baseKeys, undefined);
    return outcome;
  });
}

/**
 * Replaces a root's generation while every TAKT process is stopped, after a key database or the registry was lost.
 * It refuses while any key database of an old generation is still held, and holds all of them until it has published.
 * Every key the registry held, and every base key, gets a new database under a new generation directory with its
 * old attachment; no path of the old generation is reused, and a request that read the old generation is refused.
 */
export async function recoverLockRoot(side: LockRootSide, directory: string, baseKeys: readonly LockKey[]): Promise<void> {
  const root = rootOf(side, directory);
  const sqlite = await loadSqlite();
  await serialized(root, async () => withEveryOldKeyHeld(sqlite, root, async () => {
    await mkdir(lockStorageDirectory(root), { recursive: true, mode: 0o700 });
    await createEmptyFile(registryDatabasePath(root));
    const registry = openExistingDatabase(sqlite, registryDatabasePath(root), REGISTRY_BUSY_TIMEOUT_MS);
    try {
      const previous = inTransaction(registry, () => {
        registry.exec(SCHEMA);
        return (registry.prepare('SELECT name, attachment FROM keys').all() as Array<{ name: string; attachment: string | null }>)
          .map(({ name, attachment }) => ({ name, attachment }));
      });
      const entries = [...previous, ...baseKeys.map((key) => ({ name: lockKeyName(key), attachment: null }))
        .filter(({ name }) => !previous.some((entry) => entry.name === name))];
      // Build the whole new generation first; the old registry rows stay current until one transaction switches over.
      const generation = randomUUID();
      await mkdir(generationDirectory(root, generation), { mode: 0o700 });
      const { created, contended } = await prepareKeyDatabases(sqlite, root, generation, entries.map(({ name }) => name));
      if (contended.length > 0) throw new LockStorageUnavailableError(`New lock files were in the way during recovery of ${root.directory}`);
      const attachments = new Map(entries.map(({ name, attachment }) => [name, attachment]));
      inTransaction(registry, () => {
        registry.exec('DELETE FROM keys');
        const insert = registry.prepare('INSERT INTO keys (name, token, issued_at, attachment) VALUES (?, ?, ?, ?)');
        for (const { name, token } of created) insert.run(name, token, new Date().toISOString(), attachments.get(name) ?? null);
        registry.prepare('INSERT INTO meta (name, value) VALUES (?, ?), (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value')
          .run('generation', generation, 'side', root.side);
      });
    } finally { registry.close(); }
  }));
}

/** The configuration-side keys of one repository manager: lifecycle (2b), assignment (3) and goal reference (4). */
export function repositoryManagerKeys(canonicalRepository: string): LockKey[] {
  const repositoryManagerId = conversationId({ kind: 'repository', repositoryDirectory: canonicalRepository });
  return [
    { kind: 'manager-lifecycle', managerId: repositoryManagerId },
    { kind: 'repository-assignment', repositoryManagerId },
    { kind: 'goal-reference', repositoryManagerId },
  ];
}

/** The keys of one workspace: its Epic key (1) and its manager lifecycle key (2a). */
export function workspaceKeys(workspaceId: string): LockKey[] {
  return [
    { kind: 'workspace-epics', workspaceId },
    { kind: 'manager-lifecycle', managerId: conversationId({ kind: 'workspace', workspaceId }) },
  ];
}

/** The generation a repository root published, which a reservation in the configuration root is tied to. */
async function repositoryGeneration(canonicalRepository: string): Promise<string> {
  const sqlite = await loadSqlite();
  const root = rootOf('repository', canonicalRepository);
  const registry = openRegistry(sqlite, root);
  try { return registryGeneration(registry, root); } finally { registry.close(); }
}

/**
 * Reserves 2b, 3 and 4 for a repository in the configuration root, as one set tied to the repository's generation.
 * Both roots must already be initialized; an existing reservation is reused. The keys are named from the
 * repository's real path, so every alias of it reserves the same set.
 */
export async function reserveRepositoryLockKeys(configDirectory: string, repositoryDirectory: string): Promise<void> {
  const { repository } = await canonicalRepositoryLockId(repositoryDirectory);
  const attachment = await repositoryGeneration(repository);
  await issueLockKeys(rootOf('config', configDirectory), repositoryManagerKeys(repository), attachment);
}

export async function issueWorkspaceLockKeys(configDirectory: string, workspaceId: string): Promise<void> {
  await issueLockKeys(rootOf('config', configDirectory), workspaceKeys(workspaceId));
}

/** Issues the goal key (5) for a goal ID in this repository, or reuses it when the ID was issued before. */
export async function issueGoalLockKey(repositoryDirectory: string, goalId: string): Promise<void> {
  await issueLockKeys(rootOf('repository', repositoryDirectory), [{ kind: 'goal', goalId }]);
}
