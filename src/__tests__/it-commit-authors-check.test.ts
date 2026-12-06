/**
 * The pull-request author check looks only at the commits a pull request adds. Commits that
 * reach the fork from nrslib/takt main keep their upstream authors and are left out.
 */
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { throwawayGitEnv } from './helpers/throwaway-git-env.js';

const script = fileURLToPath(new URL('../../scripts/check-commit-authors.mjs', import.meta.url));

describe('commit author check', () => {
  let repo: string;

  function git(...args: string[]): string {
    return execFileSync('git', args, { cwd: repo, env: throwawayGitEnv(), encoding: 'utf8', stdio: 'pipe' }).trim();
  }

  function commitAs(name: string, subject: string): string {
    git('-c', `user.name=${name}`, '-c', `user.email=${name.replaceAll(' ', '.')}@example.invalid`,
      'commit', '-q', '--allow-empty', '-m', subject);
    return git('rev-parse', 'HEAD');
  }

  function check(base: string, head: string, ...excluded: string[]) {
    return spawnSync(process.execPath, [script, base, head, ...excluded], { cwd: repo, env: throwawayGitEnv(), encoding: 'utf8' });
  }

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'takt-commit-authors-')));
    git('init', '-q', '-b', 'upstream-main');
    mkdirSync(join(repo, '.github'));
    writeFileSync(join(repo, '.github', 'allowed-commit-authors.txt'), '# allowed authors\n\nJunichi Kato\n');
    commitAs('Upstream Maintainer', 'upstream base');
    git('checkout', '-q', '-b', 'integration');
    commitAs('Junichi Kato', 'fork work');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('passes when every added commit is by an allowed author, even after taking in upstream main', () => {
    const base = git('rev-parse', 'integration');
    git('checkout', '-q', 'upstream-main');
    commitAs('Upstream Contributor', 'upstream feature');
    git('checkout', '-q', '-b', 'sync', 'integration');
    git('-c', 'user.name=Junichi Kato', '-c', 'user.email=j@example.invalid', 'merge', '-q', '--no-ff', '-m', 'take in upstream', 'upstream-main');
    const head = commitAs('Junichi Kato', 'adjust after sync');

    const result = check(base, head, 'upstream-main');

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('fails and names each added commit whose author is not allowed', () => {
    const base = git('rev-parse', 'integration');
    git('checkout', '-q', '-b', 'feature');
    commitAs('Junichi Kato', 'good commit');
    const bad = commitAs('takt-309-local', 'leaked identity');

    const result = check(base, bad, 'upstream-main');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(bad.slice(0, 12));
    expect(result.stderr).toContain('takt-309-local');
    expect(result.stderr).toContain('leaked identity');
    expect(result.stderr).not.toContain('good commit');
  });

  it('counts an upstream author as added when upstream main is not excluded', () => {
    const base = git('rev-parse', 'integration');
    git('checkout', '-q', 'upstream-main');
    commitAs('Upstream Contributor', 'upstream feature');
    git('checkout', '-q', '-b', 'sync', 'integration');
    git('-c', 'user.name=Junichi Kato', '-c', 'user.email=j@example.invalid', 'merge', '-q', '--no-ff', '-m', 'take in upstream', 'upstream-main');

    const result = check(base, git('rev-parse', 'HEAD'));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Upstream Contributor');
  });
});
