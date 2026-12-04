// #292 stage 2: per-action outcomes for a partial rerun and a partial multi-destination push. The rerun provider,
// commit/push effect and trial ledger are exercised at their real boundaries; only the Git/GitHub command runner
// and commit effect are stubs. No network, Git remote, or external action is used.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { rerunPrCi } from '../infra/github/pr-ci.js';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import type { PrCiFailure } from '../core/workflow/system/pr-ci.js';
import { readCiRecoveryLedgerForResume } from '../infra/workflow/system/ci-recovery-ledger.js';

const mocks = vi.hoisted(() => ({
  runPrCommand: vi.fn(),
  push: vi.fn(),
  stage: vi.fn(async () => undefined),
  safeEnv: vi.fn(async () => ({})),
  execFileSync: vi.fn(),
  commitEffect: vi.fn(),
}));
vi.mock('../infra/github/pr-command.js', () => ({ runPrCommand: mocks.runPrCommand }));
vi.mock('../infra/task/git.js', () => ({ stageAndCommit: mocks.stage }));
vi.mock('../infra/task/clone-exec.js', () => ({ runGitCommandAbortable: mocks.push }));
vi.mock('../infra/task/git-environment.js', () => ({ buildSafeGitEnvironment: mocks.safeEnv }));
vi.mock('node:child_process', () => ({ execFileSync: mocks.execFileSync }));
vi.mock('../infra/workflow/system/system-pr-code-effects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/workflow/system/system-pr-code-effects.js')>(),
  commitAndPushEffect: mocks.commitEffect,
}));

const headSha = 'a'.repeat(40);
const runUrl = (id: number) => `https://github.com/org/repo/actions/runs/${id}`;

function evidence(ids = [10, 11, 12]): PrCiFailure {
  return { number: 123, headSha, complete: true, unavailable: [],
    checks: ids.map((id) => ({ name: `job-${id}`, run: { id, attempt: 1, headSha, url: runUrl(id) },
      jobs: [{ id: id + 10, name: `job-${id}`, url: `${runUrl(id)}/job/${id + 10}`, log: 'runner outage' }] })) };
}

function serviceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'takt-ci-partial-292-'));
  const runPaths = buildRunPaths(root, 'run');
  const fetchPrStatus = vi.fn(async () => ({ number: 123, headSha, ci: { finished: true, passed: false },
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: false }));
  const rerunPrCiStub = vi.fn();
  const gitProvider = { checkCliStatus: vi.fn(), fetchIssue: vi.fn(), createIssue: vi.fn(), closeIssue: vi.fn(),
    fetchPrReviewComments: vi.fn(), listOpenIssues: vi.fn(), listOpenPrs: vi.fn(), findExistingPr: vi.fn(),
    commentOnPr: vi.fn(), closePr: vi.fn(), mergePr: vi.fn(), fetchPrStatus, rerunPrCi: rerunPrCiStub };
  const service = createDefaultSystemStepServices({ cwd: '/clone', projectCwd: '/project', task: 'Review PR',
    gitProvider, runPaths,
    prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha,
      headRepositoryUrl: '/remote', headRepositoryPushUrls: ['/remote'] } });
  const config = normalizeWorkflowConfig({ name: 'ci-recovery', initial_step: 'wait_ci', max_steps: 5, steps: [
    { name: 'wait_ci', mode: 'system', rules: [{ condition: 'when(true)', next: 'rerun_ci' }] },
    { name: 'rerun_ci', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
    { name: 'push_ci_fix', mode: 'system', effects: [{ type: 'commit_and_push', pr: 123 }],
      rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
  ] }, '/project');
  const state = createInitialState(config, { provider: 'mock', projectCwd: '/project' });
  state.systemContexts.set('wait_ci', { status: { number: 123, headSha, ci: { finished: true, passed: false } } });
  state.structuredOutputs.set('investigate_ci', { verdict: 'external', summary: 'Runner outage confirmed' });
  state.currentStep = 'rerun_ci';
  return { root, runPaths, service, state, rerunPrCiStub, fetchPrStatus };
}

describe('#292 partial send outcomes', () => {
  let roots: string[];

  function createCleanClone(): string {
    const clone = mkdtempSync(join(tmpdir(), 'takt-ci-partial-clone-'));
    roots.push(clone);
    const gitDir = join(clone, '.git');
    mkdirSync(gitDir);
    writeFileSync(join(gitDir, 'index'), '');
    return clone;
  }

  beforeEach(() => {
    roots = [];
    vi.clearAllMocks();
    mocks.execFileSync.mockImplementation((_file: string, args: string[], { cwd }: { cwd: string }) => {
      const gitDir = join(cwd, '.git');
      if (args[0] === 'symbolic-ref' && args[1] === '--short') return 'feature/pr\n';
      if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') return gitDir;
      if (args[0] === 'rev-parse' && args[1] === '--git-path' && args[2]) return join(gitDir, args[2]);
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return `${headSha}\n`;
      if (args[0] === 'ls-files' && args[1] === '-u') return '';
      throw new Error(`unexpected Git command: ${args.join(' ')}`);
    });
  });
  afterEach(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

  it('rerunは3件目を送らずに先頭delivered・失敗unknown・残りnotSentを返す', async () => {
    const rerunCalls: string[] = [];
    mocks.runPrCommand.mockImplementation(async (args: string[]) => {
      if (args[0] === 'run' && args[1] === 'view') {
        const id = Number(args[2]);
        return JSON.stringify({ databaseId: id, url: runUrl(id), headSha, attempt: 1, status: 'completed',
          conclusion: 'failure', jobs: [] });
      }
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 123, headRefOid: headSha });
      if (args[0] === 'run' && args[1] === 'rerun') {
        rerunCalls.push(args[2]!);
        if (args[2] === '11') throw new Error('HTTP 403: rerun denied');
        return '';
      }
      throw new Error(`unexpected command: ${args.join(' ')}`);
    });

    const result = await rerunPrCi(evidence(), '/project');

    expect(result.runOutcomes).toEqual([
      { id: 10, attempt: 1, status: 'delivered' },
      { id: 11, attempt: 1, status: 'unknown' },
      { id: 12, attempt: 1, status: 'notSent' },
    ]);
    expect(rerunCalls).toEqual(['10', '11']);
  });

  it('管理下rerunの結果は台帳の対象別状態へ届き、未確定をconfirmedにしない', async () => {
    const h = serviceFixture();
    roots.push(h.root);
    const outcomes = [
      { id: 10, attempt: 1, status: 'delivered' as const },
      { id: 11, attempt: 1, status: 'unknown' as const },
      { id: 12, attempt: 1, status: 'notSent' as const },
    ];
    h.rerunPrCiStub.mockResolvedValue({ success: false, failed: true, number: 123, headSha,
      runs: [{ id: 10, attempt: 1 }, { id: 11, attempt: 1 }, { id: 12, attempt: 1 }], runOutcomes: outcomes,
      error: 'HTTP 403: rerun denied' });

    const result = await h.service.executeEffect({ type: 'rerun_ci', pr: 123,
      failure: '{context:collect_ci_failure.failure}' }, { type: 'rerun_ci', pr: 123, failure: evidence() }, h.state);
    expect(result).toMatchObject({ success: false, runOutcomes: outcomes });
    const record = (await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' }))!.record;
    expect(record.operations).toMatchObject([{ kind: 'rerun', status: 'unknown' }]);
    // The design needs the delivered/unknown/notSent distinction in the persistent ledger, not only in the result.
    expect(record.operations[0]!.attempts).toEqual([
      { id: 10, attempt: 1, status: 'delivered' },
      { id: 11, attempt: 1, status: 'unknown' },
      { id: 12, attempt: 1, status: 'notSent' },
    ]);

    await h.service.executeEffect({ type: 'rerun_ci', pr: 123,
      failure: '{context:collect_ci_failure.failure}' }, { type: 'rerun_ci', pr: 123, failure: evidence() }, h.state);
    expect(h.rerunPrCiStub).toHaveBeenCalledOnce();
  });

  it('pushは3件目の送信を止め、commit delivered・2件目unknown・3件目notSentを返す', async () => {
    const actual = await vi.importActual<typeof import('../infra/workflow/system/system-pr-code-effects.js')>(
      '../infra/workflow/system/system-pr-code-effects.js');
    const pushed: string[] = [];
    mocks.push.mockImplementation(async (_cwd: string, args: string[]) => {
      pushed.push(args[1]!);
      if (args[1] === '/b') throw new Error('push denied');
    });

    const result = await actual.commitAndPushEffect({ cwd: createCleanClone(), projectCwd: '/project',
      prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha,
        headRepositoryUrl: '/remote', headRepositoryPushUrls: ['/a', '/b', '/c'] } } as never, { pr: 123 });

    expect(result).toMatchObject({ success: false, commitOutcome: { status: 'delivered' },
      pushOutcomes: [
        { destination: '/a', status: 'delivered' },
        { destination: '/b', status: 'unknown' },
        { destination: '/c', status: 'notSent' },
      ] });
    expect(pushed).toEqual(['/a', '/b']);
  });

  it('push部分結果を台帳に保存し、結果不明の受領をconfirmedにしない', async () => {
    const h = serviceFixture();
    roots.push(h.root);
    h.state.currentStep = 'push_ci_fix';
    h.state.structuredOutputs.set('investigate_ci', { verdict: 'defect', summary: 'Fix it' });
    mocks.commitEffect.mockResolvedValue({ success: false, failed: true, error: 'push denied',
      commitOutcome: { status: 'delivered' },
      pushOutcomes: [
        { destination: '/a', status: 'delivered' },
        { destination: '/b', status: 'unknown' },
        { destination: '/c', status: 'notSent' },
      ] });

    expect(await h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state))
      .toMatchObject({ success: false, failed: true });
    const record = (await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' }))!.record;
    expect(record.pushReceipts).toEqual([expect.objectContaining({ status: 'unknown',
      commitStatus: 'delivered', destinations: [
        { destination: '/a', status: 'delivered' },
        { destination: '/b', status: 'unknown' },
        { destination: '/c', status: 'notSent' },
      ] })]);
    expect(record.pushReceipts?.[0]?.status).not.toBe('confirmed');
  });

  it('push部分結果が不明な再呼出しは同じcommit_and_pushを繰り返さない', async () => {
    const h = serviceFixture();
    roots.push(h.root);
    h.state.currentStep = 'push_ci_fix';
    h.state.structuredOutputs.set('investigate_ci', { verdict: 'defect', summary: 'Fix it' });
    mocks.commitEffect.mockResolvedValue({ success: false, failed: true, error: 'push denied',
      commitOutcome: { status: 'delivered' },
      pushOutcomes: [{ destination: '/a', status: 'delivered' }, { destination: '/b', status: 'unknown' }] });

    await h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state);
    expect(mocks.commitEffect).toHaveBeenCalledOnce();
    await h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state);
    expect(mocks.commitEffect).toHaveBeenCalledOnce();
  });

  it('push宛先にuserinfo付きURLが含まれてもpushOutcomesへ認証情報を保存しない', async () => {
    const actual = await vi.importActual<typeof import('../infra/workflow/system/system-pr-code-effects.js')>(
      '../infra/workflow/system/system-pr-code-effects.js');
    const pushed: string[] = [];
    mocks.push.mockImplementation(async (_cwd: string, args: string[]) => {
      pushed.push(args[1]!);
    });
    const authUrl = 'https://x-access-token:ghs_secret@github.com/org/repo.git';

    const result = await actual.commitAndPushEffect({ cwd: createCleanClone(), projectCwd: '/project',
      prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha,
        headRepositoryUrl: '/remote', headRepositoryPushUrls: [authUrl] } } as never, { pr: 123 });

    expect(pushed).toEqual([authUrl]);
    expect(result).toMatchObject({
      success: true,
      pushOutcomes: [{ destination: 'https://github.com/org/repo.git', status: 'delivered' }],
    });
  });
});
