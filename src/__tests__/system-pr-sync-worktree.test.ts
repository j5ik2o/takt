import { beforeEach, describe, expect, it, vi } from 'vitest';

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

beforeEach(() => {
  vi.resetAllMocks();
  let randomByteValue = 1;
  mockRandomBytes.mockImplementation((size: number) => {
    const value = Buffer.alloc(size, randomByteValue);
    randomByteValue += 1;
    return value;
  });
  mockResolveCloneBaseDir.mockReturnValue('/tmp/takt-worktrees');
});

describe('PR sync worktree paths', () => {
  it('should create separate readable filesystem-safe paths when distinct PR sessions start in the same millisecond', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.123Z'));

    try {
      const store = new Map<number, PrSyncSession>();
      const first = acquirePrSyncSession(store, '/project', 816, 'takt/816/implement-review-flow');
      const second = acquirePrSyncSession(store, '/project', 827, 'takt/827/add-trace-task-metadata');

      expect(first.worktreePath).toMatch(/^\/tmp\/takt-worktrees\/pr-sync-\d+-[a-f0-9]{16}$/);
      expect(second.worktreePath).toMatch(/^\/tmp\/takt-worktrees\/pr-sync-\d+-[a-f0-9]{16}$/);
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

  it('logs a failed removal and releases the session without throwing', () => {
    const store = new Map<number, PrSyncSession>();
    const session = acquirePrSyncSession(store, '/project', 42, 'feature');
    const log = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    mockRemoveClone.mockImplementationOnce(() => { throw new Error('cleanup denied'); });
    try {
      expect(() => releasePrSyncSession(store, 42)).not.toThrow();
      expect(store.has(42)).toBe(false);
      expect(mockRemoveClone).toHaveBeenCalledWith(session.worktreePath);
      expect(log.mock.calls.some(call => /cleanup denied/.test(JSON.stringify(call)))).toBe(true);
    } finally {
      log.mockRestore();
    }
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
