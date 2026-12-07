import { describe, expect, it } from 'vitest';
import {
  ActiveTaskTargetConflictError,
  findActiveTaskTargetConflict,
  findRunningTaskTargetConflict,
} from '../infra/task/activeTaskTarget.js';
import { TaskRecordSchema, type TaskRecord, type TaskStatus } from '../infra/task/schema.js';

function makeTask(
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
    ...(status === 'failed' ? { failure: { error: 'boom' } } : {}),
    ...overrides,
  });
}

function makeMergeTask(
  name: string,
  status: TaskStatus,
  prNumber: number,
  branch: string,
  headRepositoryUrl: string,
): TaskRecord {
  return makeTask(name, status, {
    source: 'pr_review',
    pr_number: prNumber,
    branch,
    base_branch: 'main',
    worktree: true,
    worktree_path: `/tmp/worktrees/${name}`,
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

describe('findRunningTaskTargetConflict', () => {
  it('detects conflicts on pr_number and branch against running tasks only, but not on a shared issue alone', () => {
    const runningPr = makeTask('running-pr', 'running', { pr_number: 42 });
    const runningIssue = makeTask('running-issue', 'running', { issue: 139 });
    const runningBranch = makeTask('running-branch', 'running', { branch: 'feat/a' });

    const prConflict = findRunningTaskTargetConflict([runningPr], { pr_number: 42 });
    expect(prConflict).toBeInstanceOf(ActiveTaskTargetConflictError);
    expect(prConflict).toMatchObject({
      target: { kind: 'pr', value: 42 },
      existingTaskName: 'running-pr',
      existingTaskStatus: 'running',
    });

    expect(findRunningTaskTargetConflict([runningIssue], { issue: 139 })).toBeUndefined();
    expect(findActiveTaskTargetConflict([runningIssue], { issue: 139 })).toMatchObject({
      target: { kind: 'issue', value: 139 },
      existingTaskName: 'running-issue',
    });

    const branchConflict = findRunningTaskTargetConflict([runningBranch], { branch: 'feat/a' });
    expect(branchConflict).toBeInstanceOf(ActiveTaskTargetConflictError);
    expect(branchConflict).toMatchObject({
      target: { kind: 'branch', value: 'feat/a' },
      existingTaskName: 'running-branch',
      existingTaskStatus: 'running',
    });
  });

  it('ignores pending and terminal statuses (completed, failed, exceeded, pr_failed)', () => {
    const tasks = [
      makeTask('pending-pr', 'pending', { pr_number: 42, issue: 139, branch: 'feat/a' }),
      makeTask('completed-pr', 'completed', { pr_number: 42, issue: 139, branch: 'feat/a' }),
      makeTask('failed-pr', 'failed', { pr_number: 42, issue: 139, branch: 'feat/a' }),
      makeTask('exceeded-pr', 'exceeded', { pr_number: 42, issue: 139, branch: 'feat/a' }),
      makeTask('pr-failed-pr', 'pr_failed', { pr_number: 42, issue: 139, branch: 'feat/a' }),
    ];

    expect(findRunningTaskTargetConflict(tasks, { pr_number: 42, issue: 139, branch: 'feat/a' })).toBeUndefined();
  });

  it('normalizes surrounding whitespace on branch names in both existing and candidate tasks', () => {
    const runningTrimmed = makeTask('running-trimmed', 'running', { branch: 'feat/a' });
    const runningPadded = makeTask('running-padded', 'running', { branch: '  feat/b  ' });

    const conflict1 = findRunningTaskTargetConflict([runningTrimmed], { branch: ' feat/a ' });
    expect(conflict1).toBeInstanceOf(ActiveTaskTargetConflictError);
    expect(conflict1?.target).toEqual({ kind: 'branch', value: 'feat/a' });

    const conflict2 = findRunningTaskTargetConflict([runningPadded], { branch: 'feat/b' });
    expect(conflict2).toBeInstanceOf(ActiveTaskTargetConflictError);
    expect(conflict2?.target).toEqual({ kind: 'branch', value: 'feat/b' });
  });

  it('treats empty or whitespace-only branch names and targetless tasks as non-conflicting', () => {
    const tasks = [
      makeTask('running-empty', 'running', { branch: '' }),
      makeTask('running-spaces', 'running', { branch: '   ' }),
      makeTask('running-none', 'running', {}),
    ];

    expect(findRunningTaskTargetConflict(tasks, { branch: '' })).toBeUndefined();
    expect(findRunningTaskTargetConflict(tasks, { branch: '   ' })).toBeUndefined();
    expect(findRunningTaskTargetConflict(tasks, {})).toBeUndefined();
  });

  it('keeps branch matching case-sensitive', () => {
    const running = makeTask('running-upper', 'running', { branch: 'feat/A' });
    expect(findRunningTaskTargetConflict([running], { branch: 'feat/a' })).toBeUndefined();
  });

  it('preserves fork PR same-branch exclusion for different head repositories', () => {
    const forkA = makeMergeTask('merge-fork-a', 'running', 101, 'main', 'https://github.com/fork-a/takt.git');
    const forkB = makeMergeTask('merge-fork-b', 'pending', 102, 'main', 'https://github.com/fork-b/takt.git');

    expect(findRunningTaskTargetConflict([forkA], forkB)).toBeUndefined();
  });

  it('still conflicts for same-repository fork PRs, same PR numbers, or regular vs merge task on same branch', () => {
    const forkA = makeMergeTask('merge-fork-a', 'running', 101, 'main', 'https://github.com/fork-a/takt.git');
    const sameRepoFork = makeMergeTask('merge-fork-a-2', 'pending', 102, 'main', 'https://github.com/fork-a/takt.git');
    const samePrFork = makeMergeTask('merge-fork-same-pr', 'pending', 101, 'other', 'https://github.com/fork-b/takt.git');
    const regularMain = makeTask('regular-main', 'running', { branch: 'main' });

    expect(findRunningTaskTargetConflict([forkA], sameRepoFork)).toBeInstanceOf(ActiveTaskTargetConflictError);
    expect(findRunningTaskTargetConflict([forkA], samePrFork)).toBeInstanceOf(ActiveTaskTargetConflictError);
    expect(findRunningTaskTargetConflict([regularMain], forkA)).toBeInstanceOf(ActiveTaskTargetConflictError);
    expect(findRunningTaskTargetConflict([forkA], { branch: 'main' })).toBeInstanceOf(ActiveTaskTargetConflictError);
  });
});

describe('findActiveTaskTargetConflict branch normalization alignment', () => {
  it('normalizes whitespace-padded branches and ignores empty/whitespace-only branches', () => {
    const pendingTrimmed = makeTask('pending-trimmed', 'pending', { branch: 'feat/a' });
    const pendingPadded = makeTask('pending-padded', 'pending', { branch: '  feat/b  ' });
    const pendingEmpty = makeTask('pending-empty', 'pending', { branch: '' });
    const pendingSpaces = makeTask('pending-spaces', 'pending', { branch: '   ' });

    const conflict1 = findActiveTaskTargetConflict([pendingTrimmed], { branch: ' feat/a ' });
    expect(conflict1).toBeInstanceOf(ActiveTaskTargetConflictError);
    expect(conflict1).toMatchObject({
      target: { kind: 'branch', value: 'feat/a' },
      existingTaskName: 'pending-trimmed',
      existingTaskStatus: 'pending',
    });

    const conflict2 = findActiveTaskTargetConflict([pendingPadded], { branch: 'feat/b' });
    expect(conflict2).toBeInstanceOf(ActiveTaskTargetConflictError);
    expect(conflict2?.target).toEqual({ kind: 'branch', value: 'feat/b' });

    expect(findActiveTaskTargetConflict([pendingEmpty, pendingSpaces], { branch: '' })).toBeUndefined();
    expect(findActiveTaskTargetConflict([pendingEmpty, pendingSpaces], { branch: '   ' })).toBeUndefined();
  });
});
