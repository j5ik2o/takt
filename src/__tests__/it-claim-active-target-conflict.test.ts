import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskLifecycleService } from '../infra/task/taskLifecycleService.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TaskStore } from '../infra/task/store.js';
import { TaskRecordSchema, type TaskRecord, type TaskStatus } from '../infra/task/schema.js';
import type { TaskInfo } from '../infra/task/types.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';

const { mockExecuteRunTaskAndComplete } = vi.hoisted(() => ({
  mockExecuteRunTaskAndComplete: vi.fn<
    (task: TaskInfo, taskRunner: TaskRunner, cwd: string) => Promise<boolean>
  >(),
}));

vi.mock('../features/tasks/execute/providerPreflight.js', () => ({
  checkQueuedTaskProviders: vi.fn(async () => undefined),
  checkPendingTaskProviders: vi.fn(async () => undefined),
  checkTaskNameProvider: vi.fn(async () => undefined),
  checkTaskProviders: vi.fn(async () => undefined),
  runtimeAssignmentUnavailableReason: vi.fn(() => undefined),
  terminalProviderConfirmation: vi.fn(() => undefined),
}));

vi.mock('../features/tasks/execute/runTaskExecution.js', () => ({
  executeRunTaskAndComplete: (
    task: TaskInfo,
    taskRunner: TaskRunner,
    cwd: string,
  ) => mockExecuteRunTaskAndComplete(task, taskRunner, cwd),
  executeRunTaskAndCompleteWithDetails: vi.fn(),
}));

import { runWithWorkerPool } from '../features/tasks/execute/parallelExecution.js';

const tempDirs: string[] = [];

function createProjectDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'takt-it-claim-target-'));
  tempDirs.push(dir);
  return dir;
}

function makeRecord(
  name: string,
  status: TaskStatus,
  overrides: Partial<TaskRecord> = {},
): TaskRecord {
  const isTerminal = status === 'completed' || status === 'failed' || status === 'exceeded' || status === 'pr_failed';
  return TaskRecordSchema.parse({
    name,
    status,
    content: `Task ${name}`,
    created_at: '2026-12-01T00:00:00.000Z',
    started_at: status === 'pending' ? null : '2026-12-01T00:01:00.000Z',
    completed_at: isTerminal ? '2026-12-01T00:02:00.000Z' : null,
    owner_pid: status === 'running' ? process.pid : null,
    ...(status === 'failed' ? { failure: { error: 'failed' } } : {}),
    ...overrides,
  });
}

function makeMergeRecord(
  name: string,
  status: TaskStatus,
  prNumber: number,
  branch: string,
  headRepositoryUrl: string,
  worktreePath: string,
): TaskRecord {
  return makeRecord(name, status, {
    source: 'pr_review',
    pr_number: prNumber,
    branch,
    base_branch: 'main',
    worktree: true,
    worktree_path: worktreePath,
    workflow: 'merge-review-fix-simple',
    merge_task: true,
    merge_method: 'squash',
    merge_head_repository_url: headRepositoryUrl,
    merge_head_repository_push_urls: [headRepositoryUrl],
    merge_initial_head_sha: 'a'.repeat(40),
    merge_clone_prepared: false,
    merge_threat_check_max_diff_bytes: 1024,
  });
}

function seedTasks(projectDir: string, records: TaskRecord[]): { store: TaskStore; lifecycle: TaskLifecycleService } {
  const store = new TaskStore(projectDir);
  store.update(() => ({ tasks: records }));
  const lifecycle = new TaskLifecycleService(projectDir, store.getTasksFilePath(), store);
  return { store, lifecycle };
}

