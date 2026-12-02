// #292 continuation identity: the shared run-meta reader accepts camelCase for old records. When a record carries
// both camelCase and persisted source fields with different values, the source must still be verified against the
// canonical selection; a conflicting camelCase value must not hide the saved source and open a fresh ledger.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowResumePoint } from '../core/models/types.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { readRunMeta } from '../core/workflow/run/run-meta.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createWorkflowRunLifecycle } from '../features/tasks/execute/workflowRunLifecycle.js';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { beginCiRecoveryRun, readCiRecoveryLedgerForResume } from '../infra/workflow/system/ci-recovery-ledger.js';

const headSha = 'e'.repeat(40);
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

describe('#292 run-meta camelCase and persisted source conflict', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'takt-ci-meta-conflict-292-')); });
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

  const seedSource = () => beginCiRecoveryRun({ runPaths: buildRunPaths(project, 'source'),
    recoveryRunId: 'source', repository: 'pr:123', prNumber: 123 });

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

  it('camelCaseの出発元が永続形と食い違う場合、canonical sourceを隠して新規台帳を作らない', async () => {
    await seedSource();
    const handle = await begin('conflict-target', resumePoint);
    const paths = join(handle.runPaths.runRootAbs, 'ci-recovery-ledger');
    rmSync(join(paths, 'reference.json'), { force: true });
    rmSync(join(paths, 'selection.json'), { force: true });
    const metaPath = handle.runPaths.metaAbs;
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(metaPath, JSON.stringify({ ...meta, source_run_slug: 'source', sourceRunSlug: 'other' }));

    // The shared reader prefers camelCase today; that must not turn the canonical source into a normal run.
    expect(readRunMeta(metaPath)?.sourceRunSlug).toBe('other');
    expect(await actionCalls(handle)).toBe(0);
    expect(existsSync(join(paths, 'ledger.json'))).toBe(false);
  });

  it('同じ回復の二回目の継続は同じtargetを再利用する（対照）', async () => {
    await seedSource();
    const first = await begin('target-a', resumePoint);
    const second = await begin('target-b', resumePoint);

    expect([first.runSlug, second.runSlug]).toEqual(['target-a', 'target-a']);
    const canonical = (await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'source'),
      recoveryRunId: 'source' }))!.record;
    expect(canonical.lineage).toHaveLength(1);
  });

  it('conflictのない通常targetは作用1回（対照）', async () => {
    const handle = await begin('normal-target');

    expect(await actionCalls(handle)).toBe(1);
  });
});
