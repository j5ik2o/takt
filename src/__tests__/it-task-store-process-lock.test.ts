import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse as parseYaml } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskStore } from '../infra/task/store.js';
import { getSelfProcessIdentity } from '../infra/task/process.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TSX_ESM_LOADER } from './helpers/typescript-source.js';

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'task-store-concurrent-add.ts',
);

function runWorker(
  projectDir: string,
  workerId: number,
  readyFile: string,
  releaseFile: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--import',
      TSX_ESM_LOADER,
      fixturePath,
      projectDir,
      String(workerId),
      readyFile,
      releaseFile,
    ], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`Worker ${workerId} exited with ${String(code)}: ${stderr}`));
      }
    });
  });
}

async function waitUntilAllWorkersReady(readyFiles: string[]): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (readyFiles.some((file) => !existsSync(file))) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for task-store workers');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function runDeletionRaceWorker(projectDir: string, role: 'delete' | 'claim', taskName: string) {
  const child = spawn(process.execPath, [
    '--import',
    TSX_ESM_LOADER,
    join(dirname(fixturePath), 'task-delete-claim.ts'),
    projectDir, role, taskName,
  ], {
    cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, killSignal: 'SIGKILL',
  });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const completed = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    child.on('error', (error) => { stderr += String(error); });
    child.on('close', (code) => { resolve({ code, stderr }); });
  });
  return { child, completed };
}

interface ClaimFixtureOutcome {
  claimed?: string[];
  error?: string;
  errorName?: string;
  code?: unknown;
  causeMessage?: string;
}

function spawnFixture(name: string, args: string[], timeoutMs: number) {
  const child = spawn(process.execPath, [
    '--import',
    TSX_ESM_LOADER,
    join(dirname(fixturePath), name),
    ...args,
  ], {
    cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL',
  });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const completed = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    child.on('error', (error) => { stderr += String(error); });
    child.on('close', (code) => { resolve({ code, stderr }); });
  });
  return { child, completed };
}

type SpawnedFixture = ReturnType<typeof spawnFixture>;

async function waitForFile(file: string, timeoutMs: number, onTimeout?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${file}${onTimeout === undefined ? '' : `: ${onTimeout()}`}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startLockHolder(
  projectDir: string, signalsDir: string, lockName: string,
): Promise<SpawnedFixture> {
  const holder = spawnFixture('task-store-lock-holder.ts', [projectDir, signalsDir, lockName], 40_000);
  const describeHolder = () => existsSync(join(signalsDir, 'lock-holder-error'))
    ? `holder error: ${readFileSync(join(signalsDir, 'lock-holder-error'), 'utf-8')}`
    : `holder ${holder.child.exitCode === null ? 'still running' : `exited ${String(holder.child.exitCode)}`}`;
  await waitForFile(join(signalsDir, 'holder-ready'), 10_000, describeHolder);
  await waitForFile(join(signalsDir, 'lock-held'), 10_000, describeHolder);
  return holder;
}

async function stopLockHolder(holder: SpawnedFixture, signalsDir: string): Promise<void> {
  if (holder.child.exitCode === null && holder.child.signalCode === null) {
    writeFileSync(join(signalsDir, 'release-lock'), 'release');
    const completed = await Promise.race([
      holder.completed,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 10_000)),
    ]);
    if (completed === 'timeout' && holder.child.exitCode === null && holder.child.signalCode === null) {
      holder.child.kill('SIGKILL');
    }
  }
  await holder.completed.catch(() => undefined);
}

function readClaimOutcome(file: string): ClaimFixtureOutcome {
  return JSON.parse(readFileSync(file, 'utf-8')) as ClaimFixtureOutcome;
}

