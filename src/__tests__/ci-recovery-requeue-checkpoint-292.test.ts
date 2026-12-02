// #292 CI regression: a normal PR requeue (Caccia / merge clone / daemon run log) has a source slug and PR
// context but no saved resumePoint. The run lifecycle must not apply the CI-recovery request-key rule and refuse it.
// The control without a PR recovery target, and the control with a real saved checkpoint, keep working.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowResumePoint } from '../core/models/types.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createWorkflowRunLifecycle } from '../features/tasks/execute/workflowRunLifecycle.js';
import { beginCiRecoveryRun } from '../infra/workflow/system/ci-recovery-ledger.js';

const resumePoint: WorkflowResumePoint = {
  version: 2,
  stack: [{ workflow: 'ci', workflow_ref: 'ci', step: 'wait_ci', kind: 'system', occurrence: 1,
    step_iterations: { wait_ci: 1 } }],
  iteration: 1,
  elapsed_ms: 0,
  workflow_call_invocations: {},
  workflow_step_participations: {},
};

describe('#292 normal requeue without a saved checkpoint', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'takt-ci-requeue-292-')); });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  const workflowConfig = () => normalizeWorkflowConfig({ name: 'ci', initial_step: 'wait_ci', max_steps: 3, steps: [
    { name: 'wait_ci', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
  ] }, project);

  const begin = (requestedRunSlug: string, recoveryTarget?: { repository: string; prNumber: number },
    point?: WorkflowResumePoint) => createWorkflowRunLifecycle({ cwd: project,
    runPathsDirectory: join(project, '.takt', 'runs') }).lifecycle.beginRun({
    workflowConfig: workflowConfig(), task: 'Requeue a normal merge', requestedRunSlug,
    resumeSource: { sourceRunSlug: 'source', resumeMode: 'requeue' },
    ...(recoveryTarget === undefined ? {} : { recoveryTarget }),
    ...(point === undefined ? {} : { resumePoint: point }),
  });

  it('PRコンテキスト付きの通常再投入は保存checkpointが無くても拒否されない', async () => {
    const handle = await begin('normal-target', { repository: 'pr:123', prNumber: 123 });

    expect(handle.runSlug).toBe('normal-target');
    expect(handle.runPaths.slug).toBe('normal-target');
  });

  it('PR回復targetを持たない通常再投入は従来どおり進む（対照）', async () => {
    const handle = await begin('no-pr-target');

    expect(handle.runSlug).toBe('no-pr-target');
  });

  it('保存checkpointとsource台帳があるCI回復の再投入は同じtargetを選ぶ（対照）', async () => {
    const source = buildRunPaths(project, 'source');
    await beginCiRecoveryRun({ runPaths: source, recoveryRunId: 'source', repository: 'pr:123', prNumber: 123 });

    const handle = await begin('with-point', { repository: 'pr:123', prNumber: 123 }, resumePoint);

    expect(handle.runSlug).toBe('with-point');
  });
});
