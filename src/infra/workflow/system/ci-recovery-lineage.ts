import { createHash } from 'node:crypto';
import type { RunPaths } from '../../../core/workflow/run/run-paths.js';
import type { RunResumeSource } from '../../../core/workflow/run/run-meta.js';
import type { WorkflowResumePoint } from '../../../core/models/types.js';
import {
  beginCiRecoveryRun,
  findCiRecoveryLineage,
  markCiRecoveryTarget,
  readCiRecoveryLedgerForResume,
  selectCiRecoveryTarget,
  type CiRecoveryLineageEntry,
} from './ci-recovery-ledger.js';

/**
 * #292 requeue lineage at the entrances (design `b58876c0`, "後続の検索と公開"). A requeue builds a request key from
 * the recovery id, the source slug, the saved checkpoint and the resume kind. Selection, target creation and
 * publication are consumed in that order under the ledger lock, so two targets of one source never both act and a
 * repeat of the same request resolves the already chosen target instead of opening another.
 *
 * Only the parts that need a live ledger and a real run directory live here; the entrances pass the values they
 * already validated. When the inputs needed for a proof are missing the caller must stop before any Git action.
 */
export interface CiRecoveryRequeueRequest {
  /** The physical record that owns this request's keys (A), already opened by the caller. */
  readonly runPaths: RunPaths;
  /**
   * The verified canonical recovery id of that record. A continuation's source slug (B) is only the origin of the
   * request; the ledger it is written in keeps its own id (A), so all ledger calls use this id. Defaults to the source
   * slug, which is the same id for a first-level requeue.
   */
  readonly recoveryRunId?: string;
  readonly source: RunResumeSource;
  readonly resumePoint: WorkflowResumePoint | undefined;
  readonly repository: string;
  readonly prNumber: number;
}

/** Canonical hash of the saved checkpoint the requeue resumes from; absent frames cannot prove a request key. */
export function checkpointHashOf(resumePoint: WorkflowResumePoint | undefined): string | undefined {
  if (resumePoint === undefined) return undefined;
  const canonical = JSON.stringify({
    stack: resumePoint.stack,
    iteration: resumePoint.iteration,
    workflow_call_invocations: resumePoint.workflow_call_invocations,
    workflow_step_participations: resumePoint.workflow_step_participations,
    ...(resumePoint.missing_report_generations === undefined
      ? {}
      : { missing_report_generations: resumePoint.missing_report_generations }),
    ...(resumePoint.report_input_recoveries === undefined
      ? {}
      : { report_input_recoveries: resumePoint.report_input_recoveries }),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** `<source>:<checkpoint>:<mode>` — stable for the same saved run and checkpoint, distinct for a new tip. */
export function ciRecoveryRequestKey(input: {
  readonly sourceSlug: string;
  readonly checkpointHash: string;
  readonly resumeMode: string;
}): string {
  return `${input.sourceSlug}:${input.checkpointHash}:${input.resumeMode}`;
}

export type CiRecoveryRequeueDecision =
  | { readonly kind: 'not_applicable' }
  | { readonly kind: 'reuse'; readonly targetSlug: string; readonly entry: CiRecoveryLineageEntry;
      readonly requestKey: string; readonly ownerToken: string }
  | { readonly kind: 'select'; readonly targetSlug: string; readonly requestKey: string; readonly ownerToken: string }
  | { readonly kind: 'refuse'; readonly reason: string };

/**
 * Decides whether this requeue continues one recovery. A managed resume needs a source slug, a saved checkpoint and
 * a resolvable ledger; anything missing refuses before a target directory is chosen. A requeue whose source ledger
 * has no record keeps `reuse`/`select` out of scope here and is handled by the stage-1 stop gates.
 */
export async function decideCiRecoveryRequeue(
  request: CiRecoveryRequeueRequest,
  proposedTargetSlug: string,
): Promise<CiRecoveryRequeueDecision> {
  const sourceSlug = request.source.sourceRunSlug;
  if (sourceSlug === undefined) return { kind: 'not_applicable' };
  const checkpointHash = checkpointHashOf(request.resumePoint);
  if (checkpointHash === undefined) {
    return { kind: 'refuse', reason: 'CI recovery requeue has no saved checkpoint to bind the request key' };
  }
  const requestKey = ciRecoveryRequestKey({
    sourceSlug, checkpointHash, resumeMode: request.source.resumeMode,
  });
  // The record keeps its own recovery id (A); the source slug (B) is where the request came from.
  const recoveryRunId = request.recoveryRunId ?? sourceSlug;
  let ledger = await readCiRecoveryLedgerForResume({ runPaths: request.runPaths, recoveryRunId });
  // The physical record owns the request keys. It is opened once here when absent; once a record exists it is never
  // re-created, and one that belongs to another recovery id is refused rather than replaced.
  if (ledger === undefined) {
    await beginCiRecoveryRun({ runPaths: request.runPaths, recoveryRunId,
      repository: request.repository, prNumber: request.prNumber });
    ledger = await readCiRecoveryLedgerForResume({ runPaths: request.runPaths, recoveryRunId });
  }
  if (ledger === undefined) {
    return { kind: 'refuse', reason: 'CI recovery source ledger is unavailable for this requeue' };
  }
  if (ledger.record.recoveryRunId !== recoveryRunId) {
    return { kind: 'refuse', reason: 'CI recovery ledger belongs to a different recovery run' };
  }
  if (ledger.record.prNumber !== request.prNumber) {
    return { kind: 'refuse', reason: 'CI recovery ledger belongs to a different PR' };
  }
  const existing = findCiRecoveryLineage(ledger.record, requestKey);
  if (existing !== undefined) {
    return { kind: 'reuse', targetSlug: existing.targetSlug, entry: existing, requestKey,
      ownerToken: existing.ownerToken };
  }
  const ownerToken = createHash('sha256').update(`${sourceSlug}\u0000${requestKey}\u0000${proposedTargetSlug}`).digest('hex').slice(0, 32);
  // The source slug stays only where it means "where the request came from": the request key and the lineage
  // source it is recorded under. The record keeps its own recovery id.
  const selected = await selectCiRecoveryTarget({
    runPaths: request.runPaths, recoveryRunId, requestKey, sourceSlug,
    checkpointHash, resumeMode: request.source.resumeMode, targetSlug: proposedTargetSlug, ownerToken,
  });
  if (!selected.ok) return { kind: 'refuse', reason: selected.reason };
  if (selected.reused) {
    return { kind: 'reuse', targetSlug: selected.entry.targetSlug, entry: selected.entry, requestKey,
      ownerToken: selected.entry.ownerToken };
  }
  return { kind: 'select', targetSlug: selected.entry.targetSlug, requestKey, ownerToken: selected.entry.ownerToken };
}

/** Records that the selected target's run directory now exists, bound to the owner token that selected it. */
export async function markCiRecoveryTargetCreated(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly requestKey: string;
  readonly ownerToken: string;
}): Promise<boolean> {
  const marked = await markCiRecoveryTarget({ ...input, targetCreated: true });
  return marked.ok;
}

/** Records that the publish markers are durable so the engine may start against this target. */
export async function markCiRecoveryTargetPublished(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly requestKey: string;
  readonly ownerToken: string;
}): Promise<boolean> {
  const marked = await markCiRecoveryTarget({ ...input, published: true });
  return marked.ok;
}
