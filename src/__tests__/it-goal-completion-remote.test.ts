/**
 * Fixed regression suite (red -> green) for #287 (T12b: `RemoteTaskLifecycle`):
 * - Control: normal remote finish on an active goal writes 1 completion event and clears pending state.
 * - T12b-1: remote fail/finish records unpublished completion in `pending_completion_publications`,
 *   which survives `requeueTask` and subsequent remote `claim`, and is resent by the daemon.
 * - T12b-2: remote fail/finish on an aborted goal classifies delivery as `not_applicable (goal_aborted)`
 *   without writing to inbox or emitting a false "manager was notified" warning on clear failure.
 *
 * Design: state/issue287-design/design.md (§3.4, §3.6, §5 T12)
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { ManagerEventInput } from '../infra/goals/events.js';

const hooks = vi.hoisted(() => ({
  saveOverride: undefined as ((cwd: string, input: ManagerEventInput) => unknown) | undefined,
  git: vi.fn(),
  text: vi.fn(),
  sequence: vi.fn(),
  sha: vi.fn(),
}));

vi.mock('../infra/goals/git-command.js', () => ({
  runGoalGit: hooks.git,
  resolveGoalBranchSha: hooks.sha,
  goalGitText: hooks.text,
}));
vi.mock('../infra/task/remoteExecutionStore.js', () => ({
  RemoteExecutionStore: class {
    constructor(_cwd: string, private readonly id: string) {}
    inputManifest() {
      return Promise.resolve({ version: 1, runSlug: `remote-${this.id}`, directories: [], files: [] });
    }
    acknowledgedSequence = hooks.sequence;
    async assertFinalSequence(sequence: number) {
      if (sequence !== await hooks.sequence()) throw new Error('Remote final log sequence has not been saved');
    }
  },
}));
vi.mock('../infra/workflow/live-intervention-store.js', () => ({
  LiveInterventionFileStore: class {
    read() { return { issuedTotal: 0, instructions: [] }; }
  },
}));
vi.mock('../infra/goals/events.js', async (original) => {
  const actual = await original<typeof import('../infra/goals/events.js')>();
  return {
    ...actual,
    saveManagerEvent: vi.fn((cwd: string, input: ManagerEventInput) => (
      hooks.saveOverride ? hooks.saveOverride(cwd, input) : actual.saveManagerEvent(cwd, input)
    )),
  };
});

import { executionIdentity } from '../core/worker-pool/remoteProtocol.js';
import { publishPendingGoalTaskCompletions } from '../features/daemon/pendingGoalTaskCompletions.js';
import { invalidateAllResolvedConfigCache } from '../infra/config/index.js';
import { readManagerEvents, saveManagerEvent } from '../infra/goals/events.js';
import { GoalStore } from '../infra/goals/store.js';
import { RemoteTaskLifecycle } from '../infra/task/remoteTaskLifecycle.js';
import { TaskStore } from '../infra/task/store.js';
import { TaskRetryService } from '../infra/task/taskRetryService.js';
import { TaskRunner } from '../infra/task/index.js';
import { readPendingGoalTaskCompletions, type PendingCompletionReports } from '../infra/task/taskStateReader.js';
import { PrivateFileLockAcquisitionError } from '../shared/utils/private-file-lock.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';

type Row = Record<string, unknown>;

const ENOSPC = (): PrivateFileLockAcquisitionError => (
  new PrivateFileLockAcquisitionError('ENOSPC: no space left on device', 'ENOSPC', -28, { cause: new Error('ENOSPC') })
);

const roots: string[] = [];

function createRemoteProject(goalOverrides: Partial<ReturnType<typeof goalRecord>> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-goal-completion-remote-')));
  roots.push(root);
  const project = join(root, 'project');
  const globalDir = join(root, 'global');
  mkdirSync(join(project, '.takt', 'goals', goalId), { recursive: true });
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(
    join(project, '.takt', 'config.yaml'),
    'language: en\nprovider: mock\nmanager:\n  auto_run: false\n',
    'utf-8',
  );
  writeFileSync(
    join(project, '.takt', 'goals', goalId, 'goal.json'),
    JSON.stringify({ ...goalRecord(), ...goalOverrides }),
    'utf-8',
  );
  vi.stubEnv('TAKT_CONFIG_DIR', globalDir);
  invalidateAllResolvedConfigCache();

  const runner = new TaskRunner(project);
  const added = runner.addTask('Remote goal work', { workflow: 'default', goal_id: goalId });
  const store = new TaskStore(project);
  const lifecycle = new RemoteTaskLifecycle(project, store, vi.fn());
  const registrationGeneration = randomUUID();
  const claimRequest = {
    kind: 'claim' as const,
    taskName: added.name,
    workerId: 'w1',
    registrationGeneration,
    requestId: 'req-1',
    leaseExpiresAt: 60_000,
  };
  return { root, project, globalDir, taskName: added.name, store, lifecycle, claimRequest };
}

function rawRecord(project: string, name: string): Row {
  const parsed = parseYaml(readFileSync(join(project, '.takt', 'tasks.yaml'), 'utf8')) as { tasks: Row[] };
  const record = parsed.tasks.find((task) => task.name === name);
  if (record === undefined) throw new Error(`no record named ${name} in tasks.yaml`);
  return record;
}

function warnings(): string[] {
  return vi.mocked(console.log).mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.includes('[WARN]'));
}

async function readPending(project: string) {
  const invalid: unknown[] = [];
  const reports: PendingCompletionReports = {
    invalid: (_key, error) => { invalid.push(error); },
    valid: () => {},
  };
  const items = await readPendingGoalTaskCompletions(project, reports);
  return { items, invalid };
}

beforeEach(() => {
  hooks.saveOverride = undefined;
  hooks.git.mockReset();
  hooks.text.mockReset();
  hooks.sequence.mockReset();
  hooks.sha.mockReset();
  vi.mocked(saveManagerEvent).mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  hooks.git.mockResolvedValue({ output: Buffer.from('https://example.test/repo.git\n'), code: 0, truncated: false });
  hooks.sha.mockResolvedValue('a'.repeat(40));
  hooks.sequence.mockResolvedValue(2);
  hooks.text.mockResolvedValue('b'.repeat(40));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('#287 (T12b): RemoteTaskLifecycle uses shared outbox and typed delivery results', () => {
  it('Control-T12b: finishes a remote goal task on an active goal, writes 1 inbox event, and clears pending state', async () => {
    const { project, taskName, lifecycle, claimRequest } = createRemoteProject();
    const claimed = await lifecycle.request(claimRequest, 1);
    expect(claimed.kind).toBe('claim');
    if (claimed.kind !== 'claim' || claimed.assignment === null) throw new Error('expected remote claim');

    const artifacts = {
      branch: claimed.assignment.branch,
      sha: 'b'.repeat(40),
      runSlug: `remote-${claimed.assignment.executionId}`,
      finalLogSequence: 2,
    };
    hooks.git.mockResolvedValue({ code: 1, output: Buffer.alloc(0), truncated: false });
    await lifecycle.request({
      kind: 'finish',
      assignment: executionIdentity(claimed.assignment),
      now: 1,
      success: true,
      artifacts,
    }, 1);

    const events = readManagerEvents(project);
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toMatchObject({
      kind: 'completion',
      goalId,
      taskName,
      runSlug: artifacts.runSlug,
      result: { success: true, sha: artifacts.sha },
    });
    expect((await readPending(project)).items).toEqual([]);
  });

  it('T12b-1: preserves remote failure outbox across requeueTask and re-claim after ENOSPC so daemon resends it', async () => {
    const { project, globalDir, taskName, store, lifecycle, claimRequest } = createRemoteProject();
    const claimed1 = await lifecycle.request(claimRequest, 1);
    if (claimed1.kind !== 'claim' || claimed1.assignment === null) throw new Error('expected remote claim');
    const exec1 = claimed1.assignment.executionId;
    const runSlug1 = `remote-${exec1}`;

    hooks.saveOverride = () => { throw ENOSPC(); };
    await lifecycle.request({
      kind: 'fail',
      assignment: executionIdentity(claimed1.assignment),
      reason: 'worker disconnected',
    }, 1);

    expect(readManagerEvents(project)).toEqual([]);
    expect(rawRecord(project, taskName).pending_completion_publications).toEqual([
      expect.objectContaining({
        goal_id: goalId,
        status: 'failed',
        run_slug: runSlug1,
        execution_id: exec1,
      }),
    ]);

    // Requeue and re-claim on the remote worker -> attempt 1 outbox must survive both transitions.
    new TaskRetryService(project, store.getTasksFilePath(), store).requeueTask(taskName, ['failed']);
    await lifecycle.request({
      kind: 'retry-state',
      assignment: executionIdentity(claimed1.assignment),
      ready: true,
    }, 1);
    const claimed2 = await lifecycle.request({ ...claimRequest, requestId: 'req-2' }, 1);
    if (claimed2.kind !== 'claim' || claimed2.assignment === null) throw new Error('expected second remote claim');
    expect(claimed2.assignment.executionId).not.toBe(exec1);

    const pendingAfterReclaim = await readPending(project);
    expect(pendingAfterReclaim.invalid).toEqual([]);
    expect(pendingAfterReclaim.items).toEqual([
      expect.objectContaining({
        name: taskName,
        goalId,
        status: 'failed',
        runSlug: runSlug1,
        executionId: exec1,
      }),
    ]);

    // Daemon resends attempt 1 and clears only attempt 1 without disturbing the running attempt 2.
    const resendErrors: unknown[] = [];
    await publishPendingGoalTaskCompletions(
      globalDir,
      pendingAfterReclaim.items.map((item) => ({ ...item, repositoryDirectory: project })),
      async (repoDir, id) => new GoalStore(repoDir).getSync(id),
      (error) => { resendErrors.push(error); },
    );
    expect(resendErrors).toEqual([]);
    expect((await readPending(project)).items).toEqual([]);
    expect(rawRecord(project, taskName).status).toBe('running');
    expect(rawRecord(project, taskName).execution_id).toBe(claimed2.assignment.executionId);
    expect(readManagerEvents(project)).toHaveLength(1);
  });

  it('T12b-2: treats aborted goal as not_applicable on remote completion without false "manager was notified" warning on clear failure', async () => {
    const { project, taskName, store, lifecycle, claimRequest } = createRemoteProject();
    const claimed = await lifecycle.request(claimRequest, 1);
    if (claimed.kind !== 'claim' || claimed.assignment === null) throw new Error('expected remote claim');

    // Goal is aborted while remote worker is running.
    await new GoalStore(project).update(goalId, (goal) => ({ ...goal, executionStatus: 'aborted' }));

    // Let the fail save succeed, then fail the follow-up clear update to assert warning wording.
    const originalUpdate = store.update.bind(store);
    let updateCalls = 0;
    vi.spyOn(store, 'update').mockImplementation((...args) => {
      updateCalls += 1;
      if (updateCalls === 2) throw ENOSPC();
      return originalUpdate(...args);
    });

    await lifecycle.request({
      kind: 'fail',
      assignment: executionIdentity(claimed.assignment),
      reason: 'aborted by operator',
    }, 1);

    expect(readManagerEvents(project)).toEqual([]);
    expect(rawRecord(project, taskName).pending_completion_publications).toEqual([
      expect.objectContaining({
        goal_id: goalId,
        status: 'failed',
        execution_id: claimed.assignment.executionId,
      }),
    ]);
    const emitted = warnings();
    expect(emitted.length).toBeGreaterThanOrEqual(1);
    for (const line of emitted) {
      expect(line).not.toContain('manager was notified');
    }
  });
});
