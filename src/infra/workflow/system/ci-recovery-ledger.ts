import { closeSync, fsyncSync, openSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod/v4';
import type { RunPaths } from '../../../core/workflow/run/run-paths.js';
import { ensurePrivateDirectory, readPrivateFileState, writePrivateFile } from '../../../shared/utils/private-file.js';
import { runPrivateFileExclusive } from '../../../shared/utils/private-file-lock.js';

/**
 * #292 trial budget ledger. The reviewed design (docs/design/issue-292-ci-recovery-decision.md, "試行枠の永続化")
 * keeps one recovery run's consumed budgets and action results across resume, HEAD and attempt changes:
 *
 * - a recovery run id, repository and PR, a record version/generation and a zeroed total are persisted first;
 * - a fix or rerun slot is consumed *before* the agent or the first send, under an exclusive update that binds
 *   the target HEAD/attempt and an operation id, and an unconfirmed reservation is never returned;
 * - every action's result is recorded per operation, a partial or unknown multi-run send stops the rest;
 * - a resume compares the saved checkpoint with the run id, generation, monotonic version, consumed counts and
 *   terminal results, and stops on a missing, unknown, mismatched or unconfirmed record.
 *
 * The record lives in the run's own `ci-recovery-ledger` directory and is published atomically as a private
 * file, like the other run-owned artifacts. Updates are serialized per record path by an in-process async
 * mutex: a recovery run is one engine process, updates arrive concurrently on its event loop, and a blocking
 * file lock would stall that loop. It is never an eligibility proof of its own: only a record read under the
 * mutex by the same run may drive an action.
 */
const pathTails = new Map<string, Promise<void>>();

async function withPathMutex<Result>(path: string, action: () => Promise<Result> | Result): Promise<Result> {
  const previous = pathTails.get(path) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>((resolve) => { release = resolve; });
  pathTails.set(path, previous.then(() => tail, () => tail));
  await previous.catch(() => undefined);
  try {
    return await action();
  } finally {
    release();
  }
}
export const CiRecoveryLedgerRecordSchema = z.object({
  format: z.literal('takt.ci-recovery-ledger/1'),
  recoveryRunId: z.string().min(1),
  repository: z.string().min(1),
  prNumber: z.number().int().positive(),
  generation: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  consumedFixes: z.number().int().nonnegative(),
  consumedReruns: z.number().int().nonnegative(),
  /** Latest saved evidence identity (HEAD + attempts). A change advances the generation, never the totals. */
  evidenceKey: z.string().optional(),
  operations: z.array(z.object({
    id: z.string().min(1),
    kind: z.enum(['fix', 'rerun']),
    status: z.enum(['pending', 'confirmed', 'failed', 'unknown']),
    headSha: z.string().regex(/^[0-9a-f]{40}$/i),
    attempts: z.array(z.object({ id: z.number().int().positive(), attempt: z.number().int().positive() })),
    error: z.string().optional(),
  })),
  // #292 requeue lineage (design `b58876c0`, "作用結果と試行枠"): a fix round's `confirmed` state does not prove
  // whether its push was never sent or already applied. Only a delivery receipt bound to the same recovery run,
  // the fix operation and the target HEAD proves an applied push, so a direct `push_ci_fix` restart can resume the
  // next path without resending. A record without such a receipt stops before any Git action.
  pushReceipts: z.array(z.object({
    operationId: z.string().min(1),
    headSha: z.string().regex(/^[0-9a-f]{40}$/i),
    status: z.enum(['confirmed', 'failed', 'unknown']),
    error: z.string().optional(),
  })).optional(),
});
export type CiRecoveryLedgerRecord = z.infer<typeof CiRecoveryLedgerRecordSchema>;

export const CI_RECOVERY_MAX_FIXES = 2;
export const CI_RECOVERY_MAX_RERUNS = 1;

export type CiRecoveryLedgerOutcome =
  | { readonly ok: true; readonly record: CiRecoveryLedgerRecord }
  | { readonly ok: false; readonly reason: string };

export class CiRecoveryLedgerError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

function ledgerDirectory(runPaths: RunPaths): string {
  return join(runPaths.runRootAbs, 'ci-recovery-ledger');
}

function ledgerPath(runPaths: RunPaths): string {
  return join(ledgerDirectory(runPaths), 'ledger.json');
}

function readRecord(path: string): CiRecoveryLedgerRecord | undefined {
  const snapshot = readPrivateFileState(path);
  if (!('content' in snapshot)) return undefined;
  return CiRecoveryLedgerRecordSchema.parse(JSON.parse(snapshot.content.toString('utf8')));
}

/**
 * Applies `mutate` under the per-record mutex. `mutate` returning `undefined` means "no change": the record is
 * left as it is and `committed` is `false`, so a caller that refused (an expired budget, an unconfirmed action,
 * a stale generation) can report its refusal instead of mistaking the unchanged record for its own write.
 */
function updateRecord(
  runPaths: RunPaths,
  mutate: (record: CiRecoveryLedgerRecord | undefined) => CiRecoveryLedgerRecord | undefined,
): Promise<{ readonly record: CiRecoveryLedgerRecord | undefined; readonly committed: boolean }> {
  const path = ledgerPath(runPaths);
  // Design "同じ回復を複数プロセスが扱う場合": serialise updates across processes, not just this Node process, so
  // two targets of the same recovery cannot consume the record concurrently. The in-process mutex only queues
  // callers that cannot take the file lock in time; the file lock is the authority.
  return withPathMutex(path, () => runPrivateFileExclusive(`${path}.lock`, () => {
    ensurePrivateDirectory(ledgerDirectory(runPaths));
    const current = readRecord(path);
    const next = mutate(current);
    if (next === undefined) return { record: current, committed: false };
    const parsed = CiRecoveryLedgerRecordSchema.parse(next);
    if (current !== undefined && parsed.version !== current.version + 1) {
      throw new CiRecoveryLedgerError('CI recovery ledger version did not advance');
    }
    if (current === undefined && parsed.version !== 1) {
      throw new CiRecoveryLedgerError('CI recovery ledger must start at version 1');
    }
    writePrivateFile(path, `${JSON.stringify(parsed, null, 2)}\n`);
    fsyncParentDirectory(ledgerDirectory(runPaths));
    return { record: parsed, committed: true };
  }));
}

/** Durably commits the rename of the ledger file by syncing its parent directory (design "保存場所とロック"). */
function fsyncParentDirectory(directory: string): void {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(directory, 'r');
    fsyncSync(descriptor);
  } catch {
    // Some platforms cannot fsync a directory; the atomic rename still published the file.
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function attemptsOf(runIds: ReadonlyArray<{ id: number; attempt: number }>): Array<{ id: number; attempt: number }> {
  const unique = new Map<number, number>();
  for (const run of runIds) unique.set(run.id, run.attempt);
  return [...unique].map(([id, attempt]) => ({ id, attempt }));
}

/** Opens (or reuses) the recovery run's ledger for this repository and PR, consuming nothing. */
export async function beginCiRecoveryRun(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly repository: string;
  readonly prNumber: number;
}): Promise<CiRecoveryLedgerRecord> {
  const { record } = await updateRecord(input.runPaths, (current) => {
    if (current !== undefined) {
      if (current.recoveryRunId !== input.recoveryRunId) {
        throw new CiRecoveryLedgerError('CI recovery ledger belongs to a different recovery run');
      }
      // The recovery-run id already scopes the record; the repository is recorded once from whichever caller
      // opened it (the engine and a mocked service may spell the same remote differently) and is not re-checked.
      if (current.prNumber !== input.prNumber) {
        throw new CiRecoveryLedgerError('CI recovery ledger belongs to a different PR');
      }
      return undefined;
    }
    return {
      format: 'takt.ci-recovery-ledger/1', recoveryRunId: input.recoveryRunId, repository: input.repository,
      prNumber: input.prNumber, generation: 0, version: 1,
      consumedFixes: 0, consumedReruns: 0, operations: [],
    };
  });
  if (record === undefined) throw new CiRecoveryLedgerError('CI recovery ledger could not be opened');
  return record;
}

function eligibilityOf(record: CiRecoveryLedgerRecord, kind: 'fix' | 'rerun'): string | undefined {
  const unknown = record.operations.find((operation) => operation.status === 'unknown' || operation.status === 'pending');
  if (unknown !== undefined) {
    return `CI recovery has an unconfirmed ${unknown.kind} action (${unknown.id}); it may have taken effect`;
  }
  const used = kind === 'fix' ? record.consumedFixes : record.consumedReruns;
  const limit = kind === 'fix' ? CI_RECOVERY_MAX_FIXES : CI_RECOVERY_MAX_RERUNS;
  if (used >= limit) return `CI recovery ${kind} budget is exhausted`;
  return undefined;
}

/**
 * Consumes one `fix` or `rerun` slot before the action starts. The bound target must match the record's
 * generation; any pending or unknown operation already stops every further reservation.
 */
export async function reserveCiRecoveryOperation(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly kind: 'fix' | 'rerun';
  readonly generation: number;
  readonly headSha: string;
  readonly runs: ReadonlyArray<{ id: number; attempt: number }>;
  readonly operationId: string;
}): Promise<CiRecoveryLedgerOutcome> {
  let refusal: string | undefined;
  const { record, committed } = await updateRecord(input.runPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    if (current.recoveryRunId !== input.recoveryRunId) { refusal = 'CI recovery ledger belongs to another run'; return undefined; }
    if (current.generation !== input.generation) { refusal = 'CI recovery generation changed'; return undefined; }
    const ineligible = eligibilityOf(current, input.kind);
    if (ineligible !== undefined) { refusal = ineligible; return undefined; }
    return {
      ...current,
      version: current.version + 1,
      consumedFixes: current.consumedFixes + (input.kind === 'fix' ? 1 : 0),
      consumedReruns: current.consumedReruns + (input.kind === 'rerun' ? 1 : 0),
      operations: [...current.operations, {
        id: input.operationId, kind: input.kind, status: 'pending' as const, headSha: input.headSha,
        attempts: attemptsOf(input.runs),
      }],
    };
  });
  if (!committed) return { ok: false, reason: refusal ?? 'CI recovery ledger could not record the reservation' };
  if (record === undefined) return { ok: false, reason: 'CI recovery ledger could not record the reservation' };
  return { ok: true, record };
}

