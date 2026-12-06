import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enableSqliteLocksForTests, sqliteLocksEnabled } from '../shared/utils/sqlite-lock-activation.js';
import { acquireSqliteLocks, withSqliteLocks } from '../infra/locks/acquireAsync.js';
import { withSqliteLockSync } from '../infra/locks/acquireSync.js';
import { keyDatabasePath, lockKeyName, registryDatabasePath, type LockRoot } from '../infra/locks/keys.js';
import {
  initializeLockRoot, issueLockKeys, recoverLockRoot, repositoryManagerKeys, reserveRepositoryLockKeys,
} from '../infra/locks/registry.js';
import { LockStorageUnavailableError, tryLockDatabase } from '../infra/locks/sqliteLock.js';
import { FileAsyncLock, FileLockBusyError } from '../infra/daemon/lock.js';
import { withFileLock } from '../infra/fs/file-lock.js';
import { runPrivateFileExclusive } from '../shared/utils/private-file-lock.js';
import { GoalStore } from '../infra/goals/store.js';
import { TaskStore } from '../infra/task/store.js';
import { initLocks } from '../features/locks/initLocks.js';
import { withRepositoryAssignmentLocks, acquireRepositoryAssignmentLocks } from '../infra/conversations/assignmentLock.js';
import { withManagerLifecycleLock } from '../infra/conversations/managerLifecycleLock.js';
import { conversationId } from '../infra/conversations/identity.js';
import { withGoalReferenceLock } from '../infra/locks/goalReferenceLock.js';
import { withWorkspaceEpicLock } from '../infra/epics/lock.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
import { addWorkspaceRepository, createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { goalRecord } from './helpers/goal-fixtures.js';

const signal = () => new AbortController().signal;
let base: string;
let repository: string;
let config: string;
const repositoryRoot = (): LockRoot => ({ side: 'repository', directory: repository });
const configRoot = (): LockRoot => ({ side: 'config', directory: config });

function generationOf(root: LockRoot): string {
  const registry = registryDatabasePath(root);
  const entries = readdirSync(join(registry, '..')).filter((name) => /^[0-9a-f-]{36}$/.test(name));
  if (entries.length !== 1) throw new Error(`Expected one generation directory, found ${entries.join(', ')}`);
  return entries[0]!;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'takt-sqlite-lock-')));
  repository = join(base, 'repository');
  config = join(base, 'config');
  mkdirSync(repository);
  mkdirSync(config);
  enableSqliteLocksForTests(true);
});
afterEach(() => {
  enableSqliteLocksForTests(false);
  rmSync(base, { recursive: true, force: true });
});

