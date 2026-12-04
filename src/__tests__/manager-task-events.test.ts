import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskRunner } from '../infra/task/runner.js';
import { TaskStore } from '../infra/task/store.js';
import { TaskRecordSchema, TasksFileSchema, type TaskRecord, type TasksFileData } from '../infra/task/schema.js';
import type { TaskInfo, TaskState } from '../infra/task/types.js';
import { goalRecord } from './helpers/goal-fixtures.js';
const save = vi.hoisted(() => vi.fn());
vi.mock('../infra/goals/events.js', () => ({ saveManagerEvent: save }));
import { claimTasksWithGoalCompletions, failInterruptedTasksWithGoalEvents, TaskClaimLockUnavailableError } from '../features/tasks/execute/claimTasks.js';
import { PrivateFileLockAcquisitionError } from '../shared/utils/private-file-lock.js';
import { TaskClaimLockAcquisitionError } from '../infra/task/taskLifecycleService.js';
beforeEach(() => save.mockReset());
afterEach(() => vi.restoreAllMocks());

function lockTimeoutFailure(): Error {
  const message = 'File lock: timed out waiting for lock: /project/.takt/tasks.yaml.lock';
  return new Error(message);
}
it('publishes task setup failures once when claiming changes their state', () => {
  let status = 'pending';
  const record = () => ({ name: 'task-a', goalId: goalRecord().id, status, runSlug: 'setup-run', completion: { success: false, interrupted: false } });
  const runner = {
    listTaskStateItems: vi.fn(() => [record()]),
    claimNextTasks: (_count: number, _check: unknown, onSetupFailed: (task: unknown) => void) => {
      if (status === 'pending') {
        status = 'failed';
        onSetupFailed(record());
      }
      return [];
    },
  };
  const taskRunner = runner as unknown as TaskRunner;
  const claimed = claimTasksWithGoalCompletions(taskRunner, 1, '/project', new AbortController().signal) as {
    tasks: TaskInfo[]; setupFailedTasks: TaskState[] };
  // #169: the claim returns the saved states instead of the names; the names checked are the same.
  expect(claimed.tasks).toEqual([]);
  expect(claimed.setupFailedTasks.map((task) => task.name)).toEqual(['task-a']);
  // #294: a batch without a saved PR merge task keeps the single read it always had.
  expect(runner.listTaskStateItems).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledExactlyOnceWith('/project', { kind: 'completion', goalId: goalRecord().id, taskName: 'task-a', runSlug: 'setup-run', result: { success: false, interrupted: false } });
  claimTasksWithGoalCompletions(taskRunner, 1, '/project', new AbortController().signal); expect(save).toHaveBeenCalledOnce();
});
it('publishes newly interrupted goal tasks while leaving older results untouched', async () => {
  let status: TaskState['status'] = 'running';
  const completion = { success: false, interrupted: true };
  const record = (): TaskState => ({ name: 'task-a', goalId: goalRecord().id, status, kind: status,
    runSlug: 'run-a', completion, createdAt: '2026-10-06T00:00:00Z', filePath: '/project/.takt/tasks.yaml' });
  const runner = {
    listTaskStateItems: () => [record(), { ...record(), name: 'old', status: 'failed', kind: 'failed', runSlug: 'old-run' }],
    // #294: the recovery snapshot is read first, then the selected records are saved.
    staleInterruptedTaskCandidates: () => status === 'running' ? [record()] : [],
    saveInterruptedRunningTasks: (candidates: readonly TaskRecord[], onRecovered?: (task: TaskState) => void) => {
      if (!candidates.some((task) => task.name === 'task-a')) return 0;
      status = 'failed';
      onRecovered?.(record());
      return 1;
    },
  } as unknown as TaskRunner;
  expect(await failInterruptedTasksWithGoalEvents(runner, '/project')).toBe(1);
  expect(save).toHaveBeenCalledExactlyOnceWith('/project', { kind: 'completion', goalId: goalRecord().id, taskName: 'task-a', runSlug: 'run-a', result: completion });
  expect(await failInterruptedTasksWithGoalEvents(runner, '/project')).toBe(0); expect(save).toHaveBeenCalledOnce();
});

