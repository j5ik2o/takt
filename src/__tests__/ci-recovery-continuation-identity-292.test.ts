// #292 single-record continuation identity across the lifecycle and the execution bootstrap. The confirmed
// selection, the run link in meta and the canonical lineage each identify a continuation when the reference is
// gone; a normal target without any of them keeps its own ledger. The action counter is a stub.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowResumePoint } from '../core/models/types.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createWorkflowRunLifecycle } from '../features/tasks/execute/workflowRunLifecycle.js';
import { runWorkflowExecution } from '../features/tasks/execute/workflowExecutionApi.js';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { readRunMeta } from '../core/workflow/run/run-meta.js';
import { beginCiRecoveryRun } from '../infra/workflow/system/ci-recovery-ledger.js';

const headSha = 'd'.repeat(40);
const resumePoint: WorkflowResumePoint = {
  version: 2,
  stack: [{ workflow: 'ci', workflow_ref: 'ci', step: 'wait_ci', kind: 'system', occurrence: 1,
    step_iterations: { wait_ci: 1 } }],
  iteration: 1,
  elapsed_ms: 0,
  workflow_call_invocations: {},
  workflow_step_participations: {},
};
const noopResumePoint: WorkflowResumePoint = {
  ...resumePoint,
  stack: [{ workflow: 'noop', workflow_ref: 'noop', step: 'noop', kind: 'system', occurrence: 1,
    step_iterations: { noop: 1 } }],
};
const failure = () => ({ number: 123, headSha, complete: true, unavailable: [], checks: [
  { name: 'unit', run: { id: 10, attempt: 1, headSha,
    url: 'https://github.com/org/repo/actions/runs/10' },
    jobs: [{ id: 20, name: 'unit',
      url: 'https://github.com/org/repo/actions/runs/10/job/20', log: 'runner outage' }] },
] });

describe('#292 continuation identity after beginRun and execution bootstrap', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'takt-ci-continuation-292-')); });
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

  const ledgerPaths = (runSlug: string) => {
    const paths = buildRunPaths(project, runSlug);
    return { reference: join(paths.runRootAbs, 'ci-recovery-ledger', 'reference.json'),
      selection: join(paths.runRootAbs, 'ci-recovery-ledger', 'selection.json'),
      ledger: join(paths.runRootAbs, 'ci-recovery-ledger', 'ledger.json'), meta: paths.metaAbs };
  };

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

  it('beginRunはselectionとmetaのrun linkを耐久公開し、reference欠落後も作用しない', async () => {
    await seedSource();
    const handle = await begin('managed-target', resumePoint);
    const paths = ledgerPaths('managed-target');

    expect(existsSync(paths.selection)).toBe(true);
    expect(JSON.parse(readFileSync(paths.meta, 'utf8'))).toMatchObject({ sourceRunSlug: 'source',
      resumeMode: 'requeue' });
    rmSync(paths.reference, { force: true });

    expect(await actionCalls(handle)).toBe(0);
    expect(existsSync(paths.ledger)).toBe(false);
  });

  it('beginRun直後のmeta run linkはreadRunMetaでsourceを識別できる', async () => {
    await seedSource();
    await begin('run-link-target', resumePoint);
    const paths = ledgerPaths('run-link-target');

    expect(readRunMeta(paths.meta)?.sourceRunSlug).toBe('source');
  });

  it('selectionも削除するとmetaのrun linkで停止する', async () => {
    await seedSource();
    const handle = await begin('run-link-action-target', resumePoint);
    const paths = ledgerPaths('run-link-action-target');
    rmSync(paths.reference, { force: true });
    rmSync(paths.selection, { force: true });

    expect(await actionCalls(handle)).toBe(0);
    expect(existsSync(paths.ledger)).toBe(false);
  });

  it('metaのsourceを上書きしてもcanonical lineageがtargetを指せば停止する', async () => {
    await seedSource();
    const handle = await begin('lineage-target', resumePoint);
    const paths = ledgerPaths('lineage-target');
    rmSync(paths.reference, { force: true });
    rmSync(paths.selection, { force: true });
    const meta = JSON.parse(readFileSync(paths.meta, 'utf8')) as Record<string, unknown>;
    delete meta.sourceRunSlug;
    delete meta.resumeMode;
    writeFileSync(paths.meta, JSON.stringify(meta));

    expect(await actionCalls(handle)).toBe(0);
  });

  it('どこにも継続識別のない通常targetは作用1回（対照）', async () => {
    const handle = await begin('normal-target');

    expect(await actionCalls(handle)).toBe(1);
  });

  it('execution bootstrapとengine metadata更新後もsource識別が残り、reference欠落で作用しない', async () => {
    await seedSource();
    const source = buildRunPaths(project, 'source');
    mkdirSync(source.reportsAbs, { recursive: true });
    writeFileSync(join(project, 'noop.yaml'), ['name: noop', 'initial_step: noop', 'steps:',
      '  - name: noop', '    mode: system', '    rules:', '      - condition: when(true)',
      '        next: COMPLETE', ''].join('\n'));

    const result = await runWorkflowExecution({
      cwd: project, projectCwd: project, workflowIdentifier: join(project, 'noop.yaml'),
      task: 'Requeue the CI recovery', outputMode: 'silent', reportDirName: 'engine-target',
      runPathsDirectory: join(project, '.takt', 'runs'),
      resumeSource: { sourceRunSlug: 'source', resumeMode: 'requeue' }, resumePoint: noopResumePoint,
      prContext: { source: 'pr_review', prNumber: 123, baseBranch: 'main', headBranch: 'feature/pr',
        baseBranchSource: 'pull_request' },
    });

    expect(result.success).toBe(true);
    const paths = ledgerPaths('engine-target');
    expect(readRunMeta(paths.meta)?.sourceRunSlug).toBe('source');
    expect(existsSync(paths.selection)).toBe(true);
    rmSync(paths.reference, { force: true });
    rmSync(paths.selection, { force: true });
    expect(await actionCalls({ runPaths: buildRunPaths(project, 'engine-target'),
      runSlug: 'engine-target' })).toBe(0);
    expect(existsSync(paths.ledger)).toBe(false);
  });
});
