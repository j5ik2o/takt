import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runAllTasks } from '../features/tasks/execute/runAllTasks.js';
import * as cloneGate from '../features/tasks/execute/prMergeCloneClaimGate.js';
import { BuiltinProjectRuntime } from '../features/workerPool/builtinProjectRuntime.js';
import { readManagerEvents } from '../infra/goals/events.js';
import { GoalStore } from '../infra/goals/store.js';
import { publishAndClearPendingMark } from '../infra/task/goalCompletionPublication.js';
import { getProjectExecutionOwner } from '../infra/task/project-execution-lock.js';
import { TaskRunner } from '../infra/task/runner.js';
import type { TaskRecord } from '../infra/task/schema.js';
import { TaskStore } from '../infra/task/store.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { TSX_ESM_LOADER } from './helpers/typescript-source.js';

vi.mock('../features/tasks/execute/parallelExecution.js', async (original) => ({
  ...await original<typeof import('../features/tasks/execute/parallelExecution.js')>(),
  runWithWorkerPool: async () => ({ success: 0, fail: 0, executedTaskNames: [] }),
}));

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

it.each(['run', 'inspect'] as const)('%s preserves the claim made after judging a stale execution', async (entrypoint) => {
  const cwd = mkdtempSync(join(tmpdir(), 'takt-interrupted-execution-'));
  directories.push(cwd);
  vi.stubEnv('TAKT_CONFIG_DIR', join(cwd, 'config'));
  const runner = new TaskRunner(cwd);
  const store = new TaskStore(cwd);
  const goal = goalRecord();
  await new GoalStore(cwd).create(goal);
  writeFileSync(join(cwd, '.takt/config.yaml'), 'auto_requeue_max_attempts: 0\n');
  const { name } = runner.addTask('Recover an interrupted attempt', { goal_id: goal.id, worktree: false });
  expect(runner.claimNextTasks(1)).toHaveLength(1);
  store.update(({ tasks }) => ({ tasks: tasks.map((task) => ({ ...task, owner_pid: null, owner_start_time: null })) }));
  const first = store.read().tasks[0]!;
  expect(first.execution_id).toBeDefined();

  // A waits for another candidate's clone gate after selecting E1 for recovery.
  const { name: mergeName } = runner.startPrMergeTask({
    prNumber: 313,
    headBranch: 'feature',
    baseBranch: 'main',
    headSha: 'a'.repeat(40),
    headRepositoryUrl: 'git@github.com:example/project.git',
    headRepositoryPushUrls: ['git@github.com:example/project.git'],
    workflow: 'pr-merge',
    method: 'squash',
    worktreePath: join(cwd, 'clone'),
    threatCheckMaxDiffBytes: 1000,
  });
  const otherGoalId = randomUUID();
  store.update(({ tasks }) => ({ tasks: tasks.map((task) => task.name === mergeName
    ? { ...task, goal_id: otherGoalId, owner_pid: null, owner_start_time: null }
    : task) }));
  const child = spawn(process.execPath, ['--import', TSX_ESM_LOADER, '--input-type=module', '-e', `
    import { TaskRunner } from ${JSON.stringify(new URL('../infra/task/runner.ts', import.meta.url).href)};
    process.once('message', ({ cwd, name }) => {
      const claimed = new TaskRunner(cwd).claimNextTasks(1);
      process.send(claimed.length === 1 && claimed[0].name === name);
    });
    process.on('disconnect', () => process.exit(0));
  `], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exited = once(child, 'exit');
  const readTarget = () => store.read().tasks.find((task) => task.name === name);
  let claimed: TaskRecord | undefined;
  const gate = vi.spyOn(cloneGate, 'acquireSavedPrMergeCloneGate').mockImplementationOnce(async () => {
    expect(getProjectExecutionOwner(cwd)?.pid).toBe(entrypoint === 'run' ? process.pid : undefined);
    expect(runner.failInterruptedRunningTasks(goal.id, (task) => {
      publishAndClearPendingMark(runner.clearCompletionPublicationPending.bind(runner), cwd, task);
    })).toBe(1);
    expect(readTarget()).toMatchObject({ status: 'failed', execution_id: first.execution_id });
    runner.requeueFailedTask(name);
    const message = once(child, 'message');
    child.send({ cwd, name });
    const [didClaim] = await Promise.race([message, exited]);
    expect(didClaim).toBe(true);
    claimed = readTarget();
    expect(claimed).toMatchObject({ status: 'running', owner_pid: child.pid });
    expect(claimed?.execution_id).toBeDefined();
    expect(claimed?.execution_id).not.toBe(first.execution_id);
    return { outcome: 'held', reason: 'Test clone gate is held' };
  });

  try {
    if (entrypoint === 'run') {
      await runAllTasks(cwd);
    } else {
      await new BuiltinProjectRuntime(cwd, vi.fn(), vi.fn()).inspect();
    }

    expect(gate).toHaveBeenCalledTimes(1);
    const second = readTarget()!;
    expect(second).toEqual(claimed);
    expect(runner.saveInterruptedRunningTasks([{ ...second, execution_id: first.execution_id }])).toBe(0);
    expect(readTarget()).toEqual(claimed);
    expect(readManagerEvents(cwd).filter(({ event }) => event.kind === 'completion')).toHaveLength(1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});
