import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { conversationId } from '../infra/conversations/identity.js';
import { prepareLockRoots, type LockRaceRoots } from './helpers/lock-roots.js';
import { acquireSqliteLocks } from '../infra/locks/acquireAsync.js';
import { repositoryManagerKeys } from '../infra/locks/registry.js';
import { enableSqliteLocksForTests } from '../shared/utils/sqlite-lock-activation.js';

/**
 * #373 after the fix: the same SQLite key taken through the synchronous entry (TaskStore, goal execution lock)
 * and the asynchronous entry the daemon uses, in both orders. The second process enters only after the first one
 * wrote and released; a refused immediate attempt writes nothing; a killed holder frees the key at once.
 */
const START_TIMEOUT_MS = 20_000;
const HOLD_MS = 1500;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function until(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

async function fixture(options: { readonly reserveRepository?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'takt-lock-cross-')));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const directory = join(base, 'markers');
  const config = join(base, 'config');
  const repository = join(base, 'repository');
  for (const path of [directory, config, repository]) mkdirSync(path);
  const roots: LockRaceRoots = { config, repository, workspaceId: randomUUID(), goalId: randomUUID(),
    managerId: conversationId({ kind: 'repository', repositoryDirectory: repository }) };
  await prepareLockRoots(roots, options);
  const marker = (role: string, name: string) => join(directory, `${role}-${name}`);
  const ledger = () => existsSync(join(directory, 'ledger')) ? readFileSync(join(directory, 'ledger'), 'utf8').trim().split('\n') : [];
  const start = (scenario: string, role: string, extra: Record<string, string> = {}) => {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./helpers/lock-race-child.ts', import.meta.url)),
      scenario, role, directory, JSON.stringify(roots)], {
      env: { ...process.env, HOME: base, TAKT_CONFIG_DIR: config, ...extra }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr!.on('data', (data: Buffer) => { stderr += data.toString(); });
    const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
    cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
    return { child, exited, stderr: () => stderr };
  };
  const failure = (role: string) => existsSync(marker(role, 'error')) ? readFileSync(marker(role, 'error'), 'utf8') : undefined;
  return { roots, marker, ledger, start, failure, directory };
}

it.each([
  ['file-lock-direct-create-tasks', 'async-tasks', 'tasks'],
  ['async-tasks', 'file-lock-direct-create-tasks', 'tasks'],
  ['private-file-sync-goal-execution', 'async-goal-execution', 'goal-execution'],
  ['async-goal-execution', 'private-file-sync-goal-execution', 'goal-execution'],
])('lets %s finish its write and release before %s enters', async (first, second, key) => {
  const f = await fixture();
  const holder = f.start(first, 'A');
  expect(await until(() => existsSync(f.marker('A', 'in')) || f.failure('A') !== undefined, START_TIMEOUT_MS)).toBe(true);
  const waiter = f.start(second, 'B', { LOCK_RACE_PROBE: key });
  expect(await until(() => ['contended', 'uncontended'].some((name) => existsSync(f.marker('B', name))), START_TIMEOUT_MS)).toBe(true);
  expect(existsSync(f.marker('B', 'contended')), 'B found the key held by A').toBe(true);
  await until(() => existsSync(f.marker('B', 'in')), HOLD_MS);
  const enteredWhileHeld = existsSync(f.marker('B', 'in'));
  writeFileSync(f.marker('A', 'go'), '');
  writeFileSync(f.marker('B', 'go'), '');
  await Promise.all([holder.exited, waiter.exited]);
  const overlapMarked = existsSync(f.marker('A', 'overlap')) || existsSync(f.marker('B', 'overlap'));
  expect({ enteredWhileHeld, overlapMarked, A: f.failure('A'), B: f.failure('B'), ledger: f.ledger() })
    .toEqual({ enteredWhileHeld: false, overlapMarked: false, A: undefined, B: undefined, ledger: ['A', 'B'] });
}, 90_000);

it('refuses an immediate attempt while the key is held, and the refused process writes nothing', async () => {
  const f = await fixture();
  const holder = f.start('file-lock-direct-create-tasks', 'A');
  expect(await until(() => existsSync(f.marker('A', 'in')), START_TIMEOUT_MS)).toBe(true);
  const refused = f.start('async-tasks', 'B', { LOCK_RACE_IMMEDIATE: '1' });
  await refused.exited;
  expect(f.failure('B')).toMatch(/File lock is held/);
  expect(f.ledger()).toEqual([]);
  writeFileSync(f.marker('A', 'go'), '');
  await holder.exited;
  expect(f.ledger()).toEqual(['A']);
}, 90_000);

it('frees the key as soon as its holder is killed, without any record to recover', async () => {
  const f = await fixture();
  const killed = f.start('async-tasks', 'K');
  expect(await until(() => existsSync(f.marker('K', 'in')), START_TIMEOUT_MS)).toBe(true);
  killed.child.kill('SIGKILL');
  await killed.exited;
  const next = f.start('file-lock-direct-create-tasks', 'A');
  expect(await until(() => existsSync(f.marker('A', 'in')) || f.failure('A') !== undefined, START_TIMEOUT_MS)).toBe(true);
  writeFileSync(f.marker('A', 'go'), '');
  await next.exited;
  expect({ A: f.failure('A'), ledger: f.ledger() }).toEqual({ A: undefined, ledger: ['A'] });
}, 90_000);

it('publishes one reservation set when several processes reserve the same repository at once', async () => {
  const f = await fixture({ reserveRepository: false });
  const roles = ['R1', 'R2', 'R3', 'R4'];
  const children = roles.map((role) => f.start('reserve', role));
  expect(await until(() => roles.every((role) => existsSync(f.marker(role, 'ready'))), START_TIMEOUT_MS)).toBe(true);
  for (const role of roles) writeFileSync(f.marker(role, 'go'), '');
  await Promise.all(children.map(({ exited }) => exited));
  expect(Object.fromEntries(roles.map((role) => [role, f.failure(role)]))).toEqual(Object.fromEntries(roles.map((role) => [role, undefined])));
  enableSqliteLocksForTests(true);
  try {
    const release = await acquireSqliteLocks(f.roots.config, repositoryManagerKeys(f.roots.repository), { signal: new AbortController().signal, timeoutMs: 100 });
    await release();
  } finally { enableSqliteLocksForTests(false); }
}, 90_000);
