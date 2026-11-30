// #292 stage 2 managed entrances: a CI rerun or CI-fix push that is managed (a run directory exists) must not
// reach the provider / Git effect when the trial record cannot be opened. An unmanaged entrance (no runPaths)
// keeps the existing provider/commit behaviour. The only stubs are node:fs-free: commit effect and Git provider.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import type { WorkflowEffect } from '../core/models/types.js';
import type { PrCiFailure } from '../core/workflow/system/pr-ci.js';
import {
  beginCiRecoveryRun,
  ciRecoveryOperationId,
  readCiRecoveryLedgerForResume,
  reserveCiRecoveryOperation,
  settleCiRecoveryOperation,
} from '../infra/workflow/system/ci-recovery-ledger.js';

const pushEffect = vi.hoisted(() => ({ commitAndPushEffect: vi.fn() }));
vi.mock('../infra/workflow/system/system-pr-code-effects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/workflow/system/system-pr-code-effects.js')>(),
  commitAndPushEffect: pushEffect.commitAndPushEffect,
}));

const headSha = 'a'.repeat(40);
const runUrl = 'https://github.com/org/repo/actions/runs/10';
const failure = (): PrCiFailure => ({ number: 123, headSha, complete: true, unavailable: [], checks: [
  { name: 'unit', run: { id: 10, attempt: 1, headSha, url: runUrl },
    jobs: [{ id: 20, name: 'unit', url: `${runUrl}/job/20`, log: 'expected 2 to equal 3' }] },
] });

interface FixtureOptions { readonly runPaths?: boolean; readonly context?: boolean; readonly unopenableLedger?: boolean }

function fixture(options: FixtureOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'takt-ci-managed-292-'));
  const runPaths = options.runPaths === false ? undefined : buildRunPaths(root, 'run');
  if (options.unopenableLedger && runPaths !== undefined) {
    mkdirSync(runPaths.runRootAbs, { recursive: true });
    writeFileSync(join(runPaths.runRootAbs, 'ci-recovery-ledger'), 'not a directory');
  }
  const fetchPrStatus = vi.fn(async () => ({ number: 123, headSha, ci: { finished: true, passed: false },
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: false }));
  const rerunPrCi = vi.fn(async () => ({ success: true, failed: false, number: 123, headSha,
    runs: [{ id: 10, attempt: 1 }] }));
  const gitProvider = { checkCliStatus: vi.fn(), fetchIssue: vi.fn(), createIssue: vi.fn(), closeIssue: vi.fn(),
    fetchPrReviewComments: vi.fn(), listOpenIssues: vi.fn(), listOpenPrs: vi.fn(), findExistingPr: vi.fn(),
    commentOnPr: vi.fn(), closePr: vi.fn(), mergePr: vi.fn(), fetchPrStatus, rerunPrCi };
  const service = createDefaultSystemStepServices({ cwd: '/clone', projectCwd: '/project', task: 'Review PR',
    gitProvider, ...(runPaths === undefined ? {} : { runPaths }),
    ...(options.context === false ? {} : { prExecutionContext: { prNumber: 123, headBranch: 'feature/pr',
      baseBranch: 'main', headSha, headRepositoryUrl: '/remote', headRepositoryPushUrls: ['/remote'] } }),
  });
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
  return { root, runPaths, service, state, rerunPrCi, fetchPrStatus };
}

const rerunEffect: WorkflowEffect = { type: 'rerun_ci', pr: 123,
  failure: '{context:collect_ci_failure.failure}' };
const rerunPayload = () => ({ type: 'rerun_ci', pr: 123, failure: failure() });