afterEach(() => {
  mockExecuteRunTaskAndComplete.mockReset();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('claimPendingTasksForClaim active target serialization', () => {
  it('serializes the same pr_number or explicit branch, and runs tasks that share only an issue side by side', () => {
    const projectDir = createProjectDir();
    const { store, lifecycle } = seedTasks(projectDir, [
      makeRecord('pr-1', 'pending', { pr_number: 42 }),
      makeRecord('pr-2', 'pending', { pr_number: 42 }),
      makeRecord('issue-1', 'pending', { issue: 139 }),
      makeRecord('issue-2', 'pending', { issue: 139 }),
      makeRecord('branch-1', 'pending', { branch: 'feat/a' }),
      makeRecord('branch-2', 'pending', { branch: ' feat/a ' }),
    ]);

    const claimed = lifecycle.claimNextTasks(6);
    expect(claimed.map((t) => t.name)).toEqual(['pr-1', 'issue-1', 'issue-2', 'branch-1']);

    const statuses = Object.fromEntries(store.read().tasks.map((t) => [t.name, t.status]));
    expect(statuses).toEqual({
      'pr-1': 'running',
      'pr-2': 'pending',
      'issue-1': 'running',
      'issue-2': 'running',
      'branch-1': 'running',
      'branch-2': 'pending',
    });
  });

  it('detects conflict even when an existing running task appears after the pending task in tasks.yaml', () => {
    const projectDir = createProjectDir();
    const { store, lifecycle } = seedTasks(projectDir, [
      makeRecord('pending-pr-42', 'pending', { pr_number: 42 }),
      makeRecord('running-pr-42', 'running', { pr_number: 42 }),
    ]);

    expect(lifecycle.claimNextTasks(1)).toEqual([]);
    expect(store.read().tasks.find((t) => t.name === 'pending-pr-42')?.status).toBe('pending');
  });

  it('skips conflicting tasks without head-of-line blocking later non-conflicting tasks', () => {
    const projectDir = createProjectDir();
    const { store, lifecycle } = seedTasks(projectDir, [
      makeRecord('t1-pr-42', 'pending', { pr_number: 42 }),
      makeRecord('t2-pr-42', 'pending', { pr_number: 42 }),
      makeRecord('t3-other', 'pending', { branch: 'feat/other' }),
    ]);

    const claimed = lifecycle.claimNextTasks(2);
    expect(claimed.map((t) => t.name)).toEqual(['t1-pr-42', 't3-other']);

    const statuses = Object.fromEntries(store.read().tasks.map((t) => [t.name, t.status]));
    expect(statuses).toEqual({
      't1-pr-42': 'running',
      't2-pr-42': 'pending',
      't3-other': 'running',
    });
  });

  it('allows fork PR merge tasks with same branch and different head repository URLs to run concurrently', () => {
    const projectDir = createProjectDir();
    const { lifecycle } = seedTasks(projectDir, [
      makeMergeRecord('fork-a', 'pending', 101, 'main', 'https://github.com/fork-a/takt.git', join(projectDir, 'c1')),
      makeMergeRecord('fork-b', 'pending', 102, 'main', 'https://github.com/fork-b/takt.git', join(projectDir, 'c2')),
    ]);

    const claimed = lifecycle.claimNextTasks(2);
    expect(claimed.map((t) => t.name)).toEqual(['fork-a', 'fork-b']);
  });

  it('blocks same-repository fork PRs and regular-vs-merge same-branch tasks', () => {
    const projectDir = createProjectDir();
    const { lifecycle } = seedTasks(projectDir, [
      makeMergeRecord('fork-a-1', 'pending', 101, 'main', 'https://github.com/fork-a/takt.git', join(projectDir, 'c1')),
      makeMergeRecord('fork-a-2', 'pending', 102, 'main', 'https://github.com/fork-a/takt.git', join(projectDir, 'c2')),
      makeRecord('regular-main', 'pending', { branch: 'main' }),
    ]);

    const claimed = lifecycle.claimNextTasks(3);
    expect(claimed.map((t) => t.name)).toEqual(['fork-a-1']);
  });

  it('allows claiming when only non-running tasks (completed/failed/exceeded/pr_failed) share the target', () => {
    const projectDir = createProjectDir();
    const { lifecycle } = seedTasks(projectDir, [
      makeRecord('done-1', 'completed', { pr_number: 42, issue: 139, branch: 'feat/a' }),
      makeRecord('fail-1', 'failed', { pr_number: 42, issue: 139, branch: 'feat/a' }),
      makeRecord('exc-1', 'exceeded', { pr_number: 42, issue: 139, branch: 'feat/a' }),
      makeRecord('prf-1', 'pr_failed', { pr_number: 42, issue: 139, branch: 'feat/a' }),
      makeRecord('next-1', 'pending', { pr_number: 42, issue: 139, branch: 'feat/a' }),
    ]);

    const claimed = lifecycle.claimNextTasks(1);
    expect(claimed.map((t) => t.name)).toEqual(['next-1']);
  });

  it('does not poison runningTasks when a goal task fails setup guard', () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, '.takt', 'goals', goalId), { recursive: true });
    writeFileSync(join(projectDir, '.takt', 'goals', goalId, 'goal.json'), JSON.stringify(goalRecord()));

    const { store, lifecycle } = seedTasks(projectDir, [
      makeRecord('goal-fail-setup', 'pending', { goal_id: goalId, branch: 'feat/shared' }),
      makeRecord('next-same-branch', 'pending', { branch: 'feat/shared' }),
    ]);

    const claimed = lifecycle.claimNextTasks(2, {
      setupFailureReason: (info) => (info.name === 'goal-fail-setup' ? 'runtime unavailable' : undefined),
    });

    expect(claimed.map((t) => t.name)).toEqual(['next-same-branch']);
    const statuses = Object.fromEntries(store.read().tasks.map((t) => [t.name, t.status]));
    expect(statuses).toEqual({
      'goal-fail-setup': 'failed',
      'next-same-branch': 'running',
    });
  });

  it('returns declined from claimTask when a running task holds the same target', () => {
    const projectDir = createProjectDir();
    const { store, lifecycle } = seedTasks(projectDir, [
      makeRecord('running-pr', 'running', { pr_number: 42 }),
      makeRecord('pending-pr', 'pending', { pr_number: 42 }),
    ]);

    expect(lifecycle.claimTask('pending-pr', 'worker-1')).toEqual({ kind: 'declined' });
    expect(store.read().tasks.find((t) => t.name === 'pending-pr')?.status).toBe('pending');
  });

  it('allows targetless tasks and empty/whitespace-only branch tasks to run concurrently', () => {
    const projectDir = createProjectDir();
    const { lifecycle } = seedTasks(projectDir, [
      makeRecord('no-target-1', 'pending', {}),
      makeRecord('no-target-2', 'pending', {}),
      makeRecord('empty-branch-1', 'pending', { branch: '' }),
      makeRecord('empty-branch-2', 'pending', { branch: '   ' }),
    ]);

    const claimed = lifecycle.claimNextTasks(4);
    expect(claimed.map((t) => t.name)).toEqual(['no-target-1', 'no-target-2', 'empty-branch-1', 'empty-branch-2']);
  });
});

