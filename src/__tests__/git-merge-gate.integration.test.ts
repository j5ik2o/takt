import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { captureSyncConflictFiles } from '../infra/service/syncConflictFiles.js';
import { mergeBranch, tryMergeBranch } from '../features/tasks/list/taskBranchLifecycleActions.js';
import {
  assertMergePreservesBothParents,
  buildGitMergeArgs,
  detectSingleParentTreeCollapse,
  finalizeMergeCommit,
} from '../infra/task/git-merge-gate.js';

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function initRepo(dir: string): void {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
}

function setupDivergedConflictRepo(dir: string): { prHead: string; mainHead: string } {
  initRepo(dir);
  writeFileSync(join(dir, 'shared.txt'), 'base\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);

  git(dir, ['checkout', '-b', 'pr-branch']);
  writeFileSync(join(dir, 'shared.txt'), 'pr-version\n');
  writeFileSync(join(dir, 'pr-only.txt'), 'from-pr\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'pr changes']);
  const prHead = git(dir, ['rev-parse', 'HEAD']);

  git(dir, ['checkout', 'main']);
  writeFileSync(join(dir, 'shared.txt'), 'main-version\n');
  writeFileSync(join(dir, 'main-only.txt'), 'from-main\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'main changes']);
  const mainHead = git(dir, ['rev-parse', 'HEAD']);

  git(dir, ['checkout', 'pr-branch']);
  expect(() => git(dir, ['merge', '--ff', '--no-edit', 'main'])).toThrow();
  return { prHead, mainHead };
}

describe('git-merge-gate (#226 destructive tree collapse & #47 merge.ff)', () => {
  const tempDirs: string[] = [];

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects 0c8c381-style collapse to second parent (main) in validateAndStage without mutating index', () => {
    const dir = makeDir('takt-merge-gate-0c8c381-');
    setupDivergedConflictRepo(dir);
    const conflictFiles = captureSyncConflictFiles(dir);
    const indexPath = git(dir, ['rev-parse', '--git-path', 'index']);
    const indexBefore = readFileSync(join(dir, indexPath));

    // Overwrite worktree to match MERGE_HEAD (main) identically: discard pr-only.txt and take main's shared.txt
    writeFileSync(join(dir, 'shared.txt'), 'main-version\n');
    rmSync(join(dir, 'pr-only.txt'));

    expect(() => conflictFiles.validateAndStage()).toThrow(/MERGE_HEAD|second_parent|parent/i);
    expect(readFileSync(join(dir, indexPath)).equals(indexBefore)).toBe(true);
  });

  it('rejects ab4c1d4-style collapse to first parent (PR) in validateAndStage without mutating index', () => {
    const dir = makeDir('takt-merge-gate-ab4c1d4-');
    setupDivergedConflictRepo(dir);
    const conflictFiles = captureSyncConflictFiles(dir);
    const indexPath = git(dir, ['rev-parse', '--git-path', 'index']);
    const indexBefore = readFileSync(join(dir, indexPath));

    // Overwrite worktree to match HEAD (PR) identically: discard main-only.txt and take PR's shared.txt
    writeFileSync(join(dir, 'shared.txt'), 'pr-version\n');
    rmSync(join(dir, 'main-only.txt'));

    expect(() => conflictFiles.validateAndStage()).toThrow(/HEAD|first_parent|parent/i);
    expect(readFileSync(join(dir, indexPath)).equals(indexBefore)).toBe(true);
  });

  it('accepts a real combined resolution and finalizes the merge commit', () => {
    const dir = makeDir('takt-merge-gate-valid-');
    setupDivergedConflictRepo(dir);
    const conflictFiles = captureSyncConflictFiles(dir);

    writeFileSync(join(dir, 'shared.txt'), 'pr-version\nmain-version\n');

    expect(() => conflictFiles.validateAndStage()).not.toThrow();
    expect(() => finalizeMergeCommit(dir)).not.toThrow();
    expect(git(dir, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ')).toHaveLength(3);
  });

  it('rejects a pre-staged single-parent collapse in finalizeMergeCommit (preserveConflictState resume path)', () => {
    const dir = makeDir('takt-merge-gate-resume-');
    setupDivergedConflictRepo(dir);

    // Simulate an already-staged index whose tree equals MERGE_HEAD^{tree} (ls-files -u is empty)
    git(dir, ['read-tree', 'MERGE_HEAD']);
    expect(git(dir, ['ls-files', '-u'])).toBe('');
    expect(() => finalizeMergeCommit(dir)).toThrow(/MERGE_HEAD|second_parent|parent/i);
  });

  it('rejects wholesale collapse when multiple files conflict even without exclusive files', () => {
    const dir = makeDir('takt-merge-gate-multi-conflict-');
    initRepo(dir);
    writeFileSync(join(dir, 'a.txt'), 'base-a\n');
    writeFileSync(join(dir, 'b.txt'), 'base-b\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base']);

    git(dir, ['checkout', '-b', 'pr-branch']);
    writeFileSync(join(dir, 'a.txt'), 'pr-a\n');
    writeFileSync(join(dir, 'b.txt'), 'pr-b\n');
    git(dir, ['commit', '-am', 'pr']);

    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'a.txt'), 'main-a\n');
    writeFileSync(join(dir, 'b.txt'), 'main-b\n');
    git(dir, ['commit', '-am', 'main']);

    git(dir, ['checkout', 'pr-branch']);
    expect(() => git(dir, ['merge', '--ff', '--no-edit', 'main'])).toThrow();
    const conflictFiles = captureSyncConflictFiles(dir);
    writeFileSync(join(dir, 'a.txt'), 'main-a\n');
    writeFileSync(join(dir, 'b.txt'), 'main-b\n');

    expect(() => conflictFiles.validateAndStage()).toThrow(/MERGE_HEAD|second_parent|parent/i);
  });

  it('does not false-positive on linear history or identical parent trees', () => {
    const dir = makeDir('takt-merge-gate-boundaries-');
    initRepo(dir);
    writeFileSync(join(dir, 'a.txt'), 'v1\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base']);
    const baseSha = git(dir, ['rev-parse', 'HEAD']);

    git(dir, ['checkout', '-b', 'feat']);
    writeFileSync(join(dir, 'b.txt'), 'same\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'feat']);
    const featSha = git(dir, ['rev-parse', 'HEAD']);
    const featTree = git(dir, ['rev-parse', `${featSha}^{tree}`]);

    // Linear ancestry: baseSha is ancestor of featSha
    expect(detectSingleParentTreeCollapse({
      cwd: dir, firstParent: baseSha, secondParent: featSha, resultTreeOid: featTree,
    })).toBeUndefined();

    // Diverged commits with identical trees
    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'b.txt'), 'same\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'identical on main']);
    const mainSha = git(dir, ['rev-parse', 'HEAD']);

    expect(detectSingleParentTreeCollapse({
      cwd: dir, firstParent: mainSha, secondParent: featSha, resultTreeOid: featTree,
    })).toBeUndefined();
    expect(() => assertMergePreservesBothParents({
      cwd: dir, firstParent: mainSha, secondParent: featSha, resultTreeOid: featTree,
    })).not.toThrow();
  });

  it('builds explicit merge.ff flags for merge, squash, and abort specs', () => {
    expect(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff', ref: 'origin/main' }))
      .toEqual(['merge', '--ff', '--no-edit', 'origin/main']);
    expect(buildGitMergeArgs({ kind: 'merge', ffMode: 'no-ff', ref: 'abc123' }))
      .toEqual(['merge', '--no-ff', '--no-edit', 'abc123']);
    expect(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff-only', ref: 'FETCH_HEAD' }))
      .toEqual(['merge', '--ff-only', 'FETCH_HEAD']);
    expect(buildGitMergeArgs({ kind: 'squash', ref: 'takt/feat' }))
      .toEqual(['merge', '--ff', '--squash', 'takt/feat']);
    expect(buildGitMergeArgs({ kind: 'abort' })).toEqual(['merge', '--abort']);
  });

  it('merges and squash-merges diverged branches under merge.ff=only (#47 + --squash extension)', () => {
    const dir = makeDir('takt-merge-ff-only-');
    initRepo(dir);
    git(dir, ['config', 'merge.ff', 'only']);
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base']);

    git(dir, ['checkout', '-b', 'takt/feat-squash']);
    writeFileSync(join(dir, 's.txt'), 'squash\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'squash branch']);

    git(dir, ['checkout', 'main']);
    git(dir, ['checkout', '-b', 'takt/feat-merge']);
    writeFileSync(join(dir, 'm.txt'), 'merge\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'merge branch']);

    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'main.txt'), 'main\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'main diverged']);

    const squashTarget = {
      info: { branch: 'takt/feat-squash', commit: git(dir, ['rev-parse', 'takt/feat-squash']) },
      originalInstruction: 'test',
    };
    expect(tryMergeBranch(dir, squashTarget)).toBe(true);
    git(dir, ['reset', '--hard', 'HEAD']);
    git(dir, ['clean', '-fd']);

    const mergeTarget = {
      info: { branch: 'takt/feat-merge', commit: git(dir, ['rev-parse', 'takt/feat-merge']) },
      originalInstruction: 'test',
    };
    expect(mergeBranch(dir, mergeTarget)).toBe(true);
  });
});
