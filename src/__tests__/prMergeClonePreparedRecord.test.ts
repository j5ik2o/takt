import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TaskRunner } from '../infra/task/index.js';

const FIRST = '20260101T0000-merge-pr-123-0123456789abcdef';
const SECOND = '20260101T0000-merge-pr-124-0123456789abcdef';
const OTHER = '20260101T0000-merge-pr-125-0123456789abcdef';

describe('PR merge clone prepared record', () => {
  let root: string;
  let project: string;
  let runner: TaskRunner;
  let first: string;
  let second: string;
  let candidate: { readonly name: string; readonly executionId?: string };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-clone-prepared-'));
    project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    const parent = join(root, 'takt-worktrees');
    first = join(parent, FIRST);
    second = join(parent, SECOND);
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    runner = new TaskRunner(project);
    // Two PR merge tasks of one head branch cannot both be active, so the prepared record is
    // exercised on one running task whose clone path is checked for each refused write.
    const created = runner.addTask('Merge PR #123', mergeOptions(first, 123));
    const claimed = runner.claimNextTasks(1);
    expect(claimed).toHaveLength(1);
    candidate = { name: created.name, executionId: claimed[0]!.executionId };
    expect(candidate.executionId).toBeTruthy();
    expect(second).toBeTruthy();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function swapOf(name: string, _clonePath: string, _prNumber: number) {
    return runner.readPrMergeCloneSwapRecord(name);
  }

  function nameFor(_path: string): string {
    return candidate.name;
  }

  it('writes prepared and the operation ID together and reads the same record back', () => {
    const name = nameFor(first);
    const before = swapOf(name, first, 123);
    expect(before).toMatchObject({ prepared: false, operationId: undefined, status: 'running', prNumber: 123, cwd: first });
    const saved = runner.recordPrMergeClonePreparedForOperation(name, {
      operationId: '1'.repeat(32), prNumber: 123, cwd: first,
      executionId: candidate.executionId!,
    });
    expect(saved).toEqual({ prepared: true, operationId: '1'.repeat(32) });
    expect(swapOf(name, first, 123)).toMatchObject({ prepared: true, operationId: '1'.repeat(32) });
  });

  it('accepts the same operation twice and refuses another operation over it', () => {
    const name = nameFor(first);
    runner.recordPrMergeClonePreparedForOperation(name, { operationId: '2'.repeat(32), prNumber: 123, cwd: first });
    expect(runner.recordPrMergeClonePreparedForOperation(name,
      { operationId: '2'.repeat(32), prNumber: 123, cwd: first }))
      .toEqual({ prepared: true, operationId: '2'.repeat(32) });
    expect(() => runner.recordPrMergeClonePreparedForOperation(name,
      { operationId: '3'.repeat(32), prNumber: 123, cwd: first }))
      .toThrow(/conflicts with the saved value/u);
    // A different operation value stored by an older writer is not overwritten either.
    expect(swapOf(name, first, 123)).toMatchObject({ prepared: true, operationId: '2'.repeat(32) });
  });

  it('refuses a write for another execution, PR or clone path', () => {
    const name = nameFor(first);
    expect(() => runner.recordPrMergeClonePreparedForOperation(name, {
      operationId: '4'.repeat(32), prNumber: 123, cwd: first, executionId: 'another-execution',
    })).toThrow(/another execution/u);
    expect(() => runner.recordPrMergeClonePreparedForOperation(name, {
      operationId: '4'.repeat(32), prNumber: 124, cwd: first,
    })).toThrow(/another PR/u);
    expect(() => runner.recordPrMergeClonePreparedForOperation(name, {
      operationId: '4'.repeat(32), prNumber: 123, cwd: second,
    })).toThrow(/another clone path/u);
    expect(swapOf(name, first, 123)).toMatchObject({ prepared: false, operationId: undefined });
  });

  it('keeps the initial clone path free of an operation ID', () => {
    runner.recordPrMergeClonePrepared(candidate.name);
    expect(swapOf(candidate.name, first, 123)).toMatchObject({ prepared: true, operationId: undefined });
    expect(dirname(dirname(runner.getTasksFilePath()))).toBe(project);
  });
});

function mergeOptions(clonePath: string, prNumber: number) {
  return {
    worktree: true, worktree_path: clonePath, source: 'pr_review' as const, pr_number: prNumber,
    branch: 'feature/pr', base_branch: 'main', workflow: 'merge-review-fix-simple',
    merge_task: true, merge_method: 'squash' as const, merge_threat_check_max_diff_bytes: 1024,
    merge_head_repository_url: 'https://example.invalid/fork.git',
    merge_head_repository_push_urls: ['https://example.invalid/fork.git'],
    merge_initial_head_sha: '1'.repeat(40), merge_clone_prepared: false,
  };
}
