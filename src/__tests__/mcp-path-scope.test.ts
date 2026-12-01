import { describe, expect, it, vi } from 'vitest';
import type { CheckedCwd } from '../features/mcp/scope/approval.js';

type PathPlatform = 'win32' | 'posix';
type McpPathScopeViolationReason = 'invalid_path' | 'outside_root' | 'not_found';

interface McpPathScopeErrorLike extends Error {
  readonly reason: McpPathScopeViolationReason;
  readonly targetPath: string;
}

interface McpPathScopeOptions {
  readonly platform?: PathPlatform;
  readonly realpathNative?: (targetPath: string) => string;
}

interface McpPathScope {
  readonly allowedRoot: string;
  readonly platform: PathPlatform;
  isPathInside(targetPath: string): boolean;
  isSamePath(leftPath: string, rightPath: string): boolean;
  assertCwdAllowed(cwd: string): CheckedCwd;
  isPathWithExistingAncestorInside(targetPath: string): boolean;
}

interface McpPathScopeModule {
  McpPathScopeError: new (reason: McpPathScopeViolationReason, targetPath: string, message: string) => McpPathScopeErrorLike;
  createMcpPathScope(allowedRoot: string, options?: McpPathScopeOptions): McpPathScope;
}

const pathScopeModulePath: string = '../features/mcp/scope/pathScope.js';

async function loadPathScopeModule(): Promise<McpPathScopeModule> {
  return await import(/* @vite-ignore */ pathScopeModulePath) as McpPathScopeModule;
}

function createEnoentError(targetPath: string): NodeJS.ErrnoException {
  const error = new Error(`ENOENT: no such file or directory, realpath '${targetPath}'`) as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  return error;
}

describe('MCP single-gate path scope (Issue #262 Tier 2 DI)', () => {
  it('allows normal Windows case-insensitive paths whose realpathNative converges to the allowed root', async () => {
    const { createMcpPathScope } = await loadPathScopeModule();
    const realpathNative = vi.fn((targetPath: string): string => {
      if (targetPath === 'C:\\Work\\Repo') return 'C:\\Work\\Repo';
      if (targetPath === 'c:\\work\\repo\\sub') return 'C:\\Work\\Repo\\sub';
      throw createEnoentError(targetPath);
    });

    const scope = createMcpPathScope('C:\\Work\\Repo', {
      platform: 'win32',
      realpathNative,
    });

    expect(scope.allowedRoot).toBe('C:\\Work\\Repo');
    expect(scope.isPathInside('c:\\work\\repo\\sub')).toBe(true);
    expect(scope.assertCwdAllowed('c:\\work\\repo\\sub')).toBe('C:\\Work\\Repo\\sub');
  });

  it('rejects NTFS case-sensitive distinct directory with outside_root diagnostic reason', async () => {
    const { createMcpPathScope, McpPathScopeError } = await loadPathScopeModule();
    const realpathNative = vi.fn((targetPath: string): string => {
      if (targetPath === 'C:\\cs\\Repo') return 'C:\\cs\\Repo';
      if (targetPath === 'C:\\cs\\repo\\secret') return 'C:\\cs\\repo\\secret';
      throw createEnoentError(targetPath);
    });

    const scope = createMcpPathScope('C:\\cs\\Repo', {
      platform: 'win32',
      realpathNative,
    });

    expect(scope.isPathInside('C:\\cs\\repo\\secret')).toBe(false);

    let caught: unknown;
    try {
      scope.assertCwdAllowed('C:\\cs\\repo\\secret');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(McpPathScopeError);
    expect((caught as McpPathScopeErrorLike).reason).toBe('outside_root');
    expect((caught as McpPathScopeErrorLike).message).toMatch(/outside the allowed project root/i);
  });

  it('distinguishes invalid_path and not_found diagnostic error reasons (m-3)', async () => {
    const { createMcpPathScope, McpPathScopeError } = await loadPathScopeModule();
    const realpathNative = vi.fn((targetPath: string): string => {
      if (targetPath === 'C:\\cs\\Repo') return 'C:\\cs\\Repo';
      throw createEnoentError(targetPath);
    });

    const scope = createMcpPathScope('C:\\cs\\Repo', {
      platform: 'win32',
      realpathNative,
    });

    const expectReason = (fn: () => unknown, expectedReason: McpPathScopeViolationReason): void => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(McpPathScopeError);
      expect((caught as McpPathScopeErrorLike).reason).toBe(expectedReason);
    };

    expectReason(() => scope.assertCwdAllowed('\\\\.\\C:\\cs\\Repo'), 'invalid_path');
    expectReason(() => scope.assertCwdAllowed('C:\\cs\\Repo\n'), 'invalid_path');
    expectReason(() => scope.assertCwdAllowed('C:\\cs\\Repo\\missing'), 'not_found');
    expectReason(() => createMcpPathScope('C:\\missing\\root', { platform: 'win32', realpathNative }), 'not_found');
  });

  it('evaluates non-existent workspace member via longest existing ancestor and rejects unsafe trailing segments', async () => {
    const { createMcpPathScope } = await loadPathScopeModule();
    const realpathNative = vi.fn((targetPath: string): string => {
      if (targetPath === 'C:\\cs\\Repo') return 'C:\\cs\\Repo';
      if (targetPath === 'C:\\cs\\repo') return 'C:\\cs\\repo';
      throw createEnoentError(targetPath);
    });

    const scope = createMcpPathScope('C:\\cs\\Repo', {
      platform: 'win32',
      realpathNative,
    });

    expect(scope.isPathWithExistingAncestorInside('C:\\cs\\repo\\missing')).toBe(false);
    expect(scope.isPathWithExistingAncestorInside('C:\\cs\\Repo\\new-dir')).toBe(true);
    expect(scope.isPathWithExistingAncestorInside('C:\\cs\\Repo\\file.txt:stream')).toBe(false);
    expect(scope.isPathWithExistingAncestorInside('C:\\cs\\Repo\\CON')).toBe(false);
  });

  it('compares canonical path equality without folding segment case', async () => {
    const { createMcpPathScope } = await loadPathScopeModule();
    const scope = createMcpPathScope('C:\\cs\\Repo', {
      platform: 'win32',
      realpathNative: (targetPath) => targetPath,
    });

    expect(scope.isSamePath('c:\\cs\\Repo', 'C:\\cs\\Repo')).toBe(true);
    expect(scope.isSamePath('\\\\?\\C:\\cs\\Repo', 'C:\\cs\\Repo')).toBe(true);
    expect(scope.isSamePath('C:\\cs\\repo', 'C:\\cs\\Repo')).toBe(false);
  });

  it('allows non-NUL control characters in POSIX paths while still rejecting NUL', async () => {
    const { createMcpPathScope, McpPathScopeError } = await loadPathScopeModule();
    const posixRoot = '/work/line\nbreak';
    const posixSub = '/work/line\nbreak/unsafe\x07dir';
    const scope = createMcpPathScope(posixRoot, {
      platform: 'posix',
      realpathNative: (targetPath) => targetPath,
    });

    expect(scope.isPathInside(posixSub)).toBe(true);
    expect(scope.assertCwdAllowed(posixSub)).toBe(posixSub);
    expect(scope.isPathWithExistingAncestorInside(`${posixRoot}/missing\x07leaf`)).toBe(true);

    expect(() => scope.assertCwdAllowed(`${posixRoot}/bad\0child`)).toThrow(McpPathScopeError);
  });
});
