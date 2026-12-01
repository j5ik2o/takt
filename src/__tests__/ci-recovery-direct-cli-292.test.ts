// #292 stage 2 direct requeue: the normal `runWorkflowExecution` entrance carries the saved PR context,
// resumePoint and resumeSource to the run lifecycle; the lifecycle derives the same request key and reuses the
// first chosen target when the second attempt proposes another slug. The workflow is a no-op system step; no
// agent, Git, GitHub or external action is involved.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowResumePoint } from '../core/models/types.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { runWorkflowExecution } from '../features/tasks/execute/workflowExecutionApi.js';
import { createWorkflowRunLifecycle } from '../features/tasks/execute/workflowRunLifecycle.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { beginCiRecoveryRun, readCiRecoveryLedgerForResume } from '../infra/workflow/system/ci-recovery-ledger.js';

const resumePoint: WorkflowResumePoint = {
  version: 2,
  stack: [{ workflow: 'noop', workflow_ref: 'noop', step: 'noop', kind: 'system', occurrence: 1,
    step_iterations: { noop: 1 } }],
  iteration: 1,
  elapsed_ms: 0,
  workflow_call_invocations: {},
  workflow_step_participations: {},
};

const prContext = { source: 'pr_review' as const, prNumber: 123, baseBranch: 'main',
  headBranch: 'feature/pr', baseBranchSource: 'pull_request' as const };

describe('#292 direct CLI requeue keeps the request key and target', () => {
  let project: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'takt-ci-direct-cli-292-'));
    writeFileSync(join(project, 'noop.yaml'), [
      'name: noop', 'initial_step: noop', 'steps:', '  - name: noop', '    mode: system', '    rules:',
      '      - condition: when(true)', '        next: COMPLETE', '',
    ].join('\n'));
  });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  async function requeue(reportDirName: string) {
    return runWorkflowExecution({
      cwd: project,
      projectCwd: project,
      workflowIdentifier: join(project, 'noop.yaml'),
      task: 'Requeue the CI recovery',
      outputMode: 'silent',
      reportDirName,
      runPathsDirectory: join(project, '.takt', 'runs'),
      resumeSource: { sourceRunSlug: 'source', resumeMode: 'requeue' },
      resumePoint,
      prContext,
    });
  }

  it('同じsourceの二回目が別slugを予定しても最初のtargetディレクトリを開き直す', async () => {
    const source = buildRunPaths(project, 'source');
    mkdirSync(source.reportsAbs, { recursive: true });
    await beginCiRecoveryRun({ runPaths: source, recoveryRunId: 'source', repository: 'pr:123', prNumber: 123 });

    const first = await requeue('target-a');
    expect(basename(first.runDirectory!)).toBe('target-a');
    // The second normal entrance proposes another slug but must reuse the first target. Currently the lifecycle
    // reuses it, while the execution bundle publication rejects the existing target-a directory.
    const second = await requeue('target-b');

    expect(basename(second.runDirectory!)).toBe('target-a');
    expect(existsSync(join(project, '.takt', 'runs', 'target-a'))).toBe(true);
    expect(existsSync(join(project, '.takt', 'runs', 'target-b'))).toBe(false);
    const record = (await readCiRecoveryLedgerForResume({ runPaths: source, recoveryRunId: 'source' }))!.record;
    expect(record.lineage).toHaveLength(1);
    expect(record.lineage?.[0]).toMatchObject({ targetSlug: 'target-a', targetCreated: true });
  });

  it('lifecycleだけを通すと二回目は同じtargetを開き直し、別targetを作らない（対照）', async () => {
    const source = buildRunPaths(project, 'source');
    await beginCiRecoveryRun({ runPaths: source, recoveryRunId: 'source', repository: 'pr:123', prNumber: 123 });
    const lifecycle = createWorkflowRunLifecycle({ cwd: project,
      runPathsDirectory: join(project, '.takt', 'runs') });
    const workflowConfig = normalizeWorkflowConfig({ name: 'noop', initial_step: 'noop', max_steps: 3, steps: [
      { name: 'noop', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
    ] }, project);
    const begin = (requestedRunSlug: string) => lifecycle.lifecycle.beginRun({ workflowConfig,
      task: 'Requeue the CI recovery', requestedRunSlug,
      resumeSource: { sourceRunSlug: 'source', resumeMode: 'requeue' },
      resumePoint, recoveryTarget: { repository: 'pr:123', prNumber: 123 } });

    const first = await begin('target-a');
    const second = await begin('target-b');

    expect([first.runSlug, second.runSlug]).toEqual(['target-a', 'target-a']);
    expect(existsSync(join(project, '.takt', 'runs', 'target-b'))).toBe(false);
    const record = (await readCiRecoveryLedgerForResume({ runPaths: source, recoveryRunId: 'source' }))!.record;
    expect(record.lineage).toHaveLength(1);
    expect(record.lineage?.[0]).toMatchObject({ targetSlug: 'target-a', targetCreated: true });
  });
});