describe('claimTasksForClaimedClones active target serialization (PR #309)', () => {
  it('skips merge tasks conflicting with an existing running task or an earlier claimed task in the same owned batch', () => {
    const projectDir = createProjectDir();
    const c1 = join(projectDir, 'clone-1');
    const c2 = join(projectDir, 'clone-2');
    const c3 = join(projectDir, 'clone-3');
    const c4 = join(projectDir, 'clone-4');

    const { store, lifecycle } = seedTasks(projectDir, [
      makeRecord('running-pr-10', 'running', { pr_number: 10, branch: 'feat/pr-10' }),
      makeMergeRecord('merge-pr-10', 'pending', 10, 'feat/pr-10', 'https://github.com/org/takt.git', c1),
      makeMergeRecord('merge-pr-20-a', 'pending', 20, 'feat/pr-20', 'https://github.com/org/takt.git', c2),
      makeMergeRecord('merge-pr-20-b', 'pending', 20, 'feat/pr-20', 'https://github.com/org/takt.git', c3),
      makeMergeRecord('merge-pr-30', 'pending', 30, 'feat/pr-30', 'https://github.com/org/takt.git', c4),
    ]);

    const result = lifecycle.claimTasksForClaimedClones([
      { taskName: 'merge-pr-10', clonePath: c1 },
      { taskName: 'merge-pr-20-a', clonePath: c2 },
      { taskName: 'merge-pr-20-b', clonePath: c3 },
      { taskName: 'merge-pr-30', clonePath: c4 },
    ], undefined, undefined, undefined, 2);

    expect(result.claimed.map((t) => t.name)).toEqual(['merge-pr-20-a', 'merge-pr-30']);
    const statuses = Object.fromEntries(store.read().tasks.map((t) => [t.name, t.status]));
    expect(statuses).toEqual({
      'running-pr-10': 'running',
      'merge-pr-10': 'pending',
      'merge-pr-20-a': 'running',
      'merge-pr-20-b': 'pending',
      'merge-pr-30': 'running',
    });
  });
});

