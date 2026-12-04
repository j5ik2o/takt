import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DebugLogger } from '../shared/utils/debug.js';

const {
  mockCheckoutWorktreeBranchFromOrigin,
  mockCloneAndIsolate,
  mockRemoveClone,
  mockRandomBytes,
  mockResolveCloneBaseDir,
} = vi.hoisted(() => ({
  mockCheckoutWorktreeBranchFromOrigin: vi.fn(),
  mockCloneAndIsolate: vi.fn(),
  mockRemoveClone: vi.fn(),
  mockRandomBytes: vi.fn(),
  mockResolveCloneBaseDir: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: (_command: string, args: string[], { cwd }: { cwd: string }) => {
    const gitDir = join(cwd, '.git');
    if (!existsSync(gitDir)) throw new Error('Not a Git repository');
    if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') return gitDir;
    if (args[0] === 'rev-parse' && args[1] === '--git-path' && args[2]) return join(gitDir, args[2]);
    if (args[0] === 'ls-files' && args[1] === '-u') return '';
    throw new Error(`Unexpected Git command: ${args.join(' ')}`);
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const rmSync: typeof fs.rmSync = (path, options) => {
    if (options?.recursive && /\/pr-sync-[0-9]+-[a-f0-9]{16}$/.test(String(path))) {
      mockRemoveClone(path);
      return;
    }
    fs.rmSync(path, options);
  };
  return { ...fs, rmSync, default: { ...fs, rmSync } };
});

vi.mock('node:crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:crypto')>()),
  randomBytes: mockRandomBytes,
}));

vi.mock('../infra/task/clone-exec.js', () => ({
  cloneAndIsolate: mockCloneAndIsolate,
}));

vi.mock('../infra/task/index.js', () => ({
  removeClone: mockRemoveClone,
  resolveCloneBaseDir: mockResolveCloneBaseDir,
}));

vi.mock('../infra/workflow/system/system-effect-git-helpers.js', () => ({
  checkoutWorktreeBranchFromOrigin: mockCheckoutWorktreeBranchFromOrigin,
}));

import {
  acquirePrSyncSession,
  releasePrSyncSession,
  type PrSyncSession,
} from '../infra/workflow/system/system-pr-sync-worktree.js';

let cloneBaseDir: string;

beforeEach(() => {
  vi.resetAllMocks();
  let randomByteValue = 1;
  mockRandomBytes.mockImplementation((size: number) => {
    const value = Buffer.alloc(size, randomByteValue);
    randomByteValue += 1;
    return value;
  });
  cloneBaseDir = mkdtempSync(join(tmpdir(), 'takt-pr-sync-worktrees-'));
  mockResolveCloneBaseDir.mockReturnValue(cloneBaseDir);
  mockCloneAndIsolate.mockImplementation((_project: string, path: string) => {
    mkdirSync(join(path, '.git'), { recursive: true });
  });
});

afterEach(() => {
  rmSync(cloneBaseDir, { recursive: true, force: true });
});