describe('TaskStore process lock', () => {
  const testDirs: string[] = [];

  afterEach(() => {
    for (const testDir of testDirs) {
      rmSync(testDir, { recursive: true, force: true });
    }
    testDirs.length = 0;
  });

  it.each(['delete', 'claim'] as const)('protects cleanup from concurrent claim when %s acquires first', async (first) => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-delete-claim-'));
    testDirs.push(projectDir);
    const worktreePath = join(projectDir, 'worktree');
    mkdirSync(worktreePath);
    const marker = join(worktreePath, 'work.txt');
    writeFileSync(marker, 'keep work');
    const runner = new TaskRunner(projectDir);
    const target = runner.addTask('delete claim race', { branch: 'takt/race', worktree_path: worktreePath });
    const deletion = runDeletionRaceWorker(projectDir, 'delete', target.name);
    const claim = runDeletionRaceWorker(projectDir, 'claim', target.name);
    const start = (role: 'delete' | 'claim') => writeFileSync(join(projectDir, `${role}-start`), 'go');
    try {
      await waitUntilAllWorkersReady(['delete', 'claim'].map((role) => join(projectDir, `${role}-ready`)));
      start(first);
      if (first === 'delete') {
        await waitUntilAllWorkersReady([join(projectDir, 'cleanup-started')]);
        const lockFile = join(projectDir, '.takt', 'tasks.yaml.lock');
        expect(existsSync(lockFile)).toBe(false);
        start('claim');
        await waitUntilAllWorkersReady([
          join(projectDir, 'claim-attempt'),
          join(projectDir, 'claim-result'),
        ]);
        expect(existsSync(lockFile)).toBe(false);
        expect(JSON.parse(readFileSync(join(projectDir, 'claim-result'), 'utf8'))).toEqual([]);
        expect(parseYaml(readFileSync(runner.getTasksFilePath(), 'utf8'))).toMatchObject({
          tasks: [{ name: target.name, status: 'pending' }],
        });
        writeFileSync(join(projectDir, 'cleanup-release'), 'go');
      } else {
        expect(await claim.completed).toMatchObject({ code: 0 });
        start('delete');
      }

      expect(await deletion.completed).toMatchObject({ code: 0 });
      expect(await claim.completed).toMatchObject({ code: 0 });
      expect(JSON.parse(readFileSync(join(projectDir, 'delete-result'), 'utf8'))).toEqual({ deleted: first === 'delete' });
      expect(JSON.parse(readFileSync(join(projectDir, 'claim-result'), 'utf8'))).toEqual(first === 'claim' ? [target.name] : []);
      expect(existsSync(marker)).toBe(first === 'claim');
      expect(existsSync(join(projectDir, 'cleanup-started'))).toBe(first === 'delete');
      expect(runner.listAllTaskItems()).toMatchObject(first === 'claim'
        ? [{ name: target.name, kind: 'running', worktreePath }] : []);
      expect(runner.listAllTaskItems()).toHaveLength(first === 'claim' ? 1 : 0);
    } finally {
      writeFileSync(join(projectDir, 'cleanup-release'), 'go');
      for (const worker of [deletion, claim]) {
        if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL');
      }
      await Promise.all([deletion.completed, claim.completed]);
    }
  }, 30_000);

  it('serializes simultaneous automatic same-target additions across processes without lost updates', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-task-store-process-lock-'));
    testDirs.push(projectDir);
    const releaseFile = join(projectDir, 'release');
    const readyFiles = Array.from(
      { length: 12 },
      (_, workerId) => join(projectDir, `ready-${workerId}`),
    );
    const workers = readyFiles.map((readyFile, workerId) => (
      runWorker(projectDir, workerId, readyFile, releaseFile)
    ));

    await waitUntilAllWorkersReady(readyFiles);
    writeFileSync(releaseFile, 'go', 'utf-8');
    const results = await Promise.all(workers);

    expect(results.filter((result) => result === 'created')).toHaveLength(1);
    expect(results.filter((result) => result === 'duplicate')).toHaveLength(11);
    const tasksFile = readFileSync(join(projectDir, '.takt', 'tasks.yaml'), 'utf-8');
    const parsed = parseYaml(tasksFile) as { tasks: Array<{ issue?: number }> };
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.tasks[0]?.issue).toBe(42);
  }, 20_000);

  it('steals a lock left by a dead process immediately', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-task-store-dead-lock-'));
    testDirs.push(projectDir);
    mkdirSync(join(projectDir, '.takt'), { recursive: true });

    const probe = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const deadPid = probe.pid;
    await new Promise((resolve) => probe.once('close', resolve));
    expect(deadPid).toBeTypeOf('number');

    const lockFile = join(projectDir, '.takt', 'tasks.yaml.lock');
    writeFileSync(lockFile, JSON.stringify({ pid: deadPid, processIdentity: { startTime: 'terminated-process-start' } }), 'utf-8');

    const store = new TaskStore(projectDir);
    const startedAt = Date.now();
    const data = store.read();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(data.tasks).toEqual([]);
    expect(existsSync(lockFile)).toBe(false);
  });

  it('ignores a leftover legacy guard directory while recovering a dead owner', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-task-store-dead-guard-'));
    testDirs.push(projectDir);
    mkdirSync(join(projectDir, '.takt'), { recursive: true });
    const probe = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const deadPid = probe.pid;
    await new Promise((resolve) => probe.once('close', resolve));
    expect(deadPid).toBeTypeOf('number');
    const lockFile = join(projectDir, '.takt', 'tasks.yaml.lock');
    writeFileSync(lockFile, JSON.stringify({ pid: deadPid, processIdentity: { startTime: 'terminated-process-start' } }));
    mkdirSync(`${lockFile}.guard`);
    const guardOwner = join(`${lockFile}.guard`, `owner-${String(deadPid)}-00000000-0000-0000-0000-000000000000`);
    writeFileSync(guardOwner, '');

    expect(new TaskStore(projectDir).read()).toEqual({ tasks: [] });
    expect(existsSync(lockFile)).toBe(false);
    expect(existsSync(guardOwner)).toBe(true);
  });

  it('does not steal a lock held by a live process', () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-task-store-live-lock-'));
    testDirs.push(projectDir);
    mkdirSync(join(projectDir, '.takt'), { recursive: true });
    const lockFile = join(projectDir, '.takt', 'tasks.yaml.lock');
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, processIdentity: getSelfProcessIdentity() }), 'utf-8');
    const olderThanStaleThreshold = new Date(Date.now() - 60_000);
    utimesSync(lockFile, olderThanStaleThreshold, olderThanStaleThreshold);

    const store = new TaskStore(projectDir);
    expect(() => store.read()).toThrow(/timed out waiting for lock/);
    expect(existsSync(lockFile)).toBe(true);
  }, 10_000);

  it('recovers a claim blocked by another process holding the tasks.yaml lock', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-claim-lock-recovery-'));
    testDirs.push(projectDir);
    const signalsDir = join(projectDir, 'signals');
    mkdirSync(join(projectDir, '.takt'), { recursive: true });
    mkdirSync(signalsDir, { recursive: true });
    const runner = new TaskRunner(projectDir);
    const pending = runner.addTask('recover after tasks.yaml lock timeout', { slug: 'recover-after-tasks-lock' });

    let holder: SpawnedFixture | undefined;
    try {
      holder = await startLockHolder(projectDir, signalsDir, 'tasks.yaml.lock');

      const claim = spawnFixture('task-store-claim-lock-timeout.ts', [projectDir, join(projectDir, 'claim-1.json')], 30_000);
      expect(await claim.completed).toMatchObject({ code: 0 });
      const blocked = readClaimOutcome(join(projectDir, 'claim-1.json'));
      expect(blocked.claimed).toBeUndefined();
      expect(blocked.errorName).toBe('TaskClaimLockAcquisitionError');
      expect(blocked.code).toBe('TIMEOUT');
      expect(blocked.causeMessage).toMatch(/timed out waiting for lock/);
      expect(parseYaml(readFileSync(runner.getTasksFilePath(), 'utf-8'))).toMatchObject({
        tasks: [{ name: pending.name, status: 'pending' }],
      });

      await stopLockHolder(holder, signalsDir);
      expect(existsSync(join(signalsDir, 'lock-released'))).toBe(true);

      const recovered = spawnFixture('task-store-claim-lock-timeout.ts', [projectDir, join(projectDir, 'claim-2.json')], 30_000);
      expect(await recovered.completed).toMatchObject({ code: 0 });
      expect(readClaimOutcome(join(projectDir, 'claim-2.json'))).toEqual({ claimed: [pending.name] });
      expect(runner.listTaskStateItems()[0]).toMatchObject({ name: pending.name, status: 'running' });
    } finally {
      if (holder !== undefined) await stopLockHolder(holder, signalsDir);
    }
  }, 60_000);

  // Expectation reversed in item 201: #91's expected behaviour (a transient lock timeout must not
  // stop claiming) holds for goal-execution.lock too, so its timeout is now a retryable claim failure.
  it('converts another process holding the goal-execution lock into a recoverable claim timeout', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-claim-goal-lock-'));
    testDirs.push(projectDir);
    const signalsDir = join(projectDir, 'signals');
    mkdirSync(join(projectDir, '.takt'), { recursive: true });
    mkdirSync(signalsDir, { recursive: true });
    const runner = new TaskRunner(projectDir);
    const pending = runner.addTask('claim blocked by the goal execution lock', { slug: 'goal-lock-blocked' });

    let holder: SpawnedFixture | undefined;
    try {
      holder = await startLockHolder(projectDir, signalsDir, 'goal-execution.lock');

      const claim = spawnFixture('task-store-claim-lock-timeout.ts', [projectDir, join(projectDir, 'claim-goal.json')], 30_000);
      expect(await claim.completed).toMatchObject({ code: 0 });
      const outcome = readClaimOutcome(join(projectDir, 'claim-goal.json'));
      expect(outcome.error).toMatch(/Timed out waiting for private file lock/);
      expect(outcome.error).not.toMatch(/File lock: timed out waiting for lock/);
      expect(outcome.errorName).toBe('TaskClaimLockAcquisitionError');
      expect(outcome.code).toBe('TIMEOUT');
      expect(outcome.claimed).toBeUndefined();
      expect(runner.listTaskStateItems()[0]).toMatchObject({ name: pending.name, status: 'pending' });
      expect(existsSync(join(projectDir, '.takt', 'tasks.yaml.lock'))).toBe(false);

      await stopLockHolder(holder, signalsDir);
      holder = undefined;
      // The retry path: once the holder releases the lock, the same claim succeeds.
      expect(runner.claimNextTasks(1).map(({ name }) => name)).toEqual([pending.name]);
    } finally {
      if (holder !== undefined) await stopLockHolder(holder, signalsDir);
    }
  }, 60_000);

  it('prevents concurrent processes from claiming two tasks for the same PR target under tasks.yaml.lock', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-concurrent-claim-target-'));
    testDirs.push(projectDir);
    const signalsDir = join(projectDir, 'signals');
    mkdirSync(signalsDir, { recursive: true });

    const runner = new TaskRunner(projectDir);
    const t1 = runner.addTask('PR 42 task 1', { slug: 'pr-42-first', pr_number: 42, branch: 'feat/pr-42' });
    const t2 = runner.addTask('PR 42 task 2', { slug: 'pr-42-second', pr_number: 42, branch: 'feat/pr-42' });
    const t3 = runner.addTask('Other branch task', { slug: 'other-branch', branch: 'feat/other' });

    const readyFiles = [join(signalsDir, 'ready-1'), join(signalsDir, 'ready-2')];
    const releaseFile = join(signalsDir, 'release');

    const runClaimWorker = (workerId: number, readyFile: string): Promise<string[]> => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--import',
        TSX_ESM_LOADER,
        join(dirname(fixturePath), 'task-store-concurrent-claim.ts'),
        projectDir,
        String(workerId),
        readyFile,
        releaseFile,
      ], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve(JSON.parse(stdout) as string[]);
        else reject(new Error(`Claim worker ${workerId} exited with ${String(code)}: ${stderr}`));
      });
    });

    const workers = [
      runClaimWorker(1, readyFiles[0]!),
      runClaimWorker(2, readyFiles[1]!),
    ] as const;
    const settled = Promise.allSettled(workers);
    try {
      await waitUntilAllWorkersReady(readyFiles);
    } finally {
      writeFileSync(releaseFile, 'go', 'utf-8');
      await settled;
    }

    const [claimed1, claimed2] = await Promise.all(workers);
    const allClaimed = [...claimed1, ...claimed2];

    expect(allClaimed).toHaveLength(2);
    expect(allClaimed).toContain(t1.name);
    expect(allClaimed).toContain(t3.name);
    expect(allClaimed).not.toContain(t2.name);

    const statuses = Object.fromEntries(runner.listTaskStateItems().map((task) => [task.name, task.status]));
    expect(statuses).toEqual({
      [t1.name]: 'running',
      [t2.name]: 'pending',
      [t3.name]: 'running',
    });
  }, 60_000);
});
