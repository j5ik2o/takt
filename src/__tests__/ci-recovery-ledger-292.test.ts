// #292 trial budget ledger (design "試行枠の永続化"). These tests use the ledger and system-effect APIs that
// the fixed product exposes, with isolated run directories and a mocked commit_and_push effect.
//
// The design consumes an editable fix slot *before* the fix_ci agent starts and does not add one on push
// (design section "試行枠の永続化", item 2). The product at 6f2892c consumes the slot at the push boundary
// instead; the engine-level observation of that difference lives in it-merge-workflow-execution.test.ts.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import type { WorkflowEffect } from '../core/models/types.js';
import type { PrCiFailure, PrCiRerunResult } from '../core/workflow/system/pr-ci.js';
import {
  advanceCiRecoveryGeneration,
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

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'takt-ci-ledger-292-'));
  const runPaths = buildRunPaths(root, 'run');
  const fetchPrStatus = vi.fn(async () => ({ number: 123, headSha, ci: { finished: true, passed: false },
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: false }));
  const rerunPrCi = vi.fn(async (): Promise<PrCiRerunResult> => ({ success: true, failed: false, number: 123, headSha,
    runs: [{ id: 10, attempt: 1 }] }));
  const gitProvider = { checkCliStatus: vi.fn(), fetchIssue: vi.fn(), createIssue: vi.fn(), closeIssue: vi.fn(),
    fetchPrReviewComments: vi.fn(), listOpenIssues: vi.fn(), listOpenPrs: vi.fn(), findExistingPr: vi.fn(),
    commentOnPr: vi.fn(), closePr: vi.fn(), mergePr: vi.fn(), fetchPrStatus, rerunPrCi };
  const service = createDefaultSystemStepServices({ cwd: '/clone', projectCwd: '/project', task: 'Review PR',
    gitProvider, runPaths,
    prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha,
      headRepositoryUrl: '/remote', headRepositoryPushUrls: ['/remote'] },
  });
  const config = normalizeWorkflowConfig({ name: 'ci-recovery', initial_step: 'wait_ci', steps: [
    { name: 'wait_ci', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
  ] }, '/project');
  const state = createInitialState(config, { provider: 'mock', projectCwd: '/project' });
  state.systemContexts.set('wait_ci', { status: { number: 123, headSha, ci: { finished: true, passed: false } } });
  state.systemContexts.set('collect_ci_failure', { failure: failure() });
  state.structuredOutputs.set('investigate_ci', { verdict: 'external', summary: 'Runner outage confirmed' });
  state.currentStep = 'rerun_ci';
  return { root, runPaths, service, state, rerunPrCi, fetchPrStatus };
}

/** A service entrance that restarts directly at `push_ci_fix` with the saved results a prior run left. */
function resumedPushFixture() {
  const root = mkdtempSync(join(tmpdir(), 'takt-ci-ledger-resume-292-'));
  const runPaths = buildRunPaths(root, 'run');
  const workflow = normalizeWorkflowConfig({ name: 'ci-recovery', initial_step: 'collect_ci_failure', steps: [
    { name: 'collect_ci_failure', mode: 'system', system_inputs: [{ type: 'pr_ci_failure', source: 'current_pr',
      as: 'failure', head_sha: '{context:wait_ci.status.headSha}' }],
    rules: [{ condition: 'when(true)', next: 'push_ci_fix' }] },
    { name: 'push_ci_fix', mode: 'system', effects: [{ type: 'commit_and_push', pr: 123 }],
      rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
  ] }, '/project');
  const state = createInitialState(workflow, { provider: 'mock', projectCwd: '/project' });
  const unavailable = [{ name: 'CI', reason: 'CI evidence saved before the resume is not reused' }];
  state.systemContexts.set('wait_ci', { status: { number: 123, headSha, ci: { finished: true, passed: false } } });
  state.systemContexts.set('collect_ci_failure', { failure: { number: 123, headSha, complete: false,
    checks: [], logCount: 0, unavailable, details: JSON.stringify({ unavailable }) } });
  state.structuredOutputs.set('investigate_ci', { verdict: 'defect', summary: 'Fix it' });
  state.currentStep = 'push_ci_fix';
  state.stepIterations.set('push_ci_fix', 1);
  const service = createDefaultSystemStepServices({ cwd: '/clone', projectCwd: '/project', task: 'Review PR',
    runPaths,
    prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha,
      headRepositoryUrl: '/remote', headRepositoryPushUrls: ['/remote'] },
    ciRecoveryResume: { startStep: 'push_ci_fix', sourceWorkflow: workflow },
  });
  return { root, runPaths, state, service };
}

