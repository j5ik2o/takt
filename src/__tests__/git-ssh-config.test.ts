import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockExecFileSync = vi.fn();
vi.mock('node:child_process', () => ({
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

import { isGitHubSshHost, resolveSshHostName } from '../infra/git/ssh-config.js';
import { canonicalizeGitHubHost, matchesTargetSshHost } from '../infra/git/ssh-host.js';
import {
  parseGitHubPullRequestTarget,
  resolvePublishedPrRepositoryUrl,
} from '../infra/github/pull-request-target.js';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('resolveSshHostName', () => {
  it('extracts lowercase hostname from ssh -G output', () => {
    mockExecFileSync.mockReturnValue('user git\nhostname GitHub.COM\nport 22\n');

    expect(resolveSshHostName('j5ik2o.github.com')).toBe('github.com');
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'ssh',
      ['-G', '--', 'j5ik2o.github.com'],
      expect.objectContaining({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3_000,
        windowsHide: true,
      }),
    );
  });

  it.each([
    '-oProxyCommand=id',
    '--option',
    '-G',
    '',
    'host name',
    'host/path',
    'user@host',
    'host:22',
    'host\nname',
  ])('rejects unsafe host %j without invoking ssh', (unsafeHost) => {
    expect(resolveSshHostName(unsafeHost)).toBeUndefined();
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('fails closed when ssh binary is unavailable (ENOENT)', () => {
    mockExecFileSync.mockImplementation(() => {
      throw Object.assign(new Error('spawnSync ssh ENOENT'), { code: 'ENOENT' });
    });

    expect(resolveSshHostName('j5ik2o.github.com')).toBeUndefined();
  });

  it('fails closed when ssh -G times out or outputs no valid hostname line', () => {
    mockExecFileSync.mockReturnValue('user git\nport 22\n');
    expect(resolveSshHostName('j5ik2o.github.com')).toBeUndefined();

    mockExecFileSync.mockReturnValue('hostname bad/host\n');
    expect(resolveSshHostName('j5ik2o.github.com')).toBeUndefined();
  });
});

describe('isGitHubSshHost', () => {
  it('short-circuits canonical GitHub SSH hosts without invoking resolver', () => {
    const resolver = vi.fn();
    expect(isGitHubSshHost('github.com', resolver)).toBe(true);
    expect(isGitHubSshHost('GitHub.COM', resolver)).toBe(true);
    expect(isGitHubSshHost('ssh.github.com', resolver)).toBe(true);
    expect(resolver).not.toHaveBeenCalled();
  });

  it('accepts alias resolving to github.com or ssh.github.com', () => {
    expect(isGitHubSshHost('j5ik2o.github.com', () => 'github.com')).toBe(true);
    expect(isGitHubSshHost('j5ik2o.github.com', () => 'ssh.github.com')).toBe(true);
  });

  it('rejects fake alias resolving to another host or unresolved suffix match', () => {
    expect(isGitHubSshHost('evil.github.com', () => 'evil.example.com')).toBe(false);
    expect(isGitHubSshHost('evil.github.com', () => 'evil.github.com')).toBe(false);
    expect(isGitHubSshHost('github.com.', () => 'github.com.')).toBe(false);
    expect(isGitHubSshHost('j5ik2o.github.com', () => undefined)).toBe(false);
  });
});

describe('matchesTargetSshHost & resolvePublishedPrRepositoryUrl', () => {
  it('matches GHE target host via SSH alias and rejects mismatched hosts', () => {
    expect(matchesTargetSshHost('ghe-alias', 'ghe.example.test', () => 'ghe.example.test')).toBe(true);
    expect(matchesTargetSshHost('ghe-alias', 'ghe.example.test', () => 'github.com')).toBe(false);
    expect(matchesTargetSshHost('gh-alias', 'github.com', () => 'ssh.github.com')).toBe(true);
  });

  it('preserves SSH alias in resolvePublishedPrRepositoryUrl when resolver matches target', () => {
    const target = parseGitHubPullRequestTarget('https://ghe.example.test/acme/target/pull/12');
    expect(
      resolvePublishedPrRepositoryUrl(
        'ssh://git@ghe-alias/acme/source.git',
        'git@ghe.example.test:acme/target.git',
        target,
        () => 'ghe.example.test',
      ),
    ).toBe('ssh://git@ghe-alias/acme/target.git');

    expect(
      resolvePublishedPrRepositoryUrl(
        'https://ghe-alias/acme/source.git',
        'git@ghe.example.test:acme/target.git',
        target,
        () => 'ghe.example.test',
      ),
    ).toBe('git@ghe.example.test:acme/target.git');
  });
});

describe('canonicalizeGitHubHost', () => {
  it('normalizes ssh.github.com to github.com and preserves other hosts', () => {
    expect(canonicalizeGitHubHost('ssh.github.com')).toBe('github.com');
    expect(canonicalizeGitHubHost('GitHub.COM')).toBe('github.com');
    expect(canonicalizeGitHubHost('ghe.example.test')).toBe('ghe.example.test');
  });
});
