import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowExecutionRequest } from '../features/tasks/execute/workflowExecutionApi.js';
import type { WorkflowExecutionEvent } from '../features/tasks/execute/types.js';
import type { WorkflowResumePoint } from '../core/models/workflow-types.js';
import type { runSyncConflictResolver } from '../infra/service/runSyncConflictResolver.js';
import { cloneSwapSibling } from '../features/merge/pr-merge-clone-swap.js';
import type { runCaccia } from '../features/caccia/index.js';

const mocks = vi.hoisted(() => ({ details: vi.fn(), status: vi.fn(), workflow: vi.fn(), logError: vi.fn(), agent: vi.fn(), comment: vi.fn(), merge: vi.fn(), resolver: vi.fn(),
  reviewThreads: vi.fn(), caccia: vi.fn() }));
vi.mock('../infra/service/runSyncConflictResolver.js', () => ({ runSyncConflictResolver: mocks.resolver }));
vi.mock('../infra/git/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getGitProvider: () => ({ checkCliStatus: () => ({ available: true }),
    fetchPrDetails: mocks.details, fetchPrStatus: mocks.status, commentOnPr: mocks.comment, mergePr: mocks.merge }),
}));
vi.mock('../infra/github/pr.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), fetchPrDetails: mocks.details, fetchPrStatus: mocks.status,
  hasCodeRabbitReviewThreads: mocks.reviewThreads,
}));
vi.mock('../infra/github/issue.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/github/issue.js')>()),
  checkGhCli: () => ({ available: true }),
}));
vi.mock('../features/caccia/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../features/caccia/index.js')>()), runCaccia: mocks.caccia,
}));
vi.mock('../agents/agent-usecases.js', () => ({ executeAgent: mocks.agent }));
vi.mock('../agents/runner.js', () => ({ runAgent: vi.fn() }));
vi.mock('../features/tasks/execute/workflowExecutionApi.js', () => ({ runWorkflowExecution: mocks.workflow }));
vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: mocks.logError }),
}));

import { runMerge, resolveMergeSettings, runLinkedMergeSafely, executePrWorkflow,
  executePersistedPrMergeTask } from '../features/merge/index.js';
import { TaskRunner } from '../infra/task/index.js';
import { TaskStore } from '../infra/task/store.js';
import { prepareFailedTaskRetry } from '../features/tasks/taskRetryPreparation.js';
import { persistFailedTaskRetry } from '../features/tasks/taskRetryPersistence.js';
import { PrStatusTimeoutError } from '../core/workflow/system/pr-execution-context.js';
import * as cloneExec from '../infra/task/clone-exec.js';
import * as threatCheck from '../features/merge/threat-check.js';
import { createCheckoutFilter } from './helpers/checkout-filter.js';
import { runAgent } from '../agents/runner.js';
import { issueTellableRunningTask } from '../features/tasks/liveIntervention.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { LiveInterventionFileStore } from '../infra/workflow/live-intervention-store.js';
import { stageTaskSpecForExecution } from '../features/tasks/execute/taskSpecContext.js';
import { executeRunTaskAndCompleteWithDetails } from '../features/tasks/execute/runTaskExecution.js';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { mergeGoalPr } from '../features/manager/mergeGoalPr.js';
import { GoalStore } from '../infra/goals/store.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { readManagerEvents } from '../infra/goals/events.js';
import { managerInboxTurnEvent } from '../features/daemon/inboxEvent.js';
import { runWithWorkerPool } from '../features/tasks/execute/parallelExecution.js';
import { completeGoal, getGoalTaskSource, integrateGoalTask as integrateReviewedTask } from '../infra/goals/integration.js';
import type { GoalIntegrationWithLegacyFlag } from './helpers/goal-fixtures.js';
const integrateGoalTask: GoalIntegrationWithLegacyFlag = integrateReviewedTask;
import { synchronizeGoalBranch } from '../infra/goals/branch-sync.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { removeTaktGoalTask } from '../features/mcp/goalTaskRemovalOperations.js';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';
import { invalidateAllResolvedConfigCache } from '../infra/config/index.js';
import { deferred } from './helpers/controlledDaemon.js';