/** Records a terminal result for a reserved operation. A `confirmed` result keeps the consumed slot; nothing returns it. */
export async function settleCiRecoveryOperation(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly operationId: string;
  readonly status: 'confirmed' | 'failed' | 'unknown';
  readonly error?: string;
}): Promise<CiRecoveryLedgerOutcome> {
  let refusal: string | undefined;
  const { record, committed } = await updateRecord(input.runPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    if (current.recoveryRunId !== input.recoveryRunId) { refusal = 'CI recovery ledger belongs to another run'; return undefined; }
    const existing = current.operations.find((operation) => operation.id === input.operationId);
    if (existing === undefined) { refusal = 'CI recovery operation was never reserved'; return undefined; }
    if (existing.status !== 'pending') {
      if (existing.status === input.status) return undefined;
      refusal = `CI recovery operation ${input.operationId} already ended as ${existing.status}`;
      return undefined;
    }
    return {
      ...current,
      version: current.version + 1,
      operations: current.operations.map((operation) => operation.id === input.operationId
        ? { ...operation, status: input.status, ...(input.error === undefined ? {} : { error: input.error }) }
        : operation),
    };
  });
  if (!committed) return { ok: false, reason: refusal ?? 'CI recovery ledger could not record the result' };
  if (record === undefined) return { ok: false, reason: 'CI recovery ledger could not record the result' };
  return { ok: true, record };
}

