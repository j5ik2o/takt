import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TaskRunner } from '../infra/task/index.js';
import { buildClaimedTaskRecord, buildRetryTaskRecord } from '../infra/task/taskRecordMutations.js';
import { toTaskData } from '../infra/task/mapper.js';
import { persistFailedTaskRetry } from '../features/tasks/taskRetryPersistence.js';
import { prepareFailedTaskRetry } from '../features/tasks/taskRetryPreparation.js';
import { TaskStore } from '../infra/task/store.js';

const CLONE = '20260101T0000-merge-pr-123-0123456789abcdef';

describe('PR merge clone gate before a failed-task retry', () => {
  let root: string;
  let project: string;
  let clonePath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-clone-retry-'));
    project = join(root, 'project');
    const parent = join(root, 'takt-worktrees');
    mkdirSync(project, { recursive: true });
    mkdirSync(parent, { recursive: true });
    clonePath = join(parent, CLONE);
    mkdirSync(clonePath);
    // A real Git clone keeps the existing reuse checks on their normal path.
    execFileSync('git', ['init', '--initial-branch=main', clonePath], { stdio: 'pipe' });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function saveFailedMergeTask(overrides: Record<string, unknown> = {}): TaskRunner {
    const runner = new TaskRunner(project);
    runner.addTask('Merge PR #123', {
      worktree: true, worktree_path: clonePath, source: 'pr_review', pr_number: 123,
      branch: 'feature/pr', base_branch: 'main', workflow: 'merge-review-fix-simple',
      merge_task: true, merge_method: 'squash', merge_threat_check_max_diff_bytes: 1024,
      merge_head_repository_url: 'https://example.invalid/fork.git',
      merge_head_repository_push_urls: ['https://example.invalid/fork.git'],
      merge_initial_head_sha: '1'.repeat(40), merge_clone_prepared: true,
      ...overrides,
    });
    new TaskStore(project).update((current) => ({
      tasks: current.tasks.map((task) => ({
        ...task, status: 'failed', started_at: '2026-01-01T00:00:00.000Z',
        completed_at: '2026-01-01T00:00:01.000Z', owner_pid: null,
        failure: { error: 'merge stopped' },
      })),
    }));
    return runner;
  }

  it('refuses a retry preparation when the saved swap disagrees with itself', () => {
    const runner = saveFailedMergeTask({ merge_clone_prepared: false,
      merge_clone_prepared_operation_id: 'a'.repeat(32) });
    const failed = runner.listFailedTasks()[0]!;
    expect(() => prepareFailedTaskRetry(failed, project))
      .toThrow('The saved clone swap operation ID disagrees with its prepared flag');
  });

  it('refuses to re-queue a failed merge task whose swap record disagrees', async () => {
    const runner = saveFailedMergeTask({ merge_clone_prepared: false,
      merge_clone_prepared_operation_id: 'a'.repeat(32) });
    const failed = runner.listFailedTasks()[0]!;
    await expect(persistFailedTaskRetry({
      task: failed, projectDir: project, worktreePath: clonePath, startStep: undefined,
      retryNote: undefined, resumePoint: undefined, workflow: undefined, taskDir: undefined,
      sourceRunSlug: null, restartPoint: undefined,
    })).rejects.toThrow('disagrees with its prepared flag');
    expect(new TaskStore(project).read().tasks[0]).toMatchObject({ status: 'failed' });
  });

  it('leaves a failed merge task as it was when its clone gate is held by this execution', async () => {
    const runner = saveFailedMergeTask();
    const failed = runner.listFailedTasks()[0]!;
    const { acquireCloneGateForPath } = await import('../features/merge/clone-swap-gate.js');
    const held = await acquireCloneGateForPath(project, clonePath);
    expect(held.outcome).toBe('acquired');
    if (held.outcome !== 'acquired') return;
    const before = new TaskStore(project).read().tasks;
    try {
      // An attempt already running this clone keeps the failed retry from being written under it;
      // it stops before the provider preflight and leaves the record as it was.
      await expect(persistFailedTaskRetry({
        task: failed, projectDir: project, worktreePath: clonePath, startStep: undefined,
        retryNote: undefined, resumePoint: undefined, workflow: undefined, taskDir: undefined,
        sourceRunSlug: null, restartPoint: undefined,
      })).rejects.toThrow(/PR merge clone retry is held/u);
    } finally {
      await held.release();
    }
    expect(new TaskStore(project).read().tasks).toEqual(before);
  });

  it('releases the clone gate when retry validation fails after acquisition', async () => {
    const runner = saveFailedMergeTask();
    const failed = runner.listFailedTasks()[0]!;
    rmSync(clonePath, { recursive: true, force: true });
    await expect(persistFailedTaskRetry({
      task: failed, projectDir: project, worktreePath: clonePath, startStep: undefined,
      retryNote: undefined, resumePoint: undefined, workflow: undefined, taskDir: undefined,
      sourceRunSlug: null, restartPoint: undefined,
    })).rejects.toThrow();
    const { acquireCloneGateForPath } = await import('../features/merge/clone-swap-gate.js');
    const after = await acquireCloneGateForPath(project, clonePath, { nonBlocking: true });
    expect(after.outcome).toBe('acquired');
    if (after.outcome === 'acquired') await after.release();
  });

  it('claims only the named task the caller already holds the gate for', async () => {
    const runner = saveFailedMergeTask();
    const failed = runner.listFailedTasks()[0]!;
    runner.requeueTask(failed.name, ['failed']);
    const { acquireCloneGateForPath } = await import('../features/merge/clone-swap-gate.js');
    const held = await acquireCloneGateForPath(project, clonePath);
    expect(held.outcome).toBe('acquired');
    if (held.outcome !== 'acquired') return;
    try {
      const result = runner.claimTasksForClaimedClones([
        { taskName: failed.name, clonePath },
      ]);
      expect(result.claimed.map((task) => task.worktreePath)).toEqual([clonePath]);
      expect(result.failed).toEqual([]);
      // A second claim of the same name finds it running and takes nothing else.
      expect(runner.claimTasksForClaimedClones([{ taskName: failed.name, clonePath }]).claimed)
        .toEqual([]);
    } finally {
      await held.release();
    }
  });

  it('keeps the operation ID of a prepared swap through the retry record builders', () => {
    // The re-queue path builds the pending record from the failed one; both builders must carry
    // the saved swap fields unchanged, and the claim must not drop them either.
    saveFailedMergeTask({ merge_clone_prepared_operation_id: 'b'.repeat(32) });
    const store = new TaskStore(project);
    const failed = store.read().tasks[0]!;
    const pending = buildRetryTaskRecord(failed, 'pending', {});
    const claimed = buildClaimedTaskRecord(pending);
    for (const record of [pending, claimed]) {
      expect(record).toMatchObject({
        merge_clone_prepared: true, merge_clone_prepared_operation_id: 'b'.repeat(32),
      });
      // The mapper keeps the same ID in the task data the execution reads.
      expect(toTaskData(project, record).merge_clone_prepared_operation_id).toBe('b'.repeat(32));
    }
  });
});
