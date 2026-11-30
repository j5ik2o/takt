// #292 normal terminal handoff: only a confirmed terminal owner may release B and let C continue. The current
// terminal record carries status/endTime/source but no owner token/generation or confirmed action, and the normal
// execution path writes no closed marker. These tests use the normal lifecycle/execution entrance and a no-op
// workflow; no provider, Git, GitHub or external effect runs.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowResumePoint } from '../core/models/types.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createWorkflowRunLifecycle } from '../features/tasks/execute/workflowRunLifecycle.js';
import { runWorkflowExecution } from '../features/tasks/execute/workflowExecutionApi.js';
import {
  beginCiRecoveryRun,
  ciRecoveryOperationId,
  markCiRecoveryTarget,
  readCiRecoveryLedgerForResume,
  reserveCiRecoveryOperation,
} from '../infra/workflow/system/ci-recovery-ledger.js';

const headSha = '1'.repeat(40);
const point = (iteration: number): WorkflowResumePoint => ({
  version: 2,
  stack: [{ workflow: 'noop', workflow_ref: 'noop', step: 'noop', kind: 'system', occurrence: 1,
    step_iterations: { noop: 1 } }],
  iteration,
  elapsed_ms: 0,
  workflow_call_invocations: {},
  workflow_step_participations: {},
});

describe('#292 confirmed terminal releases the single ledger for the next continuation', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'takt-ci-terminal-release-292-')); });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  const workflowConfig = () => normalizeWorkflowConfig({ name: 'noop', initial_step: 'noop', max_steps: 3, steps: [
    { name: 'noop', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
  ] }, project);

  const begin = (requestedRunSlug: string, iteration: number) =>
    createWorkflowRunLifecycle({ cwd: project, runPathsDirectory: join(project, '.takt', 'runs') })
      .lifecycle.beginRun({ workflowConfig: workflowConfig(), task: 'Requeue a merge', requestedRunSlug,
        resumeSource: { sourceRunSlug: 'source', resumeMode: 'requeue' },
        recoveryTarget: { repository: 'pr:123', prNumber: 123 }, resumePoint: point(iteration) });

  const seedSource = () => beginCiRecoveryRun({ runPaths: buildRunPaths(project, 'source'),
    recoveryRunId: 'source', repository: 'pr:123', prNumber: 123 });

  const sourceRecord = async () => (await readCiRecoveryLedgerForResume({
    runPaths: buildRunPaths(project, 'source'), recoveryRunId: 'source' }))!.record;

  async function closeB(targetB: string) {
    const entry = (await sourceRecord()).lineage!.find((candidate) => candidate.targetSlug === targetB)!;
    return markCiRecoveryTarget({ runPaths: buildRunPaths(project, 'source'), recoveryRunId: 'source',
      requestKey: entry.requestKey, ownerToken: entry.ownerToken, closed: true });
  }

  it('通常の確定終端に達したBはclosedとして記録され、Cを選べる', async () => {
    await seedSource();
    const source = buildRunPaths(project, 'source');
    mkdirSync(source.reportsAbs, { recursive: true });
    writeFileSync(join(project, 'noop.yaml'), ['name: noop', 'initial_step: noop', 'steps:',
      '  - name: noop', '    mode: system', '    rules:', '      - condition: when(true)',
      '        next: COMPLETE', ''].join('\n'));
    const result = await runWorkflowExecution({
      cwd: project, projectCwd: project, workflowIdentifier: join(project, 'noop.yaml'),
      task: 'Requeue the CI recovery', outputMode: 'silent', reportDirName: 'target-b',
      runPathsDirectory: join(project, '.takt', 'runs'),
      resumeSource: { sourceRunSlug: 'source', resumeMode: 'requeue' }, resumePoint: point(1),
      prContext: { source: 'pr_review', prNumber: 123, baseBranch: 'main', headBranch: 'feature/pr',
        baseBranchSource: 'pull_request' },
    });
    expect(result.success).toBe(true);

    expect((await sourceRecord()).lineage?.[0]).toMatchObject({ targetSlug: 'target-b', closed: true });
    await expect(begin('target-c', 2)).resolves.toMatchObject({ runSlug: 'target-c' });
  });

  it('未確定の作用が残るBを終了してもCへ移管しない', async () => {
    const record = await seedSource();
    const b = await begin('target-b', 1);
    const operationId = ciRecoveryOperationId({ recoveryRunId: 'source', kind: 'rerun',
      generation: record.generation, headSha });
    expect((await reserveCiRecoveryOperation({ runPaths: b.runPaths, recoveryRunId: b.runSlug, kind: 'rerun',
      generation: record.generation, headSha, runs: [{ id: 10, attempt: 1 }], operationId })).ok).toBe(true);
    expect((await closeB('target-b')).ok).toBe(true);

    await expect(begin('target-c', 2)).rejects.toThrow(/unconfirmed|already selected/);
  });

  it('Bが未終了ならCを選ばない（対照）', async () => {
    await seedSource();
    await begin('target-b', 1);

    await expect(begin('target-c', 2)).rejects.toThrow(/already selected target target-b/);
  });
});