/**
 * #292 "試行枠の永続化" step 1: after the run saves a new evidence set, record its identity and advance the
 * generation only when the identity changed. Totals and operation results carry across HEAD and attempt changes.
 */
export async function recordCiRecoveryEvidenceGeneration(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly evidenceKey: string;
}): Promise<CiRecoveryLedgerOutcome> {
  let refusal: string | undefined;
  const { record, committed } = await updateRecord(input.runPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    if (current.recoveryRunId !== input.recoveryRunId) { refusal = 'CI recovery ledger belongs to another run'; return undefined; }
    if (current.evidenceKey === input.evidenceKey) return undefined;
    return { ...current, version: current.version + 1, generation: current.generation + 1, evidenceKey: input.evidenceKey };
  });
  if (!committed) return { ok: false, reason: refusal ?? 'CI recovery ledger could not record the evidence generation' };
  if (record === undefined) return { ok: false, reason: 'CI recovery ledger could not record the evidence generation' };
  return { ok: true, record };
}

/** Records the delivery result of a push bound to the fix operation it completes (new format, design "作用別の結果"). */
export async function recordCiRecoveryPushReceipt(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly operationId: string;
  readonly headSha: string;
  readonly status: 'confirmed' | 'failed' | 'unknown';
  readonly error?: string;
}): Promise<CiRecoveryLedgerOutcome> {
  let refusal: string | undefined;
  const { record, committed } = await updateRecord(input.runPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    if (current.recoveryRunId !== input.recoveryRunId) { refusal = 'CI recovery ledger belongs to another run'; return undefined; }
    const operation = current.operations.find((candidate) => candidate.id === input.operationId);
    if (operation === undefined || operation.kind !== 'fix' || operation.headSha !== input.headSha) {
      refusal = 'CI recovery push receipt has no matching fix operation';
      return undefined;
    }
    const existing = (current.pushReceipts ?? []).find((receipt) => receipt.operationId === input.operationId);
    if (existing !== undefined) {
      if (existing.status === input.status) return undefined;
      refusal = `CI recovery push receipt for ${input.operationId} already ended as ${existing.status}`;
      return undefined;
    }
    return {
      ...current,
      version: current.version + 1,
      pushReceipts: [...(current.pushReceipts ?? []), {
        operationId: input.operationId, headSha: input.headSha, status: input.status,
        ...(input.error === undefined ? {} : { error: input.error }),
      }],
    };
  });
  if (!committed) return { ok: false, reason: refusal ?? 'CI recovery ledger could not record the push receipt' };
  if (record === undefined) return { ok: false, reason: 'CI recovery ledger could not record the push receipt' };
  return { ok: true, record };
}