it('publishes only goal tasks actually recovered and saved by the lifecycle', async () => {
  const running = TaskRecordSchema.parse({
    name: 'recovered', content: 'Task', status: 'running', owner_pid: null, owner_start_time: null,
    goal_id: goalRecord().id, created_at: '2026-10-06T00:00:00Z',
    started_at: '2026-10-06T00:00:00Z', completed_at: null,
  });
  let state: TasksFileData = { tasks: [
    running,
    { ...running, name: 'changed-owner' },
    { ...running, name: 'live', owner_pid: process.pid },
    { ...running, name: 'ordinary', goal_id: undefined },
    { ...running, name: 'old', status: 'failed' as const, completed_at: '2026-10-06T00:01:00Z', failure: { error: 'old failure' } },
  ] };
  vi.spyOn(TaskStore.prototype, 'read').mockImplementation(() => structuredClone(state));
  vi.spyOn(TaskStore.prototype, 'update').mockImplementation((mutator) => {
    state = { tasks: state.tasks.map((task) => task.name === 'changed-owner'
      ? { ...task, owner_pid: process.pid } : { ...task, branch: 'latest-branch' }) };
    const next = mutator(state);
    if (next !== undefined) state = TasksFileSchema.parse(next);
    return state;
  });
  save.mockImplementation(() => {
    expect(state.tasks[0]?.status).toBe('failed');
  });
  const runner = new TaskRunner('/project');

  expect(await failInterruptedTasksWithGoalEvents(runner, '/project')).toBe(2);

  expect(state.tasks.map(({ status }) => status)).toEqual(['failed', 'running', 'running', 'failed', 'failed']);
  expect(save).toHaveBeenCalledExactlyOnceWith('/project', {
    kind: 'completion', goalId: goalRecord().id, taskName: 'recovered', runSlug: expect.stringMatching(/^setup-/),
    result: expect.objectContaining({ success: false, interrupted: true, workflowResult: 'error', branch: 'latest-branch' }),
  });
  expect(await failInterruptedTasksWithGoalEvents(runner, '/project')).toBe(0);
  expect(save).toHaveBeenCalledOnce();
});

it.each([false, true])('publishes only its own saved recovery when another caller commits first (own task: %s)', async (hasOwnTask) => {
  const completion = { success: false, interrupted: true };
  const record = (name: string, status: TaskState['status']): TaskState => ({
    name, kind: status, status, goalId: goalRecord().id, runSlug: `run-${name}`, completion,
    createdAt: '2026-10-06T00:00:00Z', filePath: '/project/.takt/tasks.yaml',
  });
  let tasks = [record('other-caller', 'running'), ...(hasOwnTask ? [record('own', 'running')] : [])];
  const runner = {
    listTaskStateItems: () => tasks,
    // #294: the snapshot is taken first; only the task this caller held is saved.
    staleInterruptedTaskCandidates: () => tasks.filter((task) => task.status === 'running'),
    saveInterruptedRunningTasks: (candidates: readonly TaskRecord[], onRecovered?: (task: TaskState) => void) => {
      const own = tasks.find((task) => task.name === 'own' && task.status === 'running'
        && candidates.some((candidate) => candidate.name === task.name));
      // 一覧取得と更新の間に、競合相手が other-caller を保存した状態を再現する。
      tasks = tasks.map((task) => record(task.name, 'failed'));
      if (own === undefined) return 0;
      onRecovered?.(record(own.name, 'failed'));
      return 1;
    },
  } as unknown as TaskRunner;

  expect(await failInterruptedTasksWithGoalEvents(runner, '/project')).toBe(hasOwnTask ? 1 : 0);

  expect(save.mock.calls).toEqual(hasOwnTask ? [[
    '/project', { kind: 'completion', goalId: goalRecord().id, taskName: 'own', runSlug: 'run-own', result: completion },
  ]] : []);
  expect(await failInterruptedTasksWithGoalEvents(runner, '/project')).toBe(0);
  expect(save).toHaveBeenCalledTimes(hasOwnTask ? 1 : 0);
});

it.each(['goalId', 'completion', 'runSlug'] as const)('does not publish a recovered task without %s', async (missing) => {
  const task: TaskState = { name: 'task-a', kind: 'failed', status: 'failed', goalId: goalRecord().id,
    runSlug: 'run-a', completion: { success: false, interrupted: true },
    createdAt: '2026-10-06T00:00:00Z', filePath: '/project/.takt/tasks.yaml' };
  delete task[missing];
  let recovered = false;
  const runner = {
    listTaskStateItems: () => [{ ...task, status: recovered ? 'failed' : 'running' }],
    staleInterruptedTaskCandidates: () => recovered ? [] : [{ ...task, status: 'running' }],
    saveInterruptedRunningTasks: (_candidates: readonly TaskRecord[], onRecovered?: (task: TaskState) => void) => {
      recovered = true;
      onRecovered?.(task);
      return 1;
    },
  } as unknown as TaskRunner;

  expect(await failInterruptedTasksWithGoalEvents(runner, '/project')).toBe(1);

  expect(save).not.toHaveBeenCalled();
});