describe('activation', () => {
  it('is off in this build and stays off for production entry points', () => {
    enableSqliteLocksForTests(false);
    expect(sqliteLocksEnabled()).toBe(false);
    const source = fileURLToPath(new URL('..', import.meta.url));
    const importers = execFileSync('git', ['grep', '-l', 'enableSqliteLocksForTests', '--', source], { encoding: 'utf8' })
      .trim().split('\n').map((path) => relative(source, path).replaceAll('\\', '/'));
    expect(importers.filter((path) => !path.startsWith('__tests__/') && path !== 'shared/utils/sqlite-lock-activation.ts')).toEqual([]);
    const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'VITEST'));
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      const activation = await import(${JSON.stringify(new URL('../shared/utils/sqlite-lock-activation.ts', import.meta.url).href)});
      let refused = false;
      try { activation.enableSqliteLocksForTests(true); } catch { refused = true; }
      process.stdout.write(JSON.stringify({ enabled: activation.sqliteLocksEnabled(), refused }));
    `], { encoding: 'utf8', env: { ...environment, TAKT_SQLITE_LOCKS: '1' } });
    expect(child.stderr).not.toContain('Error');
    expect(JSON.parse(child.stdout)).toEqual({ enabled: false, refused: true });
  });
});

describe('storage', () => {
  it('refuses an uninitialized root without creating anything', async () => {
    await expect(acquireSqliteLocks(repository, [{ kind: 'tasks' }], { signal: signal(), timeoutMs: 100 }))
      .rejects.toBeInstanceOf(LockStorageUnavailableError);
    expect(existsSync(join(repository, '.takt'))).toBe(false);
  });

  it('excludes a second holder until release, across the async and sync entries', async () => {
    await initializeLockRoot('repository', repository, [{ kind: 'tasks' }]);
    const release = await acquireSqliteLocks(repository, [{ kind: 'tasks' }], { signal: signal(), timeoutMs: 100 });
    await expect(acquireSqliteLocks(repository, [{ kind: 'tasks' }], { signal: signal(), timeoutMs: 100, failIfLocked: true }))
      .rejects.toBeInstanceOf(FileLockBusyError);
    const timeout = new Error('sync caller gave up');
    expect(() => withSqliteLockSync(repository, { kind: 'tasks' }, () => 1, { timeoutMs: 50, timeoutError: () => timeout })).toThrow(timeout);
    await release();
    expect(withSqliteLockSync(repository, { kind: 'tasks' }, () => 2, { timeoutMs: 50, timeoutError: () => timeout })).toBe(2);
  });

  it('refuses a key that was never issued', async () => {
    await initializeLockRoot('repository', repository, [{ kind: 'tasks' }]);
    await expect(withSqliteLocks(repository, [{ kind: 'goal-execution' }], async () => 1, { signal: signal(), timeoutMs: 100 }))
      .rejects.toThrow(/never issued/);
  });

  it('refuses a lost key database and never recreates it, by acquisition or by issuing again', async () => {
    await initializeLockRoot('repository', repository, [{ kind: 'tasks' }]);
    const path = keyDatabasePath(repositoryRoot(), generationOf(repositoryRoot()), lockKeyName({ kind: 'tasks' }));
    unlinkSync(path);
    await expect(acquireSqliteLocks(repository, [{ kind: 'tasks' }], { signal: signal(), timeoutMs: 100 })).rejects.toThrow(/missing/);
    await issueLockKeys(repositoryRoot(), [{ kind: 'tasks' }]);
    expect(existsSync(path)).toBe(false);
    expect(() => withSqliteLockSync(repository, { kind: 'tasks' }, () => 1, { timeoutMs: 50, timeoutError: () => new Error('timeout') }))
      .toThrow(LockStorageUnavailableError);
    expect(existsSync(path)).toBe(false);
  });

  it('refuses a key database replaced by a new file at the same path', async () => {
    await initializeLockRoot('repository', repository, [{ kind: 'tasks' }]);
    const path = keyDatabasePath(repositoryRoot(), generationOf(repositoryRoot()), lockKeyName({ kind: 'tasks' }));
    unlinkSync(path);
    writeFileSync(path, '');
    await expect(acquireSqliteLocks(repository, [{ kind: 'tasks' }], { signal: signal(), timeoutMs: 100 })).rejects.toThrow(/replaced/);
  });

  it('refuses a lost registry and leaves it missing', async () => {
    await initializeLockRoot('repository', repository, [{ kind: 'tasks' }]);
    unlinkSync(registryDatabasePath(repositoryRoot()));
    await expect(acquireSqliteLocks(repository, [{ kind: 'tasks' }], { signal: signal(), timeoutMs: 100 }))
      .rejects.toThrow(/not initialized/);
    expect(existsSync(registryDatabasePath(repositoryRoot()))).toBe(false);
  });

  it('recovers into a new generation without reusing any old path', async () => {
    await initializeLockRoot('repository', repository, [{ kind: 'tasks' }]);
    const old = generationOf(repositoryRoot());
    unlinkSync(keyDatabasePath(repositoryRoot(), old, 'tasks'));
    await recoverLockRoot('repository', repository, [{ kind: 'tasks' }]);
    const entries = readdirSync(join(registryDatabasePath(repositoryRoot()), '..')).filter((name) => /^[0-9a-f-]{36}$/.test(name));
    const current = entries.find((name) => name !== old)!;
    expect(existsSync(keyDatabasePath(repositoryRoot(), old, 'tasks'))).toBe(false);
    expect(existsSync(keyDatabasePath(repositoryRoot(), current, 'tasks'))).toBe(true);
    await expect(withSqliteLocks(repository, [{ kind: 'tasks' }], async () => 'held', { signal: signal(), timeoutMs: 100 })).resolves.toBe('held');
  });

  it('publishes one reservation set when several reservations race', async () => {
    await initializeLockRoot('repository', repository, []);
    await initializeLockRoot('config', config, []);
    await Promise.all(Array.from({ length: 6 }, () => reserveRepositoryLockKeys(config, repository)));
    const files = readdirSync(join(registryDatabasePath(configRoot()), '..', generationOf(configRoot())));
    expect(files.sort()).toEqual(repositoryManagerKeys(repository).map((key) => `${lockKeyName(key)}.db`).sort());
    const release = await acquireSqliteLocks(config, repositoryManagerKeys(repository), { signal: signal(), timeoutMs: 100 });
    await release();
  });

  it('refuses a reservation before the repository root is initialized', async () => {
    await initializeLockRoot('config', config, []);
    await expect(reserveRepositoryLockKeys(config, repository)).rejects.toThrow(/not initialized/);
  });

  it('takes a batch in wait order and releases it in reverse', async () => {
    const goalId = randomUUID();
    await initializeLockRoot('repository', repository, [{ kind: 'goal-execution' }, { kind: 'goal', goalId }]);
    const release = await acquireSqliteLocks(repository, [{ kind: 'goal-execution' }, { kind: 'goal', goalId }], { signal: signal(), timeoutMs: 100 });
    await expect(acquireSqliteLocks(repository, [{ kind: 'goal', goalId }], { signal: signal(), timeoutMs: 100, failIfLocked: true }))
      .rejects.toBeInstanceOf(FileLockBusyError);
    await release();
  });
});

describe('record-file lock entries while SQLite locks are on', () => {
  it('refuse the migrated key paths and keep serving other paths', async () => {
    expect(() => withFileLock(join(repository, '.takt', 'tasks.yaml.lock'), () => 1)).toThrow(/moved to the SQLite lock storage/);
    expect(() => runPrivateFileExclusive(join(repository, '.takt', 'goal-execution.lock'), () => 1)).toThrow(/moved to the SQLite lock storage/);
    await expect(new FileAsyncLock().acquire(join(config, 'conversations', 'manager-locks', 'x.lock'), { signal: signal(), timeoutMs: 100 }))
      .rejects.toThrow(/moved to the SQLite lock storage/);
    expect(withFileLock(join(repository, 'other.lock'), () => 'other')).toBe('other');
  });
});

describe('writers on the SQLite lock storage', () => {
  it('issue a new goal key, publish the goal under it, and update tasks under the task key', async () => {
    await initializeLockRoot('repository', repository, [{ kind: 'goal-execution' }, { kind: 'tasks' }]);
    const goal = goalRecord();
    await new GoalStore(repository).create(goal);
    expect(JSON.parse(readFileSync(join(repository, '.takt', 'goals', goal.id, 'goal.json'), 'utf8')).id).toBe(goal.id);
    await expect(new GoalStore(repository).create(goal)).rejects.toThrow(/already exists/);
    await new GoalStore(repository).update(goal.id, (current) => ({ ...current, objective: 'updated' }));
    expect(new TaskStore(repository).update(() => ({ tasks: [] }))).toEqual({ tasks: [] });
  });

  it('refuse a goal creation in an uninitialized repository before writing the goal', async () => {
    const goal = goalRecord();
    await expect(new GoalStore(repository).create(goal)).rejects.toBeInstanceOf(LockStorageUnavailableError);
    expect(existsSync(join(repository, '.takt', 'goals', goal.id))).toBe(false);
  });
});

describe('takt locks init', () => {
  it('initializes both roots, inventories existing goals, reserves the repository and reuses everything on a second run', async () => {
    execFileSync('git', ['init', '-q', '-b', 'main', repository]);
    enableSqliteLocksForTests(false);
    const goal = goalRecord();
    await new GoalStore(repository).create(goal);
    enableSqliteLocksForTests(true);
    expect(await initLocks({ repositoryDirectory: repository, configDirectory: config }))
      .toEqual({ repository: 'initialized', config: 'initialized', repositoryDirectory: repository });
    await new GoalStore(repository).update(goal.id, (current) => ({ ...current, objective: 'after init' }));
    const release = await acquireSqliteLocks(config, repositoryManagerKeys(repository), { signal: signal(), timeoutMs: 100 });
    await release();
    expect(await initLocks({ repositoryDirectory: repository, configDirectory: config }))
      .toEqual({ repository: 'reused', config: 'reused', repositoryDirectory: repository });
  });
});

describe('generations', () => {
  it('refuses a request that saw a generation a recovery has since replaced', async () => {
    await initializeLockRoot('repository', repository, [{ kind: 'tasks' }]);
    const sqlite = await import('node:sqlite');
    const busy = await acquireSqliteLocks(repository, [{ kind: 'tasks' }], { signal: signal(), timeoutMs: 100 });
    const seen = tryLockDatabase(sqlite, repositoryRoot(), { kind: 'tasks' });
    expect(seen.kind).toBe('busy');
    await busy();
    await recoverLockRoot('repository', repository, [{ kind: 'tasks' }]);
    expect(() => tryLockDatabase(sqlite, repositoryRoot(), { kind: 'tasks' }, { requestedGeneration: seen.generation }))
      .toThrow(/recovered into a new generation/);
    await expect(withSqliteLocks(repository, [{ kind: 'tasks' }], async () => 'new request', { signal: signal(), timeoutMs: 100 }))
      .resolves.toBe('new request');
  });

  it('keeps every reservation of other repositories when the configuration root is recovered', async () => {
    const other = join(base, 'other');
    mkdirSync(other);
    for (const directory of [repository, other]) await initializeLockRoot('repository', directory, []);
    await initializeLockRoot('config', config, []);
    for (const directory of [repository, other]) await reserveRepositoryLockKeys(config, directory);
    await recoverLockRoot('config', config, []);
    const release = await acquireSqliteLocks(config, [...repositoryManagerKeys(repository), ...repositoryManagerKeys(other)],
      { signal: signal(), timeoutMs: 100 });
    await release();
  });
});

describe('every writer entry on SQLite locks', () => {
  function gitRepository(name: string): string {
    const directory = join(base, name);
    execFileSync('git', ['init', '-q', '-b', 'main', directory]);
    return realpathSync(directory);
  }

  it('creates a workspace, adds a member and takes the Epic, lifecycle, assignment and goal reference locks', async () => {
    const first = gitRepository('first');
    const second = gitRepository('second');
    for (const directory of [first, second]) await initializeLockRoot('repository', directory, []);
    await initializeLockRoot('config', config, []);
    const workspace = await createWorkspace({ globalConfigDirectory: config, name: 'apps', repositoryDirectories: [first] });
    await addWorkspaceRepository(config, workspace.id, second);
    expect(await withWorkspaceEpicLock(config, workspace.id, async () => 'epics')).toBe('epics');
    expect(await withManagerLifecycleLock(config, conversationId({ kind: 'workspace', workspaceId: workspace.id }), signal(), async () => '2a')).toBe('2a');
    expect(await withManagerLifecycleLock(config, conversationId({ kind: 'repository', repositoryDirectory: second }), signal(), async () => '2b')).toBe('2b');
    expect(await withRepositoryAssignmentLocks(config, [first, second], signal(), async () => '3')).toBe('3');
    const release = await acquireRepositoryAssignmentLocks(config, [second], signal());
    await expect(withRepositoryAssignmentLocks(config, [second], signal(), async () => 'second', { failIfLocked: true }))
      .rejects.toBeInstanceOf(FileLockBusyError);
    await release();
    expect(await withGoalReferenceLock(config, second, signal(), async () => '4')).toBe('4');
  });

  it('refuses to create a workspace for a repository whose lock storage is not initialized', async () => {
    const first = gitRepository('first');
    await initializeLockRoot('config', config, []);
    await expect(createWorkspace({ globalConfigDirectory: config, name: 'apps', repositoryDirectories: [first] }))
      .rejects.toBeInstanceOf(LockStorageUnavailableError);
    expect(existsSync(join(config, 'workspaces'))).toBe(false);
  });

  it('runs the daemon goal and task writers and deletes a goal under the goal locks', async () => {
    await initializeLockRoot('repository', repository, [{ kind: 'goal-execution' }, { kind: 'tasks' }]);
    const goal = goalRecord();
    await new GoalStore(repository).create(goal);
    const files = new DaemonPersistedFiles(config);
    const operationId = randomUUID();
    await files.saveTurnFailure(repository, goal.id, operationId, 'turn failed', 'en');
    expect((await new GoalStore(repository).get(goal.id)).notifications?.map((notice) => notice.id)).toEqual([operationId]);
    expect(await files.markGoalTaskCompletionPublished(repository, { goalId: goal.id, taskName: 'task', status: 'completed' })).toBe(false);
    await new GoalStore(repository).delete(goal.id, () => {});
    expect(existsSync(join(repository, '.takt', 'goals', goal.id))).toBe(false);
  });
});

describe('repository aliases', () => {
  it('names the same 2b, 3 and 4 keys through a symbolic link to the repository', async () => {
    const alias = join(base, 'alias');
    symlinkSync(repository, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await initializeLockRoot('repository', repository, []);
    await initializeLockRoot('config', config, []);
    await reserveRepositoryLockKeys(config, alias);
    const release = await acquireRepositoryAssignmentLocks(config, [repository], signal());
    await expect(withRepositoryAssignmentLocks(config, [alias], signal(), async () => 'alias', { failIfLocked: true }))
      .rejects.toBeInstanceOf(FileLockBusyError);
    await release();
    expect(await withGoalReferenceLock(config, alias, signal(), async () => 'reference')).toBe('reference');
    const files = readdirSync(join(registryDatabasePath(configRoot()), '..', generationOf(configRoot())));
    expect(files.sort()).toEqual(repositoryManagerKeys(repository).map((key) => `${lockKeyName(key)}.db`).sort());
  });
});

describe('a lost registry', () => {
  it('holds writes, is never recreated by a plain init, and is recovered only after every old holder released', async () => {
    await initializeLockRoot('repository', repository, [{ kind: 'tasks' }]);
    const oldHolder = await acquireSqliteLocks(repository, [{ kind: 'tasks' }], { signal: signal(), timeoutMs: 100 });
    unlinkSync(registryDatabasePath(repositoryRoot()));
    await expect(acquireSqliteLocks(repository, [{ kind: 'tasks' }], { signal: signal(), timeoutMs: 100 })).rejects.toThrow(/not initialized/);
    await expect(initializeLockRoot('repository', repository, [{ kind: 'tasks' }])).rejects.toThrow(/registry .* is missing/);
    expect(existsSync(registryDatabasePath(repositoryRoot()))).toBe(false);
    await expect(recoverLockRoot('repository', repository, [{ kind: 'tasks' }])).rejects.toThrow(/still held/);
    await oldHolder();
    await recoverLockRoot('repository', repository, [{ kind: 'tasks' }]);
    const newHolder = await acquireSqliteLocks(repository, [{ kind: 'tasks' }], { signal: signal(), timeoutMs: 100 });
    await expect(acquireSqliteLocks(repository, [{ kind: 'tasks' }], { signal: signal(), timeoutMs: 100, failIfLocked: true }))
      .rejects.toBeInstanceOf(FileLockBusyError);
    await newHolder();
  });
});

describe('interrupted preparation', () => {
  it('finishes a registry left empty by an initialization that stopped before its commit', async () => {
    mkdirSync(join(repository, '.takt', 'locks-v3'), { recursive: true });
    writeFileSync(registryDatabasePath(repositoryRoot()), '');
    expect(await initializeLockRoot('repository', repository, [{ kind: 'tasks' }])).toBe('initialized');
    await expect(withSqliteLocks(repository, [{ kind: 'tasks' }], async () => 'held', { signal: signal(), timeoutMs: 100 })).resolves.toBe('held');
    expect(await initializeLockRoot('repository', repository, [{ kind: 'tasks' }])).toBe('reused');
    expect(readdirSync(join(registryDatabasePath(repositoryRoot()), '..')).filter((name) => /^[0-9a-f-]{36}$/.test(name))).toHaveLength(1);
  });

  it('recovers a root whose registry was left empty', async () => {
    mkdirSync(join(repository, '.takt', 'locks-v3'), { recursive: true });
    writeFileSync(registryDatabasePath(repositoryRoot()), '');
    await recoverLockRoot('repository', repository, [{ kind: 'tasks' }]);
    await expect(withSqliteLocks(repository, [{ kind: 'tasks' }], async () => 'held', { signal: signal(), timeoutMs: 100 })).resolves.toBe('held');
  });
});
