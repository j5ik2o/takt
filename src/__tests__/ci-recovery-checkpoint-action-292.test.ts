// #292 CI regression: a managed source recovery with an already-consumed rerun must not execute that rerun again
// in a newly created target. The action counter is a stub; no provider, Git, GitHub or external effect runs.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  reserveCiRecoveryOperation,
  settleCiRecoveryOperation,
} from '../infra/workflow/system/ci-recovery-ledger.js';

const headSha = 'a'.repeat(40);
const resumePoint: WorkflowResumePoint = {
  version: 2,
  stack: [{ workflow: 'ci', workflow_ref: 'ci', step: 'wait_ci', kind: 'system', occurrence: 1,
    step_iterations: { wait_ci: 1 } }],
  iteration: 1,
  elapsed_ms: 0,
  workflow_call_invocations: {},
  workflow_step_participations: {},
};

const failure = () => ({ number: 123, headSha, complete: true, unavailable: [], checks: [
  { name: 'unit', run: { id: 10, attempt: 1, headSha,
    url: 'https://github.com/org/repo/actions/runs/10' },
    jobs: [{ id: 20, name: 'unit',
      url: 'https://github.com/org/repo/actions/runs/10/job/20', log: 'runner outage' }] },
] });

describe('#292 consumed recovery action and a missing or unreadable checkpoint', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'takt-ci-checkpoint-action-292-')); });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  const workflowConfig = () => normalizeWorkflowConfig({ name: 'ci', initial_step: 'wait_ci', max_steps: 3, steps: [
    { name: 'wait_ci', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
  ] }, project);

  const begin = (requestedRunSlug: string, point?: WorkflowResumePoint) =>
    createWorkflowRunLifecycle({ cwd: project, runPathsDirectory: join(project, '.takt', 'runs') })
      .lifecycle.beginRun({ workflowConfig: workflowConfig(), task: 'Requeue a merge', requestedRunSlug,
        resumeSource: { sourceRunSlug: 'source', resumeMode: 'requeue' },
        recoveryTarget: { repository: 'pr:123', prNumber: 123 },
        ...(point === undefined ? {} : { resumePoint: point }) });

  async function seedConsumedRerun() {
    const source = buildRunPaths(project, 'source');
    await beginCiRecoveryRun({ runPaths: source, recoveryRunId: 'source', repository: 'pr:123', prNumber: 123 });
    const operationId = ciRecoveryOperationId({ recoveryRunId: 'source', kind: 'rerun', generation: 0, headSha });
    const reserved = await reserveCiRecoveryOperation({ runPaths: source, recoveryRunId: 'source', kind: 'rerun',
      generation: 0, headSha, runs: [{ id: 10, attempt: 1 }], operationId });
    expect(reserved.ok).toBe(true);
    await settleCiRecoveryOperation({ runPaths: source, recoveryRunId: 'source', operationId,
      status: 'confirmed' });
    return source;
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
    const config = normalizeWorkflowConfig({ name: 'ci', initial_step: 'wait_ci', max_steps: 3, steps: [
      { name: 'wait_ci', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
    ] }, project);
    const state = createInitialState(config, { provider: 'mock', projectCwd: project });
    state.currentStep = 'rerun_ci';
    state.structuredOutputs.set('investigate_ci', { verdict: 'external', summary: 'Runner outage' });
    state.systemContexts.set('wait_ci', { status: { number: 123, headSha,
      ci: { finished: true, passed: false } } });
    await service.executeEffect({ type: 'rerun_ci', pr: 123,
      failure: '{context:collect_ci_failure.failure}' },
    { type: 'rerun_ci', pr: 123, failure: failure() }, state);
    return rerun.mock.calls.length;
  }

  it('source台帳の無い通常再投入は新規実行として作用1回（対照）', async () => {
    const handle = await begin('normal-target');

    expect(await actionCalls(handle)).toBe(1);
  });

  it('保存済みcheckpointの管理下再開は消費済みrerunを新targetで再実行しない', async () => {
    await seedConsumedRerun();
    const handle = await begin('saved-target', resumePoint);

    expect(await actionCalls(handle)).toBe(0);
  });

  it('checkpoint欠落の管理下source再開は新targetで作用を実行しない', async () => {
    await seedConsumedRerun();
    const handle = await begin('missing-target');

    expect(await actionCalls(handle)).toBe(0);
  });

  it('source台帳が読めない再開はtargetを作らず作用0で止まる', async () => {
    const source = buildRunPaths(project, 'source');
    mkdirSync(source.runRootAbs, { recursive: true });
    writeFileSync(join(source.runRootAbs, 'ci-recovery-ledger'), 'not a directory');

    await expect(begin('unreadable-target', resumePoint)).rejects.toThrow();
    expect(existsSync(join(project, '.takt', 'runs', 'unreadable-target'))).toBe(false);
  });
});
