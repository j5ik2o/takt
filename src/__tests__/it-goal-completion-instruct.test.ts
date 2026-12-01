/**
 * Fixed regression suite (red -> green) for #217 (`instructBranch` direct re-execution):
 * - T11a: active goal task re-executed via `instructBranch` (`execute` path) publishes completion
 *   through the unified contract (persisting to outbox, writing to manager inbox, clearing outbox;
 *   and keeping outbox on transient ENOSPC failure so the daemon can resend).
 * - T11b: aborted goal task re-executed via `instructBranch` writes 0 inbox events and clears its
 *   outbox entry via `not_applicable (goal_aborted)` without false "manager was notified" warnings.
 * - Normal controls: non-goal task via `instructBranch` does not notify; `save_task` path requeues
 *   a goal task to `pending` preserving `goal_id`.
 *
 * Design: state/issue287-design/design.md (§3.5 Policy 1, §5 T11)
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { ManagerEventInput } from '../infra/goals/events.js';

const INSTRUCT_RUN_SLUG = 'run-instruct-attempt-2';

const hooks = vi.hoisted(() => ({
  saveOverride: undefined as ((cwd: string, input: ManagerEventInput) => unknown) | undefined,
  runInstructMode: vi.fn(),
  resolveTaskExecution: vi.fn(),
  runWorkflowExecution: vi.fn(),
}));

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFileSync: vi.fn(() => ''),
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
vi.mock('../infra/task/index.js', async (original) => ({
  ...await original<typeof import('../infra/task/index.js')>(),
  detectDefaultBranch: vi.fn(() => 'main'),
}));
vi.mock('../infra/config/index.js', async (original) => ({
  ...await original<typeof import('../infra/config/index.js')>(),
  getWorkflowDescription: vi.fn(() => ({
    name: 'default',
    description: 'desc',
    workflowStructure: [],
    stepPreviews: [],
  })),
}));
vi.mock('../features/tasks/list/requeueHelpers.js', async (original) => ({
  ...await original<typeof import('../features/tasks/list/requeueHelpers.js')>(),
  selectWorkflowWithOptionalReuse: vi.fn(async () => 'default'),
  selectRunSessionContext: vi.fn(async () => ({ kind: 'value' as const, value: undefined })),
}));
vi.mock('../features/interactive/index.js', async (original) => ({
  ...await original<typeof import('../features/interactive/index.js')>(),
  findRunForTask: vi.fn(() => null),
}));
vi.mock('../features/tasks/list/instructMode.js', () => ({
  runInstructMode: (...args: unknown[]) => hooks.runInstructMode(...args),
}));
vi.mock('../features/tasks/execute/providerPreflight.js', () => ({
  checkPendingTaskProviders: vi.fn(async () => undefined),
  checkTaskNameProvider: vi.fn(async () => undefined),
  checkQueuedTaskProviders: vi.fn(async () => undefined),
  terminalProviderConfirmation: vi.fn(() => undefined),
}));
vi.mock('../features/tasks/execute/resolveTask.js', async (original) => ({
  ...await original<typeof import('../features/tasks/execute/resolveTask.js')>(),
  resolveTaskExecution: (...args: unknown[]) => hooks.resolveTaskExecution(...args),
}));
vi.mock('../features/tasks/execute/postExecution.js', () => ({
  postExecutionFlow: vi.fn(),
}));
vi.mock('../features/tasks/execute/workflowExecutionApi.js', () => ({
  runWorkflowExecution: (...args: unknown[]) => hooks.runWorkflowExecution(...args),
}));

import { instructBranch } from '../features/tasks/list/taskInstructionActions.js';
import { invalidateAllResolvedConfigCache } from '../infra/config/index.js';
import { readManagerEvents, saveManagerEvent } from '../infra/goals/events.js';
import { TaskRunner } from '../infra/task/index.js';
import { readPendingGoalTaskCompletions, type PendingCompletionReports } from '../infra/task/taskStateReader.js';
import { PrivateFileLockAcquisitionError } from '../shared/utils/private-file-lock.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';

type Row = Record<string, unknown>;

const STARTED = '2026-12-01T00:00:00.000Z';
const FINISHED = '2026-12-01T00:01:00.000Z';
const ENOSPC = (): PrivateFileLockAcquisitionError => (
  new PrivateFileLockAcquisitionError('ENOSPC: no space left on device', 'ENOSPC', -28, { cause: new Error('ENOSPC') })
);

const roots: string[] = [];

function createProject(goalOverrides: Partial<ReturnType<typeof goalRecord>> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-goal-completion-instruct-')));
  roots.push(root);
  const project = join(root, 'project');
  const globalDir = join(root, 'global');
  const worktreePath = join(project, '.takt', 'worktrees', 'instruct-wt');
  mkdirSync(join(project, '.takt', 'goals', goalId), { recursive: true });
  mkdirSync(worktreePath, { recursive: true });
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
  return { root, project, globalDir, worktreePath };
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

function createCompletedTask(project: string, worktreePath: string, withGoal: boolean) {
  const runner = new TaskRunner(project);
  runner.addTask('Initial task work', {
    workflow: 'default',
    ...(withGoal ? { goal_id: goalId } : {}),
  });
  const [claimed] = runner.claimNextTasks(1);
  const started = runner.updateRunningTaskExecution(claimed!.name, {
    runSlug: 'run-initial-1',
    worktreePath,
    branch: 'takt/instruct-branch',
  });
  runner.completeTask({
    task: started,
    success: true,
    response: 'initial done',
    executionLog: [],
    startedAt: STARTED,
    completedAt: FINISHED,
    worktreePath,
    branch: 'takt/instruct-branch',
    completion: { success: true, interrupted: false, workflowResult: 'completed' },
  });
  const target = runner.listAllTaskItems().find((item) => item.name === started.name);
  if (target === undefined) throw new Error('expected completed task item');
  return { runner, target };
}

beforeEach(() => {
  hooks.saveOverride = undefined;
  hooks.runInstructMode.mockReset();
  hooks.resolveTaskExecution.mockReset();
  hooks.runWorkflowExecution.mockReset();
  vi.mocked(saveManagerEvent).mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  hooks.runInstructMode.mockResolvedValue({
    action: 'execute',
    task: 'Refine implementation per instruct feedback',
    source: 'go',
  });
  hooks.runWorkflowExecution.mockResolvedValue({ success: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('#217 (T11): instructBranch direct re-execution integrates with unified goal completion contract', () => {
  it('T11a-1: publishes completion to manager inbox and clears outbox when instructBranch executes an active goal task', async () => {
    const { project, worktreePath } = createProject({ executionStatus: 'active' });
    const { target } = createCompletedTask(project, worktreePath, true);
    hooks.resolveTaskExecution.mockResolvedValue({
      execCwd: worktreePath,
      workflowIdentifier: 'default',
      reportDirName: INSTRUCT_RUN_SLUG,
      isWorktree: false,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
    });

    const succeeded = await instructBranch(project, target);

    expect(succeeded).toBe(true);
    const events = readManagerEvents(project);
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toMatchObject({
      kind: 'completion',
      goalId,
      taskName: target.name,
      runSlug: INSTRUCT_RUN_SLUG,
      result: { success: true, workflowResult: 'completed' },
    });
    expect((await readPending(project)).items).toEqual([]);
    expect(rawRecord(project, target.name).pending_completion_publications).toBeUndefined();
  });

  it('T11a-2: keeps pending_completion_publications entry for daemon resend when saveManagerEvent fails during instructBranch execution', async () => {
    const { project, worktreePath } = createProject({ executionStatus: 'active' });
    const { target } = createCompletedTask(project, worktreePath, true);
    hooks.resolveTaskExecution.mockResolvedValue({
      execCwd: worktreePath,
      workflowIdentifier: 'default',
      reportDirName: INSTRUCT_RUN_SLUG,
      isWorktree: false,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
    });
    hooks.saveOverride = () => { throw ENOSPC(); };

    const succeeded = await instructBranch(project, target);

    expect(succeeded).toBe(true);
    expect(readManagerEvents(project)).toEqual([]);
    const saved = rawRecord(project, target.name);
    expect(saved.pending_completion_publications).toEqual([
      expect.objectContaining({
        goal_id: goalId,
        status: 'completed',
        run_slug: INSTRUCT_RUN_SLUG,
      }),
    ]);
    const { items, invalid } = await readPending(project);
    expect(invalid).toEqual([]);
    expect(items).toEqual([
      expect.objectContaining({
        name: target.name,
        goalId,
        status: 'completed',
        runSlug: INSTRUCT_RUN_SLUG,
      }),
    ]);
  });

  it('T11b: treats an aborted goal as not_applicable during instructBranch without writing to inbox or falsely claiming notification', async () => {
    const { project, worktreePath } = createProject({ executionStatus: 'active' });
    const { target } = createCompletedTask(project, worktreePath, true);
    hooks.resolveTaskExecution.mockResolvedValue({
      execCwd: worktreePath,
      workflowIdentifier: 'default',
      reportDirName: INSTRUCT_RUN_SLUG,
      isWorktree: false,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
    });
    // Goal is aborted right as the instructed workflow completes, before publication runs.
    hooks.runWorkflowExecution.mockImplementationOnce(async () => {
      writeFileSync(
        join(project, '.takt', 'goals', goalId, 'goal.json'),
        JSON.stringify({ ...goalRecord(), executionStatus: 'aborted' }),
        'utf-8',
      );
      return { success: true };
    });

    const succeeded = await instructBranch(project, target);

    // Goal aborted during execution triggers GoalAbortedError, so execution returns false.
    expect(succeeded).toBe(false);
    // Must have invoked the unified publication path (which gets not_applicable: goal_aborted).
    expect(saveManagerEvent).toHaveBeenCalledOnce();
    expect(readManagerEvents(project)).toEqual([]);
    expect((await readPending(project)).items).toEqual([]);
    for (const line of warnings()) {
      expect(line).not.toContain('manager was notified');
    }
  });

  it('Control-T11c: does not notify manager when instructBranch executes a non-goal task', async () => {
    const { project, worktreePath } = createProject({ executionStatus: 'active' });
    const { target } = createCompletedTask(project, worktreePath, false);
    hooks.resolveTaskExecution.mockResolvedValue({
      execCwd: worktreePath,
      workflowIdentifier: 'default',
      reportDirName: INSTRUCT_RUN_SLUG,
      isWorktree: false,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
    });

    const succeeded = await instructBranch(project, target);

    expect(succeeded).toBe(true);
    expect(saveManagerEvent).not.toHaveBeenCalled();
    expect(readManagerEvents(project)).toEqual([]);
    expect((await readPending(project)).items).toEqual([]);
  });

  it('Control-T11d: instructBranch save_task path requeues goal task to pending while retaining goal_id', async () => {
    const { project, worktreePath } = createProject({ executionStatus: 'active' });
    const { target } = createCompletedTask(project, worktreePath, true);
    hooks.runInstructMode.mockResolvedValue({
      action: 'save_task',
      task: 'Queue revised goal task',
      source: 'go',
    });

    const succeeded = await instructBranch(project, target);

    expect(succeeded).toBe(true);
    expect(rawRecord(project, target.name)).toMatchObject({
      status: 'pending',
      goal_id: goalId,
    });
  });
});
