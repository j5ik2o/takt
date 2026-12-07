import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { throwawayGitEnv } from './helpers/throwaway-git-env.js';

const uiSuccess = vi.fn();
const uiError = vi.fn();
vi.mock('../shared/ui/index.js', () => ({
  success: (...args: unknown[]) => uiSuccess(...args),
  error: (...args: unknown[]) => uiError(...args),
  info: vi.fn(),
  warn: vi.fn(),
}));

const { loggerCalls } = vi.hoisted(() => ({ loggerCalls: [] as unknown[][] }));
vi.mock('../shared/utils/index.js', async (importOriginal) => {
  const record = (...args: unknown[]) => { loggerCalls.push(args); };
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    createLogger: () => ({ info: record, warn: record, error: record, debug: record }),
  };
});

import { pullFromRemote } from '../features/tasks/list/taskPullAction.js';
import type { TaskListItem } from '../infra/task/index.js';

const BRANCH = 'task/pull-test';
const CLONE_ONLY_BRANCH = 'feature/only-on-clone-origin';

interface CloneRemoteState {
  readonly remoteConfig: string;
  readonly remoteRefs: string;
  readonly trackingReflog: string;
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, env: throwawayGitEnv(), encoding: 'utf-8', stdio: 'pipe' }).trim();
}

function readGit(cwd: string, args: readonly string[]): string {
  const result = spawnSync('git', [...args], { cwd, env: throwawayGitEnv(), encoding: 'utf-8' });
  return result.status === 0 ? result.stdout.trim() : '';
}

function commitFile(cwd: string, filename: string, content: string, message: string): string {
  writeFileSync(join(cwd, filename), content, 'utf-8');
  runGit(cwd, ['add', filename]);
  runGit(cwd, ['commit', '-m', message]);
  return runGit(cwd, ['rev-parse', 'HEAD']);
}

function readCloneRemoteState(cwd: string): CloneRemoteState {
  return {
    remoteConfig: readGit(cwd, ['config', '--local', '--get-regexp', '^remote\\.']),
    remoteRefs: readGit(cwd, ['for-each-ref', 'refs/remotes']),
    trackingReflog: readGit(cwd, ['reflog', 'show', '--format=%H %gs', `refs/remotes/origin/${CLONE_ONLY_BRANCH}`]),
  };
}

function makeTask(projectDir: string, worktreePath: string, branch = BRANCH): TaskListItem {
  return {
    kind: 'completed',
    name: 'pull-test',
    branch,
    createdAt: '2026-01-01T00:00:00Z',
    filePath: join(projectDir, '.takt', 'tasks.yaml'),
    content: 'Pull from remote with real git',
    worktreePath,
  };
}

interface Fixture {
  readonly root: string;
  readonly projectOrigin: string;
  readonly seed: string;
  readonly projectDir: string;
  readonly worktreePath: string;
  readonly cloneOnlyCommit: string;
  readonly initialBranchCommit: string;
}

/**
 * A project whose origin is `project-origin.git`, and a task clone on BRANCH whose own
 * origin is `clone-origin.git`. CLONE_ONLY_BRANCH exists only on the clone's origin, so its
 * commit is reachable in the clone only through refs/remotes/origin/*.
 */
function setupFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'takt-296-'));
  const projectOrigin = join(root, 'project-origin.git');
  const cloneOrigin = join(root, 'clone-origin.git');
  const seed = join(root, 'seed');
  const projectDir = join(root, 'project');
  const worktreePath = join(root, 'clone');

  runGit(root, ['init', '--bare', projectOrigin]);
  runGit(root, ['init', '--bare', cloneOrigin]);
  runGit(root, ['init', seed]);
  runGit(seed, ['config', 'user.name', 'Test User']);
  runGit(seed, ['config', 'user.email', 'test@example.invalid']);
  commitFile(seed, 'base.txt', 'base\n', 'initial commit');
  runGit(seed, ['branch', '-M', 'main']);

  runGit(seed, ['checkout', '-b', CLONE_ONLY_BRANCH]);
  const cloneOnlyCommit = commitFile(seed, 'clone-only.txt', 'clone only\n', 'commit only on clone origin');
  runGit(seed, ['push', cloneOrigin, CLONE_ONLY_BRANCH]);

  runGit(seed, ['checkout', 'main']);
  runGit(seed, ['checkout', '-b', BRANCH]);
  const initialBranchCommit = commitFile(seed, 'work.txt', 'v1\n', 'branch v1');
  runGit(seed, ['push', projectOrigin, 'main', BRANCH]);
  runGit(seed, ['push', cloneOrigin, 'main', BRANCH]);

  runGit(root, ['clone', '--branch', 'main', projectOrigin, projectDir]);
  runGit(root, ['clone', '--branch', BRANCH, cloneOrigin, worktreePath]);
  runGit(worktreePath, ['config', 'user.name', 'Test User']);
  runGit(worktreePath, ['config', 'user.email', 'test@example.invalid']);
  const trackingRef = `refs/remotes/origin/${CLONE_ONLY_BRANCH}`;
  runGit(worktreePath, ['update-ref', '-d', trackingRef]);
  runGit(worktreePath, ['update-ref', '--create-reflog', '-m', 'fixture tracking entry', trackingRef, cloneOnlyCommit]);
  expect(readCloneRemoteState(worktreePath).trackingReflog).toContain('fixture tracking entry');

  return { root, projectOrigin, seed, projectDir, worktreePath, cloneOnlyCommit, initialBranchCommit };
}

