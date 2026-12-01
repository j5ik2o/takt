// #292 single-record continuation: the target holds only a reference. If that reference is missing or unreadable,
// a managed target must not fall back to a fresh local ledger or run a recovery action. A normal target without a
// lineage keeps its own ledger, and a valid reference settles the action on the canonical source record.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowResumePoint } from '../core/models/types.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createWorkflowRunLifecycle } from '../features/tasks/execute/workflowRunLifecycle.js';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { beginCiRecoveryRun, readCiRecoveryLedgerForResume } from '../infra/workflow/system/ci-recovery-ledger.js';

const headSha = 'c'.repeat(40);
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

describe('#292 managed target with an unconfirmable ledger reference', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'takt-ci-reference-missing-292-')); });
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

  async function seedSource() {
    return beginCiRecoveryRun({ runPaths: buildRunPaths(project, 'source'), recoveryRunId: 'source',
      repository: 'pr:123', prNumber: 123 });
  }

  function referencePath(handle: { runPaths: ReturnType<typeof buildRunPaths> }) {
    return join(handle.runPaths.runRootAbs, 'ci-recovery-ledger', 'reference.json');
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
    const result = await service.executeEffect({ type: 'rerun_ci', pr: 123,
      failure: '{context:collect_ci_failure.failure}' },
    { type: 'rerun_ci', pr: 123, failure: failure() }, state);
    return { calls: rerun.mock.calls.length, result };
  }

  it('管理下targetのreferenceが無い場合、新規台帳も回復操作も作らない', async () => {
    await seedSource();
    const handle = await begin('managed-target', resumePoint);
    rmSync(referencePath(handle), { force: true });

    const action = await actionCalls(handle);

    expect(action.calls).toBe(0);
    expect(existsSync(join(handle.runPaths.runRootAbs, 'ci-recovery-ledger', 'ledger.json'))).toBe(false);
  });

  it('管理下targetのreferenceが読めない場合、作用前に止まる', async () => {
    await seedSource();
    const handle = await begin('unreadable-target', resumePoint);
    const reference = referencePath(handle);
    rmSync(reference, { force: true });
    mkdirSync(reference);

    const action = await actionCalls(handle);

    expect(action.calls).toBe(0);
    expect(existsSync(join(handle.runPaths.runRootAbs, 'ci-recovery-ledger', 'ledger.json'))).toBe(false);
  });

  it('referenceがcheckpoint無しを示す場合は作用しない', async () => {
    await seedSource();
    const handle = await begin('no-checkpoint-target', resumePoint);
    const reference = JSON.parse(readFileSync(referencePath(handle), 'utf8')) as Record<string, unknown>;
    writeFileSync(referencePath(handle), JSON.stringify({ ...reference, checkpoint: false }));

    const action = await actionCalls(handle);

    expect(action.calls).toBe(0);
  });

  it('参照の無い通常targetは自分の台帳で作用1回（対照）', async () => {
    const handle = await begin('normal-target');

    expect((await actionCalls(handle)).calls).toBe(1);
    expect((await readCiRecoveryLedgerForResume({ runPaths: handle.runPaths, recoveryRunId: handle.runSlug }))!
      .record.recoveryRunId).toBe('normal-target');
  });

  it('正規referenceはsource台帳に確定し、targetに台帳を作らない（対照）', async () => {
    await seedSource();
    const handle = await begin('canonical-target', resumePoint);

    expect((await actionCalls(handle)).calls).toBe(1);
    const canonical = (await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'source'),
      recoveryRunId: 'source' }))!.record;
    expect(canonical).toMatchObject({ consumedReruns: 1,
      operations: [{ kind: 'rerun', status: 'confirmed' }] });
    expect(existsSync(join(handle.runPaths.runRootAbs, 'ci-recovery-ledger', 'ledger.json'))).toBe(false);
  });
});
