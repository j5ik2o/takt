import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ git: vi.fn(), commit: vi.fn(), resolver: vi.fn(), network: vi.fn(), environment: vi.fn(), capture: vi.fn(), validate: vi.fn(), finalize: vi.fn() }));
vi.mock('node:child_process', () => ({ execFileSync: mocks.git }));
vi.mock('../infra/task/git.js', () => ({ stageAndCommit: mocks.commit }));
vi.mock('../infra/task/git-environment.js', () => ({ buildSafeGitEnvironment: mocks.environment }));
vi.mock('../infra/task/clone-exec.js', () => ({ runGitCommandAbortable: mocks.network }));
vi.mock('../infra/service/runSyncConflictResolver.js', () => ({ runSyncConflictResolver: mocks.resolver }));
vi.mock('../infra/service/syncConflictFiles.js', () => ({ captureSyncConflictFiles: mocks.capture }));
vi.mock('../infra/task/git-merge-gate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/task/git-merge-gate.js')>()),
  finalizeMergeCommit: mocks.finalize,
}));
import { MergeFinalizeError } from '../infra/task/git-merge-gate.js';
import { commitAndPushEffect, syncPrCloneEffect } from '../infra/workflow/system/system-pr-code-effects.js';
import type { SystemStepServicesOptions } from '../core/workflow/system/system-step-services.js';
import { createPrCloneGitOperations } from '../infra/workflow/system/pr-clone-git.js';
import { createCacciaCloneGitOperations } from '../infra/workflow/system/caccia-clone-git.js';
const options: SystemStepServicesOptions = {
  cwd: '/clone', projectCwd: '/project', task: 'Review PR',
  prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main',
    headSha: 'a'.repeat(40), headRepositoryUrl: '/fork', headRepositoryPushUrls: ['/fork'] },
};
describe('PR clone code effects', () => {
  const head = 'b'.repeat(40);
  const mergeHead = 'a'.repeat(40);
  let cloneDir: string;
  let gitDir: string;
  let mergeInProgress: boolean;
  let readUnmerged: () => string;

  function setMergeInProgress(inProgress: boolean): void {
    mergeInProgress = inProgress;
    const mergeFiles = [
      ['MERGE_HEAD', mergeHead + '\n'],
      ['MERGE_MSG', 'Merge main\n'],
    ] as const;
    for (const [name, content] of mergeFiles) {
      const path = join(gitDir, name);
      if (inProgress) writeFileSync(path, content);
      else rmSync(path, { force: true });
    }
  }

  function mockMergeConflict(mergeError: string, abortError?: string): void {
    const git = mocks.git.getMockImplementation()!;
    mocks.git.mockImplementation((command, args: string[], ...rest: unknown[]) => {
      if (args[0] !== 'merge') return git(command, args, ...rest);
      if (args[1] === '--abort') {
        if (abortError) throw new Error(abortError);
        setMergeInProgress(false);
        return '';
      }
      setMergeInProgress(true);
      throw new Error(mergeError);
    });
  }

  beforeEach(() => {
    vi.resetAllMocks();
    cloneDir = mkdtempSync(join(tmpdir(), 'takt-pr-clone-effects-'));
    gitDir = join(cloneDir, '.git');
    mkdirSync(gitDir);
    writeFileSync(join(gitDir, 'index'), '');
    mergeInProgress = false;
    readUnmerged = () => 'unmerged index';
    mocks.git.mockImplementation((_command, args: string[]) => {
      const [command, option, path] = args;
      if (command === 'config') throw Object.assign(new Error('No matching config'), { status: 1 });
      if (command === 'symbolic-ref') return option === '--short' ? 'feature/pr' : 'refs/heads/feature/pr';
      if (command === 'ls-files') return mergeInProgress ? readUnmerged() : '';
      if (command !== 'rev-parse') return '';
      if (option === '--absolute-git-dir') return gitDir;
      if (option === '--git-path' && path) return join(gitDir, path);
      if (option === '--verify' && path === 'refs/takt/pr-base/main^{commit}') return mergeHead;
      if (option === '-q') {
        if (!mergeInProgress) throw Object.assign(new Error('No merge ref'), { status: 1 });
        if (args[3] === 'MERGE_HEAD') return mergeHead;
        if (args[3] === 'ORIG_HEAD') return head;
      }
      if (option === 'HEAD' || (option === '--verify' && (path === 'HEAD' || path === 'HEAD^{commit}'))) return head;
      throw new Error(`Unexpected Git command: ${args.join(' ')}`);
    });
    mocks.commit.mockResolvedValue(undefined);
    mocks.resolver.mockResolvedValue({ status: 'done' });
    mocks.environment.mockResolvedValue({ SAFE_GIT: '1' });
    mocks.network.mockResolvedValue({ stdout: '', stderr: '' });
    mocks.capture.mockReturnValue({ validateAndStage: mocks.validate });
  });

  afterEach(() => {
    rmSync(cloneDir, { recursive: true, force: true });
  });

  it('PRの取得・pushをclone内の通常Gitと設定で行う', async () => {
    const result = await createPrCloneGitOperations({ cwd: '/clone', headRepositoryUrl: '/fork',
      headRepositoryPushUrls: ['/fork', '/mirror'], baseRepositoryUrl: '/project' });
    expect(result).toMatchObject({ headRepositoryUrl: '/fork', headRepositoryPushUrls: ['/fork', '/mirror'], baseRepositoryUrl: '/project' });
    await result.operations.fetch('base', 'refs/heads/main:refs/remotes/base/main');
    await result.operations.fetch('origin', 'refs/heads/feature/pr');
    await result.operations.push('HEAD:refs/heads/feature/pr');
    expect(mocks.network.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ['/clone', ['fetch', '--force', '/project', 'refs/heads/main:refs/remotes/base/main']],
      ['/clone', ['fetch', '--force', '/fork', 'refs/heads/feature/pr']],
      ['/clone', ['push', '/fork', 'HEAD:refs/heads/feature/pr']],
      ['/clone', ['push', '/mirror', 'HEAD:refs/heads/feature/pr']],
    ]);
    expect(mocks.network.mock.calls.every((call) => call[3].SAFE_GIT === '1')).toBe(true);
  });

  it('PRのpush失敗を伝播し後続送信先へ進まない', async () => {
    const result = await createPrCloneGitOperations({ cwd: '/clone', headRepositoryUrl: '/fork',
      headRepositoryPushUrls: ['/fork', '/mirror'], baseRepositoryUrl: '/project' });
    mocks.network.mockRejectedValueOnce(new Error('push denied'));
    await expect(result.operations.push('HEAD:refs/heads/feature/pr')).rejects.toThrow('push denied');
    expect(mocks.network).toHaveBeenCalledOnce();
  });

  it('Cacciaは通常のpush拒否後も残りを試行し最初のエラーを伝播する', async () => {
    const result = await createCacciaCloneGitOperations({ cwd: '/clone', headRepositoryUrl: '/fork',
      headRepositoryPushUrls: ['/fork', '/mirror', '/third'] });
    await result.operations.fetch('refs/heads/feature/pr');
    expect(mocks.network).toHaveBeenCalledWith('/clone', ['fetch', '--no-tags', 'origin', 'refs/heads/feature/pr'], undefined, { SAFE_GIT: '1' });
    mocks.network.mockClear();
    const first = new Error('first denied');
    mocks.network.mockRejectedValueOnce(first).mockRejectedValueOnce(new Error('second denied')).mockResolvedValueOnce({ stdout: '' });
    await expect(result.operations.push('HEAD:refs/heads/feature/pr')).rejects.toBe(first);
    expect(mocks.network.mock.calls.map((call) => call[1][1])).toEqual(['/fork', '/mirror', '/third']);
  });

  it('Cacciaのabort時は後続pushを試行しない', async () => {
    const controller = new AbortController();
    const result = await createCacciaCloneGitOperations({ cwd: '/clone', headRepositoryUrl: '/fork',
      headRepositoryPushUrls: ['/fork', '/mirror'], abortSignal: controller.signal });
    mocks.network.mockImplementationOnce(() => { controller.abort(); throw new Error('aborted'); });
    await expect(result.operations.push('HEAD:refs/heads/feature/pr')).rejects.toThrow('aborted');
    expect(mocks.network).toHaveBeenCalledOnce();
  });

  it.each([[true, false], [false, true], [true, true], [false, false]])(
    'Cacciaは個別送信の成功だけを通知しpush全体の失敗を保持する: %j', async (firstSucceeds, secondSucceeds) => {
      const result = await createCacciaCloneGitOperations({ cwd: '/clone', headRepositoryUrl: '/fork',
        headRepositoryPushUrls: ['/fork', '/mirror'] });
      const events: string[] = [];
      const failures = [new Error('first denied'), new Error('second denied')];
      mocks.network.mockImplementation(async (_cwd, args) => {
        const index = args[1] === '/fork' ? 0 : 1;
        events.push(args[1]);
        if (![firstSucceeds, secondSucceeds][index]) throw failures[index];
      });
      const notified = vi.fn(() => { events.push('notified'); });
      const push = result.operations.push('HEAD:refs/heads/feature/pr', notified);
      if (firstSucceeds && secondSucceeds) await expect(push).resolves.toBeUndefined();
      else await expect(push).rejects.toBe(failures[firstSucceeds ? 1 : 0]);
      expect(events).toEqual(['/fork', ...(firstSucceeds ? ['notified'] : []),
        '/mirror', ...(secondSucceeds ? ['notified'] : [])]);
      expect(notified).toHaveBeenCalledTimes(Number(firstSucceeds) + Number(secondSucceeds));
    },
  );

  it.each([false, true])('Cacciaの通知例外は先行push失敗=%sでも即座に伝播する', async (firstFails) => {
    const result = await createCacciaCloneGitOperations({ cwd: '/clone', headRepositoryUrl: '/fork',
      headRepositoryPushUrls: ['/fork', '/mirror', '/third'] });
    if (firstFails) mocks.network.mockRejectedValueOnce(new Error('push denied'));
    const failure = new Error('storage failed');
    const notified = vi.fn(() => { throw failure; });
    await expect(result.operations.push('HEAD:refs/heads/feature/pr', notified)).rejects.toBe(failure);
    expect(mocks.network).toHaveBeenCalledTimes(firstFails ? 2 : 1);
    expect(notified).toHaveBeenCalledOnce();
  });

  it('Cacciaは成功を記録してからabortし後続送信を止める', async () => {
    const controller = new AbortController();
    const result = await createCacciaCloneGitOperations({ cwd: '/clone', headRepositoryUrl: '/fork',
      headRepositoryPushUrls: ['/fork', '/mirror'], abortSignal: controller.signal });
    const aborted = new Error('aborted after push');
    const notified = vi.fn(() => { controller.abort(aborted); });
    await expect(result.operations.push('HEAD:refs/heads/feature/pr', notified)).rejects.toBe(aborted);
    expect(notified).toHaveBeenCalledOnce();
    expect(mocks.network).toHaveBeenCalledOnce();
  });
  it('異なるPRやrootでの修正を拒否しcommitとpushを行わない', async () => {
    expect(await commitAndPushEffect(options, { pr: 999 })).toMatchObject({ success: false });
    expect(await commitAndPushEffect({ ...options, cwd: '/project' }, { pr: 123 })).toMatchObject({ success: false });
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.git).not.toHaveBeenCalled();
  });
  it('別branchへのpushを拒否する', async () => {
    mocks.git.mockReturnValue('other');
    expect(await commitAndPushEffect(options, { pr: 123 })).toMatchObject({ failed: true });
    expect(mocks.commit).not.toHaveBeenCalled();
  });
  it('別ブランチでは公開済みmergeの後処理やfetchの前に停止する', async () => {
    const git = mocks.git.getMockImplementation()!;
    mocks.git.mockImplementation((command, args: string[], ...rest: unknown[]) => {
      if (args[0] === 'symbolic-ref' && args[1] === '--short') return 'other';
      return git(command, args, ...rest);
    });

    expect(await syncPrCloneEffect(options, { pr: 123 }, false)).toMatchObject({
      success: false, failed: true, error: expect.stringContaining('different head branch'),
    });
    expect(mocks.git.mock.calls.some(([, args]) => args[0] === 'ls-files')).toBe(false);
    expect(mocks.network).not.toHaveBeenCalled();
  });
  it('同期はbaseを同じcloneに取り込みpushを後続effectへ委ねる', async () => {
    expect(await syncPrCloneEffect(options, { pr: 123 }, false)).toMatchObject({ success: true });
    expect(mocks.network).toHaveBeenCalledWith('/clone', ['fetch', '--force', 'base', 'refs/heads/main:refs/takt/pr-base/main'], undefined,
      expect.objectContaining({ SAFE_GIT: '1' }), undefined, { waitForCloseOnAbort: true });
    expect(mocks.git.mock.calls.some(([, args]) => args[0] === 'push')).toBe(false);
    expect(mocks.resolver).not.toHaveBeenCalled();
  });
  it('競合時はmergeをabortし未解決として後続判断へ返す', async () => {
    mockMergeConflict('CONFLICT: Automatic merge failed');
    expect(await syncPrCloneEffect(options, { pr: 123 }, false)).toMatchObject({
      conflicted: true, success: false, failed: false, error: expect.stringContaining('CONFLICT: Automatic merge failed'),
    });
    expect(mocks.git).toHaveBeenCalledWith('git', ['merge', '--abort'], expect.objectContaining({ cwd: '/clone' }));
    expect(mocks.resolver).not.toHaveBeenCalled();
  });
  it('AI解決後も競合indexが残ればcommitせず失敗する', async () => {
    mockMergeConflict('CONFLICT');
    mocks.validate.mockImplementation(() => { throw new Error('Unmerged files remain after runtime staging'); });
    expect(await syncPrCloneEffect(options, { pr: 123 }, true)).toMatchObject({ success: false, conflicted: true });
    expect(mocks.resolver).toHaveBeenCalledWith({ projectCwd: '/project', cwd: '/clone', originalInstruction: 'Review PR' });
    expect(mocks.commit).not.toHaveBeenCalled();
  });
  it('PR clone の競合解決へストリーム生成を渡す', async () => {
    const onStream = vi.fn();
    const createProviderStream = vi.fn(() => onStream);
    mockMergeConflict('CONFLICT');
    mocks.resolver.mockImplementation(async ({ createProviderStream: createStream }) => {
      createStream('codex', 'gpt-5.4')?.({ type: 'text', data: { text: 'Resolving conflict' } });
      return { status: 'error', error: 'resolution failed' };
    });

    const result = await syncPrCloneEffect({ ...options, createProviderStream }, { pr: 123 }, true);

    expect(result).toMatchObject({ success: false, conflicted: true });
    expect(createProviderStream).toHaveBeenCalledWith('codex', 'gpt-5.4');
    expect(onStream).toHaveBeenCalledWith({ type: 'text', data: { text: 'Resolving conflict' } });
  });
  it('AI解決した同じcloneの変更を安全設定でcommitする', async () => {
    mockMergeConflict('CONFLICT');
    mocks.finalize.mockImplementation(() => { setMergeInProgress(false); });
    const allowed = { ...options, allowGitFilters: true };
    expect(await syncPrCloneEffect(allowed, { pr: 123 }, true)).toMatchObject({ success: true });
    expect(mocks.environment).toHaveBeenCalledWith('/clone', { ...allowed, allowGitFilters: false });
    expect(mocks.capture).toHaveBeenCalledWith('/clone', expect.objectContaining({ SAFE_GIT: '1' }));
    expect(mocks.validate).toHaveBeenCalledOnce();
    expect(mocks.finalize).toHaveBeenCalledOnce();
    expect(mocks.validate.mock.invocationCallOrder[0]).toBeLessThan(mocks.finalize.mock.invocationCallOrder[0]!);
    expect(mocks.finalize).toHaveBeenCalledWith('/clone', {
      env: expect.objectContaining({ SAFE_GIT: '1' }),
      lease: expect.objectContaining({ release: expect.any(Function) }),
      signal: undefined,
      start: { head, ref: 'refs/heads/feature/pr', mergeHead },
    });
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it.each([
    ['committed', false, false],
    ['preserve', true, false],
    ['abortable', true, true],
  ] as const)('finalizeの停止kind=%sでは競合表示=%s・abort=%sにする', async (kind, conflicted, aborted) => {
    mockMergeConflict('CONFLICT');
    mocks.finalize.mockImplementation(() => { throw new MergeFinalizeError(kind, `stopped: ${kind}`); });

    expect(await syncPrCloneEffect(options, { pr: 123 }, true)).toMatchObject({
      success: false, failed: true, conflicted, error: expect.stringContaining(`stopped: ${kind}`),
    });
    expect(mocks.git.mock.calls.some(([, args]) => args[0] === 'merge' && args[1] === '--abort')).toBe(aborted);
    expect(mocks.network.mock.calls.some(([, args]) => args[0] === 'push')).toBe(false);
  });

  it('進行中のmergeがあればstage・commit・pushの前に止め競合解消stepへ案内する', async () => {
    setMergeInProgress(true);

    const result = await commitAndPushEffect(options, { pr: 123 });

    expect(result).toMatchObject({
      success: false, failed: true, error: expect.stringContaining('resolve_conflicts_with_ai'),
      commitOutcome: { status: 'pending' }, pushOutcomes: [],
    });
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.network).not.toHaveBeenCalled();
  });

  it.each([false, true])('commit_and_pushはfilter許可=%sをcommit用設定へ保持する', async (allowGitFilters) => {
    const configured = { ...options, allowGitFilters };
    expect(await commitAndPushEffect(configured, { pr: 123 })).toMatchObject({ success: true });
    expect(mocks.commit).toHaveBeenCalledWith('/clone', 'fix: apply TAKT PR review changes', configured);
    expect(mocks.environment).toHaveBeenCalledWith('/clone', configured);
  });

  it.each([false, true])('同期用環境生成の失敗時は競合解決=%sでもmergeしない', async (resolveConflicts) => {
    mocks.environment.mockRejectedValue(new Error('filter configuration read failed'));
    expect(await syncPrCloneEffect({ ...options, allowGitFilters: true }, { pr: 123 }, resolveConflicts))
      .toMatchObject({ success: false, failed: true, conflicted: false });
    expect(mocks.git.mock.calls.some(([, args]) => args[0] === 'merge')).toBe(false);
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.resolver).not.toHaveBeenCalled();
  });

  it('driver抑止をhook/filter抑止へ追加し利用者の設定を書き換えない', async () => {
    const safe = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
      GIT_CONFIG_KEY_1: 'filter.test.required', GIT_CONFIG_VALUE_1: 'false' };
    mocks.environment.mockResolvedValue(safe);
    const git = mocks.git.getMockImplementation()!;
    mocks.git.mockImplementation((command, args: string[], ...rest: unknown[]) => {
      if (args[0] === 'config') return 'merge.audit.driver\0merge.nested.driver\0';
      return git(command, args, ...rest);
    });
    expect(await syncPrCloneEffect(options, { pr: 123 }, false)).toMatchObject({ success: true });
    expect(mocks.git).toHaveBeenCalledWith('git', ['merge', '--ff', '--no-edit', '--no-autostash', '--no-commit', 'refs/takt/pr-base/main'], expect.objectContaining({
      env: { ...safe, GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_2: 'merge.audit.driver', GIT_CONFIG_VALUE_2: 'false',
        GIT_CONFIG_KEY_3: 'merge.nested.driver', GIT_CONFIG_VALUE_3: 'false' },
    }));
    expect(safe.GIT_CONFIG_COUNT).toBe('2');
  });

  it.each([1, 128])('設定列挙のstatus=%sを該当なしと実エラーに分ける', async (status) => {
    const git = mocks.git.getMockImplementation()!;
    mocks.git.mockImplementation((command, args: string[], ...rest: unknown[]) => {
      if (args[0] === 'config') throw Object.assign(new Error('config read failed'), { status });
      return git(command, args, ...rest);
    });
    const result = await syncPrCloneEffect(options, { pr: 123 }, false);
    expect(result).toMatchObject({ success: status === 1, failed: status !== 1, conflicted: false });
    expect(mocks.git.mock.calls.some(([, args]) => args[0] === 'merge')).toBe(status === 1);
  });

  it('未解決indexの読取失敗を競合なしへ変換しない', async () => {
    mockMergeConflict('merge failed');
    readUnmerged = () => { throw new Error('index read failed'); };
    expect(await syncPrCloneEffect(options, { pr: 123 }, true))
      .toMatchObject({ success: false, failed: true, error: expect.stringContaining('index read failed') });
    expect(mocks.resolver).not.toHaveBeenCalled();
    expect(mocks.git).toHaveBeenCalledWith('git', ['merge', '--abort'], expect.anything());
  });

  it('resolver例外とabort失敗の両方を保存する', async () => {
    mockMergeConflict('merge failed', 'abort failed');
    mocks.resolver.mockRejectedValue(new Error('resolver failed'));
    const result = await syncPrCloneEffect(options, { pr: 123 }, true);
    expect(result).toMatchObject({ failed: true, conflicted: true, error: expect.stringContaining('resolver failed') });
    expect(result.error).toContain('abort failed');
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('AI解決しない競合でもabort失敗が元のmerge理由を失わせない', async () => {
    const mergeError = 'custom driver merge failed';
    const abortError = 'abort cleanup rejected';
    mockMergeConflict(mergeError, abortError);

    const result = await syncPrCloneEffect(options, { pr: 123 }, false);

    expect(result).toMatchObject({ success: false, failed: true, conflicted: true });
    expect(result.error).toContain(mergeError);
    expect(result.error).toContain(abortError);
    expect(mocks.git.mock.calls.filter(([, args]) => args[0] === 'merge' && args[1] === '--abort')).toHaveLength(1);
    expect(mocks.resolver).not.toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it.each(['blocked', 'done'])('AIのstatus=%sで未解決の場合もabort失敗がresolver理由を失わせない', async (status) => {
    const resolverError = 'resolver left conflicts unresolved';
    const abortError = 'abort cleanup rejected';
    mockMergeConflict('custom driver merge failed', abortError);
    mocks.resolver.mockResolvedValue({ status, error: resolverError });
    if (status === 'done') mocks.validate.mockImplementation(() => { throw new Error(resolverError); });

    const result = await syncPrCloneEffect(options, { pr: 123 }, true);

    expect(result).toMatchObject({ success: false, failed: true, conflicted: true });
    expect(result.error).toContain(resolverError);
    expect(result.error).toContain(abortError);
    expect(mocks.git.mock.calls.filter(([, args]) => args[0] === 'merge' && args[1] === '--abort')).toHaveLength(1);
    expect(mocks.resolver).toHaveBeenCalledTimes(1);
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('注入したGit操作でbaseを取得し修正をpushする', async () => {
    const prGitOperations = { fetch: vi.fn().mockResolvedValue(undefined), push: vi.fn().mockResolvedValue(undefined) };
    const configured = { ...options, prGitOperations };
    expect(await syncPrCloneEffect(configured, { pr: 123 }, false)).toMatchObject({ success: true });
    expect(prGitOperations.fetch).toHaveBeenCalledWith('base', 'refs/heads/main:refs/takt/pr-base/main');
    expect(await commitAndPushEffect(configured, { pr: 123 })).toMatchObject({ success: true, headSha: 'b'.repeat(40) });
    expect(prGitOperations.push).toHaveBeenCalledWith('HEAD:refs/heads/feature/pr');
    expect(mocks.git.mock.calls.some(([, args]) => ['fetch', 'push'].includes(args[0]))).toBe(false);
  });

  it.each([false, true])('注入済みoperationsは送信先配列が空でも従来の成功・拒否=%sを返す', async (rejected) => {
    const push = rejected ? vi.fn().mockRejectedValue(new Error('push rejected')) : vi.fn().mockResolvedValue(undefined);
    const configured = { ...options, prExecutionContext: { ...options.prExecutionContext!, headRepositoryPushUrls: [] },
      prGitOperations: { fetch: vi.fn(), push } };
    expect(await commitAndPushEffect(configured, { pr: 123 })).toMatchObject({ success: !rejected, failed: rejected });
    expect(push).toHaveBeenCalledExactlyOnceWith('HEAD:refs/heads/feature/pr');
    expect(mocks.network).not.toHaveBeenCalled();
  });

  it.each([false, true])('base認証失敗を競合解決=%sでも成功や競合に変換しない', async (resolveConflicts) => {
    const prGitOperations = { fetch: vi.fn().mockRejectedValue(new Error('Authentication rejected')), push: vi.fn() };
    expect(await syncPrCloneEffect({ ...options, prGitOperations }, { pr: 123 }, resolveConflicts))
      .toMatchObject({ success: false, failed: true, conflicted: false });
    expect(mocks.resolver).not.toHaveBeenCalled();
    expect(mocks.git.mock.calls.some(([, args]) => args[0] === 'merge')).toBe(false);
  });

});
