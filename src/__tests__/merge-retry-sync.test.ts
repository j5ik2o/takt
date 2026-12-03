import { beforeEach, describe, expect, it, vi } from 'vitest';
import { synchronizeRetryPrHead } from '../features/merge/retry-sync.js';
import { GitProcessExitUnconfirmedError } from '../infra/task/clone-exec.js';
import { MergeFinalizeError } from '../infra/task/git-merge-gate.js';

const doubles = vi.hoisted(() => ({ git: vi.fn(), owned: vi.fn(), suppress: vi.fn(),
  capture: vi.fn(), validate: vi.fn(), resolver: vi.fn(), start: vi.fn(), finalize: vi.fn(), finish: vi.fn(), retain: vi.fn() }));
vi.mock('../infra/task/clone-exec.js', async (original) => ({
  ...await original<typeof import('../infra/task/clone-exec.js')>(),
  runGitCommandAbortable: doubles.git,
}));
vi.mock('../infra/task/git-merge-environment.js', () => ({ suppressMergeDrivers: doubles.suppress }));
vi.mock('../infra/service/syncConflictFiles.js', () => ({ captureSyncConflictFiles: doubles.capture }));
vi.mock('../infra/service/runSyncConflictResolver.js', () => ({ runSyncConflictResolver: doubles.resolver }));
vi.mock('../infra/task/git-merge-gate.js', async (original) => ({
  ...await original<typeof import('../infra/task/git-merge-gate.js')>(),
  acquireMergeLease: vi.fn(() => ({ release: vi.fn(), retain: doubles.retain })),
  canAbortStartedMerge: doubles.owned,
  finalizeCleanMerge: vi.fn(),
  captureMergeStart: doubles.start, finalizeMergeCommit: doubles.finalize, finishPublishedMerge: doubles.finish,
}));

