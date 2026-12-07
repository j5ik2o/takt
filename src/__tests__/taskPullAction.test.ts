import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
}));

const mockLogError = vi.fn();
vi.mock('../shared/ui/index.js', () => ({
  success: vi.fn(),
  error: (...args: unknown[]) => mockLogError(...args),
}));

const { loggerCalls } = vi.hoisted(() => ({ loggerCalls: [] as unknown[][] }));
vi.mock('../shared/utils/index.js', async (importOriginal) => {
  const record = (...args: unknown[]) => { loggerCalls.push(args); };
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    createLogger: vi.fn(() => ({ info: record, error: record, debug: record })),
    getErrorMessage: vi.fn((err) => String(err)),
  };
});

const mockRelayPushCloneToOrigin = vi.fn();
vi.mock('../infra/task/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  relayPushCloneToOrigin: (...args: unknown[]) => mockRelayPushCloneToOrigin(...args),
}));

import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pullFromRemote } from '../features/tasks/list/taskPullAction.js';
import type { TaskListItem } from '../infra/task/index.js';

const mockExistsSync = vi.mocked(fs.existsSync);
const mockExecFileSync = vi.mocked(execFileSync);

const PROJECT_DIR = '/project';
const ORIGIN_URL = 'git@github.com:user/repo.git';

function makeTask(overrides: Partial<TaskListItem> = {}): TaskListItem {
  return {
    kind: 'completed',
    name: 'test-task',
    branch: 'task/test-task',
    createdAt: '2026-01-01T00:00:00Z',
    filePath: '/project/.takt/tasks.yaml',
    content: 'Implement feature X',
    worktreePath: '/project-worktrees/test-task',
    ...overrides,
  };
}

function gitWith(originUrl: string, fail: { readonly on: string; readonly error: (args: string[]) => Error } | undefined = undefined) {
  mockExecFileSync.mockImplementation((_cmd, args) => {
    const argsArr = args as string[];
    if (argsArr[0] === 'config') return `${originUrl}\n` as never;
    if (fail && argsArr[0] === fail.on) throw fail.error(argsArr);
    return '' as never;
  });
}

