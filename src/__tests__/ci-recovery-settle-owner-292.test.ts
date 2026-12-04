// #292 single-record continuation: a reference-only target settles its operation on the same canonical record its
// reservation went to, and a previous owner (or a reference whose selection changed) cannot write the result.
// The ledger is a private file in a temp project; no provider, Git, GitHub or external effect runs.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createWorkflowRunLifecycle } from '../features/tasks/execute/workflowRunLifecycle.js';
import type { WorkflowResumePoint } from '../core/models/types.js';
import {
  beginCiRecoveryRun,
  ciRecoveryOperationId,
  markCiRecoveryTarget,
  publishCiRecoveryReference,
  readCiRecoveryLedgerForResume,
  reserveCiRecoveryOperation,
  settleCiRecoveryOperation,
} from '../infra/workflow/system/ci-recovery-ledger.js';

const headSha = 'b'.repeat(40);
const resumePoint: WorkflowResumePoint = {
  version: 2,
  stack: [{ workflow: 'ci', workflow_ref: 'ci', step: 'wait_ci', kind: 'system', occurrence: 1,
    step_iterations: { wait_ci: 1 } }],
  iteration: 1,
  elapsed_ms: 0,
  workflow_call_invocations: {},
  workflow_step_participations: {},
};

describe('#292 a reference-only target settles on the canonical record', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'takt-ci-settle-owner-292-')); });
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
    const source = buildRunPaths(project, 'source');
    const record = await beginCiRecoveryRun({ runPaths: source, recoveryRunId: 'source',
      repository: 'pr:123', prNumber: 123 });
    return { source, record };
  }

  it('再開先で予約した操作の結果は元台帳に届き、再開先のディレクトリに台帳を作らない', async () => {
    const { source, record } = await seedSource();
    const target = await begin('saved-target', resumePoint);
    const operationId = ciRecoveryOperationId({ recoveryRunId: 'source', kind: 'rerun',
      generation: record.generation, headSha });
    const reserved = await reserveCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      kind: 'rerun', generation: record.generation, headSha, runs: [{ id: 10, attempt: 1 }], operationId });
    expect(reserved.ok).toBe(true);

    const settled = await settleCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      operationId, status: 'confirmed', attemptOutcomes: [{ id: 10, attempt: 1, status: 'delivered' }] });

    expect(settled.ok).toBe(true);
    const canonical = await readCiRecoveryLedgerForResume({ runPaths: source, recoveryRunId: 'source' });
    expect(canonical?.record.operations.find((operation) => operation.id === operationId)?.status).toBe('confirmed');
    expect(canonical?.record.consumedReruns).toBe(1);
    // The source's record moved; the target holds only its reference.
    const targetReading = await readCiRecoveryLedgerForResume({ runPaths: target.runPaths, recoveryRunId: target.runSlug });
    expect(targetReading?.record.recoveryRunId).toBe('source');
    expect(targetReading?.record.version).toBe(canonical?.record.version);
    // A second settle is the same terminal state: a no-op success, not a second write.
    // Settling the same operation with a different result is refused (it already ended `confirmed`).
    expect(await settleCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      operationId, status: 'failed' })).toEqual({ ok: false, reason: expect.stringContaining('already ended') });
    expect((await readCiRecoveryLedgerForResume({ runPaths: source, recoveryRunId: 'source' }))?.record.version)
      .toBe(canonical?.record.version);
    expect((await settleCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      operationId, status: 'failed' })).ok).toBe(false);
  });

  it('所有世代が変わった後は元台帳へ結果を書けない（作用前の予約も拒否する）', async () => {
    const { source, record } = await seedSource();
    const target = await begin('with-point', resumePoint);
    const operationId = ciRecoveryOperationId({ recoveryRunId: 'source', kind: 'rerun',
      generation: record.generation, headSha });
    // Reserve under the current owner, read the record, then the selection moves to a newer generation.
    expect((await reserveCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      kind: 'rerun', generation: record.generation, headSha, runs: [{ id: 10, attempt: 1 }], operationId })).ok)
      .toBe(true);
    const ledger = await readCiRecoveryLedgerForResume({ runPaths: source, recoveryRunId: 'source' });
    const entry = ledger!.record.lineage!.find((candidate) => candidate.targetSlug === 'with-point')!;
    // `markCiRecoveryTarget` is owner-bound, so the newer generation is written to the record directly here.
    const ledgerPath = join(source.runRootAbs, 'ci-recovery-ledger', 'ledger.json');
    const stored = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { version: number;
      lineage: Array<{ targetSlug: string; ownerToken: string; ownerGeneration: number }> };
    stored.lineage = stored.lineage.map((candidate) => candidate.targetSlug === 'with-point'
      ? { ...candidate, ownerToken: 'next-owner', ownerGeneration: candidate.ownerGeneration + 1 } : candidate);
    writeFileSync(ledgerPath, `${JSON.stringify({ ...stored, version: stored.version + 1 }, null, 2)}\n`);

    // The pure in-lock check refuses the old owner's result; the reservation stays pending, never confirmed.
    expect(await settleCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      operationId, status: 'confirmed' })).toEqual({ ok: false, reason: 'CI recovery reference owner is not the recorded owner' });
    const after = await readCiRecoveryLedgerForResume({ runPaths: source, recoveryRunId: 'source' });
    expect(after?.record.operations.find((operation) => operation.id === operationId)?.status).toBe('pending');
    // No new action is reserved either: the same target read for an action now refuses its stale owner.
    expect((await readCiRecoveryLedgerForResume({ runPaths: target.runPaths, recoveryRunId: target.runSlug }))
      ?.record.recoveryRunId).toBe('source');
    const second = ciRecoveryOperationId({ recoveryRunId: 'source', kind: 'fix', generation: record.generation, headSha });
    expect(await reserveCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      kind: 'fix', generation: record.generation, headSha, runs: [], operationId: second }))
      .toEqual({ ok: false, reason: 'CI recovery reference owner is not the recorded owner' });
    expect((await readCiRecoveryLedgerForResume({ runPaths: source, recoveryRunId: 'source' }))?.record.operations)
      .toHaveLength(1);
  });

  it('予約後に所有世代が変わった参照からの結果は、更新ロック内で拒否される', async () => {
    const { source, record } = await seedSource();
    const target = await begin('with-point', resumePoint);
    const operationId = ciRecoveryOperationId({ recoveryRunId: 'source', kind: 'rerun',
      generation: record.generation, headSha });
    expect((await reserveCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      kind: 'rerun', generation: record.generation, headSha, runs: [{ id: 10, attempt: 1 }], operationId })).ok)
      .toBe(true);
    // The selection moves to a newer owner after the reservation, so the stale reference no longer matches the
    // lineage under the lock even though its earlier read proved the owner.
    const ledger = await readCiRecoveryLedgerForResume({ runPaths: source, recoveryRunId: 'source' });
    const entry = ledger!.record.lineage!.find((candidate) => candidate.targetSlug === 'with-point')!;
    await publishCiRecoveryReference({ runPaths: target.runPaths, reference: {
      format: 'takt.ci-recovery-reference/1', sourceSlug: entry.sourceSlug, recoveryRunId: 'source',
      repository: 'pr:123', prNumber: 123, targetSlug: 'with-point', ownerToken: 'next-owner',
      ownerGeneration: entry.ownerGeneration + 1, checkpointHash: entry.checkpointHash, checkpoint: true,
    } });

    // The reservation stays `pending` (it may have taken effect) and the stale reference cannot close it.
    expect(await settleCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      operationId, status: 'confirmed' })).toEqual({ ok: false, reason: expect.stringContaining('owner') });
    const after = await readCiRecoveryLedgerForResume({ runPaths: source, recoveryRunId: 'source' });
    expect(after?.record.operations.find((operation) => operation.id === operationId)?.status).toBe('pending');
    // The pending operation still stops any new reservation on the canonical record.
    const reserved = await reserveCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      kind: 'rerun', generation: record.generation, headSha, runs: [{ id: 10, attempt: 1 }], operationId });
    expect(reserved).toEqual({ ok: false, reason: expect.stringContaining('owner') });
  });

  it('参照の無い通常実行は自分の台帳を従来どおり開き終える（対照）', async () => {
    const target = await begin('normal-target');
    const record = await beginCiRecoveryRun({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      repository: 'pr:123', prNumber: 123 });
    const operationId = ciRecoveryOperationId({ recoveryRunId: target.runSlug, kind: 'rerun',
      generation: record.generation, headSha });
    expect((await reserveCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      kind: 'rerun', generation: record.generation, headSha, runs: [], operationId })).ok).toBe(true);

    expect((await settleCiRecoveryOperation({ runPaths: target.runPaths, recoveryRunId: target.runSlug,
      operationId, status: 'confirmed' })).ok).toBe(true);
    expect((await readCiRecoveryLedgerForResume({ runPaths: target.runPaths, recoveryRunId: target.runSlug }))
      ?.record.operations[0]?.status).toBe('confirmed');
  });
});
