// #292 A -> B -> C handoff: a second continuation of the same recovery may choose C only after B was explicitly
// terminal and its owner can no longer update the canonical ledger. The action counter is a stub; no provider,
// Git, GitHub or external effect runs.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowResumePoint } from '../core/models/types.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createWorkflowRunLifecycle } from '../features/tasks/execute/workflowRunLifecycle.js';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import {
  beginCiRecoveryRun,
  ciRecoveryOperationId,
  markCiRecoveryTarget,
  readCiRecoveryLedgerForResume,
  reserveCiRecoveryOperation,
  settleCiRecoveryOperation,
} from '../infra/workflow/system/ci-recovery-ledger.js';

const headSha = 'f'.repeat(40);
const point = (iteration: number): WorkflowResumePoint => ({
  version: 2,
  stack: [{ workflow: 'ci', workflow_ref: 'ci', step: 'wait_ci', kind: 'system', occurrence: 1,
    step_iterations: { wait_ci: 1 } }],
  iteration,
  elapsed_ms: 0,
  workflow_call_invocations: {},
  workflow_step_participations: {},
});
const failure = () => ({ number: 123, headSha, complete: true, unavailable: [], checks: [
  { name: 'unit', run: { id: 10, attempt: 1, headSha,
    url: 'https://github.com/org/repo/actions/runs/10' },
    jobs: [{ id: 20, name: 'unit',
      url: 'https://github.com/org/repo/actions/runs/10/job/20', log: 'runner outage' }] },
] });

describe('#292 A -> B -> C continuation handoff', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'takt-ci-abc-292-')); });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  const workflowConfig = () => normalizeWorkflowConfig({ name: 'ci', initial_step: 'wait_ci', max_steps: 3, steps: [
    { name: 'wait_ci', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
  ] }, project);

  const begin = (requestedRunSlug: string, iteration: number, sourceRunSlug = 'source') =>
    createWorkflowRunLifecycle({ cwd: project, runPathsDirectory: join(project, '.takt', 'runs') })
      .lifecycle.beginRun({ workflowConfig: workflowConfig(), task: 'Requeue a merge', requestedRunSlug,
        resumeSource: { sourceRunSlug, resumeMode: 'requeue' },
        recoveryTarget: { repository: 'pr:123', prNumber: 123 }, resumePoint: point(iteration) });

  const seedSource = () => beginCiRecoveryRun({ runPaths: buildRunPaths(project, 'source'),
    recoveryRunId: 'source', repository: 'pr:123', prNumber: 123 });

  const sourceRecord = async () => (await readCiRecoveryLedgerForResume({
    runPaths: buildRunPaths(project, 'source'), recoveryRunId: 'source' }))!.record;

  async function closeB(targetB: { runPaths: ReturnType<typeof buildRunPaths>; runSlug: string }) {
    const entry = (await sourceRecord()).lineage!.find((candidate) => candidate.targetSlug === targetB.runSlug)!;
    const closed = await markCiRecoveryTarget({ runPaths: buildRunPaths(project, 'source'),
      recoveryRunId: 'source', requestKey: entry.requestKey, ownerToken: entry.ownerToken, closed: true });
    expect(closed.ok).toBe(true);
    return entry;
  }

  async function actionCalls(handle: { runPaths: ReturnType<typeof buildRunPaths>; runSlug: string }) {
    const rerun = vi.fn(async () => ({ success: true, failed: false, number: 123, headSha,
      runs: [{ id: 10, attempt: 1 }] }));
    const service = createDefaultSystemStepServices({ cwd: '/clone', projectCwd: project, task: 'Requeue',
      runPaths: handle.runPaths,
      prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha,
        headRepositoryUrl: '/remote', headRepositoryPushUrls: ['/remote'] },
      gitProvider: { fetchPrStatus: async () => ({ number: 123, headSha, ci: { finished: true, passed: false },
        mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: false }),
      rerunPrCi: rerun } as never });
    const state = createInitialState(workflowConfig(), { provider: 'mock', projectCwd: project });
    state.currentStep = 'rerun_ci';
    state.structuredOutputs.set('investigate_ci', { verdict: 'external', summary: 'Runner outage' });
    state.systemContexts.set('wait_ci', { status: { number: 123, headSha,
      ci: { finished: true, passed: false } } });
    await service.executeEffect({ type: 'rerun_ci', pr: 123,
      failure: '{context:collect_ci_failure.failure}' },
    { type: 'rerun_ci', pr: 123, failure: failure() }, state);
    return rerun.mock.calls.length;
  }

  it('Bが未終了なら新しい要求キーでCを選ばない', async () => {
    await seedSource();
    const b = await begin('target-b', 1);

    await expect(begin('target-c', 2)).rejects.toThrow(/already selected target target-b/);
    expect(existsSync(join(project, '.takt', 'runs', 'target-c'))).toBe(false);
    expect((await sourceRecord()).lineage).toHaveLength(1);
    expect(b.runSlug).toBe('target-b');
  });

  it('Bを明示終了するとCを選び、同じsource台帳と消費状態を維持する', async () => {
    const source = buildRunPaths(project, 'source');
    const record = await seedSource();
    const b = await begin('target-b', 1);
    const operationId = ciRecoveryOperationId({ recoveryRunId: 'source', kind: 'rerun',
      generation: record.generation, headSha });
    expect((await reserveCiRecoveryOperation({ runPaths: b.runPaths, recoveryRunId: b.runSlug, kind: 'rerun',
      generation: record.generation, headSha, runs: [{ id: 10, attempt: 1 }], operationId })).ok).toBe(true);
    expect((await settleCiRecoveryOperation({ runPaths: b.runPaths, recoveryRunId: b.runSlug, operationId,
      status: 'confirmed' })).ok).toBe(true);
    await closeB(b);

    const c = await begin('target-c', 2, b.runSlug);

    expect(c.runSlug).toBe('target-c');
    const after = await sourceRecord();
    expect(after.consumedReruns).toBe(1);
    expect(after.lineage?.map(({ targetSlug, closed }) => [targetSlug, closed]))
      .toEqual([['target-b', true], ['target-c', false]]);
    expect((await readCiRecoveryLedgerForResume({ runPaths: c.runPaths, recoveryRunId: c.runSlug }))!
      .record.recoveryRunId).toBe('source');
    expect(existsSync(join(source.runRootAbs, 'ci-recovery-ledger', 'ledger.json'))).toBe(true);
  });

  it('明示終了したBの旧所有者はcanonical台帳を更新できない', async () => {
    await seedSource();
    const b = await begin('target-b', 1);
    await closeB(b);

    expect(await actionCalls(b)).toBe(0);
  });

  it('同じ要求キーはCではなくBを再利用する（対照）', async () => {
    await seedSource();
    const b = await begin('target-b', 1);
    const again = await begin('target-b2', 1);

    expect([b.runSlug, again.runSlug]).toEqual(['target-b', 'target-b']);
    const lineage = (await sourceRecord()).lineage;
    expect(lineage).toHaveLength(1);
    expect(lineage?.[0]?.published).toBe(true);
  });

  it('未解放のB自体を再開元にしてCを選ぶ要求は拒否する', async () => {
    await seedSource();
    const b = await begin('target-b', 1);

    await expect(begin('target-c', 2, b.runSlug)).rejects.toThrow();
    expect(existsSync(join(project, '.takt', 'runs', 'target-c'))).toBe(false);
    expect((await sourceRecord()).lineage).toHaveLength(1);
  });
});
