/**
 * A test must not leave a Git identity in the shared config of the checkout it runs from.
 *
 * Incident: an agent created a linked worktree of the shared clone under mktemp and ran
 * `git config user.name` in it. A linked worktree shares the main repository's config, so
 * every worktree of the clone then committed under that name. Every repository here is a
 * throwaway one under tmp; the checkout running the tests is never written.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { watchRealGitIdentity } from '../../scripts/real-git-config-guard.mjs';
import { throwawayGitEnv } from './helpers/throwaway-git-env.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: throwawayGitEnv(), encoding: 'utf8', stdio: 'pipe' }).trim();
}

describe('real Git config identity guard', () => {
  let workspace: string;
  let mainRepo: string;
  let linkedWorktree: string;

  beforeEach(() => {
    workspace = realpathSync(mkdtempSync(join(tmpdir(), 'takt-git-identity-guard-')));
    mainRepo = join(workspace, 'shared-clone');
    git(workspace, 'init', '-q', '-b', 'main', mainRepo);
    git(mainRepo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base');
    linkedWorktree = realpathSync(mkdtempSync(join(tmpdir(), 'takt-git-identity-linked-')));
    rmSync(linkedWorktree, { recursive: true });
    git(mainRepo, 'worktree', 'add', '-q', '--detach', linkedWorktree);
  });

  afterEach(() => {
    rmSync(linkedWorktree, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  it.each([
    ['plain', ['config', 'user.name', 'takt-309-local']],
    ['--local', ['config', '--local', 'user.email', 'takt-309-local@example.invalid']],
    ['commit signing', ['config', 'commit.gpgsign', 'false']],
  ])('fails when a %s write in a linked worktree under tmp reaches the shared config', (_kind, args) => {
    const watch = watchRealGitIdentity(linkedWorktree);

    git(linkedWorktree, ...args);

    expect(git(mainRepo, 'config', '--local', '--get-regexp', '^(user|commit)\\.')).not.toBe('');
    expect(() => watch.check('the guarded test file')).toThrow(/shared-clone[\\/]\.git[\\/]config/);
  });

  it('names the changed keys and the test file', () => {
    const watch = watchRealGitIdentity(mainRepo);

    git(linkedWorktree, 'config', 'user.name', 'takt-309-local');

    expect(() => watch.check('src/__tests__/leaky.test.ts')).toThrow(/src\/__tests__\/leaky\.test\.ts[\s\S]*user\.name takt-309-local/);
  });

  it('passes when the identity goes to a throwaway repository of its own', () => {
    const watch = watchRealGitIdentity(mainRepo);
    const throwaway = join(workspace, 'throwaway');
    git(workspace, 'init', '-q', throwaway);

    git(throwaway, 'config', 'user.name', 'Test');
    git(mainRepo, 'config', 'branch.main.description', 'another worker adds branch settings');

    expect(() => watch.check('the guarded test file')).not.toThrow();
  });

  it('refuses to start when a .git is present but Git cannot resolve it', () => {
    const broken = join(workspace, 'broken');
    git(workspace, 'init', '-q', broken);
    writeFileSync(join(broken, '.git', 'HEAD'), 'not a ref\n');

    expect(() => watchRealGitIdentity(broken)).toThrow(/rev-parse failed in .*broken/);
  });

  it('does nothing outside a Git repository', () => {
    const watch = watchRealGitIdentity(workspace);

    expect(() => watch.check('the guarded test file')).not.toThrow();
  });
});
