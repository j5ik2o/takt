import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { conversationId } from '../infra/conversations/identity.js';
import { prepareLockRoots, type LockRaceRoots } from './helpers/lock-roots.js';

/**
 * #373: two processes recover the same stale lock record. B stops after its last check and before unlink,
 * A recovers and enters, then B's late unlink removes A's lock. Each scenario drives one lock implementation
 * through the domain API that writers use, and checks that the second process neither enters nor commits
 * while the first one holds the lock.
 */
const ENTRY_WINDOW_MS = 1500;
const START_TIMEOUT_MS = 20_000;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function lockPath(scenario: string, roots: LockRaceRoots): string {
  switch (scenario) {
    case 'daemon-lifecycle': return join(roots.config, 'conversations', 'manager-locks', `${roots.managerId}.lock`);
    case 'private-file-async-epics': return join(roots.config, 'workspaces', roots.workspaceId, 'epics.lock');
    case 'private-file-sync-goal-execution': return join(roots.repository, '.takt', 'goal-execution.lock');
    case 'file-lock-goal-record': return join(roots.repository, '.takt', 'goals', roots.goalId, 'goal.json.lock');
    case 'file-lock-direct-create-tasks': return join(roots.repository, '.takt', 'tasks.yaml.lock');
    default: throw new Error(`Unknown scenario: ${scenario}`);
  }
}

async function until(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

function race(scenario: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'takt-lock-race-')));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const directory = join(base, 'markers');
  const config = join(base, 'config');
  const repository = join(base, 'repository');
  for (const path of [directory, config, repository]) mkdirSync(path);
  const roots: LockRaceRoots = { config, repository, workspaceId: randomUUID(), goalId: randomUUID(),
    managerId: conversationId({ kind: 'repository', repositoryDirectory: repository }) };
  mkdirSync(join(repository, '.takt', 'goals', roots.goalId), { recursive: true });
  const marker = (role: string, name: string) => join(directory, `${role}-${name}`);
  const failure = (role: string) => existsSync(marker(role, 'error')) ? readFileSync(marker(role, 'error'), 'utf8') : undefined;

  const start = (role: string, gate?: string): { child: ChildProcess; exited: Promise<number | null> } => {
    const child = spawn(process.execPath, ['--import', 'tsx',
      '--import', pathToFileURL(fileURLToPath(new URL('./helpers/lock-race-gate.ts', import.meta.url))).href,
      fileURLToPath(new URL('./helpers/lock-race-child.ts', import.meta.url)), scenario, role, directory, JSON.stringify(roots)], {
      env: { ...process.env, HOME: base, TAKT_CONFIG_DIR: config, LOCK_RACE_DIR: directory, LOCK_RACE_ROLE: role,
        ...(gate === undefined ? {} : { LOCK_RACE_GATE: gate }) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr!.on('data', (data: Buffer) => { stderr += data.toString(); });
    const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
    cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
    void exited.then((code) => { if (code !== 0 && code !== null && failure(role) === undefined) writeFileSync(marker(role, 'error'), stderr); });
    return { child, exited };
  };

  return { roots, marker, failure, start, lockPath: lockPath(scenario, roots), ledger: () =>
    existsSync(join(directory, 'ledger')) ? readFileSync(join(directory, 'ledger'), 'utf8').trim().split('\n') : [] };
}

it.each([
  'daemon-lifecycle',
  'private-file-async-epics',
  'private-file-sync-goal-execution',
  'file-lock-goal-record',
  'file-lock-direct-create-tasks',
])('keeps one owner through the protected write when two processes recover a stale record (%s)', async (scenario) => {
  const r = race(scenario);
  await prepareLockRoots(r.roots);

  const killed = r.start('K');
  expect(await until(() => existsSync(r.marker('K', 'in')) || r.failure('K') !== undefined, START_TIMEOUT_MS), 'stale owner entered').toBe(true);
  expect(r.failure('K')).toBeUndefined();
  killed.child.kill('SIGKILL');
  await killed.exited;
  rmSync(r.marker('K', 'in'));

  const late = r.start('B', r.lockPath);
  expect(await until(() => existsSync(r.marker('B', 'paused')) || existsSync(r.marker('B', 'in')) || r.failure('B') !== undefined,
    START_TIMEOUT_MS), 'B reached its unlink or entered').toBe(true);
  let first = existsSync(r.marker('B', 'in')) ? 'B' : undefined;

  const early = r.start('A');
  expect(await until(() => existsSync(r.marker('A', 'ready')) || r.failure('A') !== undefined, START_TIMEOUT_MS), 'A started').toBe(true);
  await until(() => existsSync(r.marker('A', 'in')) || r.failure('A') !== undefined, ENTRY_WINDOW_MS);
  first ??= existsSync(r.marker('A', 'in')) ? 'A' : undefined;
  writeFileSync(r.marker('B', 'unpause'), '');
  await until(() => existsSync(r.marker('B', 'in')), ENTRY_WINDOW_MS);
  first ??= existsSync(r.marker('B', 'in')) ? 'B' : undefined;

  const concurrent = existsSync(r.marker('A', 'in')) && existsSync(r.marker('B', 'in'));
  const second = first === 'A' ? 'B' : 'A';
  let committedWhileOwnerHeld = false;
  if (existsSync(r.marker(second, 'in'))) {
    writeFileSync(r.marker(second, 'go'), '');
    await until(() => r.ledger().includes(second), ENTRY_WINDOW_MS);
    committedWhileOwnerHeld = r.ledger().includes(second) && first !== undefined && existsSync(r.marker(first, 'in'));
  }
  writeFileSync(r.marker('A', 'go'), '');
  writeFileSync(r.marker('B', 'go'), '');
  await Promise.all([early.exited, late.exited]);

  const overlapMarked = existsSync(r.marker('A', 'overlap')) || existsSync(r.marker('B', 'overlap'));
  expect({ first, concurrent, committedWhileOwnerHeld, overlapMarked })
    .toEqual({ first: expect.stringMatching(/^[AB]$/), concurrent: false, committedWhileOwnerHeld: false, overlapMarked: false });
  expect({ A: r.failure('A'), B: r.failure('B') }).toEqual({ A: undefined, B: undefined });
  expect(r.ledger().sort()).toEqual(['A', 'B']);
}, 90_000);
