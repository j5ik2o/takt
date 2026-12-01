// #292 stage 2: requeue request keys, single target selection, publication markers and old-record migration.
// The tests use the lineage API the stage-2 product exposes; they do not open a target directory, run a CLI, or
// perform a Git action. Interruptions are represented by stopping between the API calls the real entrance makes.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowResumePoint } from '../core/models/types.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import {
  checkpointHashOf,
  decideCiRecoveryRequeue,
  markCiRecoveryTargetCreated,
  markCiRecoveryTargetPublished,
} from '../infra/workflow/system/ci-recovery-lineage.js';
import {
  beginCiRecoveryRun,
  findCiRecoveryLineage,
  markCiRecoveryTarget,
  migrateCiRecoveryLedgerV1,
  provenPushReceipt,
  readCiRecoveryLedgerForResume,
} from '../infra/workflow/system/ci-recovery-ledger.js';

const headSha = 'a'.repeat(40);
const sourceSlug = 'source';

function resumePoint(iteration = 1): WorkflowResumePoint {
  return {
    version: 2,
    stack: [{ workflow: 'merge', workflow_ref: 'merge', step: 'push_ci_fix', kind: 'system',
      occurrence: 1, step_iterations: { push_ci_fix: 1 } }],
    iteration,
    elapsed_ms: 0,
    workflow_call_invocations: {},
    workflow_step_participations: {},
  };
}