async function seedFixRecord(runPaths: ReturnType<typeof buildRunPaths>,
  status: 'pending' | 'confirmed' | 'unknown') {
  const record = await beginCiRecoveryRun({ runPaths, recoveryRunId: 'run', repository: '/remote', prNumber: 123 });
  const operationId = ciRecoveryOperationId({ recoveryRunId: 'run', kind: 'fix',
    generation: record.generation, headSha });
  const reserved = await reserveCiRecoveryOperation({ runPaths, recoveryRunId: 'run', kind: 'fix',
    generation: record.generation, headSha, runs: [], operationId });
  if (!reserved.ok) throw new Error(reserved.reason);
  if (status !== 'pending') await settleCiRecoveryOperation({ runPaths, recoveryRunId: 'run', operationId, status });
  return operationId;
}

describe('#292 CI recovery trial ledger', () => {
  let roots: string[];
  beforeEach(() => {
    roots = [];
    vi.clearAllMocks();
    pushEffect.commitAndPushEffect.mockReset();
    pushEffect.commitAndPushEffect.mockResolvedValue({ success: true, failed: false, headSha });
  });
  afterEach(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  it('台帳を書けないときはpushの作用を起こさない', async () => {
    const h = fixture();
    roots.push(h.root);
    mkdirSync(h.runPaths.runRootAbs, { recursive: true });
    writeFileSync(join(h.runPaths.runRootAbs, 'ci-recovery-ledger'), 'occupied');
    h.state.currentStep = 'push_ci_fix';
    h.state.structuredOutputs.set('investigate_ci', { verdict: 'defect', summary: 'Fix it' });

    await expect(h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state)).rejects.toThrow();
    expect(pushEffect.commitAndPushEffect).not.toHaveBeenCalled();
    expect(existsSync(join(h.runPaths.runRootAbs, 'ci-recovery-ledger', 'ledger.json'))).toBe(false);
  });

  it('push_ci_fixのcommit_and_pushはfix枠を1回だけ消費する（対照）', async () => {
    const h = fixture();
    roots.push(h.root);
    h.state.currentStep = 'push_ci_fix';
    h.state.structuredOutputs.set('investigate_ci', { verdict: 'defect', summary: 'Fix it' });

    expect(await h.service.executeEffect({ type: 'commit_and_push', pr: 123 },
      { type: 'commit_and_push', pr: 123 }, h.state)).toMatchObject({ success: true });
    expect(pushEffect.commitAndPushEffect).toHaveBeenCalledOnce();
    const read = await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' });
    expect(read?.record.consumedFixes).toBe(1);
    expect(read?.record.operations).toMatchObject([{ kind: 'fix', status: 'confirmed' }]);
  });

  it('別実行の未確定記録があっても通常のpushは既存条件で実行する', async () => {
    const h = fixture();
    roots.push(h.root);
    const foreign = buildRunPaths(h.root, 'other-run');
    await beginCiRecoveryRun({ runPaths: foreign, recoveryRunId: 'other-run',
      repository: 'github.com/org/repo', prNumber: 123 });
    const foreignOperation = ciRecoveryOperationId({ recoveryRunId: 'other-run', kind: 'rerun',
      generation: 0, headSha });
    const reserved = await reserveCiRecoveryOperation({ runPaths: foreign, recoveryRunId: 'other-run',
      kind: 'rerun', generation: 0, headSha, runs: [{ id: 10, attempt: 1 }], operationId: foreignOperation });
    expect(reserved.ok).toBe(true);
    await settleCiRecoveryOperation({ runPaths: foreign, recoveryRunId: 'other-run',
      operationId: foreignOperation, status: 'unknown' });
    const foreignBefore = readFileSync(join(foreign.runRootAbs, 'ci-recovery-ledger', 'ledger.json'), 'utf8');
    h.state.currentStep = 'push';

    expect(await h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state))
      .toMatchObject({ success: true });
    expect(pushEffect.commitAndPushEffect).toHaveBeenCalledOnce();
    expect(readFileSync(join(foreign.runRootAbs, 'ci-recovery-ledger', 'ledger.json'), 'utf8'))
      .toBe(foreignBefore);
    expect(await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' })).toBeUndefined();
  });

  it('部分rerunの結果不明を記録し、同じ実行の後続送信をしない', async () => {
    const h = fixture();
    roots.push(h.root);
    h.rerunPrCi.mockResolvedValueOnce({ success: false, failed: true, number: 123, headSha,
      runs: [{ id: 10, attempt: 1 }], error: 'partial send' });
    const effect: WorkflowEffect = { type: 'rerun_ci', pr: 123, failure: '{context:collect_ci_failure.failure}' };
    const payload = { type: 'rerun_ci', pr: 123, failure: failure() };

    expect(await h.service.executeEffect(effect, payload, h.state))
      .toMatchObject({ success: false, failed: true, error: 'partial send' });
    expect(h.rerunPrCi).toHaveBeenCalledOnce();
    const first = await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' });
    expect(first?.record).toMatchObject({ consumedReruns: 1,
      operations: [{ kind: 'rerun', status: 'unknown', error: 'partial send' }] });

    expect(await h.service.executeEffect(effect, payload, h.state))
      .toMatchObject({ success: false, failed: true, error: expect.stringContaining('unconfirmed rerun action') });
    expect(h.rerunPrCi).toHaveBeenCalledOnce();
    expect((await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' }))?.record.operations)
      .toHaveLength(1);
  });

  it('同一実行の未確定操作では修正と再実行の再開を止める', async () => {
    const h = fixture();
    roots.push(h.root);
    await beginCiRecoveryRun({ runPaths: h.runPaths, recoveryRunId: 'run',
      repository: 'github.com/org/repo', prNumber: 123 });
    const operation = ciRecoveryOperationId({ recoveryRunId: 'run', kind: 'rerun', generation: 0, headSha });
    const reserved = await reserveCiRecoveryOperation({ runPaths: h.runPaths, recoveryRunId: 'run',
      kind: 'rerun', generation: 0, headSha, runs: [{ id: 10, attempt: 1 }], operationId: operation });
    expect(reserved.ok).toBe(true);

    const read = await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' });
    expect(read?.refusal.fix).toContain('unconfirmed rerun action');
    expect(read?.refusal.rerun).toContain('unconfirmed rerun action');
  });

  it('競合する同時予約は一回だけ通り、消費数と版を一回分だけ進める', async () => {
    const h = fixture();
    roots.push(h.root);
    await beginCiRecoveryRun({ runPaths: h.runPaths, recoveryRunId: 'run',
      repository: 'github.com/org/repo', prNumber: 123 });
    const reserve = (operationId: string) => reserveCiRecoveryOperation({ runPaths: h.runPaths,
      recoveryRunId: 'run', kind: 'rerun', generation: 0, headSha, runs: [{ id: 10, attempt: 1 }], operationId });

    const [first, second] = await Promise.all([
      reserve(ciRecoveryOperationId({ recoveryRunId: 'run', kind: 'rerun', generation: 0, headSha })),
      reserve(ciRecoveryOperationId({ recoveryRunId: 'run', kind: 'rerun', generation: 0, headSha })),
    ]);

    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    const read = await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' });
    expect(read?.record).toMatchObject({ version: 2, consumedReruns: 1 });
    expect(read?.record.operations).toHaveLength(1);
  });

  it('世代を切り替えても消費済みのfix枠を引き継ぎ、上限で止める', async () => {
    const h = fixture();
    roots.push(h.root);
    await beginCiRecoveryRun({ runPaths: h.runPaths, recoveryRunId: 'run',
      repository: 'github.com/org/repo', prNumber: 123 });
    const firstOperation = ciRecoveryOperationId({ recoveryRunId: 'run', kind: 'fix', generation: 0, headSha });
    const first = await reserveCiRecoveryOperation({ runPaths: h.runPaths, recoveryRunId: 'run',
      kind: 'fix', generation: 0, headSha, runs: [], operationId: firstOperation });
    expect(first.ok).toBe(true);
    const settled = await settleCiRecoveryOperation({ runPaths: h.runPaths, recoveryRunId: 'run',
      operationId: firstOperation, status: 'confirmed' });
    if (!settled.ok) throw new Error(settled.reason);
    const advanced = await advanceCiRecoveryGeneration({ runPaths: h.runPaths, recoveryRunId: 'run',
      expectedVersion: settled.record.version, generation: 1 });
    expect(advanced.ok).toBe(true);

    const inherited = await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' });
    expect(inherited?.record).toMatchObject({ generation: 1, consumedFixes: 1 });
    expect(inherited?.refusal.fix).toBeUndefined();

    const secondOperation = ciRecoveryOperationId({ recoveryRunId: 'run', kind: 'fix', generation: 1, headSha });
    const second = await reserveCiRecoveryOperation({ runPaths: h.runPaths, recoveryRunId: 'run',
      kind: 'fix', generation: 1, headSha, runs: [], operationId: secondOperation });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error(second.reason);
    expect(second.record.consumedFixes).toBe(2);
    await settleCiRecoveryOperation({ runPaths: h.runPaths, recoveryRunId: 'run',
      operationId: secondOperation, status: 'confirmed' });

    expect((await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' }))?.refusal.fix)
      .toContain('fix budget is exhausted');
  });

  // N2: only a confirmed fix record of the same recovery run lets a direct push_ci_fix restart through.
  it('確定fix記録だけの直接push_ci_fix再開はpushの未送信と適用済みを区別できず作用ゼロで止まる', async () => {
    const h = resumedPushFixture();
    roots.push(h.root);
    await seedFixRecord(h.runPaths, 'confirmed');

    await expect(h.service.executeEffect({ type: 'commit_and_push', pr: 123 },
      { type: 'commit_and_push', pr: 123 }, h.state)).rejects.toThrow();
    expect(pushEffect.commitAndPushEffect).not.toHaveBeenCalled();
    const read = await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' });
    expect(read?.record).toMatchObject({ consumedFixes: 1, operations: [{ kind: 'fix', status: 'confirmed' }] });
    expect(read?.record.operations).toHaveLength(1);
  });

  it.each(['pending', 'unknown'] as const)(
    '同一回復実行の%s fix記録からの直接push_ci_fix再開は作用ゼロで止まる', async (status) => {
      const h = resumedPushFixture();
      roots.push(h.root);
      await seedFixRecord(h.runPaths, status);

      await expect(h.service.executeEffect({ type: 'commit_and_push', pr: 123 },
        { type: 'commit_and_push', pr: 123 }, h.state)).rejects.toThrow(/not confirmed/);
      expect(pushEffect.commitAndPushEffect).not.toHaveBeenCalled();
      const read = await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' });
      expect(read?.record).toMatchObject({ consumedFixes: 1, operations: [{ kind: 'fix', status }] });
    },
  );
});