/**
 * The receipt that proves the design's `push_ci_fix` restart may continue: a push bound to the latest fix round of
 * this recovery run for the target HEAD. A `confirmed` fix alone never qualifies; the caller must stop otherwise.
 */
export function provenPushReceipt(record: CiRecoveryLedgerRecord, headSha: string):
  { readonly status: 'confirmed' | 'failed' | 'unknown' } | undefined {
  const fix = [...record.operations].reverse().find((operation) => operation.kind === 'fix' && operation.headSha === headSha);
  if (fix === undefined) return undefined;
  const receipt = (record.pushReceipts ?? []).find((candidate) => candidate.operationId === fix.id && candidate.headSha === headSha);
  return receipt === undefined ? undefined : { status: receipt.status };
}

/** Moves the record to a new evidence generation after the previous version was verified. */
export async function advanceCiRecoveryGeneration(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly expectedVersion: number;
  readonly generation: number;
}): Promise<CiRecoveryLedgerOutcome> {
  let refusal: string | undefined;
  const { record, committed } = await updateRecord(input.runPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    if (current.recoveryRunId !== input.recoveryRunId) { refusal = 'CI recovery ledger belongs to another run'; return undefined; }
    if (current.version !== input.expectedVersion) { refusal = 'CI recovery ledger version changed'; return undefined; }
    if (input.generation < current.generation) { refusal = 'CI recovery generation regressed'; return undefined; }
    return { ...current, version: current.version + 1, generation: input.generation };
  });
  if (!committed) return { ok: false, reason: refusal ?? 'CI recovery ledger could not advance its generation' };
  if (record === undefined) return { ok: false, reason: 'CI recovery ledger could not advance its generation' };
  return { ok: true, record };
}

export interface CiRecoveryLedgerReconciliation {
  readonly record: CiRecoveryLedgerRecord;
  /** `undefined` when the record allows the action; otherwise why the run must stop. */
  readonly refusal: Record<'fix' | 'rerun', string | undefined>;
}

/**
 * Reads the record for a resume and reports whether each budgeted action is still eligible. A missing record,
 * a different run id, an unconfirmed action, or a consumption that hides a partial send all refuse.
 */
export async function readCiRecoveryLedgerForResume(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
}): Promise<CiRecoveryLedgerReconciliation | undefined> {
  const path = ledgerPath(input.runPaths);
  const record = await withPathMutex(path, () => readRecord(path));
  if (record === undefined) return undefined;
  if (record.recoveryRunId !== input.recoveryRunId) {
    const refusal = 'CI recovery ledger belongs to another run';
    return { record, refusal: { fix: refusal, rerun: refusal } };
  }
  const refusal = { fix: eligibilityOf(record, 'fix'), rerun: eligibilityOf(record, 'rerun') };
  return { record, refusal };
}

/** Stable operation id from the recovery run, action, target and a fresh token, so retries within a run never collide. */
export function ciRecoveryOperationId(input: {
  readonly recoveryRunId: string;
  readonly kind: 'fix' | 'rerun';
  readonly generation: number;
  readonly headSha: string;
}): string {
  return `${input.kind}-${createHash('sha256').update(
    `${input.recoveryRunId}\u0000${input.kind}\u0000${input.generation}\u0000${input.headSha}\u0000${randomUUID()}`,
  ).digest('hex').slice(0, 24)}`;
}