describe('#292 requeue lineage request keys and migration', () => {
  let project: string;
  let source: ReturnType<typeof buildRunPaths>;
  beforeEach(async () => {
    project = mkdtempSync(join(tmpdir(), 'takt-ci-lineage-292-'));
    source = buildRunPaths(project, sourceSlug);
    await beginCiRecoveryRun({ runPaths: source, recoveryRunId: sourceSlug, repository: '/remote', prNumber: 123 });
  });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  const decide = (target: string, iteration = 1) => decideCiRecoveryRequeue({
    runPaths: source,
    source: { sourceRunSlug: sourceSlug, resumeMode: 'requeue' },
    resumePoint: resumePoint(iteration),
    repository: '/remote',
    prNumber: 123,
  }, target);

  const read = async () => (await readCiRecoveryLedgerForResume({ runPaths: source,
    recoveryRunId: sourceSlug }))?.record;

  it('同じ要求キーの再試行は最初に選んだ同じtargetを使い、lineageを増やさない', async () => {
    const first = await decide('target-a');
    expect(first.kind).toBe('select');
    if (first.kind !== 'select') return;
    const retry = await decide('target-b');
    expect(retry).toMatchObject({ kind: 'reuse', targetSlug: 'target-a', ownerToken: first.ownerToken });
    const record = await read();
    expect(record?.lineage).toHaveLength(1);
    expect(record?.lineage?.[0]).toMatchObject({ targetSlug: 'target-a', targetCreated: false, published: false });
  });

  it('同じsourceの異なる要求キーは二つ目のtargetを採用せず停止する', async () => {
    const first = await decide('target-a', 1);
    expect(first.kind).toBe('select');
    const second = await decide('target-b', 2);
    expect(second).toMatchObject({ kind: 'refuse' });
    if (second.kind === 'refuse') expect(second.reason).toContain('already selected target target-a');
    const record = await read();
    expect(record?.lineage).toHaveLength(1);
    expect(record?.lineage?.[0]?.targetSlug).toBe('target-a');
  });

  it('created前後・published前後の中断から同じ要求キーで再開し、記録済みtargetと印を保つ', async () => {
    const selected = await decide('target-a');
    expect(selected.kind).toBe('select');
    if (selected.kind !== 'select') return;
    // Interrupted before the target directory is created: the retry reuses the selection and stays before created.
    expect(await decide('target-b')).toMatchObject({ kind: 'reuse', targetSlug: 'target-a' });
    expect((await read())?.lineage?.[0]).toMatchObject({ targetCreated: false, published: false });

    const created = await markCiRecoveryTargetCreated({ runPaths: source, recoveryRunId: sourceSlug,
      requestKey: selected.requestKey, ownerToken: selected.ownerToken });
    expect(created).toBe(true);
    // Interrupted after created but before publish: the retry keeps created and still has not published.
    expect(await decide('target-b')).toMatchObject({ kind: 'reuse', targetSlug: 'target-a' });
    expect((await read())?.lineage?.[0]).toMatchObject({ targetCreated: true, published: false });

    const published = await markCiRecoveryTargetPublished({ runPaths: source, recoveryRunId: sourceSlug,
      requestKey: selected.requestKey, ownerToken: selected.ownerToken });
    expect(published).toBe(true);
    expect(await decide('target-b')).toMatchObject({ kind: 'reuse', targetSlug: 'target-a' });
    expect((await read())?.lineage?.[0]).toMatchObject({ targetCreated: true, published: true });
  });

  it('古い所有tokenの書き手はcreated/publishedの印を更新できない', async () => {
    const selected = await decide('target-a');
    expect(selected.kind).toBe('select');
    if (selected.kind !== 'select') return;

    const stale = await markCiRecoveryTarget({ runPaths: source, recoveryRunId: sourceSlug,
      requestKey: selected.requestKey, ownerToken: 'stale-owner', targetCreated: true, published: true });
    expect(stale).toMatchObject({ ok: false });
    if (!stale.ok) expect(stale.reason).toContain('owner changed');
    expect((await read())?.lineage?.[0]).toMatchObject({ targetCreated: false, published: false });
  });

  it('旧v1移行は消費済み枠を保持し、旧confirmedからpush受領を作らない', async () => {
    const legacy = buildRunPaths(project, 'legacy');
    const migrated = await migrateCiRecoveryLedgerV1({ runPaths: legacy, recoveryRunId: 'legacy',
      repository: '/remote', prNumber: 123, legacyHash: 'b'.repeat(64),
      legacyConsumedFixes: 2, legacyConsumedReruns: 1, oldWriterStopped: true });
    expect(migrated).toEqual({ ok: true, migrated: true });
    const record = (await readCiRecoveryLedgerForResume({ runPaths: legacy, recoveryRunId: 'legacy' }))!.record;
    expect(record).toMatchObject({ consumedFixes: 2, consumedReruns: 1, operations: [] });
    expect(record.pushReceipts).toBeUndefined();
    expect(provenPushReceipt(record, headSha)).toBeUndefined();

    // Repeating the same old hash never adds the counts again.
    expect(await migrateCiRecoveryLedgerV1({ runPaths: legacy, recoveryRunId: 'legacy',
      repository: '/remote', prNumber: 123, legacyHash: 'b'.repeat(64),
      legacyConsumedFixes: 2, legacyConsumedReruns: 1, oldWriterStopped: true }))
      .toEqual({ ok: true, migrated: false });
    const repeated = (await readCiRecoveryLedgerForResume({ runPaths: legacy, recoveryRunId: 'legacy' }))!.record;
    expect(repeated).toMatchObject({ consumedFixes: 2, consumedReruns: 1 });
  });

  it('旧writerの停止を証明できない移行と別hashの移行は記録を書かず拒否する', async () => {
    const legacy = buildRunPaths(project, 'legacy');
    expect(await migrateCiRecoveryLedgerV1({ runPaths: legacy, recoveryRunId: 'legacy',
      repository: '/remote', prNumber: 123, legacyHash: 'c'.repeat(64),
      legacyConsumedFixes: 1, legacyConsumedReruns: 0, oldWriterStopped: false }))
      .toMatchObject({ ok: false });
    expect(await readCiRecoveryLedgerForResume({ runPaths: legacy, recoveryRunId: 'legacy' })).toBeUndefined();

    expect(await migrateCiRecoveryLedgerV1({ runPaths: legacy, recoveryRunId: 'legacy',
      repository: '/remote', prNumber: 123, legacyHash: 'c'.repeat(64),
      legacyConsumedFixes: 1, legacyConsumedReruns: 0, oldWriterStopped: true }))
      .toEqual({ ok: true, migrated: true });
    expect(await migrateCiRecoveryLedgerV1({ runPaths: legacy, recoveryRunId: 'legacy',
      repository: '/remote', prNumber: 123, legacyHash: 'd'.repeat(64),
      legacyConsumedFixes: 2, legacyConsumedReruns: 1, oldWriterStopped: true }))
      .toMatchObject({ ok: false });
    expect(findCiRecoveryLineage((await readCiRecoveryLedgerForResume({ runPaths: legacy,
      recoveryRunId: 'legacy' }))!.record, 'missing')).toBeUndefined();
  });

  it('大文字legacyHashの再移行・別PR番号の再利用拒否・checkpointレポート状態のハッシュ反映を保証する', async () => {
    const legacy = buildRunPaths(project, 'legacy-upper');
    const upperHash = 'A'.repeat(64);
    expect(await migrateCiRecoveryLedgerV1({ runPaths: legacy, recoveryRunId: 'legacy-upper',
      repository: '/remote', prNumber: 123, legacyHash: upperHash,
      legacyConsumedFixes: 1, legacyConsumedReruns: 0, oldWriterStopped: true }))
      .toEqual({ ok: true, migrated: true });
    expect(await migrateCiRecoveryLedgerV1({ runPaths: legacy, recoveryRunId: 'legacy-upper',
      repository: '/remote', prNumber: 123, legacyHash: upperHash,
      legacyConsumedFixes: 1, legacyConsumedReruns: 0, oldWriterStopped: true }))
      .toEqual({ ok: true, migrated: false });

    const basePoint = resumePoint(1);
    const withMissing: WorkflowResumePoint = { ...basePoint, missing_report_generations: { 'r.md': ['gen-1'] } };
    const withRecovery: WorkflowResumePoint = { ...basePoint, report_input_recoveries: { 'r.md': basePoint.stack } };
    expect(checkpointHashOf(basePoint)).not.toBe(checkpointHashOf(withMissing));
    expect(checkpointHashOf(basePoint)).not.toBe(checkpointHashOf(withRecovery));

    const source = buildRunPaths(project, 'source-pr-mismatch');
    const first = await decideCiRecoveryRequeue({
      runPaths: source, source: { sourceRunSlug: 'source-pr-mismatch', resumeMode: 'requeue' },
      resumePoint: basePoint, repository: '/remote', prNumber: 123,
    }, 'target-1');
    expect(first.kind).toBe('select');
    const wrongPr = await decideCiRecoveryRequeue({
      runPaths: source, source: { sourceRunSlug: 'source-pr-mismatch', resumeMode: 'requeue' },
      resumePoint: basePoint, repository: '/remote', prNumber: 124,
    }, 'target-2');
    expect(wrongPr).toMatchObject({ kind: 'refuse', reason: expect.stringContaining('different PR') });
  });
});