describe('PR sync worktree paths', () => {
  it('should create separate readable filesystem-safe paths when distinct PR sessions start in the same millisecond', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.123Z'));

    try {
      const store = new Map<number, PrSyncSession>();
      const first = acquirePrSyncSession(store, '/project', 816, 'takt/816/implement-review-flow');
      const second = acquirePrSyncSession(store, '/project', 827, 'takt/827/add-trace-task-metadata');

      expect(dirname(first.worktreePath)).toBe(cloneBaseDir);
      expect(dirname(second.worktreePath)).toBe(cloneBaseDir);
      expect(basename(first.worktreePath)).toMatch(/^pr-sync-\d+-[a-f0-9]{16}$/);
      expect(basename(second.worktreePath)).toMatch(/^pr-sync-\d+-[a-f0-9]{16}$/);
      expect(first.worktreePath).not.toBe(second.worktreePath);
      expect(mockCloneAndIsolate).toHaveBeenCalledWith('/project', first.worktreePath);
      expect(mockCloneAndIsolate).toHaveBeenCalledWith('/project', second.worktreePath);
      expect(mockCheckoutWorktreeBranchFromOrigin).toHaveBeenCalledWith(
        '/project',
        first.worktreePath,
        'takt/816/implement-review-flow',
      );
      expect(mockCheckoutWorktreeBranchFromOrigin).toHaveBeenCalledWith(
        '/project',
        second.worktreePath,
        'takt/827/add-trace-task-metadata',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('should remove the generated path associated with the released PR session', () => {
    const store = new Map<number, PrSyncSession>();
    const session = acquirePrSyncSession(store, '/project', 816, 'takt/816/implement-review-flow');

    releasePrSyncSession(store, 816);

    expect(store.has(816)).toBe(false);
    expect(mockRemoveClone).toHaveBeenCalledWith(session.worktreePath);
  });

  it('keeps a session after failed removal so a later release can retry', () => {
    const store = new Map<number, PrSyncSession>();
    const session = acquirePrSyncSession(store, '/project', 42, 'feature');
    const log = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    mockRemoveClone.mockImplementationOnce(() => { throw new Error('cleanup denied'); });
    try {
      expect(() => releasePrSyncSession(store, 42)).not.toThrow();
      expect(store.get(42)).toBe(session);
      expect(() => acquirePrSyncSession(store, '/project', 42, 'feature')).toThrow(/failed removal/u);
      expect(() => releasePrSyncSession(store, 42)).not.toThrow();
      expect(store.has(42)).toBe(false);
      expect(mockRemoveClone).toHaveBeenCalledWith(session.worktreePath);
      expect(log.mock.calls.some(call => /cleanup denied/.test(JSON.stringify(call)))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it('never reuses a clone when failed removal has already deleted its Git directory', () => {
    const store = new Map<number, PrSyncSession>();
    const session = acquirePrSyncSession(store, '/project', 42, 'feature');
    mockRemoveClone.mockImplementationOnce(() => {
      rmSync(join(session.worktreePath, '.git'), { recursive: true });
      throw new Error('partial removal');
    });
    releasePrSyncSession(store, 42);
    expect(() => acquirePrSyncSession(store, '/project', 42, 'feature')).toThrow(/failed removal/u);
    releasePrSyncSession(store, 42);
    expect(mockRemoveClone).toHaveBeenCalledTimes(1);
    expect(existsSync(session.worktreePath)).toBe(true);
    expect(store.get(42)).toBe(session);
  });

  it('keeps the session and directory when Git cannot verify the merge state', () => {
    mockCloneAndIsolate.mockImplementationOnce((_project: string, path: string) => mkdirSync(path));
    const store = new Map<number, PrSyncSession>();
    const session = acquirePrSyncSession(store, '/project', 42, 'feature');

    releasePrSyncSession(store, 42);

    expect(store.get(42)).toBe(session);
    expect(existsSync(session.worktreePath)).toBe(true);
    expect(mockRemoveClone).not.toHaveBeenCalled();
  });

  it('preserves the checkout error when removing the incomplete session also fails', () => {
    const checkout = new Error('original checkout failed');
    mockCheckoutWorktreeBranchFromOrigin.mockImplementationOnce(() => { throw checkout; });
    mockRemoveClone.mockImplementationOnce(() => { throw new Error('cleanup denied'); });
    const store = new Map<number, PrSyncSession>();
    expect(() => acquirePrSyncSession(store, '/project', 42, 'feature')).toThrow(checkout);
    expect(mockRemoveClone).toHaveBeenCalledOnce();
    expect(store.size).toBe(0);
  });

  it('should remove the generated path when PR session creation fails', () => {
    mockCheckoutWorktreeBranchFromOrigin.mockImplementation(() => {
      throw new Error('checkout failed');
    });
    const store = new Map<number, PrSyncSession>();

    expect(() => acquirePrSyncSession(store, '/project', 816, 'takt/816/implement-review-flow'))
      .toThrow('checkout failed');

    const clonedPath = mockCloneAndIsolate.mock.calls[0]?.[1];
    expect(store.size).toBe(0);
    expect(mockRemoveClone).toHaveBeenCalledWith(clonedPath);
  });
});