describe('runWithWorkerPool integration with active target serialization', () => {
  it('serializes same-PR tasks while running a different-branch task in parallel (concurrency 2)', async () => {
    const projectDir = createProjectDir();
    seedTasks(projectDir, [
      makeRecord('t1-pr-42', 'pending', { pr_number: 42, branch: 'feat/pr-42' }),
      makeRecord('t2-pr-42', 'pending', { pr_number: 42, branch: 'feat/pr-42' }),
      makeRecord('t3-other', 'pending', { branch: 'feat/other' }),
    ]);

    const events: string[] = [];
    const activeNames = new Set<string>();
    let observedParallelT1AndT3 = false;
    let releaseT1!: () => void;
    const t1Gate = new Promise<void>((resolve) => { releaseT1 = resolve; });

    mockExecuteRunTaskAndComplete.mockImplementation(async (task, runner) => {
      events.push(`start:${task.name}`);
      activeNames.add(task.name);
      if (activeNames.has('t1-pr-42') && activeNames.has('t3-other')) {
        observedParallelT1AndT3 = true;
        releaseT1();
      }
      if (task.name === 't1-pr-42') {
        await t1Gate;
      }
      runner.completeTask({
        task,
        success: true,
        response: 'ok',
        executionLog: [],
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      });
      activeNames.delete(task.name);
      events.push(`end:${task.name}`);
      return true;
    });

    const runner = new TaskRunner(projectDir);
    const result = await runWithWorkerPool(runner, [], 2, projectDir, undefined, undefined, 20, 'run');

    expect(result.success).toBe(3);
    expect(result.fail).toBe(0);
    expect(observedParallelT1AndT3).toBe(true);
    expect(events.indexOf('end:t1-pr-42')).toBeLessThan(events.indexOf('start:t2-pr-42'));
  });

  it('exits run mode cleanly without executing when only a task conflicting with an external running task is pending', async () => {
    const projectDir = createProjectDir();
    const { store } = seedTasks(projectDir, [
      makeRecord('external-running', 'running', { pr_number: 42, branch: 'feat/pr-42' }),
      makeRecord('blocked-pending', 'pending', { pr_number: 42, branch: 'feat/pr-42' }),
    ]);

    const runner = new TaskRunner(projectDir);
    const result = await runWithWorkerPool(runner, [], 2, projectDir, undefined, undefined, 20, 'run');

    expect(result).toEqual({ success: 0, fail: 0, executedTaskNames: [] });
    expect(mockExecuteRunTaskAndComplete).not.toHaveBeenCalled();
    expect(store.read().tasks.find((t) => t.name === 'blocked-pending')?.status).toBe('pending');
  });
});