describe('synchronizeRetryPrHead', () => {
  const environment = { GIT_CONFIG_COUNT: '1' };
  let head: string, target: string, mergeBase: string, merging: boolean, conflict: boolean;
  let mergeFailure: Error | undefined;
  let controller: AbortController;
  const operations = { fetch: vi.fn(), push: vi.fn() };

  const run = () => synchronizeRetryPrHead({ projectCwd: '/project', cwd: '/clone',
    headSha: target, headRef: 'refs/heads/feature', knownRemoteHeadSha: 'known', isFork: false,
    environment: {}, operations, abortSignal: controller.signal });

  beforeEach(() => {
    vi.resetAllMocks();
    head = 'local'; target = 'remote'; mergeBase = 'common'; merging = false; conflict = false;
    mergeFailure = undefined; controller = new AbortController();
    doubles.owned.mockImplementation(() => merging);
    doubles.suppress.mockReturnValue(environment);
    doubles.capture.mockReturnValue({ validateAndStage: doubles.validate });
    doubles.resolver.mockResolvedValue({ status: 'done' });
    doubles.start.mockReturnValue({ head: 'local', ref: 'refs/heads/feature', mergeHead: 'remote' });
    doubles.finish.mockImplementation(() => merging ? 'unpublished' : 'clean');
    doubles.finalize.mockImplementation(() => { merging = false; conflict = false; head = 'merged'; });
    doubles.git.mockImplementation(async (_cwd: string, args: string[]) => {
      if (args[0] === 'rev-parse') return { stdout: args[1] === 'HEAD' ? head : target };
      if (args[0] === 'merge-base') return { stdout: args[1] === '--is-ancestor' ? ''
        : args[1] === args[2] || head === 'merged' ? args[1] : mergeBase };
      if (args[0] === 'ls-files') return { stdout: conflict ? 'unmerged' : '' };
      if (args[0] === 'merge' && args[1] === '--abort') { merging = false; conflict = false; }
      else if (args[0] === 'merge') {
        if (mergeFailure) throw mergeFailure;
        head = args[1] === '--ff-only' ? target : 'merged';
      }
      return { stdout: '' };
    });
  });

  it('keeps an ahead clone without merging or pushing', async () => {
    mergeBase = target;
    expect(await run()).toBe('local');
    expect(doubles.git.mock.calls.some(([, args]) => args[0] === 'merge')).toBe(false);
    expect(operations.push).not.toHaveBeenCalled();
  });

  it('propagates merge-base errors without treating them as divergence', async () => {
    const normal = doubles.git.getMockImplementation()!;
    const error = new Error('object missing');
    doubles.git.mockImplementation(async (cwd, args) => {
      if (args[0] === 'merge-base') throw error;
      return normal(cwd, args);
    });
    await expect(run()).rejects.toThrow(error);
    expect(doubles.resolver).not.toHaveBeenCalled();
    expect(doubles.git.mock.calls.some(([, args]) => args[0] === 'merge')).toBe(false);
  });

  it.each([1, 128])('handles ancestor check exit status %s without starting a merge', async (status) => {
    const normal = doubles.git.getMockImplementation()!;
    const error = Object.assign(new Error('git failure'), { status });
    doubles.git.mockImplementation(async (cwd, args) => {
      if (args[1] === '--is-ancestor') throw error;
      return normal(cwd, args);
    });
    if (status === 1) await expect(run()).rejects.toThrow('history was rewritten');
    else await expect(run()).rejects.toBe(error);
    expect(doubles.git.mock.calls.some(([, args]) => args[0] === 'merge')).toBe(false);
  });

  it('does not resolve or abort a preexisting unfinished merge', async () => {
    merging = true;
    await expect(run()).rejects.toThrow();
    expect(operations.fetch).not.toHaveBeenCalled();
    expect(doubles.resolver).not.toHaveBeenCalled();
    expect(doubles.git.mock.calls.some(([, args]) => args[0] === 'merge')).toBe(false);
  });

  it('propagates a merge failure without conflict state instead of invoking AI', async () => {
    mergeFailure = new Error('Git configuration failure');
    await expect(run()).rejects.toThrow(mergeFailure);
    expect(doubles.resolver).not.toHaveBeenCalled();
    expect(doubles.git.mock.calls.some(([, args]) => args[1] === '--abort')).toBe(false);
  });

  function startConflict(): void {
    mergeFailure = new Error('merge failed');
    const normal = doubles.git.getMockImplementation()!;
    doubles.git.mockImplementation(async (cwd, args, ...rest) => {
      if (args[0] === 'merge' && args[1] !== '--abort') { merging = true; conflict = true; }
      return normal(cwd, args, ...rest);
    });
  }

  it('aborts a fork conflict before invoking the resolver', async () => {
    startConflict();
    await expect(synchronizeRetryPrHead({ projectCwd: '/project', cwd: '/clone', headSha: target,
      headRef: 'refs/heads/feature', knownRemoteHeadSha: 'known', isFork: true,
      environment: {}, operations, abortSignal: controller.signal })).rejects.toThrow('fork PR');
    expect(doubles.resolver).not.toHaveBeenCalled();
    expect(doubles.git).toHaveBeenCalledWith('/clone', ['merge', '--abort'],
      undefined, environment, undefined, { confirmGroupExit: true });
  });

  it('validates AI edits, then finalizes through the merge gate with the merge start and the same safe environment', async () => {
    startConflict();
    expect(await run()).toBe('merged');
    expect(doubles.capture).toHaveBeenCalledWith('/clone', environment);
    expect(doubles.validate).toHaveBeenCalledOnce();
    expect(doubles.start).toHaveBeenCalledWith('/clone', 'remote', environment);
    expect(doubles.git).toHaveBeenCalledWith('/clone', ['merge', '--no-ff', '--no-edit', '--no-autostash', '--no-commit', 'remote'],
      controller.signal, environment, undefined, { confirmGroupExit: true });
    expect(doubles.finalize).toHaveBeenCalledWith('/clone', {
      env: environment, lease: expect.any(Object), signal: controller.signal, start: { head: 'local', ref: 'refs/heads/feature', mergeHead: 'remote' },
    });
    expect(doubles.git.mock.calls.some(([, args]) => args[0] === 'commit')).toBe(false);
    expect(doubles.validate.mock.invocationCallOrder[0]).toBeLessThan(doubles.finalize.mock.invocationCallOrder[0]!);
  });

  it.each(['committed', 'preserve'] as const)('does not abort when finalize stops with kind=%s', async (kind) => {
    startConflict();
    const failure = new MergeFinalizeError(kind, `stopped: ${kind}`);
    doubles.finalize.mockImplementation(() => { throw failure; });
    await expect(run()).rejects.toBe(failure);
    expect(doubles.git.mock.calls.some(([, args]) => args[1] === '--abort')).toBe(false);
    expect(merging).toBe(true);
  });

  it('aborts the owned merge when finalize reports an abortable failure', async () => {
    startConflict();
    doubles.finalize.mockImplementation(() => { throw new MergeFinalizeError('abortable', 'pre-commit hook failed'); });
    await expect(run()).rejects.toThrow('pre-commit hook failed');
    expect(doubles.git).toHaveBeenCalledWith('/clone', ['merge', '--abort'],
      undefined, environment, undefined, { confirmGroupExit: true });
  });

  it('finishes only the cleanup of an earlier published retry merge before checking for an unfinished merge', async () => {
    merging = true;
    doubles.finish.mockImplementation(() => { merging = false; head = 'merged'; return 'cleaned'; });
    // The published merge already contains the PR head, so every merge-base with it is the PR head.
    const normal = doubles.git.getMockImplementation()!;
    doubles.git.mockImplementation(async (cwd, args, ...rest) => {
      if (args[0] === 'merge-base' && args[1] !== '--is-ancestor') return { stdout: args.includes(target) ? target : args[1] };
      return normal(cwd, args, ...rest);
    });
    expect(await run()).toBe('merged');
    expect(doubles.finish).toHaveBeenCalledWith('/clone', environment, expect.any(Object));
    expect(doubles.git.mock.calls.some(([, args]) => args[0] === 'merge')).toBe(false);
    expect(doubles.resolver).not.toHaveBeenCalled();
  });

  it('aborts the owned merge even when the task was cancelled during AI resolution', async () => {
    startConflict();
    doubles.resolver.mockImplementation(async () => { controller.abort(new Error('cancelled')); return { status: 'done' }; });
    await expect(run()).rejects.toThrow('cancelled');
    expect(doubles.git).toHaveBeenCalledWith('/clone', ['merge', '--abort'],
      undefined, environment, undefined, { confirmGroupExit: true });
    expect(doubles.validate).not.toHaveBeenCalled();
    expect(merging).toBe(false);
  });

  it('holds the lease and leaves the merge alone when process exit is unconfirmed', async () => {
    startConflict();
    const error = new GitProcessExitUnconfirmedError(new Error('fixture timeout'));
    mergeFailure = error;

    await expect(run()).rejects.toBe(error);

    expect(doubles.retain).toHaveBeenCalledOnce();
    expect(doubles.owned).not.toHaveBeenCalled();
    expect(doubles.resolver).not.toHaveBeenCalled();
    expect(doubles.git.mock.calls.some(([, args]) => args[1] === '--abort')).toBe(false);
  });

  it('holds the lease when the abort Git process group cannot be confirmed stopped', async () => {
    startConflict();
    doubles.resolver.mockRejectedValue(new Error('resolver unavailable'));
    const normal = doubles.git.getMockImplementation()!;
    doubles.git.mockImplementation(async (cwd, args, ...rest) => {
      if (args[1] === '--abort') throw new GitProcessExitUnconfirmedError(new Error('fixture timeout'));
      return normal(cwd, args, ...rest);
    });

    await expect(run()).rejects.toThrow('resolver unavailable; merge abort failed: Could not confirm');
    expect(doubles.retain).toHaveBeenCalledOnce();
  });

  it('retains both resolution and abort failures for the caller', async () => {
    startConflict();
    doubles.resolver.mockRejectedValue(new Error('resolver unavailable'));
    const normal = doubles.git.getMockImplementation()!;
    doubles.git.mockImplementation(async (cwd, args, ...rest) => {
      if (args[1] === '--abort') throw new Error('cannot abort');
      return normal(cwd, args, ...rest);
    });
    const error = await run().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('resolver unavailable');
    expect((error as Error).message).toContain('cannot abort');
    expect(doubles.git.mock.calls.some(([, args]) => args[0] === 'commit')).toBe(false);
  });
});
