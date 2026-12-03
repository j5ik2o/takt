import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SystemStepGitProvider } from '../core/workflow/system/system-step-services.js';
import { resolvePrSyncSessionStore } from '../infra/workflow/system/system-pr-sync-worktree.js';
import { syncWithRootEffect } from '../infra/workflow/system/system-sync-effects.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('sync merge under a restrictive merge.ff setting', () => {
  let root: string | undefined;

  afterEach(() => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('merges a diverged base branch even when merge.ff is only', async () => {
    root = mkdtempSync(join(tmpdir(), 'takt-sync-merge-ff-'));
    const dir = join(root, 'task-clone');
    mkdirSync(dir);
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
    git(dir, ['config', 'merge.ff', 'only']);
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'A']);
    git(dir, ['checkout', '-b', 'task']);
    writeFileSync(join(dir, 'c.txt'), 'c\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'C']);
    const taskSha = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'b.txt'), 'b\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'B']);
    const baseSha = git(dir, ['rev-parse', 'HEAD']);
    const remote = join(root, 'remote.git');
    const project = join(root, 'project');
    git(root, ['clone', '--bare', dir, remote]);
    git(root, ['clone', '--branch', 'main', remote, project]);
    git(dir, ['checkout', 'task']);

    const unexpected = () => { throw new Error('Unexpected provider operation'); };
    const gitProvider = {
      checkCliStatus: () => ({ available: true }),
      fetchPrReviewComments: () => ({
        number: 1, title: 'Fixture', body: '', url: '', headRefName: 'task', baseRefName: 'main',
        comments: [], reviews: [], files: [],
      }),
      fetchIssue: unexpected, createIssue: unexpected, closeIssue: unexpected, listOpenIssues: unexpected,
      listOpenPrs: unexpected, findExistingPr: unexpected, commentOnPr: unexpected, closePr: unexpected, mergePr: unexpected,
    } satisfies SystemStepGitProvider;
    const runtimeState = { cache: new Map<string, unknown>(), cleanupHandlers: new Set<() => void>() };
    resolvePrSyncSessionStore(runtimeState).set(1, { projectCwd: project, branch: 'task', worktreePath: dir });

    expect(git(dir, ['config', '--local', '--get', 'merge.ff'])).toBe('only');
    expect(await syncWithRootEffect({ cwd: project, projectCwd: project, task: 'sync', runtimeState, gitProvider },
      { pr: 1 })).toMatchObject({ success: true, failed: false, conflicted: false });

    expect(git(remote, ['rev-list', '--parents', '-n', '1', 'task']).split(' ').slice(1)).toEqual([taskSha, baseSha]);
    expect(git(remote, ['show', 'task:b.txt'])).toBe('b');
    expect(git(remote, ['show', 'task:c.txt'])).toBe('c');
  });
});