describe('Merge PR persistent clone ownership', () => {
  let root: string;
  let project: string;
  let fork: string;
  let prHead: string;
  let baseHead: string;
  let executedCwd: string | undefined;
  let reportPath: string;
  // RED until the approved swap lands: all fetched non-ancestor tags match by full OID.
  it('未完成cloneの取得済み非祖先タグが同名完全OIDなら再準備して続行する', async () => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    const light = createFetchedTag('v-fetched-light-294');
    const annotated = createFetchedTag('v-fetched-annotated-294', true);
    const interrupted = interruptClonePreparation();
    expect(await run()).toMatchObject({ exitCode: 1 });
    interrupted.mockRestore();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const localClone = failed.worktreePath!;
    expect(git(localClone, 'rev-parse', 'refs/tags/v-fetched-light-294')).toBe(light.tagOid);
    expect(git(localClone, 'rev-parse', 'refs/tags/v-fetched-annotated-294')).toBe(annotated.tagOid);
    expect(git(localClone, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    mocks.status.mockResolvedValue({ number: 123, headSha: prHead, ci: { finished: true, passed: true },
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: true });
    const execute = mocks.workflow.getMockImplementation()!;
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => ({ ...await execute(request), success: true }));
    expect(await executePersistedPrMergeTask(claimed, runner, project)).toMatchObject({ success: true, merged: true, outcome: 'merged' });
    expect(git(localClone, 'rev-parse', 'refs/tags/v-fetched-light-294')).toBe(light.tagOid);
    expect(git(localClone, 'rev-parse', 'refs/tags/v-fetched-annotated-294')).toBe(annotated.tagOid);
  });

  it('未完成cloneの固有タグは保持して再作成しない', async () => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    const interrupted = interruptClonePreparation();
    expect(await run()).toMatchObject({ exitCode: 1 });
    interrupted.mockRestore();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const localClone = failed.worktreePath!;
    const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];
    git(localClone, ...identity, 'checkout', '-b', 'tag-local-294');
    writeFileSync(join(localClone, 'tag-local.txt'), 'unique tag\n');
    git(localClone, ...identity, 'add', '--', 'tag-local.txt');
    git(localClone, ...identity, 'commit', '-m', 'unique tag');
    const tagOid = git(localClone, 'rev-parse', 'HEAD');
    git(localClone, 'tag', 'v-unique-294', tagOid);
    git(localClone, 'checkout', 'main');
    git(localClone, 'branch', '-D', 'tag-local-294');
    expect(git(localClone, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    await expect(executePersistedPrMergeTask(claimed, runner, project)).rejects.toThrow();
    expect(existsSync(localClone)).toBe(true);
    expect(git(localClone, 'rev-parse', 'refs/tags/v-unique-294')).toBe(tagOid);
    expect(git(localClone, 'show', 'refs/tags/v-unique-294:tag-local.txt').trim()).toBe('unique tag');
  });

  it('未完成cloneの同名タグが同じcommitでもタグOIDが変われば保持する', async () => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    const tag = 'v-recreated-294';
    const source = createFetchedTag(tag, true);
    const interrupted = interruptClonePreparation();
    expect(await run()).toMatchObject({ exitCode: 1 });
    interrupted.mockRestore();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const localClone = failed.worktreePath!;
    expect(git(localClone, 'rev-parse', `refs/tags/${tag}`)).toBe(source.tagOid);
    git(project, 'tag', '-f', '-a', '-m', 'recreated annotation', tag, source.target);
    expect(git(project, 'rev-parse', `refs/tags/${tag}`)).not.toBe(source.tagOid);
    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    await expect(executePersistedPrMergeTask(claimed, runner, project)).rejects.toThrow();
    expect(existsSync(localClone)).toBe(true);
    expect(git(localClone, 'rev-parse', `refs/tags/${tag}`)).toBe(source.tagOid);
  });

  it('未完成cloneのタグが一部だけ取得元と一致する場合は保持する', async () => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    const keep = createFetchedTag('v-keep-294');
    const drop = createFetchedTag('v-drop-294');
    const interrupted = interruptClonePreparation();
    expect(await run()).toMatchObject({ exitCode: 1 });
    interrupted.mockRestore();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const localClone = failed.worktreePath!;
    expect(git(localClone, 'rev-parse', 'refs/tags/v-keep-294')).toBe(keep.tagOid);
    expect(git(localClone, 'rev-parse', 'refs/tags/v-drop-294')).toBe(drop.tagOid);
    git(project, 'tag', '-d', 'v-drop-294');
    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    await expect(executePersistedPrMergeTask(claimed, runner, project)).rejects.toThrow();
    expect(existsSync(localClone)).toBe(true);
    expect(git(localClone, 'rev-parse', 'refs/tags/v-keep-294')).toBe(keep.tagOid);
    expect(git(localClone, 'rev-parse', 'refs/tags/v-drop-294')).toBe(drop.tagOid);
  });

  it('取得済みタグが一致してもstashがあれば旧クローンを保持する', async () => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    const fetched = createFetchedTag('v-with-stash-294');
    const interrupted = interruptClonePreparation();
    expect(await run()).toMatchObject({ exitCode: 1 });
    interrupted.mockRestore();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const localClone = failed.worktreePath!;
    writeFileSync(join(localClone, 'stash-note.txt'), 'stash with tag\n');
    git(localClone, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'add', '--', 'stash-note.txt');
    git(localClone, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'stash', 'push', '-m', 'stash with tag');
    const stashOid = git(localClone, 'rev-parse', 'refs/stash');
    expect(git(localClone, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    await expect(executePersistedPrMergeTask(claimed, runner, project)).rejects.toThrow();
    expect(existsSync(localClone)).toBe(true);
    expect(git(localClone, 'rev-parse', 'refs/stash')).toBe(stashOid);
    expect(git(localClone, 'rev-parse', 'refs/tags/v-with-stash-294')).toBe(fetched.tagOid);
  });

  it('準備済みの再試行はクローンを作り直さない', async () => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    expect(await run()).toMatchObject({ exitCode: 1 });
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    expect(failed.data?.merge_clone_prepared).toBe(true);
    const localClone = failed.worktreePath!;
    const cloneSpy = vi.spyOn(cloneExec, 'cloneAndIsolateAbortable');
    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    mocks.status.mockResolvedValue({ number: 123, headSha: prHead, ci: { finished: true, passed: true },
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: true });
    const execute = mocks.workflow.getMockImplementation()!;
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => ({ ...await execute(request), success: true }));
    expect(await executePersistedPrMergeTask(claimed, runner, project)).toMatchObject({ success: true, merged: true, outcome: 'merged' });
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(existsSync(localClone)).toBe(true);
  });

  // RED until the approved swap lands: today the old clone is removed before the replacement.
  it('再作成に失敗したときは未準備の旧クローンを保持する', async () => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    const interrupted = interruptClonePreparation();
    expect(await run()).toMatchObject({ exitCode: 1 });
    interrupted.mockRestore();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const localClone = failed.worktreePath!;
    const marker = join(localClone, '.git', 'zz-294-marker');
    writeFileSync(marker, 'marker\n');
    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    const failedClone = vi.spyOn(cloneExec, 'cloneAndIsolateAbortable')
      .mockRejectedValueOnce(new Error('clone unavailable'));
    const outcome = await executePersistedPrMergeTask(claimed, runner, project).then(() => 'resolved', () => 'rejected');
    failedClone.mockRestore();
    expect(outcome).toBe('rejected');
    expect(existsSync(localClone)).toBe(true);
    expect(existsSync(marker)).toBe(true);
    expect(git(localClone, 'rev-parse', 'HEAD')).toBe(baseHead);
  });

  it('同じbranchの実行中タスクからの自動起動だけを許可する', async () => {
    const runner = new TaskRunner(project);
    const parent = runner.addTask('Build feature', { branch: 'feature/pr', worktree: true });
    runner.claimNextTasks(1);
    await expect(executePrWorkflow({ projectCwd: project, prNumber: 123,
      workflow: 'merge-review-fix-simple', settings: resolveMergeSettings(undefined) }))
      .rejects.toThrow('Active task target already exists');
    expect(await executePrWorkflow({ projectCwd: project, prNumber: 123,
      workflow: 'merge-review-fix-simple', settings: resolveMergeSettings(undefined), parentTaskName: parent.name }))
      .toMatchObject({ success: false, merged: false, outcome: 'unresolved' });
    expect(mocks.workflow).toHaveBeenCalledOnce();
    expect(runner.listFailedTasks().some((task) => task.data?.merge_task === true)).toBe(true);
  });

  it('相対workflow pathを元リポジトリから解決してclone実行へ渡す', async () => {
    mocks.workflow.mockResolvedValue({ success: true });
    mocks.status.mockResolvedValue({ merged: true });
    expect(await runMerge({ projectCwd: project, prNumber: 123, concurrency: 1,
      settings: resolveMergeSettings({ workflow: './custom-merge.yaml' }) }))
      .toMatchObject({ processedCount: 1, preparedCount: 0, mergedCount: 1, exitCode: 0 });
    expect(mocks.workflow).toHaveBeenCalledWith(expect.objectContaining({
      workflowIdentifier: join(project, 'custom-merge.yaml'), projectCwd: project,
    }));
    const request = mocks.workflow.mock.calls[0]?.[0] as WorkflowExecutionRequest;
    expectPrFileRetained(request.cwd);
  });

  it('最終状態取得の期限切れでは失敗を集計してcloneとreportを保持する', async () => {
    mocks.status.mockRejectedValue(new PrStatusTimeoutError());
    expect(await run()).toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    expect(mocks.status).toHaveBeenCalledWith(123, project, { signal: undefined });
    expect(existsSync(executedCwd!)).toBe(true);
    expect(existsSync(reportPath)).toBe(true);
    expect(git(project, 'rev-parse', 'HEAD')).toBe(baseHead);
  });

  it('最終状態取得中の外部abortを伝播してcloneを保持する', async () => {
    const controller = new AbortController();
    mocks.status.mockImplementation((_number, _cwd, options: { signal: AbortSignal }) => {
      expect(options.signal).toBe(controller.signal);
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        controller.abort();
      });
    });
    expect(await runMerge({ projectCwd: project, prNumber: 123, concurrency: 1,
      settings: resolveMergeSettings({ workflow: 'merge-review-fix-simple' }), abortSignal: controller.signal }))
      .toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    expect(existsSync(executedCwd!)).toBe(true);
    expect(existsSync(reportPath)).toBe(true);
  });

  it.each([
    ['smudge', false], ['smudge', true], ['process', false], ['process', true],
  ] as const)('PR checkoutは%s filterを許可設定%sでも実行しない', async (kind, allowGitFilters) => {
    const author = join(root, 'author');
    writeFileSync(join(author, '.gitattributes'), 'code.txt filter=probe\n');
    git(author, 'add', '.gitattributes');
    git(author, 'commit', '-m', 'PR filter attribute');
    git(author, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
    prHead = git(author, 'rev-parse', 'HEAD');
    const probe = createCheckoutFilter(root, kind);
    vi.stubEnv('GIT_CONFIG_GLOBAL', probe.configPath);
    const control = join(root, 'control');
    git(root, 'clone', '--no-checkout', fork, control);
    git(control, 'checkout', 'feature/pr');
    expect(existsSync(probe.markerPath)).toBe(true);
    rmSync(probe.markerPath);
    mkdirSync(join(project, '.takt'), { recursive: true });
    writeFileSync(join(project, '.takt/config.yaml'), `allow_git_filters: ${allowGitFilters}\n`);
    mocks.details.mockResolvedValue({ number: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: prHead,
      headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: false });
    mocks.status.mockResolvedValue({ number: 123, headSha: prHead, merged: false,
      ci: { finished: true, passed: true }, mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED' });
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
      executedCwd = request.cwd;
      expect(git(request.cwd, 'rev-parse', 'HEAD')).toBe(prHead);
      expect(readFileSync(join(request.cwd, 'code.txt'), 'utf8')).toBe('PR head\n');
      expect(existsSync(probe.markerPath)).toBe(false);
      return { success: true };
    });
    await run();
    expect(mocks.workflow).toHaveBeenCalledOnce();
    expect(existsSync(probe.markerPath)).toBe(false);
    expectPrFileRetained(executedCwd!);
  });

  it('自動起動設定を省略した場合はPRがあってもworkflowを起動しない', async () => {
    await runLinkedMergeSafely(project, 'https://github.com/org/repo/pull/123');
    expect(mocks.workflow).not.toHaveBeenCalled();
    expect(mocks.details).not.toHaveBeenCalled();
  });

  it('caccia無効でもmerge自動起動設定が有効なら同じPRのworkflowを起動する', async () => {
    mkdirSync(join(project, '.takt'), { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'), 'merge:\n  auto_start: true\n  workflow: merge-review-fix-simple\ncaccia:\n  enabled: false\n');
    await runLinkedMergeSafely(project, 'https://github.com/org/repo/pull/123');
    expect(mocks.workflow).toHaveBeenCalledOnce();
    expect(mocks.details.mock.calls[0]?.[0]).toBe(123);
    expect(mocks.agent).toHaveBeenCalledOnce();
    expect(existsSync(executedCwd!)).toBe(true);
  });

  it.each(['terminal', 'silent'] as const)('自動mergeの子workflowへ親の%s表示設定を引き継ぐ', async (outputMode) => {
    mkdirSync(join(project, '.takt'), { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'), 'merge:\n  auto_start: true\n  workflow: merge-review-fix-simple\n');
    const display = { outputMode, taskPrefix: 'parent-task', taskColorIndex: 2, taskDisplayLabel: 'parent-label' };

    await runLinkedMergeSafely(project, 'https://github.com/org/repo/pull/123', undefined, display);

    expect(mocks.workflow).toHaveBeenCalledOnce();
    expect(mocks.workflow.mock.calls[0]?.[0]).toMatchObject(display);
    expect(existsSync(executedCwd!)).toBe(true);
  });

  function observeClone(configure?: (cwd: string) => void) {
    const paths: string[] = [];
    const clone = cloneExec.cloneAndIsolateAbortable;
    vi.spyOn(cloneExec, 'cloneAndIsolateAbortable').mockImplementation(async (...args) => {
      paths.push(args[1]);
      await clone(...args);
      configure?.(args[1]);
    });
    return paths;
  }

  it.each(['reject', 'error', 'safe'] as const)('脅威判定の%s時に中断したらコメント・本体・状態取得を開始せずcloneを保持する', async (outcome) => {
    const paths = observeClone();
    const controller = new AbortController();
    const reason = new Error('cancelled during threat check');
    mocks.agent.mockImplementation(async (_persona, _instruction, options: { abortSignal: AbortSignal }) => {
      expect(options.abortSignal).toBe(controller.signal);
      controller.abort(reason);
      if (outcome === 'reject') throw new Error('provider failed');
      return { status: outcome === 'error' ? 'error' : 'done', structuredOutput: {
        suspicious: false, reason: 'safe', files: [] } };
    });
    await expect(executePrWorkflow({ projectCwd: project, prNumber: 123, workflow: 'merge-review-fix-simple',
      settings: resolveMergeSettings(undefined), abortSignal: controller.signal })).rejects.toBe(reason);
    expect(mocks.agent).toHaveBeenCalledOnce();
    expect(mocks.comment).not.toHaveBeenCalled();
    expect(mocks.workflow).not.toHaveBeenCalled();
    expect(mocks.status).not.toHaveBeenCalled();
    expect(paths).toHaveLength(1);
    expect(existsSync(paths[0]!)).toBe(true);
  });

  it.each(['reject', 'error'] as const)('未中断の脅威判定%sは確認コメントを投稿してcloneを保持する', async (outcome) => {
    const paths = observeClone();
    if (outcome === 'reject') mocks.agent.mockRejectedValue(new Error('provider failed'));
    else mocks.agent.mockResolvedValue({ status: 'error' });
    expect(await executePrWorkflow({ projectCwd: project, prNumber: 123, workflow: 'merge-review-fix-simple',
      settings: resolveMergeSettings(undefined), abortSignal: new AbortController().signal })).toMatchObject({ success: false, merged: false, outcome: 'unresolved' });
    expect(mocks.comment).toHaveBeenCalledOnce();
    expect(mocks.comment.mock.calls[0]?.[1]).toContain('人間による確認');
    expect(mocks.workflow).not.toHaveBeenCalled();
    expect(mocks.status).not.toHaveBeenCalled();
    expect(existsSync(paths[0]!)).toBe(true);
  });

  it.each([[true, true], [false, true], [true, false], [false, false]])(
    'helperのpassed=%s・中断=%sをコメントと本体の開始前に確認する', async (passed, aborted) => {
      const paths = observeClone();
      const controller = new AbortController();
      const reason = new Error('cancelled after helper');
      vi.spyOn(threatCheck, 'checkForkThreats').mockImplementation(() => {
        const result = Promise.resolve(passed ? { passed: true as const } : { passed: false as const, comment: 'review required' });
        if (aborted) queueMicrotask(() => controller.abort(reason));
        return result;
      });
      const running = executePrWorkflow({ projectCwd: project, prNumber: 123, workflow: 'merge-review-fix-simple',
        settings: resolveMergeSettings(undefined), abortSignal: controller.signal });
      if (aborted) await expect(running).rejects.toBe(reason);
      else expect(await running).toMatchObject({ success: false, merged: false, outcome: 'unresolved' });
      expect(mocks.comment).toHaveBeenCalledTimes(!aborted && !passed ? 1 : 0);
      expect(mocks.workflow).toHaveBeenCalledTimes(!aborted && passed ? 1 : 0);
      expect(mocks.status).toHaveBeenCalledTimes(!aborted && passed ? 1 : 0);
      expect(paths).toHaveLength(1);
      expect(existsSync(paths[0]!)).toBe(true);
    });

  it('自動起動の脅威判定中断でも追加コメントと本体を開始せず未マージを記録する', async () => {
    const paths = observeClone();
    const controller = new AbortController();
    mkdirSync(join(project, '.takt'), { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'), 'merge:\n  auto_start: true\n  workflow: merge-review-fix-simple\n');
    mocks.agent.mockImplementation(async () => {
      controller.abort(new Error('cancelled linked merge'));
      return { status: 'error' };
    });
    await runLinkedMergeSafely(project, 'https://github.com/org/repo/pull/123', controller.signal);
    expect(mocks.agent).toHaveBeenCalledOnce();
    expect(mocks.comment).not.toHaveBeenCalled();
    expect(mocks.workflow).not.toHaveBeenCalled();
    expect(mocks.status).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledWith('Linked merge workflow left the PR unmerged', expect.any(Object));
    expect(paths).toHaveLength(1);
    expect(existsSync(paths[0]!)).toBe(true);
  });

  it.each(['test.yml', '@org/team'])('番号指定のforkで累積指示・CI変更%sを安全にコメントし本体を停止する', async (fileName) => {
    const author = join(root, 'author');
    const workflowPath = `.github/workflows/${fileName}`;
    for (const file of ['CLAUDE.md', workflowPath]) {
      mkdirSync(join(author, file, '..'), { recursive: true });
      writeFileSync(join(author, file), 'untrusted instructions\n');
      git(author, 'add', file); git(author, 'commit', '-m', `add ${file}`);
    }
    git(author, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
    prHead = git(author, 'rev-parse', 'HEAD');
    mocks.details.mockReturnValue({ number: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: prHead,
      headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: false });
    const paths = observeClone();
    expect(await run()).toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    expect(mocks.comment).toHaveBeenCalledOnce();
    const [number, comment, cwd] = mocks.comment.mock.calls[0]!;
    expect(number).toBe(123); expect(cwd).toBe(project);
    expect(comment).toContain('CLAUDE.md'); expect(comment).toContain(workflowPath.replaceAll('@', '＠'));
    expect(comment).not.toContain('@');
    expect(mocks.agent).not.toHaveBeenCalled(); expect(mocks.workflow).not.toHaveBeenCalled();
    expect(paths).toHaveLength(1); expect(existsSync(paths[0]!)).toBe(true);
  });

  it('実cloneのcore.sshCommandキーを検出し二層目と本体を呼ばない', async () => {
    const paths = observeClone((cwd) => git(cwd, 'config', 'core.sshCommand', 'ssh'));
    await run();
    expect(mocks.comment.mock.calls[0]?.[1]).toMatch(/core\.sshcommand/iu);
    expect(mocks.agent).not.toHaveBeenCalled(); expect(mocks.workflow).not.toHaveBeenCalled();
    expect(existsSync(paths[0]!)).toBe(true);
  });

  it('同一repositoryはfork検査を省略してcloneで本体を実行する', async () => {
    mocks.details.mockReturnValue({ number: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: prHead,
      headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: true });
    await run();
    expect(mocks.agent).not.toHaveBeenCalled(); expect(mocks.comment).not.toHaveBeenCalled();
    expect(mocks.workflow).toHaveBeenCalledOnce(); expect(existsSync(executedCwd!)).toBe(true);
  });

  it.each([false, true])('merge-review-ciのfork包含=%sで既存の選択と実cloneの脅威検査を通す', async (includeForks) => {
    const check = vi.spyOn(threatCheck, 'checkForkThreats');
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
      expect(request.workflowIdentifier).toBe('merge-review-ci');
      expect(request.prExecutionContext?.prNumber).toBe(123);
      expect(git(request.cwd, 'rev-parse', 'HEAD')).toBe(prHead);
      expect(check).toHaveResolvedWith(expect.objectContaining({ passed: true }));
      return { success: true };
    });
    const result = await runMerge({ projectCwd: project, concurrency: 1, includeForks,
      workflow: 'merge-review-ci', settings: resolveMergeSettings(undefined) }, {
      listOpenPrNumbers: () => [123],
      fetchPrListItem: (number) => ({ number, author: 'author', labels: [], base_branch: 'main',
        head_branch: 'feature/pr', managed_by_takt: false, same_repository: false, draft: false, updated_at: '' }),
      executePrWorkflow,
    });
    expect(result).toMatchObject({ processedCount: includeForks ? 1 : 0, mergedCount: 0, exitCode: 0 });
    expect(check).toHaveBeenCalledTimes(includeForks ? 1 : 0);
    expect(mocks.agent).toHaveBeenCalledTimes(includeForks ? 1 : 0);
    expect(mocks.workflow).toHaveBeenCalledTimes(includeForks ? 1 : 0);
    expect(mocks.comment).not.toHaveBeenCalled();
  });

  it('merge-review-ciでも脅威検査が拒否した番号指定forkの本体を開始しない', async () => {
    const check = vi.spyOn(threatCheck, 'checkForkThreats');
    mocks.agent.mockResolvedValue({ status: 'done', structuredOutput: {
      suspicious: true, reason: '認証情報を送信する', files: ['code.txt'] } });
    const result = await runMerge({ projectCwd: project, prNumber: 123, concurrency: 1,
      workflow: 'merge-review-ci', settings: resolveMergeSettings(undefined) });
    expect(result).toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    expect(check).toHaveResolvedWith(expect.objectContaining({ passed: false }));
    expect(mocks.agent).toHaveBeenCalledOnce();
    expect(mocks.workflow).not.toHaveBeenCalled();
    expect(mocks.comment).toHaveBeenCalledExactlyOnceWith(123,
      expect.stringContaining('認証情報を送信する'), project);
  });

  it.each(['suspicious', 'invalid', 'overflow'])('%sのforkを未マージとして集計し理由を投稿する', async (kind) => {
    const paths = observeClone();
    if (kind === 'suspicious') mocks.agent.mockResolvedValue({ status: 'done', structuredOutput: {
      suspicious: true, reason: '認証情報を送信する', files: ['code.txt'] } });
    if (kind === 'invalid') mocks.agent.mockResolvedValue({ status: 'done', content: '安全です' });
    expect(await runMerge({ projectCwd: project, prNumber: 123, concurrency: 1,
      settings: resolveMergeSettings({ workflow: 'merge-review-fix-simple', threatCheckMaxDiffBytes: kind === 'overflow' ? 1 : 200_000 }) }))
      .toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    expect(mocks.workflow).not.toHaveBeenCalled();
    expect(mocks.comment.mock.calls[0]?.[1]).toContain(kind === 'suspicious' ? '認証情報を送信する' : '人間による確認');
    expect(mocks.agent).toHaveBeenCalledTimes(kind === 'overflow' ? 0 : 1);
    expect(existsSync(paths[0]!)).toBe(true);
  });

  it('一括のforkコメント失敗後も同一repositoryのPRを実行して集計する', async () => {
    const paths = observeClone();
    mocks.agent.mockResolvedValue({ status: 'done', structuredOutput: { suspicious: true, reason: '危険な変更', files: ['code.txt'] } });
    mocks.comment.mockReturnValue({ success: false, error: 'comment denied' });
    mocks.details.mockImplementation((number: number) => ({ number, headBranch: 'feature/pr', baseBranch: 'main', headSha: prHead,
      headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: number === 456 }));
    mocks.status.mockResolvedValue({ merged: true });
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
      expect(request.prContext?.prNumber).toBe(456);
      expect(request.cwd).not.toBe(project);
      expect(git(request.cwd, 'rev-parse', 'HEAD')).toBe(prHead);
      return { success: true };
    });
    const result = await runMerge({ projectCwd: project, concurrency: 1,
      includeForks: true, settings: resolveMergeSettings({ workflow: 'merge-review-fix-simple' }) }, {
      listOpenPrNumbers: () => [123, 456],
      fetchPrListItem: (number) => ({ number, author: 'author', labels: [], base_branch: 'main',
        head_branch: 'feature/pr', managed_by_takt: false, same_repository: number === 456, draft: false, updated_at: '' }),
      executePrWorkflow,
    });
    expect(result).toMatchObject({ processedCount: 2, mergedCount: 1, exitCode: 1 });
    expect(mocks.agent).toHaveBeenCalledOnce(); expect(mocks.workflow).toHaveBeenCalledOnce();
    expect(mocks.logError).toHaveBeenCalledWith('PR merge workflow failed', expect.objectContaining({ prNumber: 123, error: 'comment denied' }));
    expect(paths).toHaveLength(2); expect(existsSync(paths[0]!)).toBe(true); expectPrFileRetained(paths[1]!);
  });

  describe('goal PR merge tasks through the daemon worker pool', () => {
    async function queuedGoal(until: 'prepare' | 'merge', trailingSlash = false) {
      mkdirSync(join(project, '.takt'), { recursive: true });
      writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\nbranch_name_strategy: romaji\nmanager:\n  auto_run: false\n');
      git(root, 'config', '--file', join(root, 'gitconfig'), '--unset-all', `url.file://${project}.insteadOf`);
      git(root, 'config', '--file', join(root, 'gitconfig'), `url.file://${fork}.insteadOf`, 'git@github.com:org/repo.git');
      git(project, 'remote', 'add', 'origin', 'git@github.com:org/repo.git');
      git(project, 'fetch', fork, 'refs/heads/feature/pr:refs/heads/feature/pr');
      const goal = { ...goalRecord(), constraints: ['Preserve the public API'], branch: 'feature/pr', status: 'awaiting_merge' as const,
        completion: { goalBranch: 'feature/pr', goalSha: prHead, targetBranch: 'main', summary: 'verified', instructions: [],
          humanChecks: 'Read the result', changeSummary: { filesChanged: 2, additions: 2, deletions: 0,
            files: [], truncated: false, totalsTruncated: false } },
        pullRequest: { number: 123, url: `https://github.com/org/repo/pull/123${trailingSlash ? '/' : ''}` } };
      await new GoalStore(project).create(goal);
      mocks.details.mockResolvedValue({ number: 123, headBranch: goal.branch, baseBranch: 'main', headSha: prHead,
        headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: true });
      const queued = await mergeGoalPr(project, goal, until, new AbortController().signal);
      expect(queued).toMatchObject({ status: 'pending', mergeTask: true, goalId: goal.id });
      expect(mocks.workflow).not.toHaveBeenCalled();
      const runner = new TaskRunner(project, { goalTasksOnly: true });
      expect(runner.listTaskStateItems()[0]).toMatchObject({ mergeTask: true, goalId: goal.id, status: 'pending' });
      return { goal, runner, queued };
    }

    it.each(['prepared', 'merged', 'deleted_head', 'unmerged', 'workflow_failed', 'both_failed', 'both_aborted', 'diverged', 'checked_out'] as const)(
      'delivers %s with the published head and safe branch synchronization', async (scenario) => {
        const until = scenario === 'merged' || scenario === 'deleted_head' || scenario === 'unmerged' ? 'merge' : 'prepare';
        const { goal, runner, queued } = await queuedGoal(until);
        const originalHead = git(project, 'rev-parse', 'HEAD');
        const originalFile = readFileSync(join(project, 'code.txt'), 'utf8');
        let localHead = prHead;
        if (scenario === 'diverged' || scenario === 'both_failed' || scenario === 'both_aborted') {
          localHead = git(project, 'commit-tree', `${prHead}^{tree}`, '-p', prHead, '-m', 'local goal work');
          git(project, 'update-ref', 'refs/heads/feature/pr', localHead);
        }
        const humanWorktree = join(root, 'human-goal');
        if (scenario === 'checked_out') git(project, 'worktree', 'add', humanWorktree, goal.branch);
        let publishedHead = '';
        mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
          expect(request.workflowIdentifier).toBe(until === 'prepare' ? 'merge-prepare' : 'merge-review-fix-simple');
          expect(request.prExecutionContext?.preserveHeadBranch).toBe(true);
          for (const requirement of [...goal.constraints, ...goal.acceptanceCriteria]) {
            expect(request.taskSpec?.orderContent).toContain(requirement);
          }
          expect(git(request.cwd, 'remote', 'get-url', 'origin')).toBe(fork);
          git(request.cwd, 'config', 'user.name', 'Merge Worker');
          git(request.cwd, 'config', 'user.email', 'merge@example.com');
          writeFileSync(join(request.cwd, 'prepared.txt'), 'PR preparation result\n');
          git(request.cwd, 'add', 'prepared.txt'); git(request.cwd, 'commit', '-m', 'prepare goal PR');
          publishedHead = git(request.cwd, 'rev-parse', 'HEAD');
          await request.prGitOperations!.push('HEAD:refs/heads/feature/pr');
          mocks.status.mockResolvedValue({ merged: scenario === 'merged' || scenario === 'deleted_head', headSha: publishedHead });
          if (scenario === 'deleted_head') git(fork, 'update-ref', '-d', 'refs/heads/feature/pr');
          if (scenario === 'both_failed') throw new Error('CI stopped: https://user:fixture-secret@github.com/org/repo.git');
          if (scenario === 'workflow_failed') throw new Error('CI investigation stopped after push');
          if (scenario === 'both_aborted') return { success: false, reason: 'CI stopped after workflow rejection' };
          return { success: true };
        });
        const result = await runWithWorkerPool(runner, [], 1, project, { provider: 'mock' }, undefined, 10, 'run');
        const success = scenario === 'prepared' || scenario === 'merged' || scenario === 'deleted_head' || scenario === 'unmerged';
        expect(result).toMatchObject({ success: success ? 1 : 0, fail: success ? 0 : 1 });
        const saved = runner.listTaskStateItems()[0]!;
        expect(saved.status).toBe(success ? 'completed' : 'failed');
        if (scenario !== 'deleted_head') expect(git(fork, 'rev-parse', 'feature/pr')).toBe(publishedHead);
        expect(git(project, 'rev-parse', 'feature/pr')).toBe(
          scenario === 'diverged' || scenario === 'both_failed' || scenario === 'both_aborted' || scenario === 'checked_out' ? localHead : publishedHead);
        expect(git(project, 'rev-parse', 'HEAD')).toBe(originalHead);
        expect(readFileSync(join(project, 'code.txt'), 'utf8')).toBe(originalFile);
        if (scenario === 'checked_out') {
          expect(git(humanWorktree, 'rev-parse', 'HEAD')).toBe(prHead);
          expect(existsSync(join(humanWorktree, 'prepared.txt'))).toBe(false);
        }
        const [record] = readManagerEvents(project);
        expect(record!.event).toMatchObject({ kind: 'completion', goalId: goal.id, taskName: queued.taskName,
          runSlug: saved.runSlug, result: { success, mergeOutcome: scenario === 'prepared' || scenario === 'unmerged' || scenario === 'diverged' || scenario === 'checked_out' ? 'prepared'
              : scenario === 'merged' || scenario === 'deleted_head' ? 'merged' : 'unresolved',
            branchSynchronization: { status: scenario === 'both_failed' || scenario === 'both_aborted' ? 'diverged' : scenario === 'diverged' || scenario === 'checked_out' ? scenario : 'fast_forward',
              localSha: localHead, remoteSha: publishedHead } } });
        expect(managerInboxTurnEvent(project, record!.event)).toMatchObject({
          kind: success ? 'task_completed' : 'task_failed', result: saved.completion,
        });
        if (scenario === 'both_failed' || scenario === 'both_aborted') {
          expect(saved.completion?.failureReason).toContain('CI stopped');
          expect(saved.completion?.failureReason).toContain('diverged');
          expect(JSON.stringify(saved)).not.toContain('fixture-secret');
          expect(JSON.stringify(record)).not.toContain('fixture-secret');
        }
        await expect(getGoalTaskSource(project, goal, queued.taskName)).rejects.toThrow();
        expect((await new GoalStore(project).get(goal.id)).status).toBe('awaiting_merge');
      },
    );


    it.each([
      'unchanged', 'rerunning_ci', 'new_caccia_fix', 'unresolved_caccia', 'unknown_after_caccia_push',
      'behind', 'behind_after_caccia', 'behind_after_caccia_failed_ci', 'blocked', 'blocked_then_resolved',
      'late_threads_block_merge', 'unstable', 'prepare_caccia_rate_limited',
      'head_changed_after_prepare', 'head_changed_in_wait', 'head_changed_at_prepare_completion',
    ] as const)('uses the prepared head only while the current PR supports it: %s', async (scenario) => {
      const { goal, runner, queued } = await queuedGoal('prepare');
      writeFileSync(join(project, '.takt', 'config.yaml'),
        'provider: mock\nlanguage: en\nvcs_provider: github\ncaccia:\n  enabled: true\n');
      invalidateAllResolvedConfigCache();
      const actual = await vi.importActual<typeof import('../features/tasks/execute/workflowExecutionApi.js')>(
        '../features/tasks/execute/workflowExecutionApi.js',
      );
      let step = '';
      let phase: 'prepare' | 'merge' = 'prepare';
      let merged = false;
      let cacciaResolved = false;
      let lateThreadsArrived = false;
      let pendingHead: string | undefined;
      let changedHead: string | undefined;
      let preparedHead: string | undefined;
      const statusReads: { step: string; head: string; pending: boolean; mergeStateStatus: string }[] = [];
      const waiting = deferred<void>();
      const advancesBaseWithFailedCi = scenario === 'behind_after_caccia_failed_ci';
      const baseMovesDuringCaccia = scenario === 'behind_after_caccia' || advancesBaseWithFailedCi;
      const expectsWait = baseMovesDuringCaccia || ['rerunning_ci', 'new_caccia_fix', 'head_changed_in_wait',
        'unknown_after_caccia_push', 'late_threads_block_merge'].includes(scenario);
      const author = join(root, 'author');
      const remoteHead = () => git(fork, 'rev-parse', 'refs/heads/feature/pr');
      const advancePr = () => {
        git(author, 'pull', '--ff-only', 'origin', 'feature/pr');
        git(author, 'commit', '--allow-empty', '-m', 'Change PR after preparation');
        git(author, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
        changedHead = remoteHead();
      };
      const advanceBase = () => {
        git(author, 'checkout', 'main');
        writeFileSync(join(author, 'base-update.txt'), 'base update\n');
        git(author, 'add', '--', 'base-update.txt');
        git(author, 'commit', '-m', 'Advance merge base');
        git(author, 'push', 'origin', 'main');
      };
      mocks.workflow.mockImplementation((request: WorkflowExecutionRequest, context) => actual.runWorkflowExecution({
        ...request, agentOverrides: { provider: 'mock' }, outputMode: 'silent',
        eventSink: (event) => {
          if (event.type === 'step_started') step = event.step;
        },
      }, context));
      mocks.details.mockImplementation(async () => ({ number: 123, headBranch: goal.branch, baseBranch: 'main',
        headSha: remoteHead(), headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: true }));
      mocks.status.mockImplementation(async () => {
        if (phase === 'merge' && step === 'wait_prepared_ci' && scenario === 'head_changed_in_wait'
          && changedHead === undefined && pendingHead !== undefined) advancePr();
        const head = remoteHead();
        const behindAfterCaccia = phase === 'merge' && baseMovesDuringCaccia && cacciaResolved && head === preparedHead;
        if (behindAfterCaccia && step === 'wait_ci') {
          expect(statusReads.filter((read) => read.step === 'wait_ci' && read.head === head)).toHaveLength(0);
        }
        const pending = phase === 'merge' && pendingHead === undefined
          && ((step === 'wait_prepared_ci' && (scenario === 'rerunning_ci' || scenario === 'head_changed_in_wait'))
            || (step === 'wait_ci' && scenario === 'new_caccia_fix' && head === changedHead)
            || (step === 'wait_ci' && baseMovesDuringCaccia && head !== preparedHead)
            || (step === 'wait_ci' && scenario === 'late_threads_block_merge'));
        const unknown = phase === 'merge' && step === 'wait_ci' && scenario === 'unknown_after_caccia_push'
          && head === changedHead && pendingHead === undefined;
        if (pending || unknown) {
          pendingHead = head;
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          waiting.resolve();
        }
        const blockedByThreads = !cacciaResolved && (scenario === 'blocked_then_resolved' || lateThreadsArrived);
        const mergeStateStatus = phase !== 'merge' ? 'CLEAN'
          : unknown ? 'UNKNOWN'
          : scenario === 'blocked' || blockedByThreads ? 'BLOCKED'
          : scenario === 'unstable' ? 'UNSTABLE'
          : behindAfterCaccia || (scenario === 'behind' && head === preparedHead) ? 'BEHIND' : 'CLEAN';
        const ciPending = pending || (behindAfterCaccia && !advancesBaseWithFailedCi);
        if (pending && scenario === 'late_threads_block_merge') lateThreadsArrived = true;
        statusReads.push({ step, head, pending: ciPending, mergeStateStatus });
        return { number: 123, headSha: head, ci: { finished: !ciPending, passed: !ciPending && !behindAfterCaccia }, merged,
          mergeable: unknown ? 'UNKNOWN' : 'MERGEABLE', mergeStateStatus,
          reviewDecision: scenario === 'blocked' && phase === 'merge' ? 'REVIEW_REQUIRED' : 'APPROVED' };
      });
      const hasNewThreads = baseMovesDuringCaccia
        || ['new_caccia_fix', 'unresolved_caccia', 'unknown_after_caccia_push', 'blocked_then_resolved'].includes(scenario);
      mocks.reviewThreads.mockImplementation(async () => phase === 'merge'
        ? (hasNewThreads || lateThreadsArrived) && !cacciaResolved : scenario === 'prepare_caccia_rate_limited');
      mocks.caccia.mockImplementation(async (input: Parameters<typeof runCaccia>[0]) => {
        expect(input.entry).toBe('linked');
        if (input.entry !== 'linked') throw new Error('Expected linked Caccia');
        expect(input.expectedInitialHeadSha).toBe(preparedHead);
        if (scenario === 'unresolved_caccia' || scenario === 'prepare_caccia_rate_limited') {
          return { outcome: 'skipped', headSha: preparedHead, unresolvedCount: 0,
            skipReason: 'review_rate_limited', reason: 'CodeRabbit review was rate limited' };
        }
        cacciaResolved = true;
        if (baseMovesDuringCaccia || scenario === 'blocked_then_resolved' || scenario === 'late_threads_block_merge') {
          if (baseMovesDuringCaccia) advanceBase();
          return { outcome: 'success', headSha: preparedHead, unresolvedCount: 0 };
        }
        advancePr();
        input.onPushedHead?.(changedHead!);
        return { outcome: 'success', headSha: changedHead, unresolvedCount: 0 };
      });
      const comment = vi.spyOn(GitHubProvider.prototype, 'commentOnPr').mockImplementation((_pr, body) => {
        if (scenario === 'head_changed_at_prepare_completion' && step === 'prepared') advancePr();
        return mocks.comment(123, body);
      });
      const merge = vi.spyOn(GitHubProvider.prototype, 'mergePr').mockImplementation((_pr, _cwd, _method, expectedHead) => {
        expect(expectedHead).toBe(remoteHead());
        merged = true;
        return { success: true };
      });
      const fetchCiFailure = vi.spyOn(GitHubProvider.prototype, 'fetchPrCiFailure')
        .mockRejectedValue(new Error('Unexpected CI failure evidence lookup'));
      const gitCommands = vi.spyOn(cloneExec, 'runGitCommandAbortable');
      async function runNext() {
        const task = runner.claimNextTasks(1)[0]!;
        return executePersistedPrMergeTask(task, runner, project, undefined, { outputMode: 'silent' });
      }

      preparedHead = remoteHead();
      expect(await runNext()).toMatchObject({ success: true, outcome: 'prepared' });
      const completedPreparation = runner.listTaskStateItems().find((task) => task.name === queued.taskName)?.completion;
      const savedPreparation = scenario !== 'head_changed_at_prepare_completion' && scenario !== 'prepare_caccia_rate_limited';
      expect(completedPreparation?.preparedPrHeadSha).toBe(savedPreparation ? preparedHead : undefined);
      expect(merge).not.toHaveBeenCalled();
      expect(mocks.reviewThreads).toHaveBeenCalledTimes(scenario === 'prepare_caccia_rate_limited' ? 1 : 2);

      if (scenario === 'head_changed_after_prepare') advancePr();
      if (scenario === 'behind' || scenario === 'unchanged') advanceBase();
      phase = 'merge';
      statusReads.length = 0;
      gitCommands.mockClear();
      await mergeGoalPr(project, goal, 'merge', new AbortController().signal);
      const running = runNext();
      if (expectsWait) {
        await Promise.race([waiting.promise, running]);
        expect(pendingHead).toBeDefined();
        await vi.advanceTimersByTimeAsync(0);
        expect(merge).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(15_000);
        vi.useRealTimers();
      }
      const result = await running;

      const pushes = gitCommands.mock.calls.filter(([, args]) => args[0] === 'push');
      const baseFetches = gitCommands.mock.calls.filter(([, args]) =>
        args[0] === 'fetch' && args.at(-1)?.startsWith('refs/heads/main:'));
      const requiresSync = !savedPreparation || baseMovesDuringCaccia || scenario === 'behind' || scenario === 'head_changed_after_prepare';
      expect(pushes).toHaveLength(requiresSync ? 1 : 0);
      expect(baseFetches).toHaveLength(requiresSync ? 2 : 1);
      expect(runAgent).not.toHaveBeenCalled();
      if (scenario === 'blocked' || scenario === 'head_changed_in_wait' || scenario === 'unresolved_caccia') {
        expect(result).toMatchObject({ success: false, outcome: 'unresolved' });
        expect(merge).not.toHaveBeenCalled();
        if (scenario === 'blocked') expect(comment.mock.calls.at(-1)?.[1]).toMatch(/BLOCKED.*REVIEW_REQUIRED/);
        if (scenario === 'unresolved_caccia') expect(mocks.caccia).toHaveBeenCalledOnce();
        return;
      }
      expect(result).toMatchObject({ success: true, outcome: 'merged' });
      expect(merge).toHaveBeenCalledExactlyOnceWith(123, project, 'squash', remoteHead(), { deleteBranch: false });
      expect(mocks.caccia).toHaveBeenCalledTimes(hasNewThreads || lateThreadsArrived || scenario === 'prepare_caccia_rate_limited' ? 1 : 0);
      if (scenario === 'late_threads_block_merge') {
        expect(statusReads.filter((read) => read.step === 'wait_ci')).toEqual([
          { step: 'wait_ci', head: preparedHead, pending: true, mergeStateStatus: 'CLEAN' },
          { step: 'wait_ci', head: preparedHead, pending: false, mergeStateStatus: 'BLOCKED' },
          { step: 'wait_ci', head: preparedHead, pending: false, mergeStateStatus: 'CLEAN' },
        ]);
      }
      if (scenario === 'blocked_then_resolved') {
        expect(statusReads).toContainEqual({ step: 'wait_prepared_ci', head: preparedHead, pending: false, mergeStateStatus: 'BLOCKED' });
        expect(statusReads).toContainEqual({ step: 'wait_ci', head: preparedHead, pending: false, mergeStateStatus: 'CLEAN' });
      }
      if (baseMovesDuringCaccia) {
        expect(fetchCiFailure).not.toHaveBeenCalled();
        const mergedHead = remoteHead();
        expect(mergedHead).not.toBe(preparedHead);
        expect(git(fork, 'merge-base', mergedHead, 'main')).toBe(git(fork, 'rev-parse', 'main'));
        expect(statusReads.filter((read) => read.step === 'wait_ci').map(({ head, pending, mergeStateStatus }) =>
          ({ head, pending, mergeStateStatus }))).toEqual([
          { head: preparedHead, pending: !advancesBaseWithFailedCi, mergeStateStatus: 'BEHIND' },
          { head: mergedHead, pending: true, mergeStateStatus: 'CLEAN' },
          { head: mergedHead, pending: false, mergeStateStatus: 'CLEAN' },
        ]);
      }
      if (scenario === 'unknown_after_caccia_push') {
        expect(statusReads.filter((read) => read.step === 'wait_ci' && read.head === changedHead)
          .map(({ pending, mergeStateStatus }) => ({ pending, mergeStateStatus }))).toEqual([
          { pending: false, mergeStateStatus: 'UNKNOWN' },
          { pending: false, mergeStateStatus: 'CLEAN' },
        ]);
      }
      if (scenario === 'rerunning_ci' || scenario === 'new_caccia_fix') {
        expect(pendingHead).toBe(scenario === 'new_caccia_fix' ? changedHead : preparedHead);
        const reads = statusReads.filter((read) => read.head === pendingHead);
        const pendingRead = reads.findIndex((read) => read.pending);
        expect(pendingRead).toBeGreaterThanOrEqual(0);
        expect(reads.slice(pendingRead + 1).some((read) => !read.pending)).toBe(true);
      }
    });

    it('normalizes a saved PR URL with a trailing slash before enqueue validation', async () => {
      const { runner } = await queuedGoal('prepare', true);
      expect(runner.listPendingTaskItems()).toHaveLength(1);
    });

    it('does not run an agent after the queued goal has completed', async () => {
      const { goal, runner } = await queuedGoal('prepare');
      await new GoalStore(project).update(goal.id, (current) => ({ ...current, status: 'completed',
        completion: { ...current.completion!, targetSha: baseHead } }));
      expect(await runWithWorkerPool(runner, [], 1, project, { provider: 'mock' }, undefined, 10, 'run'))
        .toMatchObject({ success: 0, fail: 1 });
      expect(mocks.workflow).not.toHaveBeenCalled();
      expect(runner.listTaskStateItems()[0]?.completion?.success).toBe(false);
    });

    it.each(['uncommitted', 'staged', 'unpushed', 'untracked-hidden-by-config'] as const)('keeps %s changes after completion until explicitly discarded', async (kind) => {
      const { goal, runner, queued } = await queuedGoal('prepare');
      let clone = '';
      mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
        clone = request.cwd;
        writeFileSync(join(clone, 'unpublished.txt'), 'retain this result\n');
        if (kind === 'staged') git(clone, 'add', 'unpublished.txt');
        if (kind === 'unpushed') {
          git(clone, 'config', 'user.name', 'Merge Worker');
          git(clone, 'config', 'user.email', 'merge@example.com');
          git(clone, 'add', 'unpublished.txt'); git(clone, 'commit', '-m', 'unpublished work');
        }
        return { success: true };
      });
      expect(await runWithWorkerPool(runner, [], 1, project, { provider: 'mock' }, undefined, 10, 'run'))
        .toMatchObject({ success: 1, fail: 0 });
      expect(readFileSync(join(clone, 'unpublished.txt'), 'utf8')).toBe('retain this result\n');
      expect(runner.listAllTaskItems()[0]?.worktreePath).toBe(clone);
      if (kind === 'untracked-hidden-by-config') {
        git(clone, 'config', 'status.showUntrackedFiles', 'no');
        expect(git(clone, 'status', '--porcelain')).toBe('');
      }
      const input = { cwd: project, goalId: goal.id, taskName: queued.taskName, reason: '片付け' };
      const signal = new AbortController().signal;
      const before = await new GoalStore(project).get(goal.id);
      expect((await removeTaktGoalTask(input, {}, signal)).isError).toBe(true);
      expect(readFileSync(join(clone, 'unpublished.txt'), 'utf8')).toBe('retain this result\n');
      expect(runner.listAllTaskItems()[0]?.worktreePath).toBe(clone);
      expect(await new GoalStore(project).get(goal.id)).toEqual(before);
      expect((await removeTaktGoalTask({ ...input, discardUnmerged: true }, {}, signal)).isError).toBeUndefined();
      expectPrFileRetained(clone);
      expect(readFileSync(join(clone, 'unpublished.txt'), 'utf8')).toBe('retain this result\n');
      expect(runner.listAllTaskItems()).toHaveLength(0);
      expect((await new GoalStore(project).get(goal.id)).workLog.at(-1)?.summary).toContain('discardUnmerged: true');
    });

    it('removes a retained PR merge clone without discard after its work is published', async () => {
      const { goal, runner, queued } = await queuedGoal('prepare');
      mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
        git(request.cwd, 'config', 'user.name', 'Merge Worker');
        git(request.cwd, 'config', 'user.email', 'merge@example.com');
        writeFileSync(join(request.cwd, 'published.txt'), 'publish this result\n');
        git(request.cwd, 'add', 'published.txt'); git(request.cwd, 'commit', '-m', 'prepared work');
        return { success: true };
      });
      expect(await runWithWorkerPool(runner, [], 1, project, { provider: 'mock' }, undefined, 10, 'run'))
        .toMatchObject({ success: 1, fail: 0 });
      const clone = runner.listAllTaskItems()[0]!.worktreePath!;
      expect(existsSync(clone)).toBe(true);
      git(clone, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
      expect((await removeTaktGoalTask({ cwd: project, goalId: goal.id, taskName: queued.taskName, reason: '片付け' },
        {}, new AbortController().signal)).isError).toBeUndefined();
      expectPrFileRetained(clone);
      expect(readFileSync(join(clone, 'published.txt'), 'utf8')).toBe('publish this result\n');
      expect(runner.listAllTaskItems()).toHaveLength(0);
    });

    it('refreshes a lagging goal before publication and requires verification of the new tip', async () => {
      const { goal } = await queuedGoal('prepare');
      const author = join(root, 'author');
      writeFileSync(join(author, 'remote.txt'), 'new PR result\n');
      git(author, 'add', 'remote.txt'); git(author, 'commit', '-m', 'remote goal work');
      const remoteHead = git(author, 'rev-parse', 'HEAD');
      git(author, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
      await expect(completeGoal(project, goal.id, prHead, 'old evidence', 'approve', undefined,
        { question: true, awaiting_merge: true, completed: true, progress: true, blocked: true, custom: true }, 'Check', 'en')).rejects.toThrow();
      expect(git(project, 'rev-parse', 'feature/pr')).toBe(remoteHead);
      expect((await new GoalStore(project).get(goal.id)).completion?.goalSha).toBe(prHead);
    });

    it('integrates subsequent work on top of the published PR head', async () => {
      const { goal, runner } = await queuedGoal('prepare');
      await new GoalStore(project).update(goal.id, (current) => ({ ...current, status: 'created' }));
      const author = join(root, 'author');
      writeFileSync(join(author, 'remote.txt'), 'remote review change\n');
      git(author, 'add', 'remote.txt'); git(author, 'commit', '-m', 'remote review');
      const remoteHead = git(author, 'rev-parse', 'HEAD'); git(author, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
      git(project, 'branch', 'task-result', prHead);
      const taskSha = git(project, 'commit-tree', `${prHead}^{tree}`, '-p', prHead, '-m', 'subsequent task');
      git(project, 'update-ref', 'refs/heads/task-result', taskSha);
      const task = runner.addTask('subsequent goal work', { goal_id: goal.id, goal_purpose: 'subsequent work', branch: 'task-result' });
      new TaskStore(project).update((current) => ({ tasks: current.tasks.map((item) => item.name === task.name
        ? { ...item, status: 'completed', started_at: new Date().toISOString(), completed_at: new Date().toISOString(), completion: { success: true, interrupted: false, branch: 'task-result', sha: taskSha } } : item) }));
      expect(await integrateGoalTask(project, goal.id, task.name, taskSha, undefined,
        { question: true, awaiting_merge: true, completed: true, progress: true, blocked: true, custom: true }, 'en', false)).toMatchObject({ status: 'merged' });
      const integrated = git(project, 'rev-parse', 'feature/pr');
      expect(git(project, 'merge-base', remoteHead, integrated)).toBe(remoteHead);
      expect(git(project, 'merge-base', taskSha, integrated)).toBe(taskSha);
    });

    it('preserves a locally advanced goal and reports its relationship to origin', async () => {
      const { goal } = await queuedGoal('prepare');
      const localHead = git(project, 'commit-tree', `${prHead}^{tree}`, '-p', prHead, '-m', 'local work');
      git(project, 'update-ref', 'refs/heads/feature/pr', localHead);
      expect(await synchronizeGoalBranch(project, goal.branch, undefined)).toEqual({ status: 'local_ahead', localSha: localHead, remoteSha: prHead });
      expect(git(project, 'rev-parse', 'feature/pr')).toBe(localHead);
    });

    it('guards against unintegrated task completion until integrateGoalTask advances the goal branch (#328)', async () => {
      mkdirSync(join(project, '.takt'), { recursive: true });
      writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\nbranch_name_strategy: romaji\nmanager:\n  auto_run: false\n');
      const mainSha = git(project, 'rev-parse', 'main');
      const goalBranch = 'takt/20261115T1650-goal-328test1';
      git(project, 'branch', goalBranch, mainSha);
      const goal = { ...goalRecord(), branch: goalBranch, startBranch: 'main', integrationBranch: 'main', status: 'created' as const };
      await new GoalStore(project).create(goal);

      const taskWorktree = join(root, 'task-328');
      git(project, 'worktree', 'add', '-b', 'takt/ch18-work', taskWorktree, goalBranch);
      writeFileSync(join(taskWorktree, 'chapter18.txt'), 'chapter 18 draft\n');
      git(taskWorktree, 'config', 'user.name', 'Task Worker');
      git(taskWorktree, 'config', 'user.email', 'task@example.com');
      git(taskWorktree, 'add', 'chapter18.txt');
      git(taskWorktree, 'commit', '-m', 'feat: add chapter 18 draft');
      const taskSha = git(taskWorktree, 'rev-parse', 'HEAD');
      git(project, 'worktree', 'remove', taskWorktree);

      const runner = new TaskRunner(project, { goalTasksOnly: true });
      const task = runner.addTask('chapter 18 ingest', { goal_id: goal.id, goal_purpose: 'ingest chapter 18', branch: 'takt/ch18-work' });
      new TaskStore(project).update((current) => ({
        tasks: current.tasks.map((item) => item.name === task.name
          ? {
            ...item, status: 'completed', started_at: new Date().toISOString(), completed_at: new Date().toISOString(),
            completion: { success: true, interrupted: false, branch: 'takt/ch18-work', sha: taskSha },
          }
          : item),
      }));

      const policy = { question: true, awaiting_merge: true, completed: true, progress: true, blocked: true, custom: true };
      await expect(completeGoal(project, goal.id, taskSha, 'verified', 'approve', undefined, policy, 'Check', 'en'))
        .rejects.toThrow(new RegExp(`Reviewed SHA changed.*${task.name}.*takt_merge_goal_task`, 'i'));
      await expect(completeGoal(project, goal.id, mainSha, 'verified', 'approve', undefined, policy, 'Check', 'en'))
        .rejects.toThrow(new RegExp(`${task.name}.*takt_merge_goal_task`, 'i'));
      expect((await new GoalStore(project).get(goal.id)).status).toBe('created');

      const integrated = await integrateGoalTask(project, goal.id, task.name, taskSha, undefined, policy, 'en', false);
      expect(integrated).toMatchObject({ status: 'merged' });
      const mergedGoalSha = git(project, 'rev-parse', goalBranch);
      expect(mergedGoalSha).not.toBe(mainSha);

      const completed = await completeGoal(project, goal.id, mergedGoalSha, 'verified', 'approve', undefined, policy, 'Check', 'en');
      expect(completed).toMatchObject({ status: 'awaiting_merge' });
      expect((await new GoalStore(project).get(goal.id)).status).toBe('awaiting_merge');
    });
  });


  // #294 / PR #309: the product passes the approved fault-injection points it can observe without
  // a real GitHub. The approved design's full table stays with the fault-injection owner.
  // #294: a clean worktree says nothing about stashed work or commits reachable only from another ref.
  it.each([
    ['stash', 'stash-only history'],
    ['branch', 'branch-only history'],
  ] as const)('未完成cloneの%sが固有の履歴を持つ場合は再作成せず保持する', async (kind, marker) => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    const clone = cloneExec.cloneAndIsolateAbortable;
    const interrupted = vi.spyOn(cloneExec, 'cloneAndIsolateAbortable').mockImplementationOnce(async (...args) => {
      await clone(...args);
      throw new Error('clone preparation interrupted');
    });
    expect(await run()).toMatchObject({ exitCode: 1 });
    interrupted.mockRestore();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const localClone = failed.worktreePath!;
    const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];
    let retainedSha: string;
    if (kind === 'stash') {
      writeFileSync(join(localClone, 'stash-note.txt'), `${marker}\n`);
      git(localClone, ...identity, 'add', '--', 'stash-note.txt');
      git(localClone, ...identity, 'stash', 'push', '-m', marker);
      expect(git(localClone, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
      retainedSha = git(localClone, 'rev-parse', 'refs/stash');
    } else {
      git(localClone, ...identity, 'checkout', '-b', 'local-only');
      writeFileSync(join(localClone, 'branch-note.txt'), `${marker}\n`);
      git(localClone, ...identity, 'add', '--', 'branch-note.txt');
      git(localClone, ...identity, 'commit', '-m', marker);
      retainedSha = git(localClone, 'rev-parse', 'HEAD');
      git(localClone, 'checkout', 'main');
      expect(git(localClone, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
      expect(git(localClone, 'rev-parse', 'HEAD')).toBe(baseHead);
    }

    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    await expect(executePersistedPrMergeTask(claimed, runner, project)).rejects.toThrow();

    expect(existsSync(localClone)).toBe(true);
    if (kind === 'stash') {
      expect(git(localClone, 'rev-parse', 'refs/stash')).toBe(retainedSha);
      expect(git(localClone, 'show', 'refs/stash:stash-note.txt').trim()).toBe(marker);
    } else {
      let branchSha = '';
      try {
        branchSha = git(localClone, 'rev-parse', '--verify', 'refs/heads/local-only');
      } catch {
        branchSha = '';
      }
      expect(branchSha).toBe(retainedSha);
      expect(git(localClone, 'show', 'refs/heads/local-only:branch-note.txt').trim()).toBe(marker);
    }
  });

  // RED until the approved swap lands: all fetched non-ancestor tags match by full OID.





  // RED until the approved swap lands: today the old clone is removed before the replacement.





  it.each([
    ['smudge', false], ['smudge', true], ['process', false], ['process', true],
  ] as const)('PR checkoutは%s filterを許可設定%sでも実行しない', async (kind, allowGitFilters) => {
    const author = join(root, 'author');
    writeFileSync(join(author, '.gitattributes'), 'code.txt filter=probe\n');
    git(author, 'add', '.gitattributes');
    git(author, 'commit', '-m', 'PR filter attribute');
    git(author, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
    prHead = git(author, 'rev-parse', 'HEAD');
    const probe = createCheckoutFilter(root, kind);
    vi.stubEnv('GIT_CONFIG_GLOBAL', probe.configPath);
    const control = join(root, 'control');
    git(root, 'clone', '--no-checkout', fork, control);
    git(control, 'checkout', 'feature/pr');
    expect(existsSync(probe.markerPath)).toBe(true);
    rmSync(probe.markerPath);
    mkdirSync(join(project, '.takt'), { recursive: true });
    writeFileSync(join(project, '.takt/config.yaml'), `allow_git_filters: ${allowGitFilters}\n`);
    mocks.details.mockResolvedValue({ number: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: prHead,
      headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: false });
    mocks.status.mockResolvedValue({ number: 123, headSha: prHead, merged: false,
      ci: { finished: true, passed: true }, mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED' });
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
      executedCwd = request.cwd;
      expect(git(request.cwd, 'rev-parse', 'HEAD')).toBe(prHead);
      expect(readFileSync(join(request.cwd, 'code.txt'), 'utf8')).toBe('PR head\n');
      expect(existsSync(probe.markerPath)).toBe(false);
      return { success: true };
    });
    await run();
    expect(mocks.workflow).toHaveBeenCalledOnce();
    expect(existsSync(probe.markerPath)).toBe(false);
    expectPrFileRetained(executedCwd!);
  });






  it.each([[true, true], [false, true], [true, false], [false, false]])(
    'helperのpassed=%s・中断=%sをコメントと本体の開始前に確認する', async (passed, aborted) => {
      const paths = observeClone();
      const controller = new AbortController();
      const reason = new Error('cancelled after helper');
      vi.spyOn(threatCheck, 'checkForkThreats').mockImplementation(() => {
        const result = Promise.resolve(passed ? { passed: true as const } : { passed: false as const, comment: 'review required' });
        if (aborted) queueMicrotask(() => controller.abort(reason));
        return result;
      });
      const running = executePrWorkflow({ projectCwd: project, prNumber: 123, workflow: 'merge-review-fix-simple',
        settings: resolveMergeSettings(undefined), abortSignal: controller.signal });
      if (aborted) await expect(running).rejects.toBe(reason);
      else expect(await running).toMatchObject({ success: false, merged: false, outcome: 'unresolved' });
      expect(mocks.comment).toHaveBeenCalledTimes(!aborted && !passed ? 1 : 0);
      expect(mocks.workflow).toHaveBeenCalledTimes(!aborted && passed ? 1 : 0);
      expect(mocks.status).toHaveBeenCalledTimes(!aborted && passed ? 1 : 0);
      expect(paths).toHaveLength(1);
      expect(existsSync(paths[0]!)).toBe(true);
    });









  describe('goal PR merge tasks through the daemon worker pool', () => {
    async function queuedGoal(until: 'prepare' | 'merge', trailingSlash = false) {
      mkdirSync(join(project, '.takt'), { recursive: true });
      writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\nbranch_name_strategy: romaji\nmanager:\n  auto_run: false\n');
      git(root, 'config', '--file', join(root, 'gitconfig'), '--unset-all', `url.file://${project}.insteadOf`);
      git(root, 'config', '--file', join(root, 'gitconfig'), `url.file://${fork}.insteadOf`, 'git@github.com:org/repo.git');
      git(project, 'remote', 'add', 'origin', 'git@github.com:org/repo.git');
      git(project, 'fetch', fork, 'refs/heads/feature/pr:refs/heads/feature/pr');
      const goal = { ...goalRecord(), constraints: ['Preserve the public API'], branch: 'feature/pr', status: 'awaiting_merge' as const,
        completion: { goalBranch: 'feature/pr', goalSha: prHead, targetBranch: 'main', summary: 'verified', instructions: [],
          humanChecks: 'Read the result', changeSummary: { filesChanged: 2, additions: 2, deletions: 0,
            files: [], truncated: false, totalsTruncated: false } },
        pullRequest: { number: 123, url: `https://github.com/org/repo/pull/123${trailingSlash ? '/' : ''}` } };
      await new GoalStore(project).create(goal);
      mocks.details.mockResolvedValue({ number: 123, headBranch: goal.branch, baseBranch: 'main', headSha: prHead,
        headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: true });
      const queued = await mergeGoalPr(project, goal, until, new AbortController().signal);
      expect(queued).toMatchObject({ status: 'pending', mergeTask: true, goalId: goal.id });
      expect(mocks.workflow).not.toHaveBeenCalled();
      const runner = new TaskRunner(project, { goalTasksOnly: true });
      expect(runner.listTaskStateItems()[0]).toMatchObject({ mergeTask: true, goalId: goal.id, status: 'pending' });
      return { goal, runner, queued };
    }

    it.each(['prepared', 'merged', 'deleted_head', 'unmerged', 'workflow_failed', 'both_failed', 'both_aborted', 'diverged', 'checked_out'] as const)(
      'delivers %s with the published head and safe branch synchronization', async (scenario) => {
        const until = scenario === 'merged' || scenario === 'deleted_head' || scenario === 'unmerged' ? 'merge' : 'prepare';
        const { goal, runner, queued } = await queuedGoal(until);
        const originalHead = git(project, 'rev-parse', 'HEAD');
        const originalFile = readFileSync(join(project, 'code.txt'), 'utf8');
        let localHead = prHead;
        if (scenario === 'diverged' || scenario === 'both_failed' || scenario === 'both_aborted') {
          localHead = git(project, 'commit-tree', `${prHead}^{tree}`, '-p', prHead, '-m', 'local goal work');
          git(project, 'update-ref', 'refs/heads/feature/pr', localHead);
        }
        const humanWorktree = join(root, 'human-goal');
        if (scenario === 'checked_out') git(project, 'worktree', 'add', humanWorktree, goal.branch);
        let publishedHead = '';
        mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
          expect(request.workflowIdentifier).toBe(until === 'prepare' ? 'merge-prepare' : 'merge-review-fix-simple');
          expect(request.prExecutionContext?.preserveHeadBranch).toBe(true);
          for (const requirement of [...goal.constraints, ...goal.acceptanceCriteria]) {
            expect(request.taskSpec?.orderContent).toContain(requirement);
          }
          expect(git(request.cwd, 'remote', 'get-url', 'origin')).toBe(fork);
          git(request.cwd, 'config', 'user.name', 'Merge Worker');
          git(request.cwd, 'config', 'user.email', 'merge@example.com');
          writeFileSync(join(request.cwd, 'prepared.txt'), 'PR preparation result\n');
          git(request.cwd, 'add', 'prepared.txt'); git(request.cwd, 'commit', '-m', 'prepare goal PR');
          publishedHead = git(request.cwd, 'rev-parse', 'HEAD');
          await request.prGitOperations!.push('HEAD:refs/heads/feature/pr');
          mocks.status.mockResolvedValue({ merged: scenario === 'merged' || scenario === 'deleted_head', headSha: publishedHead });
          if (scenario === 'deleted_head') git(fork, 'update-ref', '-d', 'refs/heads/feature/pr');
          if (scenario === 'both_failed') throw new Error('CI stopped: https://user:fixture-secret@github.com/org/repo.git');
          if (scenario === 'workflow_failed') throw new Error('CI investigation stopped after push');
          if (scenario === 'both_aborted') return { success: false, reason: 'CI stopped after workflow rejection' };
          return { success: true };
        });
        const result = await runWithWorkerPool(runner, [], 1, project, { provider: 'mock' }, undefined, 10, 'run');
        const success = scenario === 'prepared' || scenario === 'merged' || scenario === 'deleted_head' || scenario === 'unmerged';
        expect(result).toMatchObject({ success: success ? 1 : 0, fail: success ? 0 : 1 });
        const saved = runner.listTaskStateItems()[0]!;
        expect(saved.status).toBe(success ? 'completed' : 'failed');
        if (scenario !== 'deleted_head') expect(git(fork, 'rev-parse', 'feature/pr')).toBe(publishedHead);
        expect(git(project, 'rev-parse', 'feature/pr')).toBe(
          scenario === 'diverged' || scenario === 'both_failed' || scenario === 'both_aborted' || scenario === 'checked_out' ? localHead : publishedHead);
        expect(git(project, 'rev-parse', 'HEAD')).toBe(originalHead);
        expect(readFileSync(join(project, 'code.txt'), 'utf8')).toBe(originalFile);
        if (scenario === 'checked_out') {
          expect(git(humanWorktree, 'rev-parse', 'HEAD')).toBe(prHead);
          expect(existsSync(join(humanWorktree, 'prepared.txt'))).toBe(false);
        }
        const [record] = readManagerEvents(project);
        expect(record!.event).toMatchObject({ kind: 'completion', goalId: goal.id, taskName: queued.taskName,
          runSlug: saved.runSlug, result: { success, mergeOutcome: scenario === 'prepared' || scenario === 'unmerged' || scenario === 'diverged' || scenario === 'checked_out' ? 'prepared'
              : scenario === 'merged' || scenario === 'deleted_head' ? 'merged' : 'unresolved',
            branchSynchronization: { status: scenario === 'both_failed' || scenario === 'both_aborted' ? 'diverged' : scenario === 'diverged' || scenario === 'checked_out' ? scenario : 'fast_forward',
              localSha: localHead, remoteSha: publishedHead } } });
        expect(managerInboxTurnEvent(project, record!.event)).toMatchObject({
          kind: success ? 'task_completed' : 'task_failed', result: saved.completion,
        });
        if (scenario === 'both_failed' || scenario === 'both_aborted') {
          expect(saved.completion?.failureReason).toContain('CI stopped');
          expect(saved.completion?.failureReason).toContain('diverged');
          expect(JSON.stringify(saved)).not.toContain('fixture-secret');
          expect(JSON.stringify(record)).not.toContain('fixture-secret');
        }
        await expect(getGoalTaskSource(project, goal, queued.taskName)).rejects.toThrow();
        expect((await new GoalStore(project).get(goal.id)).status).toBe('awaiting_merge');
      },
    );

    it('normalizes a saved PR URL with a trailing slash before enqueue validation', async () => {
      const { runner } = await queuedGoal('prepare', true);
      expect(runner.listPendingTaskItems()).toHaveLength(1);
    });

    it('does not run an agent after the queued goal has completed', async () => {
      const { goal, runner } = await queuedGoal('prepare');
      await new GoalStore(project).update(goal.id, (current) => ({ ...current, status: 'completed',
        completion: { ...current.completion!, targetSha: baseHead } }));
      expect(await runWithWorkerPool(runner, [], 1, project, { provider: 'mock' }, undefined, 10, 'run'))
        .toMatchObject({ success: 0, fail: 1 });
      expect(mocks.workflow).not.toHaveBeenCalled();
      expect(runner.listTaskStateItems()[0]?.completion?.success).toBe(false);
    });

    it.each(['uncommitted', 'staged', 'unpushed', 'untracked-hidden-by-config'] as const)('keeps %s changes after completion until explicitly discarded', async (kind) => {
      const { goal, runner, queued } = await queuedGoal('prepare');
      let clone = '';
      mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
        clone = request.cwd;
        writeFileSync(join(clone, 'unpublished.txt'), 'retain this result\n');
        if (kind === 'staged') git(clone, 'add', 'unpublished.txt');
        if (kind === 'unpushed') {
          git(clone, 'config', 'user.name', 'Merge Worker');
          git(clone, 'config', 'user.email', 'merge@example.com');
          git(clone, 'add', 'unpublished.txt'); git(clone, 'commit', '-m', 'unpublished work');
        }
        return { success: true };
      });
      expect(await runWithWorkerPool(runner, [], 1, project, { provider: 'mock' }, undefined, 10, 'run'))
        .toMatchObject({ success: 1, fail: 0 });
      expect(readFileSync(join(clone, 'unpublished.txt'), 'utf8')).toBe('retain this result\n');
      expect(runner.listAllTaskItems()[0]?.worktreePath).toBe(clone);
      if (kind === 'untracked-hidden-by-config') {
        git(clone, 'config', 'status.showUntrackedFiles', 'no');
        expect(git(clone, 'status', '--porcelain')).toBe('');
      }
      const input = { cwd: project, goalId: goal.id, taskName: queued.taskName, reason: '片付け' };
      const signal = new AbortController().signal;
      const before = await new GoalStore(project).get(goal.id);
      expect((await removeTaktGoalTask(input, {}, signal)).isError).toBe(true);
      expect(readFileSync(join(clone, 'unpublished.txt'), 'utf8')).toBe('retain this result\n');
      expect(runner.listAllTaskItems()[0]?.worktreePath).toBe(clone);
      expect(await new GoalStore(project).get(goal.id)).toEqual(before);
      expect((await removeTaktGoalTask({ ...input, discardUnmerged: true }, {}, signal)).isError).toBeUndefined();
      expectPrFileRetained(clone);
      expect(readFileSync(join(clone, 'unpublished.txt'), 'utf8')).toBe('retain this result\n');
      expect(runner.listAllTaskItems()).toHaveLength(0);
      expect((await new GoalStore(project).get(goal.id)).workLog.at(-1)?.summary).toContain('discardUnmerged: true');
    });

    it('removes a retained PR merge clone without discard after its work is published', async () => {
      const { goal, runner, queued } = await queuedGoal('prepare');
      mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
        git(request.cwd, 'config', 'user.name', 'Merge Worker');
        git(request.cwd, 'config', 'user.email', 'merge@example.com');
        writeFileSync(join(request.cwd, 'published.txt'), 'publish this result\n');
        git(request.cwd, 'add', 'published.txt'); git(request.cwd, 'commit', '-m', 'prepared work');
        return { success: true };
      });
      expect(await runWithWorkerPool(runner, [], 1, project, { provider: 'mock' }, undefined, 10, 'run'))
        .toMatchObject({ success: 1, fail: 0 });
      const clone = runner.listAllTaskItems()[0]!.worktreePath!;
      expect(existsSync(clone)).toBe(true);
      git(clone, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
      expect((await removeTaktGoalTask({ cwd: project, goalId: goal.id, taskName: queued.taskName, reason: '片付け' },
        {}, new AbortController().signal)).isError).toBeUndefined();
      expectPrFileRetained(clone);
      expect(readFileSync(join(clone, 'published.txt'), 'utf8')).toBe('publish this result\n');
      expect(runner.listAllTaskItems()).toHaveLength(0);
    });

    it('refreshes a lagging goal before publication and requires verification of the new tip', async () => {
      const { goal } = await queuedGoal('prepare');
      const author = join(root, 'author');
      writeFileSync(join(author, 'remote.txt'), 'new PR result\n');
      git(author, 'add', 'remote.txt'); git(author, 'commit', '-m', 'remote goal work');
      const remoteHead = git(author, 'rev-parse', 'HEAD');
      git(author, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
      await expect(completeGoal(project, goal.id, prHead, 'old evidence', 'approve', undefined,
        { question: true, awaiting_merge: true, completed: true, progress: true, blocked: true, custom: true }, 'Check', 'en')).rejects.toThrow();
      expect(git(project, 'rev-parse', 'feature/pr')).toBe(remoteHead);
      expect((await new GoalStore(project).get(goal.id)).completion?.goalSha).toBe(prHead);
    });

    it('integrates subsequent work on top of the published PR head', async () => {
      const { goal, runner } = await queuedGoal('prepare');
      await new GoalStore(project).update(goal.id, (current) => ({ ...current, status: 'created' }));
      const author = join(root, 'author');
      writeFileSync(join(author, 'remote.txt'), 'remote review change\n');
      git(author, 'add', 'remote.txt'); git(author, 'commit', '-m', 'remote review');
      const remoteHead = git(author, 'rev-parse', 'HEAD'); git(author, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
      git(project, 'branch', 'task-result', prHead);
      const taskSha = git(project, 'commit-tree', `${prHead}^{tree}`, '-p', prHead, '-m', 'subsequent task');
      git(project, 'update-ref', 'refs/heads/task-result', taskSha);
      const task = runner.addTask('subsequent goal work', { goal_id: goal.id, goal_purpose: 'subsequent work', branch: 'task-result' });
      new TaskStore(project).update((current) => ({ tasks: current.tasks.map((item) => item.name === task.name
        ? { ...item, status: 'completed', started_at: new Date().toISOString(), completed_at: new Date().toISOString(), completion: { success: true, interrupted: false, branch: 'task-result', sha: taskSha } } : item) }));
      expect(await integrateGoalTask(project, goal.id, task.name, taskSha, undefined,
        { question: true, awaiting_merge: true, completed: true, progress: true, blocked: true, custom: true }, 'en', false)).toMatchObject({ status: 'merged' });
      const integrated = git(project, 'rev-parse', 'feature/pr');
      expect(git(project, 'merge-base', remoteHead, integrated)).toBe(remoteHead);
      expect(git(project, 'merge-base', taskSha, integrated)).toBe(taskSha);
    });

    it('preserves a locally advanced goal and reports its relationship to origin', async () => {
      const { goal } = await queuedGoal('prepare');
      const localHead = git(project, 'commit-tree', `${prHead}^{tree}`, '-p', prHead, '-m', 'local work');
      git(project, 'update-ref', 'refs/heads/feature/pr', localHead);
      expect(await synchronizeGoalBranch(project, goal.branch, undefined)).toEqual({ status: 'local_ahead', localSha: localHead, remoteSha: prHead });
      expect(git(project, 'rev-parse', 'feature/pr')).toBe(localHead);
    });
  });


  // #294 / PR #309: the product passes the approved fault-injection points it can observe without
  // a real GitHub. The approved design's full table stays with the fault-injection owner.
  function cleanGitEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    delete env.GIT_OBJECT_DIRECTORY;
    delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    delete env.GIT_COMMON_DIR;
    return env;
  }

  function git(cwd: string, ...args: string[]) {
    return execFileSync('git', args, { cwd, env: cleanGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }
  // #294: a fresh swap is looked for next to the saved clone, whichever clone parent the config uses.
  function normalized(dir: string, value: unknown): unknown {
    return JSON.parse(JSON.stringify(value ?? null).split(dir).join('<project>'));
  }

  function expectPrFileRetained(clone: string) {
    expect(existsSync(clone)).toBe(true);
    const before = execFileSync('git', ['show', `${prHead}:code.txt`], { cwd: fork, env: cleanGitEnv() });
    expect(readFileSync(join(clone, 'code.txt'))).toEqual(before);
  }
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.agent.mockResolvedValue({ status: 'done', structuredOutput: { suspicious: false, reason: 'safe', files: [] } });
    mocks.comment.mockReturnValue({ success: true });
    mocks.merge.mockReturnValue({ success: true });
    executedCwd = undefined;
    root = mkdtempSync(join(tmpdir(), 'takt-merge-clone-'));
    project = join(root, 'project');
    fork = join(root, 'fork.git');
    const gitConfig = join(root, 'gitconfig');
    writeFileSync(gitConfig, '');
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    git(root, 'init', '--initial-branch=main', project);
    git(project, 'config', 'user.name', 'Merge Test');
    git(project, 'config', 'user.email', 'merge@example.com');
    writeFileSync(join(project, 'code.txt'), 'base\n');
    git(project, 'add', 'code.txt');
    git(project, 'commit', '-m', 'base');
    baseHead = git(project, 'rev-parse', 'HEAD');
    git(root, 'config', '--file', gitConfig, `url.file://${project}.insteadOf`, 'git@github.com:org/repo.git');
    git(root, 'clone', '--bare', project, fork);
    const author = join(root, 'author');
    git(root, 'clone', fork, author);
    git(author, 'config', 'user.name', 'PR Author');
    git(author, 'config', 'user.email', 'author@example.com');
    git(author, 'checkout', '-b', 'feature/pr');
    writeFileSync(join(author, 'code.txt'), 'PR head\n');
    git(author, 'add', 'code.txt');
    git(author, 'commit', '-m', 'PR change');
    writeFileSync(join(author, 'second.txt'), 'Second PR change\n');
    git(author, 'add', 'second.txt');
    git(author, 'commit', '-m', 'second PR change');
    git(author, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
    prHead = git(author, 'rev-parse', 'HEAD');
    reportPath = join(project, '.takt', 'runs', 'merge-test', 'reports', 'review.md');
    mocks.details.mockReturnValue({ number: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: prHead,
      headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: false });
    mocks.status.mockResolvedValue({ number: 123, headSha: prHead, ci: { finished: true, passed: true },
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: false });
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
      executedCwd = request.cwd;
      expect(request.cwd).not.toBe(project);
      expect(request.projectCwd).toBe(project);
      expect(request.workflowIdentifier).toBe('merge-review-fix-simple');
      expect(git(request.cwd, 'rev-parse', 'HEAD')).toBe(prHead);
      expect(git(request.cwd, 'branch', '--show-current')).toBe('feature/pr');
      expect(git(request.cwd, 'remote', 'get-url', 'origin')).toBe(fork);
      expect(request.prContext).toMatchObject({ prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main' });
      expect(request.prContext?.baseDiffRef).toBeDefined();
      expect(request.prContext?.headDiffRef).toBeDefined();
      const changedFiles = git(request.cwd, 'diff', '--name-only',
        `${request.prContext!.baseDiffRef}...${request.prContext!.headDiffRef}`).split('\n').sort();
      expect(changedFiles).toEqual(['code.txt', 'second.txt']);
      expect(request.runPathsDirectory).toBe(join(project, '.takt', 'runs'));
      mkdirSync(join(project, '.takt', 'runs', 'merge-test', 'reports'), { recursive: true });
      writeFileSync(reportPath, 'Review completed\n');
      return { success: false, reportDirectory: join(project, '.takt', 'runs', 'merge-test', 'reports') };
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  function run() {
    return runMerge({ projectCwd: project, prNumber: 123, concurrency: 1,
      settings: resolveMergeSettings({ workflow: 'merge-review-fix-simple' }) });
  }

  // #294 / PR #309: the approved swap keeps the old clone until the replacement is verified.
  // These tests pin what the product can observe; the approved design's full fault table stays
  // with the fault-injection owner.
  function createFetchedTag(tag: string, annotated = false): { target: string; tagOid: string } {
    const branch = `tag-source-${tag}`;
    git(project, 'checkout', '-b', branch);
    writeFileSync(join(project, `${tag}.txt`), `${tag}\n`);
    git(project, 'add', '--', `${tag}.txt`);
    git(project, 'commit', '-m', `tag source ${tag}`);
    const target = git(project, 'rev-parse', 'HEAD');
    if (annotated) git(project, 'tag', '-a', '-m', `annotate ${tag}`, tag, target);
    else git(project, 'tag', tag, target);
    git(project, 'checkout', 'main');
    git(project, 'branch', '-D', branch);
    return { target, tagOid: git(project, 'rev-parse', `refs/tags/${tag}`) };
  }

  function interruptClonePreparation() {
    const clone = cloneExec.cloneAndIsolateAbortable;
    return vi.spyOn(cloneExec, 'cloneAndIsolateAbortable').mockImplementationOnce(async (...args) => {
      await clone(...args);
      throw new Error('clone preparation interrupted');
    });
  }

  it.each(['skipped_call', 'child_merge', 'failed_child_merge', 'root_merge', 'prepare'] as const)(
    'uses workflow completion and current PR state across workflow calls: %s', async (scenario) => {
      const workflowDirectory = join(project, '.takt', 'workflows');
      mkdirSync(workflowDirectory, { recursive: true });
      const workflow = join(workflowDirectory, 'effect-outcome.yaml');
      const child = join(workflowDirectory, 'effect-child.yaml');
      const mergeStep = [
        '  - name: merge', '    mode: system', '    effects:',
        '      - type: merge_pr', '        pr: 123',
        '    rules:', '      - condition: when(effect.merge.merge_pr.success == true)', '        next: COMPLETE',
        '      - condition: when(true)', '        next: ABORT',
      ];
      writeFileSync(child, ['name: effect-child', 'subworkflow:', '  callable: true', 'initial_step: merge', 'steps:', ...mergeStep].join('\n'));
      const direct = scenario === 'root_merge';
      writeFileSync(workflow, ['name: effect-outcome', `initial_step: ${direct ? 'merge' : 'check'}`, 'steps:',
        ...(direct ? mergeStep : [
          '  - name: check', '    mode: system', '    rules:', '      - condition: when(true)',
          `        next: ${scenario === 'child_merge' || scenario === 'failed_child_merge' ? 'child' : 'COMPLETE'}`,
          '  - name: child', '    kind: workflow_call', `    call: ${child}`,
          '    rules:', '      - condition: COMPLETE', '        next: COMPLETE',
          '      - condition: ABORT', '        next: ABORT',
        ]),
      ].join('\n'));
      const actual = await vi.importActual<typeof import('../features/tasks/execute/workflowExecutionApi.js')>(
        '../features/tasks/execute/workflowExecutionApi.js');
      mocks.workflow.mockImplementation((request: WorkflowExecutionRequest) => actual.runWorkflowExecution({
        ...request, agentOverrides: { provider: 'mock' }, outputMode: 'silent',
      }));
      const merged = scenario === 'child_merge' || scenario === 'root_merge';
      // A merge by another actor must not hide a failed workflow effect.
      mocks.status.mockResolvedValue({ merged: merged || scenario === 'failed_child_merge' });
      mocks.merge.mockReturnValue({ success: scenario !== 'failed_child_merge', error: 'merge failed' });
      const result = await executePrWorkflow({ projectCwd: project, prNumber: 123, workflow,
        until: scenario === 'prepare' ? 'prepare' : 'merge', settings: resolveMergeSettings(undefined) });
      const execution = await mocks.workflow.mock.results[0]!.value;
      expect(execution.success, execution.reason).toBe(scenario !== 'failed_child_merge');
      expect(result.success).toBe(scenario !== 'failed_child_merge');
      expect(result.outcome).toBe(scenario === 'failed_child_merge' ? 'unresolved' : merged ? 'merged' : 'prepared');
      expect(mocks.merge).toHaveBeenCalledTimes(direct || scenario.endsWith('child_merge') ? 1 : 0);
    },
  );

  it.each(['prepare', 'merge'] as const)('preserves ignored video and stash for the finish hook after %s', async until => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    const marker = 'fake'.repeat(8);
    const hook = join(root, 'inspect-clone.cjs');
    const evidence = join(root, 'hook-result.json');
    writeFileSync(hook, [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const clone = process.env.TAKT_FINISH_WORKTREE_PATH;",
      "fs.writeFileSync(process.argv[2], JSON.stringify({clone, video: fs.readFileSync(path.join(clone, 'render.mp4'), 'utf8')}));",
    ].join('\n'));
    mkdirSync(join(project, '.takt'), { recursive: true });
    writeFileSync(join(project, '.takt/config.yaml'), JSON.stringify({ language: 'en', provider: 'mock',
      task_finish_hook: { command: [process.execPath, hook, evidence] } }));
    mocks.workflow.mockImplementation(async ({ cwd }: WorkflowExecutionRequest) => {
      executedCwd = cwd;
      mkdirSync(join(cwd, '.git/info'), { recursive: true });
      const exclude = join(cwd, '.git/info/exclude');
      writeFileSync(exclude, (existsSync(exclude) ? readFileSync(exclude, 'utf8') : '') + '\n*.mp4\n.takt/\n');
      writeFileSync(join(cwd, 'render.mp4'), marker);
      writeFileSync(join(cwd, 'code.txt'), marker);
      git(cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'stash', 'push', '-m', 'retained');
      expect(git(cwd, 'check-ignore', 'render.mp4')).toBe('render.mp4');
      return { success: true };
    });
    mocks.status.mockResolvedValue({ number: 123, headSha: prHead, merged: until === 'merge',
      ci: { finished: true, passed: true }, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED' });
    if (until === 'prepare') {
      const result = await executePrWorkflow({ projectCwd: project, prNumber: 123, until,
        workflow: 'merge-review-fix-simple', settings: resolveMergeSettings(undefined) });
      expect(result.outcome).toBe('prepared');
    } else {
      await import('../app/cli/commands.js');
      const { program } = await import('../app/cli/program.js');
      const init = await import('../app/cli/initialization.js');
      vi.spyOn(init, 'getCliExecutionContext').mockReturnValue({ cwd: project, pipelineMode: false });
      const stdout = vi.spyOn(await import('../shared/ui/index.js'), 'info');
      const prior = process.exitCode;
      try {
        await program.commands.find(command => command.name() === 'merge')!.parseAsync(['123'], { from: 'user' });
        expect(process.exitCode).toBe(0);
        expect(stdout).toHaveBeenCalledWith(`Kept the PR work clone without deleting it: ${executedCwd}`);
      } finally { process.exitCode = prior; }
    }
    expect(new TaskStore(project).read().tasks[0]).toMatchObject({ status: 'completed', worktree_path: executedCwd });
    expect(readFileSync(join(executedCwd!, 'render.mp4'), 'utf8')).toBe(marker);
    expect(git(executedCwd!, 'show', 'stash@{0}:code.txt')).toBe(marker);
    expect(JSON.parse(readFileSync(evidence, 'utf8'))).toEqual({ clone: executedCwd, video: marker });
  });

  it('retries from the post-merge comment and reports merged without executing merge again', async () => {
    const workflow = join(project, 'post-merge.yaml');
    writeFileSync(workflow, [
      'name: post-merge', 'initial_step: merge', 'steps:',
      '  - name: merge', '    mode: system', '    effects:',
      '      - type: merge_pr', '        pr: 123', '    rules:',
      '      - condition: when(effect.merge.merge_pr.success == true)', '        next: comment',
      '      - condition: when(true)', '        next: ABORT',
      '  - name: comment', '    mode: system', '    effects:',
      '      - type: comment_pr', '        pr: 123', '        body: PR merged', '    rules:',
      '      - condition: when(effect.comment.comment_pr.success == true)', '        next: COMPLETE',
      '      - condition: when(true)', '        next: ABORT',
    ].join('\n'));
    const actual = await vi.importActual<typeof import('../features/tasks/execute/workflowExecutionApi.js')>(
      '../features/tasks/execute/workflowExecutionApi.js');
    mocks.workflow.mockImplementation((request: WorkflowExecutionRequest) => actual.runWorkflowExecution({
      ...request, agentOverrides: { provider: 'mock' }, outputMode: 'silent',
    }));
    mocks.merge.mockImplementation(() => {
      mocks.status.mockResolvedValue({ merged: true });
      return { success: true };
    });
    mocks.comment.mockReturnValueOnce({ success: false, error: 'comment unavailable' });

    expect(await runMerge({ projectCwd: project, prNumber: 123, workflow, concurrency: 1,
      settings: resolveMergeSettings(undefined) })).toMatchObject({ exitCode: 1, preparedCount: 0 });
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    expect(runner.listTaskStateItems()[0]?.completion).toMatchObject({ success: false, workflowResult: 'aborted', mergeOutcome: 'unresolved' });
    runner.requeueTask(failed.name, ['failed'], { startStep: 'comment' });
    const claimed = runner.claimNextTasks(1)[0]!;

    const result = await executeRunTaskAndCompleteWithDetails(claimed, runner, project,
      undefined, { outputMode: 'silent' });

    expect(result).toMatchObject({ success: true,
      completion: { success: true, workflowResult: 'completed', mergeOutcome: 'merged' } });
    expect(mocks.workflow.mock.calls[1]![0]).toMatchObject({ startStep: 'comment' });
    expect(mocks.merge).toHaveBeenCalledOnce();
    expect(mocks.comment).toHaveBeenCalledTimes(2);
    expect(runner.listTaskStateItems()[0]).toMatchObject({ status: 'completed',
      completion: { success: true, mergeOutcome: 'merged' } });
  });

  describe('requeued merge preparation', () => {
    const resumePoint: WorkflowResumePoint = {
      version: 2,
      stack: [{ workflow: 'merge-review-fix-simple', workflow_ref: 'merge-review-fix-simple', step: 'review',
        kind: 'agent', occurrence: 2, step_iterations: { sync: 1, resolve_conflicts: 1, review: 2 } }],
      iteration: 7, elapsed_ms: 1234,
      workflow_call_invocations: {}, workflow_step_participations: {},
    };

    function commitFile(cwd: string, path: string, content: string): string {
      writeFileSync(join(cwd, path), content);
      git(cwd, 'add', '--', path);
      git(cwd, 'commit', '-m', `update ${path}`);
      return git(cwd, 'rev-parse', 'HEAD');
    }

    function advancePr(path: string, content: string): void {
      const author = join(root, 'author');
      const head = commitFile(author, path, content);
      git(author, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
      prHead = head;
      mocks.details.mockReturnValue({ number: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: head,
        headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: false });
    }

    function useSameRepository(): void {
      const details = mocks.details.getMockImplementation()!();
      mocks.details.mockReturnValue({ ...details, sameRepository: true });
    }

    async function prepareRetry(editClone: (cwd: string, request: WorkflowExecutionRequest) => void) {
      const execute = mocks.workflow.getMockImplementation()!;
      mocks.workflow.mockImplementationOnce(async (request: WorkflowExecutionRequest) => {
        await execute(request);
        editClone(request.cwd, request);
        throw new Error('review interrupted before push');
      });
      expect(await run()).toMatchObject({ exitCode: 1 });
      const runner = new TaskRunner(project);
      const failed = runner.listFailedTasks()[0]!;
      expect(failed.failure?.error).toBe('review interrupted before push');
      expect(failed.data?.merge_clone_prepared).toBe(true);
      const clone = failed.worktreePath!;
      const localHead = git(clone, 'rev-parse', 'HEAD');
      expect(git(fork, 'rev-parse', 'refs/heads/feature/pr')).toBe(prHead);
      runner.requeueTask(failed.name, ['failed'], { resumePoint });
      const claimed = runner.claimNextTasks(1)[0]!;
      expect(claimed.name).toBe(failed.name);
      expect(claimed.worktreePath).toBe(clone);
      expect(claimed.data?.resume_point).toEqual(resumePoint);
      mocks.workflow.mockClear().mockImplementation(async (request: WorkflowExecutionRequest) => {
        expect(request.cwd).toBe(clone);
        expect(request.resumePoint).toEqual(claimed.data!.resume_point);
        expect(request.startStep).toBeUndefined();
        expect(git(clone, 'merge-base', localHead, 'HEAD')).toBe(localHead);
        expect(git(clone, 'merge-base', prHead, 'HEAD')).toBe(prHead);
        expect(request.prExecutionContext?.headSha).toBe(git(clone, 'rev-parse', 'HEAD'));
        expect(git(clone, 'ls-files', '-u')).toBe('');
        expect(existsSync(join(clone, '.git', 'MERGE_HEAD'))).toBe(false);
        expect(git(fork, 'rev-parse', 'refs/heads/feature/pr')).toBe(prHead);
        return { success: true };
      });
      mocks.status.mockResolvedValue({ merged: true });
      mocks.resolver.mockReset();
      return { runner, claimed, clone, localHead };
    }

    function retry(context: Awaited<ReturnType<typeof prepareRetry>>) {
      return executeRunTaskAndCompleteWithDetails(context.claimed, context.runner, project,
        undefined, { outputMode: 'silent' });
    }

    async function expectContinued(context: Awaited<ReturnType<typeof prepareRetry>>) {
      expect(await retry(context)).toMatchObject({
        success: true, completion: { success: true, mergeOutcome: 'merged', workflowResult: 'completed' },
        runSlug: expect.any(String),
      });
      expect(mocks.workflow).toHaveBeenCalledOnce();
      expect(context.runner.listAllTaskItems().find((task) => task.name === context.claimed.name)?.kind)
        .toBe('completed');
      expect(git(fork, 'rev-parse', 'refs/heads/feature/pr')).toBe(prHead);
    }

    async function expectPreparationFailed(context: Awaited<ReturnType<typeof prepareRetry>>) {
      const result = await retry(context);
      expect(result.success).toBe(false);
      expect(result.failureReason).toEqual(expect.any(String));
      expect(mocks.workflow).not.toHaveBeenCalled();
      const failed = context.runner.listFailedTasks().find((task) => task.name === context.claimed.name)!;
      expect(failed.worktreePath).toBe(context.clone);
      expect(failed.failure?.error).toBe(result.failureReason);
      expect(existsSync(context.clone)).toBe(true);
      expect(git(context.clone, 'rev-parse', 'HEAD')).toBe(context.localHead);
      expect(git(context.clone, 'ls-files', '-u')).toBe('');
      expect(existsSync(join(context.clone, '.git', 'MERGE_HEAD'))).toBe(false);
      expect(git(fork, 'rev-parse', 'refs/heads/feature/pr')).toBe(prHead);
    }

    function resolveConflict(options: Parameters<typeof runSyncConflictResolver>[0]) {
      expect(options.projectCwd).toBe(project);
      expect(options.cwd).not.toBe(project);
      expect(options.abortSignal?.aborted).toBe(false);
      expect(git(options.cwd, 'ls-files', '-u')).toContain('code.txt');
      expect(existsSync(join(options.cwd, '.git', 'MERGE_HEAD'))).toBe(true);
      writeFileSync(join(options.cwd, 'code.txt'), 'local resolution and remote change\n');
      return { persona: 'conflict-resolver', status: 'done', content: 'resolved', timestamp: new Date() };
    }

    it('同じheadなら同じcloneと保存済みの再開位置から継続する', async () => {
      const context = await prepareRetry(() => {});
      await expectContinued(context);
      expect(mocks.resolver).not.toHaveBeenCalled();
    });

    it('未pushのマージコミットを保持し保存済みの再開位置から継続する', async () => {
      const context = await prepareRetry((cwd, request) => {
        request.prMergePushRecorder!.record(prHead, baseHead, request.prExecutionContext!);
        commitFile(project, 'base-work.txt', 'previous base work\n');
        git(cwd, 'fetch', 'base', 'refs/heads/main');
        git(cwd, 'merge', '--no-ff', '--no-edit', 'FETCH_HEAD');
        expect(git(cwd, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
      });
      const execute = mocks.workflow.getMockImplementation()!;
      mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
        expect(git(request.cwd, 'rev-parse', 'HEAD')).toBe(context.localHead);
        expect(readFileSync(join(request.cwd, 'base-work.txt'), 'utf8')).toBe('previous base work\n');
        return execute(request);
      });
      await expectContinued(context);
      expect(mocks.resolver).not.toHaveBeenCalled();
    });

    it('PR側だけが進んだ場合は最新headへfast-forwardして継続する', async () => {
      const context = await prepareRetry(() => {});
      advancePr('remote-only.txt', 'new remote work\n');
      const execute = mocks.workflow.getMockImplementation()!;
      mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
        expect(git(request.cwd, 'rev-parse', 'HEAD')).toBe(prHead);
        expect(readFileSync(join(request.cwd, 'remote-only.txt'), 'utf8')).toBe('new remote work\n');
        return execute(request);
      });
      await expectContinued(context);
      expect(mocks.resolver).not.toHaveBeenCalled();
    });

    it('再試行で取り込んだremote headの履歴が次の再試行前に書き換わったら停止する', async () => {
      const originalRemoteHead = prHead;
      const context = await prepareRetry((cwd) => {
        commitFile(cwd, 'local-only.txt', 'unpushed local work\n');
        commitFile(project, 'base-work.txt', 'unpushed base work\n');
        git(cwd, 'fetch', 'base', 'refs/heads/main');
        git(cwd, 'merge', '--no-ff', '--no-edit', 'FETCH_HEAD');
      });
      advancePr('remote-first.txt', 'first remote update\n');
      const firstRemoteHead = prHead;
      const execute = mocks.workflow.getMockImplementation()!;
      mocks.workflow.mockImplementationOnce(async (request: WorkflowExecutionRequest) => {
        await execute(request);
        expect(readFileSync(join(request.cwd, 'local-only.txt'), 'utf8')).toBe('unpushed local work\n');
        expect(readFileSync(join(request.cwd, 'base-work.txt'), 'utf8')).toBe('unpushed base work\n');
        throw new Error('review interrupted after remote synchronization');
      });
      expect((await retry(context)).success).toBe(false);
      const runner = new TaskRunner(project);
      const failed = runner.listFailedTasks().find((task) => task.name === context.claimed.name)!;
      expect(failed.failure?.error).toBe('review interrupted after remote synchronization');
      expect(failed.data?.merge_known_remote_head_sha).toBe(firstRemoteHead);
      const synchronizedHead = git(context.clone, 'rev-parse', 'HEAD');
      expect(git(context.clone, 'merge-base', context.localHead, synchronizedHead)).toBe(context.localHead);
      expect(git(context.clone, 'merge-base', firstRemoteHead, synchronizedHead)).toBe(firstRemoteHead);
      runner.requeueTask(failed.name, ['failed'], { resumePoint });
      const claimed = runner.claimNextTasks(1)[0]!;
      expect(claimed.data?.merge_known_remote_head_sha).toBe(firstRemoteHead);

      const author = join(root, 'author');
      git(author, 'reset', '--hard', originalRemoteHead);
      prHead = commitFile(author, 'remote-rewrite.txt', 'replacement remote update\n');
      git(author, 'push', '--force', 'origin', 'HEAD:refs/heads/feature/pr');
      mocks.details.mockReturnValue({ number: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: prHead,
        headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: false });
      expect(git(fork, 'merge-base', originalRemoteHead, prHead)).toBe(originalRemoteHead);
      expect(git(fork, 'merge-base', firstRemoteHead, prHead)).not.toBe(firstRemoteHead);
      mocks.workflow.mockClear();
      const result = await executeRunTaskAndCompleteWithDetails(claimed, runner, project,
        undefined, { outputMode: 'silent' });
      expect(result.success).toBe(false);
      expect(mocks.workflow).not.toHaveBeenCalled();
      expect(git(context.clone, 'rev-parse', 'HEAD')).toBe(synchronizedHead);
      expect(runner.listFailedTasks().find((task) => task.name === claimed.name)).toMatchObject({
        worktreePath: context.clone, data: { merge_known_remote_head_sha: firstRemoteHead },
      });
      expect(git(fork, 'rev-parse', 'refs/heads/feature/pr')).toBe(prHead);
    });

    it('分岐したPR headを取り込み双方のコミットと内容を保持する', async () => {
      const context = await prepareRetry((cwd) => { commitFile(cwd, 'local-only.txt', 'unpushed local work\n'); });
      advancePr('remote-only.txt', 'new remote work\n');
      commitFile(project, 'later-base.txt', 'base work after the interrupted run\n');
      git(context.clone, 'config', 'merge.ff', 'only');
      const execute = mocks.workflow.getMockImplementation()!;
      mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
        expect(readFileSync(join(request.cwd, 'local-only.txt'), 'utf8')).toBe('unpushed local work\n');
        expect(readFileSync(join(request.cwd, 'remote-only.txt'), 'utf8')).toBe('new remote work\n');
        expect(existsSync(join(request.cwd, 'later-base.txt'))).toBe(false);
        return execute(request);
      });
      await expectContinued(context);
      expect(mocks.resolver).not.toHaveBeenCalled();
    });

    it('分岐したheadの衝突をAIが編集した後に検証してマージを完了する', async () => {
      const context = await prepareRetry((cwd) => { commitFile(cwd, 'code.txt', 'local resolution\n'); });
      advancePr('code.txt', 'remote change\n');
      useSameRepository();
      mocks.resolver.mockImplementation(resolveConflict);
      const execute = mocks.workflow.getMockImplementation()!;
      mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
        expect(readFileSync(join(request.cwd, 'code.txt'), 'utf8')).toBe('local resolution and remote change\n');
        return execute(request);
      });
      await expectContinued(context);
      expect(mocks.resolver).toHaveBeenCalledOnce();
      expect(mocks.resolver.mock.calls[0]![0]).toMatchObject({ cwd: context.clone, projectCwd: project,
        abortSignal: mocks.workflow.mock.calls[0]![0].abortSignal });
    });

    it.each(['error response', 'exception', 'unresolved markers'] as const)(
      'AIの%sではworkflowを開始せず失敗を保存し今回のマージを中止する', async (failure) => {
        const context = await prepareRetry((cwd) => { commitFile(cwd, 'code.txt', 'local resolution\n'); });
        advancePr('code.txt', 'remote change\n');
        useSameRepository();
        mocks.resolver.mockImplementation((options: Parameters<typeof runSyncConflictResolver>[0]) => {
          expect(git(options.cwd, 'ls-files', '-u')).toContain('code.txt');
          if (failure === 'exception') throw new Error('resolver unavailable');
          return { persona: 'conflict-resolver', status: failure === 'error response' ? 'error' : 'done',
            content: '', error: failure === 'error response' ? 'resolver failed' : undefined, timestamp: new Date() };
        });
        await expectPreparationFailed(context);
        expect(mocks.resolver).toHaveBeenCalledOnce();
        expect(readFileSync(join(context.clone, 'code.txt'), 'utf8')).toBe('local resolution\n');
      });

    it('メタデータ取得後にPR headが動いたらfetch結果を拒否する', async () => {
      const context = await prepareRetry(() => {});
      const snapshot = mocks.details.getMockImplementation()!;
      mocks.details.mockImplementationOnce(() => {
        const details = snapshot();
        advancePr('remote-only.txt', 'head moved during fetch\n');
        return details;
      });
      await expectPreparationFailed(context);
      expect(mocks.resolver).not.toHaveBeenCalled();
    });

    it('AI解消中にPR headがさらに動いたらworkflowを開始しない', async () => {
      const context = await prepareRetry((cwd) => { commitFile(cwd, 'code.txt', 'local resolution\n'); });
      advancePr('code.txt', 'remote change\n');
      useSameRepository();
      mocks.resolver.mockImplementation((options: Parameters<typeof runSyncConflictResolver>[0]) => {
        const response = resolveConflict(options);
        advancePr('later.txt', 'head moved during AI resolution\n');
        return response;
      });
      const result = await retry(context);
      expect(mocks.resolver).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ success: false, failureReason: expect.any(String) });
      expect(mocks.workflow).not.toHaveBeenCalled();
      expect(context.runner.listFailedTasks().find((task) => task.name === context.claimed.name)?.failure?.error)
        .toBe(result.failureReason);
      expect(git(context.clone, 'merge-base', context.localHead, 'HEAD')).toBe(context.localHead);
      expect(git(fork, 'rev-parse', 'refs/heads/feature/pr')).toBe(prHead);
    });

    it('forkの衝突はAI解消前に停止してマージを中止する', async () => {
      const context = await prepareRetry((cwd) => { commitFile(cwd, 'code.txt', 'local resolution\n'); });
      advancePr('code.txt', 'remote change\n');
      await expectPreparationFailed(context);
      expect(mocks.resolver).not.toHaveBeenCalled();
    });

    it('force-pushで削除されたremote履歴を再導入せず停止する', async () => {
      const context = await prepareRetry((cwd) => { commitFile(cwd, 'local-only.txt', 'local work\n'); });
      const author = join(root, 'author');
      git(author, 'reset', '--hard', baseHead);
      prHead = commitFile(author, 'replacement.txt', 'replacement\n');
      git(author, 'push', '--force', 'origin', 'HEAD:refs/heads/feature/pr');
      mocks.details.mockReturnValue({ number: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: prHead,
        headRepositoryUrl: fork, headRepositoryPushUrls: [fork], sameRepository: false });
      await expectPreparationFailed(context);
      expect(mocks.resolver).not.toHaveBeenCalled();
    });

    it('取り込んだforkの変更を脅威検査し拒否時はworkflowを開始しない', async () => {
      const context = await prepareRetry((cwd) => { commitFile(cwd, 'local-only.txt', 'unpushed local work\n'); });
      advancePr('remote-only.txt', 'new remote work\n');
      const check = vi.spyOn(threatCheck, 'checkForkThreats').mockImplementation(async (options) => {
        expect(options.cwd).toBe(context.clone);
        expect(git(options.cwd, 'merge-base', prHead, 'HEAD')).toBe(prHead);
        expect(git(options.cwd, 'merge-base', context.localHead, 'HEAD')).toBe(context.localHead);
        return { passed: false, comment: 'review required' };
      });
      expect(await retry(context)).toMatchObject({
        success: false, completion: { success: false, mergeOutcome: 'unresolved', workflowResult: 'aborted' },
      });
      expect(check).toHaveBeenCalledOnce();
      expect(mocks.workflow).not.toHaveBeenCalled();
      expect(mocks.comment).toHaveBeenCalledOnce();
      expect(context.runner.listFailedTasks().some((task) => task.name === context.claimed.name)).toBe(true);
    });

    it.each(['PR number', 'head branch', 'clone branch', 'origin remote', 'base remote'] as const)(
      '%sが別の識別情報なら同期とworkflowを開始しない', async (identity) => {
        const context = await prepareRetry(() => {});
        if (identity === 'PR number' || identity === 'head branch') {
          const details = mocks.details.getMockImplementation()!();
          mocks.details.mockReturnValue({ ...details,
            ...(identity === 'PR number' ? { number: 456 } : { headBranch: 'other/pr' }) });
        } else if (identity === 'clone branch') {
          git(context.clone, 'checkout', '-b', 'other/pr');
        } else {
          git(context.clone, 'remote', 'set-url', identity === 'origin remote' ? 'origin' : 'base', join(root, 'other.git'));
        }
        const fetch = vi.spyOn(cloneExec, 'runGitCommandAbortable');
        await expectPreparationFailed(context);
        expect(fetch.mock.calls.filter(([, args]) => args[0] === 'fetch')).toEqual([]);
        expect(mocks.resolver).not.toHaveBeenCalled();
      });
    });

  it.each(['Requeue', 'Retry'])('%sでもCLIの実行並列数から決まる取り込み直し上限を設定変更後まで保持する', async (mode) => {
    mkdirSync(join(project, '.takt'), { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\nmerge:\n  concurrency: 2\n');
    const execute = mocks.workflow.getMockImplementation()!;
    const limits: unknown[] = [];
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
      const config = normalizeWorkflowConfig({ name: 'sync-observation', initial_step: 'sync', steps: [
        { name: 'sync', mode: 'system', effects: [{ type: 'sync_with_root', pr: 123 }],
          rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
      ] }, project);
      const state = createInitialState(config, { provider: 'mock', projectCwd: project });
      state.stepIterations.set('sync', 1);
      const service = createDefaultSystemStepServices({ cwd: request.cwd, projectCwd: project, task: request.task,
        prExecutionContext: request.prExecutionContext, prGitOperations: request.prGitOperations });
      const result = await service.executeEffect({ type: 'sync_with_root', pr: 123 }, { pr: 123 }, state);
      expect(result).toMatchObject({ success: true, failed: false });
      limits.push(result.resyncLimit);
      return execute(request);
    });
    await runMerge({ projectCwd: project, prNumber: 123, concurrency: 5,
      settings: resolveMergeSettings({ workflow: 'merge-review-fix-simple', concurrency: 2 }) });
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\nmerge:\n  concurrency: 3\n');
    if (mode === 'Requeue') {
      runner.requeueTask(failed.name, ['failed']);
    } else {
      await persistFailedTaskRetry({ task: failed, projectDir: project, worktreePath: failed.worktreePath!,
        startStep: undefined, retryNote: undefined, resumePoint: undefined, workflow: undefined,
        taskDir: undefined, sourceRunSlug: null, restartPoint: undefined });
    }
    const claimed = runner.claimNextTasks(1)[0]!;
    await executePersistedPrMergeTask(claimed, runner, project);
    expect(mocks.workflow).toHaveBeenCalledTimes(2);
    expect(limits).toEqual([4, 4]);
    expect(mocks.workflow.mock.calls[1]![0].cwd).toBe(failed.worktreePath);
  });
  it.each(['verified', 'unknown ownership'] as const)('runs retirement without printing the %s notice in silent mode', async shape => {
    const taskModule = await import('../infra/task/index.js');
    const retire = vi.spyOn(taskModule, 'retireClone');
    if (shape === 'unknown ownership') retire.mockReturnValue({ outcome: 'kept-ownership-unknown' });
    const info = vi.spyOn(await import('../shared/ui/index.js'), 'info');
    mocks.workflow.mockResolvedValueOnce({ success: true });
    mocks.status.mockResolvedValue({ merged: true });
    const result = await executePrWorkflow({ projectCwd: project, prNumber: 123,
      workflow: 'merge-review-fix-simple', settings: resolveMergeSettings(undefined), display: { outputMode: 'silent' } });
    expect(result.success).toBe(true);
    expect(retire).toHaveBeenCalledOnce();
    expect(retire.mock.results[0]?.value).toMatchObject(shape === 'verified'
      ? { outcome: 'kept', location: { verified: true } } : { outcome: 'kept-ownership-unknown' });
    expect(info).not.toHaveBeenCalledWith(expect.stringMatching(/kept|残し|保持/i));
  });

  it('relays only child warning progress during a silent linked merge and preserves the merge result', async () => {
    mkdirSync(join(project, '.takt'), { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'), 'merge:\n  auto_start: true\n  workflow: merge-review-fix-simple\n');
    const warning = { type: 'progress', level: 'warn', message: 'merge trace failed' } as const;
    mocks.workflow.mockImplementationOnce(async (request: WorkflowExecutionRequest) => {
      await request.eventSink?.({ type: 'run_started', runDirectory: request.cwd, reportDirectory: request.cwd, ndjsonLogPath: 'log' });
      await request.eventSink?.({ type: 'output', outputType: 'text', message: warning.message });
      await request.eventSink?.({ type: 'progress', message: 'ordinary progress' });
      await request.eventSink?.(warning);
      await request.eventSink?.({ type: 'completed', success: true });
      return { success: true };
    });
    mocks.status.mockResolvedValue({ merged: true });
    const events: WorkflowExecutionEvent[] = [];
    await runLinkedMergeSafely(project, 'https://github.com/org/repo/pull/123', undefined, {
      outputMode: 'silent', eventSink: (event) => { events.push(event); },
    });
    expect(mocks.workflow).toHaveBeenCalledOnce();
    expect(events).toEqual([warning]);
    expect(new TaskRunner(project).listAllTaskItems().filter((task) => task.kind === 'completed')).toHaveLength(1);
  });

  it('同秒の再投入でもプロジェクト側の既存runを避け、保存値とtaskSpecを同じslugで実行する', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-02-16T01:02:03.000Z'));
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const execute = mocks.workflow.getMockImplementation()!;
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
      expect(request.taskSpec).toBeDefined();
      expect(request.taskSpec!.runSlug).toBe(request.reportDirName);
      stageTaskSpecForExecution(request.taskSpec!, buildRunPaths(project, request.reportDirName!));
      return execute(request);
    });
    await run();
    const runner = new TaskRunner(project);
    const first = runner.listFailedTasks()[0]!;
    expect(first.runSlug).toContain(`-${first.name}-`);
    expect(existsSync(buildRunPaths(project, first.runSlug!).runRootAbs)).toBe(true);
    expect(existsSync(buildRunPaths(first.worktreePath!, first.runSlug!).runRootAbs)).toBe(false);
    runner.requeueTask(first.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;

    await executePersistedPrMergeTask(claimed, runner, project);

    const resumed = runner.listFailedTasks()[0]!;
    const request = mocks.workflow.mock.calls[1]![0] as WorkflowExecutionRequest;
    expect(resumed.runSlug).toBe(`${first.runSlug}-2`);
    expect(request.reportDirName).toBe(resumed.runSlug);
    expect(request.resumeSource?.sourceRunSlug).toBe(first.runSlug);
    expect(request.task).toBe(request.taskSpec!.taskPrompt);
    expect(readFileSync(buildRunPaths(project, resumed.runSlug!).contextTaskOrderAbs, 'utf8'))
      .toBe(readFileSync(join(project, resumed.taskDir!, 'order.md'), 'utf8'));
  });
  it('passes the saved source checkpoint to a selected restart when source run metadata has no resume point', async () => {
    await run();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const sourceResumePoint: WorkflowResumePoint = {
      version: 2,
      stack: [{ workflow: 'merge-review-fix-simple', workflow_ref: 'merge-review-fix-simple', step: 'sync',
        kind: 'agent', occurrence: 1 }],
      iteration: 3,
      elapsed_ms: 100,
      workflow_call_invocations: {},
      workflow_step_participations: {},
    };
    runner.requeueTask(failed.name, ['failed'], {
      restartPoint: {
        stack: [{ workflow: 'merge-review-fix-simple', workflow_ref: 'merge-review-fix-simple', step: 'review', kind: 'agent' }],
      },
      sourceResumePoint,
    });
    const claimed = runner.claimNextTasks(1)[0]!;
    expect(existsSync(buildRunPaths(project, failed.runSlug!).runRootAbs)).toBe(false);
    mocks.status.mockResolvedValue({ merged: true });

    await executePersistedPrMergeTask(claimed, runner, project);

    const request = mocks.workflow.mock.calls[1]![0] as WorkflowExecutionRequest;
    expect(request.restartPoint).toEqual(claimed.data?.restart_point);
    expect(request.resumePoint).toBeUndefined();
    expect(request.sourceResumePoint).toEqual(sourceResumePoint);
  });
  it('creates the real merge source and lets agents read delivered instructions from project context after resume', async () => {
    const threatAgent = mocks.agent.getMockImplementation()!;
    mocks.agent.mockImplementation((...args: Parameters<typeof runAgent>) =>
      args[2]?.workflowMeta?.workflowName === 'tell-merge' ? runAgent(...args) : threatAgent(...args));
    const workflow = join(project, 'tell-merge.yaml');
    writeFileSync(workflow, [
      'name: tell-merge', 'max_steps: 5', 'initial_step: review', 'steps:',
      '  - name: review', '    instruction: Read the primary spec.',
      '    rules:', '      - condition: done', '        next: COMPLETE',
    ].join('\n'));
    const actual = await vi.importActual<typeof import('../features/tasks/execute/workflowExecutionApi.js')>(
      '../features/tasks/execute/workflowExecutionApi.js',
    );
    mocks.workflow.mockImplementation((request: WorkflowExecutionRequest) => actual.runWorkflowExecution({
      ...request, agentOverrides: { provider: 'mock' }, outputMode: 'silent',
    }));
    const content = 'merge の再開後も保存した指示を読む';
    const reads: string[] = [];
    let issued = false;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: persona ?? '', userInstruction: instruction });
      options.onDispatch?.(options.permissionMode);
      if (!issued) {
        const orderRef = instruction.match(/Primary spec: `([^`]+)`/)![1]!;
        reads.push(readFileSync(join(options.cwd!, orderRef), 'utf8'));
        issued = true;
        const running = new TaskRunner(project).listTaskStateItems().find((task) => task.kind === 'running')!;
        const source = join(project, running.taskDir!, 'order.md');
        expect(readFileSync(source, 'utf8')).toMatch(/^Evaluate pull request #123 using this workflow\./);
        await issueTellableRunningTask(project, running.runSlug!, content);
        expect(readFileSync(source, 'utf8')).not.toContain(content);
        return { persona: persona ?? 'reviewer', status: 'done', content: 'done',
          sessionId: 'merge-session', timestamp: new Date() };
      }
      expect(options.sessionId).toBe('merge-session');
      return { persona: persona ?? 'reviewer', status: 'error', content: 'failed',
        error: 'failure after delivery', timestamp: new Date() };
    });
    await executePrWorkflow({ projectCwd: project, prNumber: 123, workflow, until: 'prepare',
      settings: resolveMergeSettings(undefined) });
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const originalSpecDir = failed.taskDir;
    const workflowResult = await mocks.workflow.mock.results[0]!.value as Awaited<ReturnType<typeof actual.runWorkflowExecution>>;
    expect(new LiveInterventionFileStore(project, failed.runSlug!).read().deliveredSameSession, workflowResult.reason).toBe(1);
    expect(reads[0]).not.toContain(content);
    expect(readFileSync(buildRunPaths(project, failed.runSlug!).contextTaskOrderAbs, 'utf8')).toContain(content);
    expect(existsSync(buildRunPaths(failed.worktreePath!, failed.runSlug!).contextTaskAbs)).toBe(false);
    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: persona ?? '', userInstruction: instruction });
      options.onDispatch?.(options.permissionMode);
      const ref = instruction.match(/Primary spec: `([^`]+)`/)![1]!;
      reads.push(readFileSync(join(options.cwd!, ref), 'utf8'));
      return { persona: persona ?? 'reviewer', status: 'done', content: 'done', timestamp: new Date() };
    });
    await executePersistedPrMergeTask(claimed, runner, project);
    expect(reads.at(-1)).toContain(content);
    const resumed = runner.listTaskStateItems().find((task) => task.name === failed.name)!;
    expect(resumed.status).toBe('completed');
    expect(resumed.completion).toMatchObject({ success: true, mergeOutcome: 'prepared' });
    expect(resumed.taskDir).toBe(originalSpecDir);
    expect(resumed.runSlug).not.toBe(failed.runSlug);
    expect(readFileSync(buildRunPaths(project, resumed.runSlug!).contextTaskOrderAbs, 'utf8')).toContain(content);
  });
  it('forkのheadを専用cloneで実行しABORTならcloneを保持する', async () => {
    const result = await run();
    expect(mocks.workflow).toHaveBeenCalledOnce();
    expect(executedCwd).toBeDefined();
    expect(existsSync(executedCwd!)).toBe(true);
    expect(readFileSync(reportPath, 'utf8')).toBe('Review completed\n');
    expect(git(project, 'rev-parse', 'HEAD')).toBe(baseHead);
    expect(readFileSync(join(project, 'code.txt'), 'utf8')).toBe('base\n');
    expect(result).toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    expect(mocks.status).toHaveBeenCalled();
  });

  it('workflow例外後もcloneとrootのreportを保持する', async () => {
    const execute = mocks.workflow.getMockImplementation()!;
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => {
      await execute(request);
      throw new Error('review failed');
    });
    expect(await run()).toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    expect(executedCwd).toBeDefined();
    expect(existsSync(executedCwd!)).toBe(true);
    expect(existsSync(reportPath)).toBe(true);
    expect(git(project, 'rev-parse', 'HEAD')).toBe(baseHead);
  });

  it('workflow成功だけではなくPRの実際のmerged状態を集計する', async () => {
    const execute = mocks.workflow.getMockImplementation()!;
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => ({ ...await execute(request), success: true }));
    mocks.status.mockResolvedValue({ number: 123, headSha: prHead, ci: { finished: true, passed: true },
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: true });
    expect(await run()).toMatchObject({ processedCount: 1, mergedCount: 1, exitCode: 0 });
    expectPrFileRetained(executedCwd!);
  });

  it('失敗後の新規mergeは別タスクとcloneを作り、listのRequeueは元のcloneを再開する', async () => {
    expect(await run()).toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    expect(failed.data?.merge_task).toBe(true);
    expect(failed.worktreePath).toBe(executedCwd);
    expect(existsSync(failed.worktreePath!)).toBe(true);
    const oldCloneNote = join(failed.worktreePath!, 'old-clone-note.txt');
    writeFileSync(oldCloneNote, 'preserve old clone\n');
    expect(await run()).toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    const fresh = runner.listFailedTasks().find((item) => item.name !== failed.name)!;
    expect(fresh.name).not.toBe(failed.name);
    expect(fresh.worktreePath).not.toBe(failed.worktreePath);
    expect(fresh.worktreePath).toBe(executedCwd);
    expect(existsSync(fresh.worktreePath!)).toBe(true);
    expect(readFileSync(oldCloneNote, 'utf8')).toBe('preserve old clone\n');
    rmSync(oldCloneNote);

    runner.requeueTask(failed.name, ['failed']);
    await expect(executePrWorkflow({ projectCwd: project, prNumber: 123,
      workflow: 'merge-review-fix-simple', settings: resolveMergeSettings(undefined) }))
      .rejects.toThrow('Active task target already exists');
    const claimed = runner.claimNextTasks(1)[0]!;
    expect(claimed.resumeMode).toBe('requeue');
    expect(claimed.name).toBe(failed.name);
    expect(claimed.worktreePath).toBe(failed.worktreePath);
    mocks.status.mockResolvedValue({ number: 123, headSha: prHead, ci: { finished: true, passed: true },
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: true });
    const execute = mocks.workflow.getMockImplementation()!;
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => ({ ...await execute(request), success: true }));
    expect(await executePersistedPrMergeTask(claimed, runner, project)).toMatchObject({ success: true, merged: true, outcome: 'merged' });
    expectPrFileRetained(failed.worktreePath!);
    expect(existsSync(fresh.worktreePath!)).toBe(true);
    const completed = runner.listAllTaskItems().find((task) => task.name === failed.name);
    expect(completed).toMatchObject({ kind: 'completed' });
    expect(completed?.worktreePath).toBe(failed.worktreePath);
  });

  it('clone準備中断後は変更のない未完成cloneだけを作り直して再開する', async () => {
    const clone = cloneExec.cloneAndIsolateAbortable;
    const interrupted = vi.spyOn(cloneExec, 'cloneAndIsolateAbortable').mockImplementationOnce(async (...args) => {
      await clone(...args);
      throw new Error('clone preparation interrupted');
    });
    expect(await run()).toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    interrupted.mockRestore();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    expect(failed.data?.merge_clone_prepared).toBe(false);
    expect(existsSync(failed.worktreePath!)).toBe(true);
    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    mocks.status.mockResolvedValue({ number: 123, headSha: prHead, ci: { finished: true, passed: true },
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: true });
    const execute = mocks.workflow.getMockImplementation()!;
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => ({ ...await execute(request), success: true }));
    expect(await executePersistedPrMergeTask(claimed, runner, project)).toMatchObject({ success: true, merged: true, outcome: 'merged' });
    expectPrFileRetained(failed.worktreePath!);
  });

  it.each([
    [false, 'fetch'], [false, 'push'], [true, 'fetch'], [true, 'push'],
  ] as const)('passes installed clone Git to the retry workflow (prepared=%s, operation=%s)', async (prepared, operation) => {
    const clone = cloneExec.cloneAndIsolateAbortable;
    const cloneSpy = vi.spyOn(cloneExec, 'cloneAndIsolateAbortable');
    if (!prepared) {
      cloneSpy.mockImplementationOnce(async (...args) => {
        await clone(...args);
        throw new Error('clone preparation interrupted');
      });
    }
    expect(await run()).toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    cloneSpy.mockClear();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    expect(failed.data?.merge_clone_prepared).toBe(prepared);
    expect(existsSync(failed.worktreePath!)).toBe(true);
    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    mocks.status.mockResolvedValue({ number: 123, headSha: prHead, ci: { finished: true, passed: true },
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: true });
    const execute = mocks.workflow.getMockImplementation()!;
    const downstreamGit = vi.fn();
    const fetchRef = 'refs/heads/feature/pr';
    const pushRef = 'HEAD:refs/heads/feature/pr';
    mocks.workflow.mockImplementationOnce(async (request: WorkflowExecutionRequest) => {
      const previous = await execute(request);
      expect(readFileSync(reportPath, 'utf8')).toBe('Review completed\n');
      expect(request.cwd).toBe(failed.worktreePath);
      const gitCommand = vi.spyOn(cloneExec, 'runGitCommandAbortable').mockImplementation(async (cwd, args) => {
        downstreamGit(cwd, args);
        return { stdout: '', stderr: '' };
      });
      try {
        if (operation === 'fetch') await request.prGitOperations!.fetch('origin', fetchRef);
        else await request.prGitOperations!.push(pushRef);
      } finally {
        gitCommand.mockRestore();
      }
      return { ...previous, success: true };
    });
    const expectedArgs = operation === 'fetch' ? ['fetch', '--force', fork, fetchRef] : ['push', fork, pushRef];
    expect(await executePersistedPrMergeTask(claimed, runner, project)).toMatchObject({ success: true, merged: true, outcome: 'merged' });
    expect(downstreamGit.mock.calls).toEqual([[failed.worktreePath, expectedArgs]]);
    if (prepared) expect(cloneSpy).not.toHaveBeenCalled();
    expectPrFileRetained(failed.worktreePath!);
  });

  it('clone作成前の失敗でもlist用の再試行準備とRequeueから再開できる', async () => {
    const workflowDir = join(project, '.takt', 'workflows');
    mkdirSync(workflowDir, { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\n');
    writeFileSync(join(workflowDir, 'merge-review-fix-simple.yaml'),
      'name: merge-review-fix-simple\ninitial_step: review\nmax_steps: 1\nsteps:\n  - name: review\n    instruction: "{task}"\n');
    const interrupted = vi.spyOn(cloneExec, 'cloneAndIsolateAbortable')
      .mockRejectedValueOnce(new Error('clone unavailable'));
    expect(await run()).toMatchObject({ processedCount: 1, mergedCount: 0, exitCode: 1 });
    interrupted.mockRestore();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    expect(failed.data?.merge_clone_prepared).toBe(false);
    expect(existsSync(failed.worktreePath!)).toBe(false);
    const preparation = prepareFailedTaskRetry(failed, project);
    expect(preparation).toMatchObject({ interactionCwd: project, runsBaseDir: project,
      worktreePath: failed.worktreePath });
    await persistFailedTaskRetry({ task: failed, projectDir: project, worktreePath: failed.worktreePath!,
      startStep: undefined, retryNote: undefined, resumePoint: undefined, workflow: undefined,
      taskDir: undefined, sourceRunSlug: preparation.matchedRunSlug, restartPoint: undefined });
    const claimed = runner.claimNextTasks(1)[0]!;
    mocks.status.mockResolvedValue({ number: 123, headSha: prHead, ci: { finished: true, passed: true },
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: true });
    const execute = mocks.workflow.getMockImplementation()!;
    mocks.workflow.mockImplementation(async (request: WorkflowExecutionRequest) => ({ ...await execute(request), success: true }));
    expect(await executePersistedPrMergeTask(claimed, runner, project)).toMatchObject({ success: true, merged: true, outcome: 'merged' });
  });

  it('別forkの同名head branchは許可し同番号PRと同repoの同名branchは拒否する', () => {
    const runner = new TaskRunner(project);
    const start = (number: number, repository: string) => runner.startPrMergeTask({
      prNumber: number, headBranch: 'main', baseBranch: 'main', headSha: prHead,
      headRepositoryUrl: repository, headRepositoryPushUrls: [repository],
      workflow: 'merge-review-fix-simple', method: 'squash', worktreePath: join(root, `clone-${number}-${repository.length}`),
      threatCheckMaxDiffBytes: 1000,
    });
    start(123, '/fork-one');
    expect(() => start(124, '/fork-two')).not.toThrow();
    expect(() => start(123, '/fork-three')).toThrow('Active task target already exists');
    expect(() => start(125, '/fork-one')).toThrow('Active task target already exists');
  });

  it('新規mergeが実行中なら旧失敗タスクのRequeueとRetryを拒否する', async () => {
    expect(await run()).toMatchObject({ exitCode: 1 });
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const active = runner.startPrMergeTask({
      prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: prHead,
      headRepositoryUrl: fork, headRepositoryPushUrls: [fork],
      workflow: 'merge-review-fix-simple', method: 'squash', worktreePath: join(root, 'active-clone'),
      threatCheckMaxDiffBytes: 1000,
    });
    expect(() => runner.requeueTask(failed.name, ['failed']))
      .toThrow('Active task target already exists');
    expect(() => runner.startReExecution(failed.name, ['failed'], 'retry'))
      .toThrow('Active task target already exists');
    expect(runner.listFailedTasks().some((task) => task.name === failed.name)).toBe(true);
    expect(runner.listAllTaskItems().some((task) => task.name === active.name && task.kind === 'running')).toBe(true);
    expect(existsSync(failed.worktreePath!)).toBe(true);
  });

  it('未完成cloneに利用者の変更がある場合は再作成せず保持する', async () => {
    const clone = cloneExec.cloneAndIsolateAbortable;
    const interrupted = vi.spyOn(cloneExec, 'cloneAndIsolateAbortable').mockImplementationOnce(async (...args) => {
      await clone(...args);
      throw new Error('clone preparation interrupted');
    });
    expect(await run()).toMatchObject({ exitCode: 1 });
    interrupted.mockRestore();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const localFile = join(failed.worktreePath!, 'local-note.txt');
    writeFileSync(localFile, 'keep this\n');
    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    // The clone is held and reported through the attempt's saved failure; the user's file stays.
    const outcome = await executePersistedPrMergeTask(claimed, runner, project)
      .then((value) => ({ result: value, text: JSON.stringify(value) }),
        (error: unknown) => ({ error: String(error), text: String(error) }));
    const savedFailure = runner.listTaskStateItems().find((task) => task.name === failed.name)?.failure?.error ?? '';
    expect(`${outcome.text} ${savedFailure}`).toMatch(/Incomplete PR merge clone has local changes/u);
    expect(readFileSync(localFile, 'utf8')).toBe('keep this\n');
  });

  // #294: a clean worktree says nothing about stashed work or commits reachable only from another ref.
  it.each([
    ['stash', 'stash-only history'],
    ['branch', 'branch-only history'],
  ] as const)('未完成cloneの%sが固有の履歴を持つ場合は再作成せず保持する', async (kind, marker) => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    const clone = cloneExec.cloneAndIsolateAbortable;
    const interrupted = vi.spyOn(cloneExec, 'cloneAndIsolateAbortable').mockImplementationOnce(async (...args) => {
      await clone(...args);
      throw new Error('clone preparation interrupted');
    });
    expect(await run()).toMatchObject({ exitCode: 1 });
    interrupted.mockRestore();
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    const localClone = failed.worktreePath!;
    const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];
    let retainedSha: string;
    if (kind === 'stash') {
      writeFileSync(join(localClone, 'stash-note.txt'), `${marker}\n`);
      git(localClone, ...identity, 'add', '--', 'stash-note.txt');
      git(localClone, ...identity, 'stash', 'push', '-m', marker);
      expect(git(localClone, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
      retainedSha = git(localClone, 'rev-parse', 'refs/stash');
    } else {
      git(localClone, ...identity, 'checkout', '-b', 'local-only');
      writeFileSync(join(localClone, 'branch-note.txt'), `${marker}\n`);
      git(localClone, ...identity, 'add', '--', 'branch-note.txt');
      git(localClone, ...identity, 'commit', '-m', marker);
      retainedSha = git(localClone, 'rev-parse', 'HEAD');
      git(localClone, 'checkout', 'main');
      expect(git(localClone, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
      expect(git(localClone, 'rev-parse', 'HEAD')).toBe(baseHead);
    }

    runner.requeueTask(failed.name, ['failed']);
    const claimed = runner.claimNextTasks(1)[0]!;
    await expect(executePersistedPrMergeTask(claimed, runner, project)).rejects.toThrow();

    expect(existsSync(localClone)).toBe(true);
    if (kind === 'stash') {
      expect(git(localClone, 'rev-parse', 'refs/stash')).toBe(retainedSha);
      expect(git(localClone, 'show', 'refs/stash:stash-note.txt').trim()).toBe(marker);
    } else {
      let branchSha = '';
      try {
        branchSha = git(localClone, 'rev-parse', '--verify', 'refs/heads/local-only');
      } catch {
        branchSha = '';
      }
      expect(branchSha).toBe(retainedSha);
      expect(git(localClone, 'show', 'refs/heads/local-only:branch-note.txt').trim()).toBe(marker);
    }
  });

  describe('clone swap prepared record and gate (#294)', () => {
    async function prepareUnpreparedClone(): Promise<{ runner: TaskRunner; name: string; clonePath: string }> {
      const interrupted = interruptClonePreparation();
      expect(await run()).toMatchObject({ exitCode: 1 });
      interrupted.mockRestore();
      const runner = new TaskRunner(project);
      const failed = runner.listFailedTasks()[0]!;
      expect(failed.data?.merge_clone_prepared).toBe(false);
      const clonePath = failed.worktreePath!;
      runner.requeueTask(failed.name, ['failed']);
      return { runner, name: failed.name, clonePath };
    }

    function savedMergeRecord(name: string) {
      return new TaskStore(project).read().tasks.find((task) => task.name === name)!;
    }

    it('writes prepared and the operation ID together before the workflow starts', async () => {
      vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
      const { runner, name, clonePath } = await prepareUnpreparedClone();
      const claimed = runner.claimNextTasks(1)[0]!;
      const seen: Array<{ prepared?: boolean; operationId?: string }> = [];
      mocks.workflow.mockImplementationOnce(async () => {
        const saved = savedMergeRecord(name);
        seen.push({ prepared: saved.merge_clone_prepared, operationId: saved.merge_clone_prepared_operation_id });
        return { success: true };
      });
      mocks.status.mockResolvedValue({ number: 123, headSha: prHead, ci: { finished: true, passed: true },
        mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: true });
      expect(await executePersistedPrMergeTask(claimed, runner, project)).toMatchObject({ success: true });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.prepared).toBe(true);
      expect(seen[0]?.operationId).toMatch(/^[0-9a-f]{32}$/u);
      expect(git(clonePath, 'rev-parse', 'HEAD')).toBe(prHead);
    });

    it('keeps a clone that still carries an unfinished swap journal before the retry path', async () => {
      vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
      const { runner, name, clonePath } = await prepareUnpreparedClone();
      const operationId = 'b'.repeat(32);
      const { candidatePath, backupPath, journalDirectory } = cloneSwapSibling(clonePath, operationId);
      mkdirSync(journalDirectory);
      writeFileSync(join(journalDirectory, '001.json'), JSON.stringify({
        type: 'start', operationId, projectDir: project, taskName: name, prNumber: 123,
        headBranch: 'feature/pr', headSha: prHead, baseRepositoryUrl: fork,
        cwd: clonePath, candidatePath,
        backupPath, journalDirectory,
        checked: { head: baseHead, refs: '', worktree: '', prHead },
        candidate: { head: prHead, refs: '', worktree: '', prHead },
        git: { headRepositoryUrl: fork, baseRepositoryUrl: fork },
      }));
      writeFileSync(join(journalDirectory, '002.json'),
        JSON.stringify({ type: 'stage', operationId, stage: 'parked' }));
      const claimed = runner.claimNextTasks(1)[0]!;
      const cloneSpy = vi.spyOn(cloneExec, 'cloneAndIsolateAbortable');
      // The resume report is the failure of this attempt; the old clone and the journal stay.
      const result = await executePersistedPrMergeTask(claimed, runner, project);
      expect(result).toMatchObject({ success: false, merged: false, outcome: 'unresolved' });
      expect(JSON.stringify(result)).toMatch(/stopped at parked/u);
      expect(cloneSpy).not.toHaveBeenCalled();
      expect(existsSync(clonePath)).toBe(true);
      expect(savedMergeRecord(name).merge_clone_prepared_operation_id).toBeUndefined();
    });
  });

});