function advanceProjectOrigin(fixture: Fixture, filename: string, content: string): string {
  runGit(fixture.seed, ['checkout', '-B', BRANCH, `refs/heads/${BRANCH}`]);
  const commit = commitFile(fixture.seed, filename, content, `advance ${filename}`);
  runGit(fixture.seed, ['push', fixture.projectOrigin, `refs/heads/${BRANCH}:refs/heads/${BRANCH}`]);
  return commit;
}

describe('pullFromRemote with real git (#296)', () => {
  const roots: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    loggerCalls.length = 0;
  });

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixture(): Fixture {
    const created = setupFixture();
    roots.push(created.root);
    return created;
  }

  it('fast-forwards from the project origin and keeps the clone origin and its tracking refs', () => {
    const f = fixture();
    const before = readCloneRemoteState(f.worktreePath);
    const latest = advanceProjectOrigin(f, 'work.txt', 'v2\n');

    const result = pullFromRemote(f.projectDir, makeTask(f.projectDir, f.worktreePath));

    expect(readCloneRemoteState(f.worktreePath)).toEqual(before);
    expect(readGit(f.worktreePath, ['rev-parse', `refs/remotes/origin/${CLONE_ONLY_BRANCH}`])).toBe(f.cloneOnlyCommit);
    expect(result).toBe(true);
    expect(runGit(f.worktreePath, ['rev-parse', 'HEAD'])).toBe(latest);
    expect(runGit(f.projectDir, ['rev-parse', `refs/heads/${BRANCH}`])).toBe(latest);
  });

  it('keeps the clone origin and its tracking refs when the branch has diverged', () => {
    const f = fixture();
    advanceProjectOrigin(f, 'remote.txt', 'remote\n');
    const localCommit = commitFile(f.worktreePath, 'local.txt', 'local\n', 'local diverge');
    const before = readCloneRemoteState(f.worktreePath);

    const result = pullFromRemote(f.projectDir, makeTask(f.projectDir, f.worktreePath));

    expect(readCloneRemoteState(f.worktreePath)).toEqual(before);
    expect(result).toBe(false);
    expect(runGit(f.worktreePath, ['rev-parse', 'HEAD'])).toBe(localCommit);
  });

  it('keeps the clone origin and its tracking refs when the fetch fails', () => {
    const f = fixture();
    const before = readCloneRemoteState(f.worktreePath);

    const result = pullFromRemote(f.projectDir, makeTask(f.projectDir, f.worktreePath, 'task/missing-on-project-origin'));

    expect(readCloneRemoteState(f.worktreePath)).toEqual(before);
    expect(result).toBe(false);
    expect(runGit(f.worktreePath, ['rev-parse', 'HEAD'])).toBe(f.initialBranchCommit);
  });

  it('fast-forwards a clone without an origin and leaves it without remotes', () => {
    const f = fixture();
    runGit(f.worktreePath, ['remote', 'remove', 'origin']);
    const latest = advanceProjectOrigin(f, 'work.txt', 'v2\n');

    const result = pullFromRemote(f.projectDir, makeTask(f.projectDir, f.worktreePath));

    expect(result).toBe(true);
    expect(runGit(f.worktreePath, ['rev-parse', 'HEAD'])).toBe(latest);
    expect(readCloneRemoteState(f.worktreePath)).toEqual({ remoteConfig: '', remoteRefs: '', trackingReflog: '' });
  });

  it('fetches a relative project origin from the project even when the clone has a remote of that name', () => {
    const f = fixture();
    const projectLocalOrigin = join(f.projectDir, 'upstream.git');
    runGit(f.root, ['clone', '--bare', f.projectOrigin, projectLocalOrigin]);
    runGit(f.projectDir, ['remote', 'set-url', 'origin', 'upstream.git']);
    runGit(f.worktreePath, ['remote', 'add', 'upstream.git', join(f.root, 'clone-origin.git')]);
    runGit(f.seed, ['checkout', '-B', BRANCH, `refs/heads/${BRANCH}`]);
    const latest = commitFile(f.seed, 'work.txt', 'v2\n', 'advance on the project-local origin');
    runGit(f.seed, ['push', projectLocalOrigin, `refs/heads/${BRANCH}:refs/heads/${BRANCH}`]);

    const result = pullFromRemote(f.projectDir, makeTask(f.projectDir, f.worktreePath));

    expect(result).toBe(true);
    expect(runGit(f.worktreePath, ['rev-parse', 'HEAD'])).toBe(latest);
  });

  it('applies the project url.<base>.insteadOf rule to a relative origin before resolving it', () => {
    const f = fixture();
    runGit(f.projectDir, ['remote', 'set-url', 'origin', 'team/repo.git']);
    runGit(f.projectDir, ['config', `url.${f.projectOrigin}.insteadOf`, 'team/repo.git']);
    const latest = advanceProjectOrigin(f, 'work.txt', 'v2\n');

    const result = pullFromRemote(f.projectDir, makeTask(f.projectDir, f.worktreePath));

    expect(result).toBe(true);
    expect(runGit(f.worktreePath, ['rev-parse', 'HEAD'])).toBe(latest);
  });

  // A fictional token; port 1 refuses the connection, and port `bad` fails URL parsing in both git and `new URL`.
  // The command line part of the message is fixed, so its hidden form is checked exactly; git's own
  // stderr varies, so every URL user part in all observed text must be the hidden form.
  const TOKEN = ['Zq', '24', 'Fake', '96'].join('');
  const FETCH_FAILED = 'Fetch from origin failed: ';
  it.each([
    ['user and token', `https://pull-user:${TOKEN}@127.0.0.1:1/missing.git`],
    ['token as the user', `https://${TOKEN}@127.0.0.1:1/missing.git`],
    ['user and token, unparsable', `https://pull-user:${TOKEN}@127.0.0.1:bad/missing.git`],
    ['token as the user, unparsable', `https://${TOKEN}@127.0.0.1:bad/missing.git`],
  ])('leaves no credential (%s) in error text, logs, or the clone config when the fetch fails', (_label, originUrl) => {
    const f = fixture();
    runGit(f.projectDir, ['remote', 'set-url', 'origin', originUrl]);
    const before = readCloneRemoteState(f.worktreePath);
    const shownCommand = `${FETCH_FAILED}Command failed: git fetch -- ${originUrl.replace(/\/\/[^/?#]*@/, '//[REDACTED]@')} refs/heads/${BRANCH}`;

    const result = pullFromRemote(f.projectDir, makeTask(f.projectDir, f.worktreePath));

    expect(result).toBe(false);
    const messages = uiError.mock.calls.map(([message]) => String(message));
    expect(messages).toHaveLength(1);
    expect(messages[0]?.slice(0, shownCommand.length)).toBe(shownCommand);
    const loggedErrors = loggerCalls.flatMap(([, meta]) =>
      meta && typeof meta === 'object' && 'error' in meta ? [String((meta as { error: unknown }).error)] : []);
    expect(loggedErrors).toEqual([messages[0]?.slice(FETCH_FAILED.length)]);
    const cloneConfig = readFileSync(join(f.worktreePath, '.git', 'config'), 'utf-8');
    const observed = [...messages, ...loggedErrors, JSON.stringify(loggerCalls), cloneConfig].join('\n');
    const userParts = [...observed.matchAll(/\/\/([^/\s'"]*)@127\.0\.0\.1/g)].map((match) => match[1]);
    expect(new Set(userParts)).toEqual(new Set(['[REDACTED]']));
    for (const part of [TOKEN, 'pull-user']) expect(observed).not.toContain(part);
    expect(readCloneRemoteState(f.worktreePath)).toEqual(before);
  });

  it('pulls the branch, not a tag of the same name on the project origin', () => {
    const f = fixture();
    runGit(f.seed, ['tag', BRANCH, 'main']);
    runGit(f.seed, ['push', f.projectOrigin, `refs/tags/${BRANCH}`]);
    const latest = advanceProjectOrigin(f, 'work.txt', 'v2\n');

    const result = pullFromRemote(f.projectDir, makeTask(f.projectDir, f.worktreePath));

    expect(result).toBe(true);
    expect(runGit(f.worktreePath, ['rev-parse', 'HEAD'])).toBe(latest);
  });
});