describe.each(['private', 'task-store'] as const)('eligible pending tasks for %s acquisition failures', (source) => {
  it.each([
    { goalId: undefined, status: 'pending', retry: true },
    { goalId: goalRecord().id, status: 'pending', retry: true },
    { goalId: goalRecord().id, status: 'failed', retry: false },
  ])('wraps claim ENOSPC only for eligible pending tasks: %j', ({ goalId, status, retry }) => {
    const failure = source === 'private'
      ? new PrivateFileLockAcquisitionError('disk full', 'ENOSPC', undefined, {})
      : new TaskClaimLockAcquisitionError('disk full', 'ENOSPC', { cause: new Error('disk full') });
    const runner = {
      listTaskStateItems: () => [{ name: 'task-a', goalId, status }],
      claimNextTasks: () => { throw failure; },
    } as unknown as TaskRunner;
    const claim = () => claimTasksWithGoalCompletions(runner, 1, '/project', new AbortController().signal);
    if (retry) {
      expect(claim).toThrow(TaskClaimLockUnavailableError);
      expect(claim).toThrow(expect.objectContaining({ cause: failure }));
    } else expect(claim).toThrow(failure);
    expect(save).not.toHaveBeenCalled();
  });
});

describe('tasks.yaml write-lock timeout failure', () => {
  it.each([
    { goalTasksOnly: false, goalId: undefined },
    { goalTasksOnly: true, goalId: undefined },
    { goalTasksOnly: true, goalId: goalRecord().id },
  ])('treats a classified write-lock timeout as a recoverable claim failure: %j', ({ goalTasksOnly, goalId }) => {
    const failure = new TaskClaimLockAcquisitionError(
      'File lock: timed out waiting for lock: /project/.takt/tasks.yaml.lock', 'TIMEOUT',
    );
    const runner = {
      listTaskStateItems: () => [{ name: 'task-a', goalId, status: 'pending' }],
      claimNextTasks: () => { throw failure; },
    } as unknown as TaskRunner;
    const claim = () => claimTasksWithGoalCompletions(runner, 1, '/project', new AbortController().signal, goalTasksOnly);
    expect(claim).toThrow(TaskClaimLockUnavailableError);
    expect(claim).toThrow(expect.objectContaining({ cause: failure, code: 'TIMEOUT' }));
    expect(save).not.toHaveBeenCalled();
  });

  it.each([false, true])('treats a raw write-lock timeout read as a recoverable claim failure: goalTasksOnly=%s', (goalTasksOnly) => {
    const failure = lockTimeoutFailure();
    const claimNextTasks = vi.fn(() => [] as never[]);
    const runner = {
      listTaskStateItems: () => { throw failure; },
      claimNextTasks,
    } as unknown as TaskRunner;
    const claim = () => claimTasksWithGoalCompletions(runner, 1, '/project', new AbortController().signal, goalTasksOnly);

    expect(claim).toThrow(TaskClaimLockUnavailableError);
    expect(claim).toThrow(expect.objectContaining({ cause: failure, code: 'TIMEOUT' }));
    expect(claimNextTasks).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('classifies a timeout when the earlier snapshot showed no pending claim candidate', () => {
    const runner = {
      listTaskStateItems: () => [{ name: 'task-a', goalId: undefined, status: 'running' }],
      claimNextTasks: () => { throw lockTimeoutFailure(); },
    } as unknown as TaskRunner;
    expect(() => claimTasksWithGoalCompletions(runner, 1, '/project', new AbortController().signal))
      .toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
  });

  it('does not treat a non-timeout lock error as a recoverable claim failure', () => {
    const runner = {
      listTaskStateItems: () => [{ name: 'task-a', goalId: undefined, status: 'pending' }],
      claimNextTasks: () => {
        throw new Error('private file lock content is missing: /project/.takt/goal-execution.lock');
      },
    } as unknown as TaskRunner;
    expect(() => claimTasksWithGoalCompletions(runner, 1, '/project', new AbortController().signal))
      .toThrow('private file lock content is missing');
  });
});