describe('#292 managed action entrances without an openable trial record', () => {
  let roots: string[];
  beforeEach(() => {
    roots = [];
    vi.clearAllMocks();
    pushEffect.commitAndPushEffect.mockReset();
    pushEffect.commitAndPushEffect.mockResolvedValue({ success: true, failed: false, headSha });
  });
  afterEach(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

  it('CI修正pushはrunPathsが無ければ台帳なしでcommit_and_pushへ進まない', async () => {
    const h = fixture({ runPaths: false });
    roots.push(h.root);
    h.state.currentStep = 'push_ci_fix';
    h.state.structuredOutputs.set('investigate_ci', { verdict: 'defect', summary: 'Fix it' });

    await expect(h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state))
      .rejects.toThrow(/requires the recovery trial record/);
    expect(pushEffect.commitAndPushEffect).not.toHaveBeenCalled();
  });

  it('CI修正pushは台帳を開けなければcommit_and_pushを起こさない', async () => {
    const h = fixture({ unopenableLedger: true });
    roots.push(h.root);
    h.state.currentStep = 'push_ci_fix';
    h.state.structuredOutputs.set('investigate_ci', { verdict: 'defect', summary: 'Fix it' });

    await expect(h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state)).rejects.toThrow();
    expect(pushEffect.commitAndPushEffect).not.toHaveBeenCalled();
  });

  it('通常pushはrunPathsが無くても既存どおりcommit_and_pushを実行する（対照）', async () => {
    const h = fixture({ runPaths: false });
    roots.push(h.root);
    h.state.currentStep = 'push';

    expect(await h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state))
      .toMatchObject({ success: true });
    expect(pushEffect.commitAndPushEffect).toHaveBeenCalledOnce();
  });

  it('別実行の未確定記録があっても通常pushは既存どおり実行する（対照）', async () => {
    const h = fixture();
    roots.push(h.root);
    const foreign = buildRunPaths(h.root, 'other');
    await beginCiRecoveryRun({ runPaths: foreign, recoveryRunId: 'other', repository: '/remote', prNumber: 123 });
    const operationId = ciRecoveryOperationId({ recoveryRunId: 'other', kind: 'rerun', generation: 0, headSha });
    const reserved = await reserveCiRecoveryOperation({ runPaths: foreign, recoveryRunId: 'other', kind: 'rerun',
      generation: 0, headSha, runs: [{ id: 10, attempt: 1 }], operationId });
    expect(reserved.ok).toBe(true);
    await settleCiRecoveryOperation({ runPaths: foreign, recoveryRunId: 'other', operationId, status: 'unknown' });
    h.state.currentStep = 'push';

    expect(await h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state))
      .toMatchObject({ success: true });
    expect(pushEffect.commitAndPushEffect).toHaveBeenCalledOnce();
  });

  it('CI修正pushは正常な台帳ではfix枠を一回だけ消費して実行する（対照）', async () => {
    const h = fixture();
    roots.push(h.root);
    h.state.currentStep = 'push_ci_fix';
    h.state.structuredOutputs.set('investigate_ci', { verdict: 'defect', summary: 'Fix it' });

    expect(await h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state))
      .toMatchObject({ success: true });
    expect(pushEffect.commitAndPushEffect).toHaveBeenCalledOnce();
    const read = await readCiRecoveryLedgerForResume({ runPaths: h.runPaths!, recoveryRunId: 'run' });
    expect(read?.record).toMatchObject({ consumedFixes: 1,
      operations: [{ kind: 'fix', status: 'confirmed' }], pushReceipts: [{ status: 'confirmed' }] });
  });

  it('管理下rerunは台帳を開けなければproviderを呼ばない', async () => {
    const h = fixture({ unopenableLedger: true });
    roots.push(h.root);

    expect(await h.service.executeEffect(rerunEffect, rerunPayload(), h.state))
      .toMatchObject({ success: false, failed: true, error: expect.any(String) });
    expect(h.rerunPrCi).not.toHaveBeenCalled();
  });

  it('管理下rerunは正常な台帳ではproviderを一回だけ呼ぶ（対照）', async () => {
    const h = fixture();
    roots.push(h.root);

    expect(await h.service.executeEffect(rerunEffect, rerunPayload(), h.state))
      .toMatchObject({ success: true, rerun: { number: 123, headSha } });
    expect(h.rerunPrCi).toHaveBeenCalledOnce();
    expect((await readCiRecoveryLedgerForResume({ runPaths: h.runPaths!, recoveryRunId: 'run' }))?.record)
      .toMatchObject({ consumedReruns: 1, operations: [{ kind: 'rerun', status: 'confirmed' }] });
  });

  it('runPathsを持たない管理外rerunは既存のprovider境界を保つ（対照）', async () => {
    const h = fixture({ runPaths: false });
    roots.push(h.root);

    expect(await h.service.executeEffect(rerunEffect, rerunPayload(), h.state))
      .toMatchObject({ success: true });
    expect(h.rerunPrCi).toHaveBeenCalledOnce();
  });
});