describe('pullFromRemote', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loggerCalls.length = 0;
    mockExistsSync.mockReturnValue(true);
    mockExecFileSync.mockReturnValue('' as never);
    mockRelayPushCloneToOrigin.mockImplementation(() => undefined);
  });

  it('should throw when called with a non-task BranchActionTarget', () => {
    const branchTarget = {
      info: { branch: 'some-branch', commit: 'abc123' },
      originalInstruction: 'Do something',
    };

    expect(
      () => pullFromRemote(PROJECT_DIR, branchTarget as never),
    ).toThrow('Pull requires a task target.');
  });

  it('should return false and log error when worktreePath is missing', () => {
    const task = makeTask({ worktreePath: undefined });

    const result = pullFromRemote(PROJECT_DIR, task);

    expect(result).toBe(false);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('should return false and log error when worktreePath does not exist on disk', () => {
    const task = makeTask();
    mockExistsSync.mockReturnValue(false);

    const result = pullFromRemote(PROJECT_DIR, task);

    expect(result).toBe(false);
  });

  it('should get origin URL from projectDir', () => {
    gitWith(ORIGIN_URL);

    pullFromRemote(PROJECT_DIR, makeTask());

    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git', ['config', '--get', 'remote.origin.url'],
      expect.objectContaining({ cwd: PROJECT_DIR }),
    );
  });

  it('should fetch the branch by the project origin URL and fast-forward without touching clone remotes', () => {
    const task = makeTask();
    gitWith(ORIGIN_URL);

    const result = pullFromRemote(PROJECT_DIR, task);

    expect(result).toBe(true);
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git', ['fetch', '--', ORIGIN_URL, 'refs/heads/task/test-task'],
      expect.objectContaining({ cwd: task.worktreePath }),
    );
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git', ['merge', '--ff-only', 'FETCH_HEAD'],
      expect.objectContaining({ cwd: task.worktreePath }),
    );
    expect(mockExecFileSync).not.toHaveBeenCalledWith('git', expect.arrayContaining(['remote']), expect.anything());
  });

  it('should relay push to origin after successful pull', () => {
    const task = makeTask();
    gitWith(ORIGIN_URL);

    pullFromRemote(PROJECT_DIR, task);

    expect(mockRelayPushCloneToOrigin).toHaveBeenCalledWith(
      task.worktreePath,
      PROJECT_DIR,
      'task/test-task',
    );
  });

  it('should return false without fast-forwarding or pushing when the fetch fails', () => {
    gitWith(ORIGIN_URL, { on: 'fetch', error: () => new Error("fatal: couldn't find remote ref") });

    const result = pullFromRemote(PROJECT_DIR, makeTask());

    expect(result).toBe(false);
    expect(mockExecFileSync).not.toHaveBeenCalledWith('git', expect.arrayContaining(['FETCH_HEAD']), expect.anything());
    expect(mockRelayPushCloneToOrigin).not.toHaveBeenCalled();
  });

  it('should return false and suggest sync when the fast-forward fails', () => {
    gitWith(ORIGIN_URL, { on: 'merge', error: () => new Error('fatal: Not possible to fast-forward') });

    const result = pullFromRemote(PROJECT_DIR, makeTask());

    expect(result).toBe(false);
    expect(mockLogError).toHaveBeenCalledWith('If the branch has diverged, use "Sync with root" instead.');
    expect(mockRelayPushCloneToOrigin).not.toHaveBeenCalled();
  });

  it('should hide a bare token in the origin URL when a failed fetch echoes the URL', () => {
    const token = ['Zq', '24', 'Fake', '99'].join('');
    gitWith(`https://${token}@git.example.test/user/repo.git`, {
      on: 'fetch',
      error: (args) => new Error(`Command failed: git ${args.join(' ')}`),
    });

    const result = pullFromRemote(PROJECT_DIR, makeTask());

    expect(result).toBe(false);
    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining('git.example.test'));
    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain(token);
  });

  const FICTIONAL_TOKEN = ['Zq', '24', 'Fake', '95'].join('');
  it.each([
    ['fetch', `https://pull-user:${FICTIONAL_TOKEN}@git.example.test/repo.git`],
    ['fetch', `https://pull-user:${FICTIONAL_TOKEN}@git.example.test:bad/repo.git`],
    ['merge', `https://pull-user:${FICTIONAL_TOKEN}@git.example.test/repo.git`],
    ['merge', `https://${FICTIONAL_TOKEN}@git.example.test:bad/repo.git`],
    ['push', `https://pull-user:${FICTIONAL_TOKEN}@git.example.test/repo.git`],
    ['push', `https://${FICTIONAL_TOKEN}@git.example.test:bad/repo.git`],
  ])('should keep the token out of error text and logs when %s fails for %s', (failingStep, originUrl) => {
    const echo = () => new Error(`Command failed against ${originUrl}\nfatal: token ${FICTIONAL_TOKEN} rejected`);
    if (failingStep === 'push') {
      gitWith(originUrl);
      mockRelayPushCloneToOrigin.mockImplementation(() => { throw echo(); });
    } else {
      gitWith(originUrl, { on: failingStep, error: echo });
    }

    const result = pullFromRemote(PROJECT_DIR, makeTask());

    expect(result).toBe(false);
    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining('git.example.test'));
    expect(JSON.stringify([mockLogError.mock.calls, loggerCalls])).not.toContain(FICTIONAL_TOKEN);
  });

  it('should hide the token of an HTTPS origin URL that URL parsing rejects', () => {
    const token = ['Zq', '24', 'Fake', '98'].join('');
    gitWith(`https://${token}@host.invalid:bad/repo.git`, {
      on: 'fetch',
      error: (args) => new Error(`Command failed: git ${args.join(' ')}`),
    });

    pullFromRemote(PROJECT_DIR, makeTask());

    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining('host.invalid'));
    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain(token);
  });

  it('should hide a percent-encoded password in both its raw and decoded forms', () => {
    const decoded = ['pa', '@', 'ss', 'Fake', '77'].join('');
    const encoded = encodeURIComponent(decoded);
    gitWith(`ssh://user:${encoded}@git.example.test/repo.git`, {
      on: 'fetch',
      error: (args) => new Error(`Command failed: git ${args.join(' ')}\nfatal: auth as ${decoded} failed`),
    });

    pullFromRemote(PROJECT_DIR, makeTask());

    const shown = JSON.stringify(mockLogError.mock.calls);
    expect(shown).toContain('git.example.test');
    expect(shown).not.toContain(encoded);
    expect(shown).not.toContain(decoded);
  });

  it('should fetch a relative origin path from the project, not from the clone', () => {
    const task = makeTask();
    gitWith('upstream.git');

    pullFromRemote(PROJECT_DIR, task);

    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git', ['fetch', '--', join(PROJECT_DIR, 'upstream.git'), 'refs/heads/task/test-task'],
      expect.objectContaining({ cwd: task.worktreePath }),
    );
  });

  it('should keep the SSH user of the origin URL readable in a failed fetch message', () => {
    const sshUrl = 'ssh://git@github.com/user/repo.git';
    gitWith(sshUrl, { on: 'fetch', error: (args) => new Error(`Command failed: git ${args.join(' ')}`) });

    pullFromRemote(PROJECT_DIR, makeTask());

    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining(`Command failed: git fetch -- ${sshUrl}`));
  });

  it('should return false without fetching when the branch name is not a valid local branch', () => {
    gitWith(ORIGIN_URL);

    const result = pullFromRemote(PROJECT_DIR, makeTask({ branch: '--upload-pack=touch /tmp/pwned' }));

    expect(result).toBe(false);
    expect(mockExecFileSync).not.toHaveBeenCalledWith('git', expect.arrayContaining(['fetch']), expect.anything());
  });

  it('should return false when getOriginUrl fails (root repo has no origin)', () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'config') throw new Error('fatal: No such remote \'origin\'');
      return '' as never;
    });

    const result = pullFromRemote(PROJECT_DIR, makeTask());

    expect(result).toBe(false);
    expect(mockExecFileSync).not.toHaveBeenCalledWith('git', expect.arrayContaining(['fetch']), expect.anything());
  });

  it('should return false when relay push fails after pull', () => {
    gitWith(ORIGIN_URL);
    mockRelayPushCloneToOrigin.mockImplementation(() => {
      throw new Error('push to origin failed');
    });

    const result = pullFromRemote(PROJECT_DIR, makeTask());

    expect(result).toBe(false);
  });
});
