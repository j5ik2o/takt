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
    if (argsArr[1] === 'get-url') return `${originUrl}\n` as never;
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
      'git', ['remote', 'get-url', 'origin'],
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
    const cloneCommands = mockExecFileSync.mock.calls
      .filter(([, , options]) => (options as { cwd?: string } | undefined)?.cwd === task.worktreePath)
      .map(([, args]) => (args as string[])[0]);
    expect(cloneCommands).toEqual(['fetch', 'merge']);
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

  // Fictional credentials only. Each case echoes the URL and its credential parts outside the URL,
  // and expects the exact text shown, so a partly hidden credential fails as well as a whole one.
  const TOKEN = ['Zq', '24', 'Fake', '95'].join('');
  const DECODED_PASSWORD = ['pa', '@', 'ss', 'Fake', '77'].join('');
  const ENCODED_PASSWORD = encodeURIComponent(DECODED_PASSWORD);
  const FAILURE_PREFIX = {
    fetch: 'Fetch from origin failed: ',
    merge: 'Pull failed (not fast-forwardable?): ',
    push: 'Push failed after pull: ',
  } as const;
  it.each([
    ['fetch', `https://pull-user:${TOKEN}@git.example.test/repo.git`, [TOKEN, 'pull-user']],
    ['fetch', `https://pull-user:${TOKEN}@git.example.test:bad/repo.git`, [TOKEN, 'pull-user']],
    ['fetch', `https://${TOKEN}@git.example.test/repo.git`, [TOKEN]],
    ['fetch', `ssh://user:${ENCODED_PASSWORD}@git.example.test/repo.git`, [DECODED_PASSWORD, ENCODED_PASSWORD]],
    ['merge', `https://pull-user:${TOKEN}@git.example.test/repo.git`, [TOKEN, 'pull-user']],
    ['merge', `https://${TOKEN}@git.example.test:bad/repo.git`, [TOKEN]],
    ['push', `https://pull-user:${TOKEN}@git.example.test/repo.git`, [TOKEN, 'pull-user']],
    ['push', `https://${TOKEN}@git.example.test:bad/repo.git`, [TOKEN]],
  ] as const)('should show only the hidden form of the credentials when %s fails for %s', (step, originUrl, echoed) => {
    const echo = () => new Error(`Command failed against ${originUrl}\nfatal: rejected ${echoed.join(' and ')}`);
    if (step === 'push') {
      gitWith(originUrl);
      mockRelayPushCloneToOrigin.mockImplementation(() => { throw echo(); });
    } else {
      gitWith(originUrl, { on: step, error: echo });
    }
    const shownUrl = originUrl.replace(/\/\/[^/?#]*@/, '//[REDACTED]@');
    const shown = `Error: Command failed against ${shownUrl}\nfatal: rejected ${echoed.map(() => '[REDACTED]').join(' and ')}`;

    const result = pullFromRemote(PROJECT_DIR, makeTask());

    expect(result).toBe(false);
    expect(mockLogError.mock.calls[0]).toEqual([`${FAILURE_PREFIX[step]}${shown}`]);
    const loggedErrors = loggerCalls.flatMap(([, meta]) =>
      meta && typeof meta === 'object' && 'error' in meta ? [(meta as { error: unknown }).error] : []);
    expect(loggedErrors).toEqual([shown]);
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
      if (argsArr[1] === 'get-url') throw new Error("error: No such remote 'origin'");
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
