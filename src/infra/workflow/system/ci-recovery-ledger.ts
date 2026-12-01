import { lstatSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { z } from 'zod/v4';
import { buildRunPathsFromRunsDirectory } from '../../../core/workflow/run/run-paths.js';
import type { RunPaths } from '../../../core/workflow/run/run-paths.js';
import {
  ensurePrivateDirectory, isPublishedPrivateArtifactError, readPrivateFileState, writePrivateFile,
  type PrivateArtifactPostPublicationError,
} from '../../../shared/utils/private-file.js';
import { runPrivateFileExclusive } from '../../../shared/utils/private-file-lock.js';
import { readRunMeta } from '../../../core/workflow/run/run-meta.js';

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
  /**
   * #292 "回復ごとの単一記録": the run whose execution record this ledger was opened under. It makes a managed target
   * identifiable from the record alone when its reference is gone; a later run that names the same parent is the
   * target of one continuation document, never a fresh record.
   */
  runSlug: z.string().min(1).optional(),
  /** The saved run this record continues, recorded once from the run that opened it. */
  sourceRunSlug: z.string().min(1).optional(),
  operations: z.array(z.object({
    id: z.string().min(1),
    kind: z.enum(['fix', 'rerun']),
    status: z.enum(['pending', 'confirmed', 'failed', 'unknown']),
    headSha: z.string().regex(/^[0-9a-f]{40}$/i),
    attempts: z.array(z.object({ id: z.number().int().positive(), attempt: z.number().int().positive(),
      // #292 per-target outcome: the reservation starts without a status; settling records the delivered prefix,
      // the unknown send and the never-sent suffix so a restart can tell which runs were already applied.
      status: z.enum(['delivered', 'notSent', 'unknown']).optional() })),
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
    /** #292 per-action detail: the local commit and each push destination's own outcome. */
    commitStatus: z.enum(['pending', 'delivered', 'unknown']).optional(),
    destinations: z.array(z.object({
      destination: z.string(),
      status: z.enum(['notSent', 'delivered', 'unknown']),
    })).optional(),
  })).optional(),
  // #292 requeue lineage (design `b58876c0`, "後続の検索と公開"): a requeue request is identified by the recovery
  // id, the source slug, the saved checkpoint hash and the resume kind. The first compare-and-swap consumes that
  // key and records the single chosen target, its owner token/generation and the publication markers; every later
  // attempt resolves the same target before looking at the directory.
  lineage: z.array(z.object({
    requestKey: z.string().min(1),
    sourceSlug: z.string().min(1),
    checkpointHash: z.string().min(1),
    resumeMode: z.string().min(1),
    targetSlug: z.string().min(1),
    ownerToken: z.string().min(1),
    ownerGeneration: z.number().int().positive(),
    /** The target run directory was created. */
    targetCreated: z.boolean(),
    /** The checkpoint/meta were published from the identified staging. */
    published: z.boolean(),
    /** tip advanced past this request; a later request re-derives its own key from the new tip. */
    tip: z.string().min(1),
    /** This released target is the record's current tip: the continuation the next selection starts from. */
    currentTip: z.boolean().optional(),
    /** The exact terminal result this entry was released with; a repeat is answered only from this content. */
    resultContentHash: z.string().min(1).optional(),
    closed: z.boolean(),
  })).optional(),
  migration: z.object({ legacyHash: z.string().regex(/^[0-9a-f]{64}$/i), migratedAt: z.string() }).optional(),
});
export type CiRecoveryLedgerRecord = z.infer<typeof CiRecoveryLedgerRecordSchema>;
export type CiRecoveryLineageEntry = NonNullable<CiRecoveryLedgerRecord['lineage']>[number];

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
  // Distinguish "no record yet" (the ledger directory does not exist) from "the record location is unreadable"
  // (the ledger directory path exists but is not a directory). `lstatOrUndefined` inside the private-file reader
  // swallows ENOTDIR, which would otherwise turn an unreadable location into a silently absent record.
  const directory = dirname(path);
  let directoryStat: ReturnType<typeof lstatSync> | undefined;
  try {
    directoryStat = lstatSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    directoryStat = undefined;
  }
  if (directoryStat !== undefined && !directoryStat.isDirectory()) {
    throw new CiRecoveryLedgerError(`CI recovery ledger is unreadable: ${directory} is not a directory`);
  }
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
  return withPathMutex(path, () => runLedgerExclusive(`${path}.lock`, () => {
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
    writeDurableLedgerFile(path, `${JSON.stringify(parsed, null, 2)}\n`);
    return { record: parsed, committed: true };
  }));
}

const UNSUPPORTED_DIR_FSYNC_CODES = new Set(['EINVAL', 'ENOTSUP', 'EBADF', 'EPERM']);

function toLedgerPublicationError(error: PrivateArtifactPostPublicationError): CiRecoveryLedgerError {
  return new CiRecoveryLedgerError(
    `CI recovery ledger publication is not durable (parent fsync failed${error.code === undefined ? '' : `: ${error.code}`})`,
    { cause: error },
  );
}

/**
 * Durably publishes a ledger artifact (design "保存場所とロック": "親を fsync してから成功を返す").
 * `writePrivateFile` syncs the parent directory after rename and throws `PrivateArtifactPostPublicationError`
 * if that post-publication sync fails. A genuine fsync failure means the publication is not known to be durable,
 * so the caller must treat the update as failed and start no action; only the platform errno values that mean
 * "this filesystem cannot sync a directory" are tolerated.
 */
function writeDurableLedgerFile(path: string, content: string): void {
  try {
    writePrivateFile(path, content);
  } catch (error) {
    if (isPublishedPrivateArtifactError(error)) {
      if (error.cleanupError === undefined && error.code !== undefined && UNSUPPORTED_DIR_FSYNC_CODES.has(error.code)) {
        return;
      }
      throw toLedgerPublicationError(error);
    }
    throw error;
  }
}

/**
 * Runs a ledger mutation under the cross-process file lock, translating any post-publication parent-directory
 * sync failure from lock acquisition into a `CiRecoveryLedgerError`.
 */
function runLedgerExclusive<Result>(lockPath: string, action: () => Result): Result {
  try {
    return runPrivateFileExclusive(lockPath, action);
  } catch (error) {
    if (isPublishedPrivateArtifactError(error)) {
      throw toLedgerPublicationError(error);
    }
    throw error;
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
  /** The run's execution record (used for its slug and the saved run it restarts); defaults to the run's own meta. */
  readonly runMetaPath?: string;
}): Promise<CiRecoveryLedgerRecord> {
  const guarded = await guardCiRecoveryTarget(input.runPaths, input.recoveryRunId);
  if ('stop' in guarded) throw new CiRecoveryLedgerError(guarded.stop);
  const target = guarded.target;
  // A managed continuation whose reference could not prove the checkpoint must not open a fresh record: that would
  // re-initialise the lineage to zero. Stop before touching the canonical record.
  assertContinuationCheckpoint(target);
  const { record } = await updateRecord(target.runPaths, (current) => {
    if (current !== undefined) {
      if (current.recoveryRunId !== target.recoveryRunId) {
        throw new CiRecoveryLedgerError('CI recovery ledger belongs to a different recovery run');
      }
      // The recovery-run id already scopes the record; the repository is recorded once from whichever caller
      // opened it (the engine and a mocked service may spell the same remote differently) and is not re-checked.
      if (current.prNumber !== input.prNumber) {
        throw new CiRecoveryLedgerError('CI recovery ledger belongs to a different PR');
      }
      return undefined;
    }
    // The record is opened by this run: its slug (or the canonical id it resolves to) and the saved run its own
    // execution record names are the continuation's durable identity, independent of the reference file.
    const metaPath = input.runMetaPath ?? input.runPaths.metaAbs;
    const meta = readRunMeta(metaPath);
    const sourceRunSlug = meta?.sourceRunSlug;
    return {
      format: 'takt.ci-recovery-ledger/1', recoveryRunId: target.recoveryRunId, repository: input.repository,
      prNumber: input.prNumber, generation: 0, version: 1,
      consumedFixes: 0, consumedReruns: 0, operations: [],
      runSlug: meta?.runSlug ?? input.runPaths.slug,
      ...(sourceRunSlug === undefined ? {} : { sourceRunSlug }),
    };
  });
  if (record === undefined) throw new CiRecoveryLedgerError('CI recovery ledger could not be opened');
  return record;
}

/**
 * #292 "回復ごとの単一記録" (design `b58876c0` "同じ回復を複数プロセスが扱う場合" 1): a target that continues a
 * source recovery holds only a reference to the canonical source record. The reference names the source slug, the
 * canonical recovery id, the source's storage target (repository), the owner token/generation that selected the
 * target, and whether a saved checkpoint proved the continuation. It is written before the target's bootstrap, so
 * the target's ledger actions resolve to the one canonical record and slots/effects never split across targets.
 */
export const CiRecoveryReferenceSchema = z.object({
  format: z.literal('takt.ci-recovery-reference/1'),
  /** The saved run this continuation was requested from (B); it need not own a ledger of its own. */
  sourceSlug: z.string().min(1),
  /**
   * The physical run directory that holds the canonical record. It is the record's own slug (A), which differs from
   * `sourceSlug` when this continuation was requested from another continuation's target; a first-level reference
   * omits it because the record's directory is the source run itself.
   */
  ledgerSlug: z.string().min(1).optional(),
  recoveryRunId: z.string().min(1),
  repository: z.string().min(1),
  prNumber: z.number().int().positive(),
  targetSlug: z.string().min(1),
  ownerToken: z.string().min(1),
  ownerGeneration: z.number().int().positive(),
  checkpointHash: z.string().min(1).optional(),
  checkpoint: z.boolean(),
  /**
   * The request key this owner was selected under and the owner evidence, recorded so the run's own terminal can
   * name them. A first-level reference omits them where an older writer produced it.
   */
  requestKey: z.string().min(1).optional(),
});
export type CiRecoveryReference = z.infer<typeof CiRecoveryReferenceSchema>;

function referencePath(runPaths: RunPaths): string {
  return join(ledgerDirectory(runPaths), 'reference.json');
}

/** Reads a target's reference, distinguishing "no reference" from an unreadable reference location. */
function readReference(runPaths: RunPaths): CiRecoveryReference | undefined {
  const path = referencePath(runPaths);
  const directory = dirname(path);
  const directoryStat = lstatOrDirectory(directory);
  if (directoryStat !== undefined && !directoryStat) {
    throw new CiRecoveryLedgerError(`CI recovery reference is unreadable: ${directory} is not a directory`);
  }
  const snapshot = readPrivateFileState(path);
  if (!('content' in snapshot)) return undefined;
  return CiRecoveryReferenceSchema.parse(JSON.parse(snapshot.content.toString('utf8')));
}

function lstatOrDirectory(path: string): boolean | undefined {
  try {
    return lstatSync(path).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/**
 * #292 "継続の確定": the confirmed selection of a managed continuation, recorded in the target's ledger directory
 * by the lifecycle before it returns the run handle. It names the source, the owner and whether a saved checkpoint
 * proves the continuation. It is the durable proof that this run continues another, independent of the reference
 * file: when the reference is gone or unreadable, a run with a selection stops instead of opening a new record.
 */
export const CiRecoverySelectionSchema = z.object({
  format: z.literal('takt.ci-recovery-selection/1'),
  sourceSlug: z.string().min(1),
  recoveryRunId: z.string().min(1),
  targetSlug: z.string().min(1),
  ownerToken: z.string().min(1),
  ownerGeneration: z.number().int().positive(),
  checkpoint: z.boolean(),
});
export type CiRecoverySelection = z.infer<typeof CiRecoverySelectionSchema>;

function selectionPath(runPaths: RunPaths): string {
  return join(ledgerDirectory(runPaths), 'selection.json');
}

function readSelection(runPaths: RunPaths): CiRecoverySelection | undefined {
  const path = selectionPath(runPaths);
  const directory = dirname(path);
  const directoryStat = lstatOrDirectory(directory);
  if (directoryStat !== undefined && !directoryStat) {
    throw new CiRecoveryLedgerError(`CI recovery selection is unreadable: ${directory} is not a directory`);
  }
  const snapshot = readPrivateFileState(path);
  if (!('content' in snapshot)) return undefined;
  return CiRecoverySelectionSchema.parse(JSON.parse(snapshot.content.toString('utf8')));
}

/**
 * Records on the run's own execution record that it restarts a saved run, before any ledger action and before the
 * execution bootstrap writes its own meta. The content is read and normalised by the shared run-meta reader, and
 * only the persisted `source_run_slug`/`resume_mode` fields are set, so later writers of the same record keep the
 * same source. A missing or different existing source is refused: the run link must name one saved run.
 */
export function recordCiRecoveryRunLink(input: {
  readonly runPaths: RunPaths;
  readonly runSlug: string;
  readonly sourceSlug: string;
  readonly resumeMode: string;
  /** The run's task and workflow name, used only when this run's execution record does not exist yet. */
  readonly task: string;
  readonly workflow: string;
  readonly startedAt: string;
}): void {
  const path = input.runPaths.metaAbs;
  const existing = readRunMeta(path);
  if (existing !== null && existing.sourceRunSlug !== undefined && existing.sourceRunSlug !== input.sourceSlug) {
    throw new CiRecoveryLedgerError('CI recovery run link conflicts with the saved run of this run');
  }
  const snapshot = readPrivateFileState(path);
  const base = 'content' in snapshot
    ? JSON.parse(snapshot.content.toString('utf8')) as Record<string, unknown>
    : {
      workflow: input.workflow,
      runSlug: input.runSlug,
      runRoot: input.runPaths.runRootRel,
      reportDirectory: input.runPaths.reportsRel,
      contextDirectory: input.runPaths.contextRel,
      logsDirectory: input.runPaths.logsRel,
      status: 'running',
      task: input.task,
      startTime: input.startedAt,
    };
  // Keep every other persisted field as the shared reader normalised it; only the continuation link is written.
  // Both the persisted and the camelCase field name the same saved run, so a later writer of either form, a reader
  // of either form and the shared serialiser all read the same source from this record.
  const linked = {
    ...base, source_run_slug: input.sourceSlug, resume_mode: input.resumeMode,
    sourceRunSlug: input.sourceSlug, resumeMode: input.resumeMode,
  };
  ensurePrivateDirectory(dirname(path));
  writeDurableLedgerFile(path, `${JSON.stringify(linked, null, 2)}\n`);
  const written = readRunMeta(path);
  if (written?.sourceRunSlug !== input.sourceSlug) {
    throw new CiRecoveryLedgerError('CI recovery run link could not be read back from the execution record');
  }
}

/**
 * Publishes the confirmed selection durably. The lifecycle calls it after the target directory is reserved and the
 * lineage records the target, and before the run handle exists, so any later action of this run finds the
 * continuation proof even if its reference is never written or is removed afterwards.
 */
export async function publishCiRecoverySelection(input: {
  readonly runPaths: RunPaths;
  readonly selection: CiRecoverySelection;
}): Promise<void> {
  const path = selectionPath(input.runPaths);
  await withPathMutex(path, () => runLedgerExclusive(`${path}.lock`, () => {
    ensurePrivateDirectory(dirname(path));
    writeDurableLedgerFile(path, `${JSON.stringify(CiRecoverySelectionSchema.parse(input.selection), null, 2)}\n`);
  }));
}

/**
 * Publishes the target's reference durably. Called after the continuation is confirmed under the canonical ledger
 * lock and before the target's bootstrap, so a mid-run stop still finds the reference and can never re-initialise a
 * fresh canonical record. The reference is the only data the target holds.
 */
export async function publishCiRecoveryReference(input: {
  readonly runPaths: RunPaths;
  readonly reference: CiRecoveryReference;
}): Promise<void> {
  const path = referencePath(input.runPaths);
  await withPathMutex(path, () => writeAtomicReference(path, input.reference));
}

async function writeAtomicReference(path: string, reference: CiRecoveryReference): Promise<void> {
  const directory = dirname(path);
  await runLedgerExclusive(`${path}.lock`, () => {
    ensurePrivateDirectory(directory);
    const parsed = CiRecoveryReferenceSchema.parse(reference);
    writeDurableLedgerFile(path, `${JSON.stringify(parsed, null, 2)}\n`);
  });
}

interface ResolvedLedgerTarget {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly checkpoint: boolean;
  /** The reference that resolved this target; `undefined` when the target is its own (normal) record. */
  readonly reference: CiRecoveryReference | undefined;
}

/**
 * Resolves the ledger a target's actions must use. Without a reference the target is its own record (a normal run).
 * With a reference the target resolves to the canonical source record, but only after matching the storage target
 * (repository/PR) and — when present — the checkpoint hash, and that the owner recorded for this exact target still
 * is the recorded owner. A missing, unreadable, old-owner or mismatched reference stops before any action.
 */
async function resolveLedgerTarget(runPaths: RunPaths, recoveryRunId: string): Promise<ResolvedLedgerTarget> {
  const reference = readReference(runPaths);
  if (reference === undefined) return { runPaths, recoveryRunId, checkpoint: true, reference: undefined };
  if (reference.targetSlug !== runPaths.slug) {
    throw new CiRecoveryLedgerError('CI recovery reference does not match this run');
  }
  const runsDirectory = dirname(runPaths.runRootAbs);
  // The record lives in its own directory (ledgerSlug/A), which is not necessarily the run the request came from (B).
  const sourcePaths = buildRunPathsFromRunsDirectory(runsDirectory, reference.ledgerSlug ?? reference.sourceSlug);
  const sourcePath = ledgerPath(sourcePaths);
  const source = await withPathMutex(sourcePath, () => readRecord(sourcePath));
  if (source === undefined) throw new CiRecoveryLedgerError('CI recovery reference source record is missing');
  if (source.recoveryRunId !== reference.recoveryRunId
    || source.repository !== reference.repository || source.prNumber !== reference.prNumber) {
    throw new CiRecoveryLedgerError('CI recovery reference does not match its source record');
  }
  const entry = lineageEntryOf(source, reference);
  if (entry === undefined) throw new CiRecoveryLedgerError('CI recovery reference owner is not the recorded owner');
  if (entry.closed) throw new CiRecoveryLedgerError('CI recovery continuation was closed by its owner');
  if (reference.checkpointHash !== undefined && entry.checkpointHash !== reference.checkpointHash) {
    throw new CiRecoveryLedgerError('CI recovery reference checkpoint does not match the recorded request');
  }
  return { runPaths: sourcePaths, recoveryRunId: reference.recoveryRunId,
    checkpoint: reference.checkpoint && entry.checkpointHash.length > 0, reference };
}

/**
 * Refuses to return a fresh target record for a continuation that lost its reference (see
 * `withholdCiRecoveryAction`, which the ledger entrances call before any write).
 */
const CONTINUATION_UNRESOLVED = 'CI recovery reference is unreadable: the managed continuation has no reference';

/**
 * Gate every ledger entry runs before it acts on a target, except the record's own opener. A target whose
 * reference is present resolves through it. When the reference is absent, the run must not open a fresh record if it
 * is a managed continuation; a continuation is identified from durable records only — a confirmed selection the
 * lifecycle stored in the ledger directory before it returned the run handle, a record the same run opened earlier
 * that names the saved run it restarts, or the canonical record naming this run as its target. The reference file
 * and the checkpoint are never used to identify it. Returns the resolved target, or the stop reason.
 */
async function guardCiRecoveryTarget(runPaths: RunPaths, recoveryRunId: string):
Promise<{ readonly target: ResolvedLedgerTarget } | { readonly stop: string }> {
  let target: ResolvedLedgerTarget;
  try {
    target = await resolveLedgerTarget(runPaths, recoveryRunId);
  } catch (error) {
    if (error instanceof CiRecoveryLedgerError) return { stop: error.message };
    throw error;
  }
  if (target.reference !== undefined) return { target };
  // Both spellings of the saved source are read from this run's own execution record. When they disagree, the
  // continuation cannot be identified (the shared reader would prefer one and hide the other), so no ledger opens.
  const conflict = readRecordedSourceConflict(runPaths);
  if (conflict !== undefined) return { stop: conflict };
  const selection = readSelection(runPaths);
  if (selection !== undefined) {
    // The confirmed selection was published but its reference is gone or unreadable: the canonical record this run
    // must continue is unconfirmable, so this run never opens a target record.
    return { stop: `CI recovery reference is unreadable: continuation ${selection.sourceSlug} -> ${runPaths.slug} has no reference` };
  }
  if (await ownRecordLink(runPaths, recoveryRunId) !== undefined) return { stop: CONTINUATION_UNRESOLVED };
  if (await canonicalLineageNames(runPaths)) return { stop: CONTINUATION_UNRESOLVED };
  return { target };
}

/**
 * A run's execution record may carry the saved run under the persisted form and the camelCase form. The shared
 * reader takes one of them, so a disagreement — or two spellings that both contradict the run's own confirmed
 * selection — would silently decide which continuation this run belongs to. Both are read here, independently of
 * the reference and of the checkpoint. A record that is not this run's own execution record is not evidence of a
 * normal run either: it must be retried, not downgraded.
 */
function readRecordedSourceConflict(runPaths: RunPaths): string | undefined {
  const snapshot = readPrivateFileState(runPaths.metaAbs);
  if (!('content' in snapshot)) return undefined;
  const raw = JSON.parse(snapshot.content.toString('utf8')) as Record<string, unknown>;
  const persisted = typeof raw.source_run_slug === 'string' ? raw.source_run_slug : undefined;
  const camel = typeof raw.sourceRunSlug === 'string' ? raw.sourceRunSlug : undefined;
  if (raw.runSlug !== runPaths.slug
    && persisted !== undefined && camel !== undefined && persisted !== camel) {
    // Two different saved runs on a record that is not this run's own: the source is unverifiable.
    return `CI recovery execution record has an unverifiable run identity and two different saved runs (${persisted} / ${camel}); refusing to continue`;
  }
  if (persisted === undefined || camel === undefined || persisted === camel) return undefined;
  const expected = readSelection(runPaths)?.sourceSlug;
  // The forms disagree. Either one agreeing with the confirmed selection makes the mismatch a corrupted duplicate
  // of the same continuation; when neither does, this run's continuation is ambiguous.
  if (expected === undefined || persisted === expected || camel === expected) {
    return `CI recovery execution record names two different saved runs (${persisted} / ${camel}); refusing to continue`;
  }
  return `CI recovery execution record does not match the confirmed selection ${expected}; refusing to continue`;
}

/** `undefined` when a fresh record may open; otherwise why this action must stop before any write or send. */
async function continuationStopFor(runPaths: RunPaths, recoveryRunId: string): Promise<string | undefined> {
  const guarded = await guardCiRecoveryTarget(runPaths, recoveryRunId);
  return 'stop' in guarded ? guarded.stop : undefined;
}

/**
 * Gate for a ledger action that may write. Returns the record, the stop reason, or `undefined` when there is none.
 */
export async function withholdCiRecoveryAction(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
}): Promise<{ readonly record: CiRecoveryLedgerRecord } | { readonly stop: string } | undefined> {
  const guarded = await guardCiRecoveryTarget(input.runPaths, input.recoveryRunId);
  if ('stop' in guarded) return { stop: guarded.stop };
  const path = ledgerPath(guarded.target.runPaths);
  const record = await withPathMutex(path, () => readRecord(path));
  return record === undefined ? undefined : { record };
}

/**
 * A record the same run opened before it lost its reference names this run and the saved run it restarts. That is
 * the run link of the continuation: finding it means the reference is missing for an already-opened continuation.
 */
async function ownRecordLink(runPaths: RunPaths, recoveryRunId: string): Promise<CiRecoveryLedgerRecord | undefined> {
  const path = ledgerPath(runPaths);
  const record = await withPathMutex(path, () => readRecord(path));
  if (record === undefined || record.sourceRunSlug === undefined) return undefined;
  return record.recoveryRunId === recoveryRunId || record.runSlug === runPaths.slug ? record : undefined;
}

/**
 * Whether a recovery record selected this run as its target. The request (request key, owner, checkpoint) is
 * written to the canonical record before the target directory exists, so a recorded request identifies a managed
 * continuation even when the target's reference is gone; the checkpoint is recorded but not required to identify
 * it. The parent run is named by this run's own execution record (`meta.json`): the lifecycle writes its
 * `sourceRunSlug` when a target acquires its parent, and that field does not depend on the reference. A normal run
 * has no such parent and is never named by any request, so it never matches.
 */
async function canonicalLineageNames(runPaths: RunPaths): Promise<boolean> {
  const runsDirectory = dirname(runPaths.runRootAbs);
  const parents = new Set<string>();
  const source = readRunMeta(runPaths.metaAbs)?.sourceRunSlug;
  if (source !== undefined) parents.add(source);
  for (const slug of parents) {
    if (!isValidRunSlugSegment(slug)) continue;
    const sourcePath = ledgerPath(buildRunPathsFromRunsDirectory(runsDirectory, slug));
    const record = await withPathMutex(sourcePath, () => readRecord(sourcePath));
    if ((record?.lineage ?? []).some((entry) => entry.targetSlug === runPaths.slug)) return true;
  }
  return false;
}

/** A parent name is still checked as one path segment before it is read. */
function isValidRunSlugSegment(slug: string): boolean {
  return slug !== '' && slug !== '.' && slug !== '..' && !slug.includes('/') && !slug.includes('\\');
}

function lineageEntryOf(record: CiRecoveryLedgerRecord, reference: CiRecoveryReference): CiRecoveryLineageEntry | undefined {
  return (record.lineage ?? []).find((candidate) => candidate.sourceSlug === reference.sourceSlug
    && candidate.targetSlug === reference.targetSlug);
}

/**
 * Re-checks the resolved owner against the canonical record inside its update lock (design "作用の予約・確定":
 * "実行前と結果保存時に同じ回復 ID、tip、所有 token・世代、改訂、操作 ID を照合する"). The storage target, the
 * checkpoint hash, the recovery id and the owner token/generation that selected this target must all still be the
 * recorded ones. Without this, a delayed result from a previous owner — or a selection that changed after
 * `resolveLedgerTarget` read it — could overwrite the record outside the lock.
 *
 * `reserve` checks everything (including the checkpoint, which also proves the continuation). `settle` keeps the
 * checkpoint check `resolveLedgerTarget` already made and completes a reservation made under the same
 * token/generation. Returns the refusal, or `undefined` when the same owner may write.
 */
function ownerRefusal(target: ResolvedLedgerTarget, record: CiRecoveryLedgerRecord | undefined,
  mode: 'reserve' | 'settle'): string | undefined {
  const reference = target.reference;
  if (reference === undefined) return undefined;
  if (record === undefined) return 'CI recovery ledger is missing';
  if (record.recoveryRunId !== target.recoveryRunId) return 'CI recovery ledger belongs to another run';
  if (record.repository !== reference.repository || record.prNumber !== reference.prNumber) {
    return 'CI recovery reference does not match its source record';
  }
  const entry = lineageEntryOf(record, reference);
  if (entry === undefined || entry.ownerToken !== reference.ownerToken
    || entry.ownerGeneration !== reference.ownerGeneration) {
    return 'CI recovery reference owner is not the recorded owner';
  }
  // An owner that explicitly terminated its continuation can no longer write the shared record: the next
  // continuation owns it. This is checked inside the canonical update lock, so a late result from the closed
  // owner never lands after the handoff.
  if (entry.closed) return 'CI recovery continuation was closed by its owner';
  if (mode === 'reserve' && reference.checkpointHash !== undefined && entry.checkpointHash !== reference.checkpointHash) {
    return 'CI recovery reference checkpoint does not match the recorded request';
  }
  return undefined;
}

/**
 * Design "後続の検索と公開": a released owner is never an action owner, but it is the current tip the next
 * continuation starts from. Only the selection decision uses this: it resolves the closed target's own reference
 * (matching the reference's target to this run's slug and its record to the reference's recovery id / PR) to check
 * that it is finished, then lets the selection check the current tip and unconfirmed actions under the canonical
 * lock. Actions keep the closure refusal, so no action entrance is loosened. A reference that names another run or
 * record is a mismatched managed reference: it stops instead of falling back to a normal run.
 */
export async function resolveCiRecoveryTipSource(runPaths: RunPaths):
Promise<{ readonly record: CiRecoveryLedgerRecord; readonly targetSlug: string; readonly closed: boolean } | undefined> {
  const reference = readReference(runPaths);
  if (reference === undefined) return undefined;
  if (reference.targetSlug !== runPaths.slug) {
    throw new CiRecoveryLedgerError('CI recovery reference does not match this run');
  }
  // The parent named by the run's own record is the run this continuation restarted (`reference.sourceSlug`),
  // while `ledgerSlug` identifies the physical canonical record (A in A->B->C).
  const parent = readRunMeta(runPaths.metaAbs)?.sourceRunSlug;
  const ledgerSlug = reference.ledgerSlug ?? reference.sourceSlug;
  if (parent !== undefined && parent !== reference.sourceSlug) {
    throw new CiRecoveryLedgerError('CI recovery reference does not match the saved run of this run');
  }
  const sourcePaths = buildRunPathsFromRunsDirectory(dirname(runPaths.runRootAbs), ledgerSlug);
  const sourcePath = ledgerPath(sourcePaths);
  const record = await withPathMutex(sourcePath, () => readRecord(sourcePath));
  if (record === undefined) throw new CiRecoveryLedgerError('CI recovery reference source record is missing');
  if (record.recoveryRunId !== reference.recoveryRunId
    || record.repository !== reference.repository || record.prNumber !== reference.prNumber) {
    throw new CiRecoveryLedgerError('CI recovery reference does not match its source record');
  }
  const entry = lineageEntryOf(record, reference);
  if (entry === undefined || entry.ownerToken !== reference.ownerToken
    || entry.ownerGeneration !== reference.ownerGeneration) {
    throw new CiRecoveryLedgerError('CI recovery reference owner is not the recorded owner');
  }
  if (reference.checkpointHash !== undefined && entry.checkpointHash !== reference.checkpointHash) {
    throw new CiRecoveryLedgerError('CI recovery reference checkpoint does not match the recorded request');
  }
  return { record, targetSlug: entry.targetSlug, closed: entry.closed };
}

function assertContinuationCheckpoint(target: ResolvedLedgerTarget): void {
  if (!target.checkpoint) {
    throw new CiRecoveryLedgerError('CI recovery continuation has no saved checkpoint to authorise an action');
  }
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
  // Right before an action is reserved, resolve the target to its canonical record and require the continuation's
  // checkpoint: a managed action with no checkpoints stops instead of consuming a slot on a fresh record.
  const guarded = await guardCiRecoveryTarget(input.runPaths, input.recoveryRunId);
  if ('stop' in guarded) return { ok: false, reason: guarded.stop };
  const target = guarded.target;
  assertContinuationCheckpoint(target);
  let refusal: string | undefined;
  const { record, committed } = await updateRecord(target.runPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    // Right before an action, re-check that this target is still the recorded owner under the canonical lock.
    const owner = ownerRefusal(target, current, 'reserve');
    if (owner !== undefined) { refusal = owner; return undefined; }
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

/**
 * Records a terminal result for a reserved operation. A `confirmed` result keeps the consumed slot; nothing returns it.
 *
 * A reference-only target settles its operation on the same canonical record its reservation went to: the target
 * resolves to the source ledger, and the owner token/generation, checkpoint hash and storage target are re-checked
 * against the record inside its update lock. A delayed result from a previous owner, or a reference whose selection
 * changed after it was read, is refused and nothing is written.
 */
export async function settleCiRecoveryOperation(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly operationId: string;
  readonly status: 'confirmed' | 'failed' | 'unknown';
  readonly error?: string;
  /** #292 per-target outcome: each run's delivered/unknown/notSent status to persist on the reservation's attempts. */
  readonly attemptOutcomes?: ReadonlyArray<{ readonly id: number; readonly attempt: number;
    readonly status: 'delivered' | 'notSent' | 'unknown' }>;
}): Promise<CiRecoveryLedgerOutcome> {
  const guarded = await guardCiRecoveryTarget(input.runPaths, input.recoveryRunId);
  if ('stop' in guarded) return { ok: false, reason: guarded.stop };
  const target = guarded.target;
  // A delayed result for the same operation and status is a no-op success even after the owner moved; anything
  // else must still be the recorded owner under the canonical lock, so a new owner's state is never overwritten.
  const address = ledgerPath(target.runPaths);
  const existing = await withPathMutex(address, () => readRecord(address));
  const operation = existing?.operations.find((candidate) => candidate.id === input.operationId);
  if (operation !== undefined && operation.status !== 'pending' && operation.status === input.status) {
    return { ok: true, record: existing! };
  }
  return settleOnResolvedTarget(target, input);
}

async function settleOnResolvedTarget(
  target: ResolvedLedgerTarget,
  input: Parameters<typeof settleCiRecoveryOperation>[0],
): Promise<CiRecoveryLedgerOutcome> {
  let refusal: string | undefined;
  const { record, committed } = await updateRecord(target.runPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    // A reference-only target must still be the recorded owner under this lock before its result lands.
    const owner = ownerRefusal(target, current, 'settle');
    if (owner !== undefined) { refusal = owner; return undefined; }
    if (current.recoveryRunId !== target.recoveryRunId) { refusal = 'CI recovery ledger belongs to another run'; return undefined; }
    const existing = current.operations.find((operation) => operation.id === input.operationId);
    if (existing === undefined) { refusal = 'CI recovery operation was never reserved'; return undefined; }
    if (existing.status !== 'pending') {
      if (existing.status === input.status) return undefined;
      refusal = `CI recovery operation ${input.operationId} already ended as ${existing.status}`;
      return undefined;
    }
    // #292 per-target outcome: merge each reserved run's delivered/unknown/notSent status by id+attempt so the
    // persistent record keeps which runs were applied and which were never sent, not just in the effect result.
    const outcomeById = new Map((input.attemptOutcomes ?? []).map((outcome) => [`${outcome.id}:${outcome.attempt}`, outcome.status]));
    const attempts = existing.attempts.map((attempt) => {
      const status = outcomeById.get(`${attempt.id}:${attempt.attempt}`);
      return status === undefined ? attempt : { ...attempt, status };
    });
    return {
      ...current,
      version: current.version + 1,
      operations: current.operations.map((operation) => operation.id === input.operationId
        ? { ...operation, status: input.status, attempts,
          ...(input.error === undefined ? {} : { error: input.error }) }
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
  const guarded = await guardCiRecoveryTarget(input.runPaths, input.recoveryRunId);
  if ('stop' in guarded) return { ok: false, reason: guarded.stop };
  let refusal: string | undefined;
  let unchanged = false;
  const { record, committed } = await updateRecord(guarded.target.runPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    if (current.recoveryRunId !== guarded.target.recoveryRunId) { refusal = 'CI recovery ledger belongs to another run'; return undefined; }
    if (current.evidenceKey === input.evidenceKey) { unchanged = true; return undefined; }
    return { ...current, version: current.version + 1, generation: current.generation + 1, evidenceKey: input.evidenceKey };
  });
  if (unchanged && record !== undefined) return { ok: true, record };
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
  /** The local commit's own outcome and each push destination's outcome from the effect boundary. */
  readonly commitStatus?: 'pending' | 'delivered' | 'unknown';
  readonly destinations?: ReadonlyArray<{ readonly destination: string; readonly status: 'notSent' | 'delivered' | 'unknown' }>;
}): Promise<CiRecoveryLedgerOutcome> {
  const guarded = await guardCiRecoveryTarget(input.runPaths, input.recoveryRunId);
  if ('stop' in guarded) return { ok: false, reason: guarded.stop };
  let refusal: string | undefined;
  let unchanged = false;
  const { record, committed } = await updateRecord(guarded.target.runPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    if (current.recoveryRunId !== guarded.target.recoveryRunId) { refusal = 'CI recovery ledger belongs to another run'; return undefined; }
    const operation = current.operations.find((candidate) => candidate.id === input.operationId);
    if (operation === undefined || operation.kind !== 'fix' || operation.headSha !== input.headSha) {
      refusal = 'CI recovery push receipt has no matching fix operation';
      return undefined;
    }
    const existing = (current.pushReceipts ?? []).find((receipt) => receipt.operationId === input.operationId);
    if (existing !== undefined) {
      const sameContent = existing.status === input.status
        && existing.headSha === input.headSha
        && existing.error === input.error
        && existing.commitStatus === input.commitStatus
        && JSON.stringify(existing.destinations ?? null) === JSON.stringify(input.destinations ?? null);
      if (sameContent) {
        unchanged = true;
        return undefined;
      }
      refusal = `CI recovery push receipt for ${input.operationId} already ended as ${existing.status}`;
      return undefined;
    }
    return {
      ...current,
      version: current.version + 1,
      pushReceipts: [...(current.pushReceipts ?? []), {
        operationId: input.operationId, headSha: input.headSha, status: input.status,
        ...(input.error === undefined ? {} : { error: input.error }),
        ...(input.commitStatus === undefined ? {} : { commitStatus: input.commitStatus }),
        ...(input.destinations === undefined ? {} : { destinations: [...input.destinations] }),
      }],
    };
  });
  if (unchanged && record !== undefined) return { ok: true, record };
  if (!committed) return { ok: false, reason: refusal ?? 'CI recovery ledger could not record the push receipt' };
  if (record === undefined) return { ok: false, reason: 'CI recovery ledger could not record the push receipt' };
  return { ok: true, record };
}

/**
 * Consumes a requeue request key once and records the single chosen target (design "後続の検索と公開"). A repeat of
 * the same key resolves the recorded target instead of choosing another; a different key for an already-consumed
 * source is refused so two targets of the same source never both act.
 */
export async function selectCiRecoveryTarget(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly requestKey: string;
  readonly sourceSlug: string;
  readonly checkpointHash: string;
  readonly resumeMode: string;
  readonly targetSlug: string;
  readonly ownerToken: string;
}): Promise<{ readonly ok: true; readonly entry: CiRecoveryLineageEntry; readonly reused: boolean }
  | { readonly ok: false; readonly reason: string }> {
  let refusal: string | undefined;
  let selected: CiRecoveryLineageEntry | undefined;
  let reused = false;
  await updateRecord(input.runPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    if (current.recoveryRunId !== input.recoveryRunId) { refusal = 'CI recovery ledger belongs to another run'; return undefined; }
    const lineage = current.lineage ?? [];
    const sameKey = lineage.find((entry) => entry.requestKey === input.requestKey);
    if (sameKey !== undefined) {
      if (sameKey.sourceSlug !== input.sourceSlug || sameKey.checkpointHash !== input.checkpointHash) {
        refusal = 'CI recovery request key is bound to a different source or checkpoint';
        return undefined;
      }
      selected = sameKey;
      reused = true;
      return undefined;
    }
    // The record's current tip is the released target it was handed to. A request starting from any other source of
    // this record is stale and selects nothing. The target it must report is the one this record already selected
    // for that source (open or released), so a caller never learns of a target it was not given.
    const tip = lineage.find((entry) => entry.currentTip === true && entry.closed);
    const selectedForSource = lineage.find((entry) => entry.sourceSlug === input.sourceSlug);
    if (tip !== undefined && tip.targetSlug !== input.sourceSlug && selectedForSource !== undefined) {
      refusal = `CI recovery source ${input.sourceSlug} already selected target ${selectedForSource.targetSlug}`;
      return undefined;
    }
    const otherForSource = lineage.find((entry) => entry.sourceSlug === input.sourceSlug && !entry.closed);
    if (otherForSource !== undefined) {
      refusal = `CI recovery source ${input.sourceSlug} already selected target ${otherForSource.targetSlug}`;
      return undefined;
    }
    // A continuation target (e.g. B) cannot spawn its successor (C) until B itself has released ownership as the
    // current tip; otherwise two targets (B and C) could own the canonical record concurrently.
    const sourceAsTarget = lineage.find((entry) => entry.targetSlug === input.sourceSlug);
    if (sourceAsTarget !== undefined && (!sourceAsTarget.closed || sourceAsTarget.currentTip !== true)) {
      refusal = `CI recovery source ${input.sourceSlug} has not released ownership as the current tip`;
      return undefined;
    }
    // A released tip whose action has not reached a confirmed terminal has not finished its effects: the next
    // continuation must not take over the record until that result is recorded.
    if (tip !== undefined && tip.targetSlug === input.sourceSlug) {
      const unconfirmed = current.operations.find((operation) => operation.status === 'pending' || operation.status === 'unknown');
      if (unconfirmed !== undefined) {
        refusal = `CI recovery has an unconfirmed ${unconfirmed.kind} action (${unconfirmed.id}); it may have taken effect`;
        return undefined;
      }
    }
    const entry: CiRecoveryLineageEntry = {
      requestKey: input.requestKey, sourceSlug: input.sourceSlug, checkpointHash: input.checkpointHash,
      resumeMode: input.resumeMode, targetSlug: input.targetSlug, ownerToken: input.ownerToken,
      ownerGeneration: 1, targetCreated: false, published: false, tip: input.targetSlug, closed: false,
    };
    selected = entry;
    return { ...current, version: current.version + 1, lineage: [...lineage, entry] };
  });
  // A key already recorded resolves to its target with no write; that read-reuse is a success, not a refused
  // update. Only an actual refusal (a different source for this key, or another open target for this source)
  // leaves `refusal` set and fails.
  if (refusal !== undefined) return { ok: false, reason: refusal };
  if (selected === undefined) {
    return { ok: false, reason: 'CI recovery ledger could not record the request key' };
  }
  return { ok: true, entry: selected, reused };
}

/** Advances a lineage entry's publication markers under the same lock, bound to the owner token it was selected with. */
export async function markCiRecoveryTarget(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly requestKey: string;
  readonly ownerToken: string;
  readonly targetCreated?: boolean;
  readonly published?: boolean;
  readonly closed?: boolean;
  readonly tip?: string;
}): Promise<{ readonly ok: true; readonly entry: CiRecoveryLineageEntry } | { readonly ok: false; readonly reason: string }> {
  let refusal: string | undefined;
  let selected: CiRecoveryLineageEntry | undefined;
  const { committed } = await updateRecord(input.runPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    if (current.recoveryRunId !== input.recoveryRunId) { refusal = 'CI recovery ledger belongs to another run'; return undefined; }
    const entry = (current.lineage ?? []).find((candidate) => candidate.requestKey === input.requestKey);
    if (entry === undefined) { refusal = 'CI recovery lineage entry is missing'; return undefined; }
    if (entry.ownerToken !== input.ownerToken) { refusal = 'CI recovery lineage owner changed'; return undefined; }
    // Design "後続の検索と公開": releasing advances the tip to this target, so the next continuation starts from it.
    const released = input.closed === true && !entry.closed;
    const next: CiRecoveryLineageEntry = {
      ...entry,
      targetCreated: input.targetCreated ?? entry.targetCreated,
      published: input.published ?? entry.published,
      closed: input.closed ?? entry.closed,
      tip: released ? entry.targetSlug : input.tip ?? entry.tip,
      ...(released ? { currentTip: true } : {}),
    };
    selected = next;
    return { ...current, version: current.version + 1,
      lineage: (current.lineage ?? []).map((candidate) => candidate.requestKey === input.requestKey
        ? next
        : released && candidate.currentTip === true ? { ...candidate, currentTip: false } : candidate) };
  });
  if (!committed) return { ok: false, reason: refusal ?? 'CI recovery ledger could not update the target' };
  if (selected === undefined) return { ok: false, reason: 'CI recovery ledger could not update the target' };
  return { ok: true, entry: selected };
}

/**
 * A run's own terminal result, written at its confirmed terminal before the ownership is released. It holds what the
 * run's result would contain — nothing derived: the result fields themselves plus the evidence that binds it to one
 * request and owner. A repeated request may return it only when every field matches the canonical record.
 */
export interface CiRecoveryTerminalResult {
  readonly format: 'takt.ci-recovery-terminal-result/1';
  readonly requestKey: string;
  readonly recoveryRunId: string;
  readonly targetSlug: string;
  /**
   * The owner generation this result was written under. The owner token is deliberately not copied here: the
   * canonical record holds it once and the release proves it there.
   */
  readonly ownerGeneration: number;
  /** The confirmed terminal status and the result the run returned (runDirectory/reportDirectory/ndjsonLogPath). */
  readonly runStatus: 'completed' | 'aborted' | 'failed';
  /** sha256 of the result without this field; the canonical lineage records the same value at release. */
  readonly contentHash?: string;
  readonly result: {
    readonly success: boolean;
    readonly interrupted?: boolean;
    readonly reason?: string;
    readonly lastStep?: string;
    readonly lastMessage?: string;
    readonly runDirectory?: string;
    readonly reportDirectory?: string;
    readonly ndjsonLogPath?: string;
    readonly iterations?: number;
    readonly workflowHasCaccia?: boolean;
  };
}

/** Content hash of a terminal result, recorded in the canonical lineage so the record binds the exact saved result. */
function hashTerminalResult(result: CiRecoveryTerminalResult): string {
  const { contentHash: _ignored, ...canonical } = result;
  void _ignored;
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** The paths are rebuilt from the verified run paths, never trusted from the file. */
function restoreResultPaths(runPaths: RunPaths, saved: CiRecoveryTerminalResult['result']) {
  if (saved.runDirectory !== undefined && saved.runDirectory !== runPaths.runRootAbs) return undefined;
  if (saved.reportDirectory !== undefined && saved.reportDirectory !== runPaths.reportsAbs) return undefined;
  if (saved.ndjsonLogPath !== undefined && dirname(saved.ndjsonLogPath) !== runPaths.logsAbs) return undefined;
  return {
    ...(saved.success ? { success: true as const } : { success: false as const }),
    ...(saved.reason === undefined ? {} : { reason: saved.reason }),
    runDirectory: runPaths.runRootAbs,
    reportDirectory: runPaths.reportsAbs,
    ...(saved.ndjsonLogPath === undefined ? {} : { ndjsonLogPath: saved.ndjsonLogPath }),
    ...(saved.workflowHasCaccia === undefined ? {} : { workflowHasCaccia: saved.workflowHasCaccia }),
  };
}

/** The continuation reference this run stored for itself (its own written record), or `undefined`. */
export function readCiRecoveryStoredReference(runPaths: RunPaths): CiRecoveryReference | undefined {
  return readReference(runPaths);
}

/** The terminal result this run stored for itself; only this run's own directory is read. */
function readStoredTerminalResult(runPaths: RunPaths): CiRecoveryTerminalResult | undefined {
  const path = join(runPaths.runRootAbs, 'ci-recovery-terminal-result.json');
  const snapshot = readPrivateFileState(path);
  if (!('content' in snapshot)) return undefined;
  return JSON.parse(snapshot.content.toString('utf8')) as CiRecoveryTerminalResult;
}

/**
 * Persists this run's terminal result durably, once, before its ownership is released. Only the run that owns the
 * continuation may write it; an incomplete result is refused rather than completed with made-up fields.
 */
export async function recordCiRecoveryTerminalResult(input: {
  readonly runPaths: RunPaths;
  readonly result: CiRecoveryTerminalResult;
}): Promise<void> {
  if (input.result.runStatus !== 'completed' || input.result.result.success !== true) {
    throw new CiRecoveryLedgerError('CI recovery terminal result must be a completed success');
  }
  const path = join(input.runPaths.runRootAbs, 'ci-recovery-terminal-result.json');
  const stored: CiRecoveryTerminalResult = { ...input.result, contentHash: hashTerminalResult(input.result) };
  await withPathMutex(path, () => runLedgerExclusive(`${path}.lock`, () => {
    // A different existing result is never overwritten; an identical one is the same write.
    const existing = readStoredTerminalResult(input.runPaths);
    if (existing !== undefined && existing.contentHash !== stored.contentHash) {
      throw new CiRecoveryLedgerError('CI recovery terminal result already holds a different result');
    }
    ensurePrivateDirectory(dirname(path));
    writeDurableLedgerFile(path, `${JSON.stringify(stored, null, 2)}\n`);
  }));
  const written = readStoredTerminalResult(input.runPaths);
  if (written === undefined || written.contentHash !== stored.contentHash) {
    throw new CiRecoveryLedgerError('CI recovery terminal result could not be read back');
  }
}

/**
 * Design "確定直後の中断": a continuation that completed releases its ownership. All evidence is re-checked against
 * the canonical record inside its update lock: the run's own stored reference and terminal result, the same recovery
 * id, the same owner token and generation, and no action left pending or unknown. A missing or mismatched piece, a
 * stale owner or an unconfirmed action refuses and writes nothing; an already-closed entry is the same result.
 */
export async function releaseCiRecoveryContinuation(input: {
  /** This run's own directory: its stored reference and terminal result are read from here. */
  readonly runPaths: RunPaths;
  readonly canonicalRunPaths: RunPaths;
}): Promise<{ readonly ok: true; readonly entry: CiRecoveryLineageEntry } | { readonly ok: false; readonly reason: string }> {
  const reference = readReference(input.runPaths);
  if (reference === undefined) return { ok: false, reason: 'CI recovery release has no stored continuation reference' };
  const requestKey = reference.requestKey;
  if (requestKey === undefined) return { ok: false, reason: 'CI recovery release has no stored request key' };
  const saved = readStoredTerminalResult(input.runPaths);
  if (saved === undefined) return { ok: false, reason: 'CI recovery release has no saved terminal result' };
  if (saved.requestKey !== requestKey || saved.targetSlug !== input.runPaths.slug
    || saved.ownerGeneration !== reference.ownerGeneration
    || saved.runStatus !== 'completed' || saved.result.success !== true || saved.contentHash === undefined) {
    return { ok: false, reason: 'CI recovery saved terminal result does not match the stored continuation' };
  }
  let refusal: string | undefined;
  let released: CiRecoveryLineageEntry | undefined;
  await updateRecord(input.canonicalRunPaths, (current) => {
    if (current === undefined) { refusal = 'CI recovery ledger is missing'; return undefined; }
    if (current.recoveryRunId !== reference.recoveryRunId) { refusal = 'CI recovery ledger belongs to another run'; return undefined; }
    if (current.repository !== reference.repository || current.prNumber !== reference.prNumber) {
      refusal = 'CI recovery reference does not match its source record';
      return undefined;
    }
    const entry = (current.lineage ?? []).find((candidate) => candidate.requestKey === requestKey
      && candidate.targetSlug === reference.targetSlug);
    if (entry === undefined) { refusal = 'CI recovery release has no recorded owner for this request'; return undefined; }
    if (entry.ownerToken !== reference.ownerToken) { refusal = 'CI recovery release owner changed'; return undefined; }
    if (entry.ownerGeneration !== reference.ownerGeneration) { refusal = 'CI recovery release owner generation changed'; return undefined; }
    if (entry.closed) {
      // The same confirmed terminal released it already: the same result, not a second write. A different saved
      // result under the same closed entry means the record and the file disagree, which stops.
      if (entry.resultContentHash !== saved.contentHash) {
        refusal = 'CI recovery saved terminal result does not match the released record';
        return undefined;
      }
      released = entry;
      return undefined;
    }
    const unconfirmed = current.operations.find((operation) => operation.status === 'pending' || operation.status === 'unknown');
    if (unconfirmed !== undefined) {
      refusal = `CI recovery has an unconfirmed ${unconfirmed.kind} action (${unconfirmed.id}); it may have taken effect`;
      return undefined;
    }
    const closedEntry: CiRecoveryLineageEntry = { ...entry, closed: true, currentTip: true, tip: entry.targetSlug,
      resultContentHash: saved.contentHash };
    released = closedEntry;
    return { ...current, version: current.version + 1,
      lineage: (current.lineage ?? []).map((candidate) => candidate === entry
        ? closedEntry
        : candidate.currentTip === true ? { ...candidate, currentTip: false } : candidate) };
  });
  if (refusal !== undefined) return { ok: false, reason: refusal };
  if (released === undefined) return { ok: false, reason: 'CI recovery continuation could not be released' };
  return { ok: true, entry: released };
}

/** A saved terminal result, returned only when every piece of its evidence matches the canonical record. */
export interface CiRecoveryConfirmedResult {
  readonly targetSlug: string;
  readonly result: CiRecoveryTerminalResult['result'];
  /** Evidence of the exact saved result that was reused: request, recovery id, target and content hash. */
  readonly evidence: {
    readonly recoveryRunId: string;
    readonly requestKey: string;
    readonly resultContentHash: string;
  };
}

/**
 * Reads the confirmed result of the current tip for a repeated request. It is returned only when the request key is
 * that entry's, the entry is the released current tip, `closed` is set, the owner token and generation are the entry's,
 * and the run's stored terminal result names the same request, recovery id, target and owner. Anything else —
 * unknown, mismatched, past tip, missing stored data — yields `undefined` so the caller stops instead of inventing a
 * result. Nothing is written: no unclose, no re-reservation, no record rewrite.
 */
export async function readCiRecoveryConfirmedResult(input: {
  readonly requestKey: string;
  readonly canonicalRunPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly runsDirectory: string;
}): Promise<CiRecoveryConfirmedResult | undefined> {
  const path = ledgerPath(input.canonicalRunPaths);
  const record = await withPathMutex(path, () => readRecord(path));
  if (record === undefined || record.recoveryRunId !== input.recoveryRunId) return undefined;
  const entry = (record.lineage ?? []).find((candidate) => candidate.requestKey === input.requestKey);
  if (entry === undefined || entry.closed !== true || entry.currentTip !== true) return undefined;
  if (record.operations.some((operation) => operation.status === 'pending' || operation.status === 'unknown')) {
    return undefined;
  }
  if (entry.resultContentHash === undefined) return undefined;
  const targetPaths = buildRunPathsFromRunsDirectory(input.runsDirectory, entry.targetSlug);
  const stored = readStoredTerminalResult(targetPaths);
  if (stored === undefined) return undefined;
  if (stored.requestKey !== entry.requestKey || stored.recoveryRunId !== record.recoveryRunId
    || stored.targetSlug !== entry.targetSlug || stored.ownerGeneration !== entry.ownerGeneration
    || stored.runStatus !== 'completed' || stored.result.success !== true
    || stored.contentHash !== entry.resultContentHash || stored.contentHash !== hashTerminalResult(stored)) {
    return undefined;
  }
  // The returned paths come from the verified run paths, not from the file.
  const restored = restoreResultPaths(targetPaths, stored.result);
  if (restored === undefined || restored.success !== true) return undefined;
  return { targetSlug: entry.targetSlug, result: restored,
    evidence: { recoveryRunId: record.recoveryRunId, requestKey: entry.requestKey,
      resultContentHash: stored.contentHash } };
}

/**
 * The outer post-processing state of one continuation, written before and around the effect: `not-started` proves the
 * effect had not begun (the only state safe to resume), `started` is the reservation taken just before the commit/push
 * effect (its outcome is unknown until `completed`), and `completed` is the confirmed full completion. Only
 * `not-started` may be retried and only `completed` may be reported as done; a missing or other state stops.
 */
export interface CiRecoveryTaskOuterState {
  readonly format: 'takt.ci-recovery-task-outer-state/1';
  readonly recoveryRunId: string;
  readonly requestKey: string;
  readonly targetSlug: string;
  readonly resultContentHash: string;
  readonly runSlug: string;
  readonly state: 'not-started' | 'started' | 'completed';
  readonly updatedAt: string;
}

function taskOuterStatePath(runPaths: RunPaths): string {
  return join(runPaths.runRootAbs, 'ci-recovery-task-outer-state.json');
}

/**
 * The evidence a target's own stored files prove: its reference names the request and recovery id, its terminal result
 * carries the content hash. `undefined` when any piece is missing or they disagree.
 */
function evidenceFromRun(runPaths: RunPaths): { recoveryRunId: string; requestKey: string; resultContentHash: string } | undefined {
  const reference = readReference(runPaths);
  const saved = readStoredTerminalResult(runPaths);
  if (reference === undefined || saved === undefined || reference.requestKey === undefined
    || saved.contentHash === undefined) return undefined;
  if (saved.requestKey !== reference.requestKey || saved.recoveryRunId !== reference.recoveryRunId
    || saved.targetSlug !== runPaths.slug || saved.ownerGeneration !== reference.ownerGeneration) return undefined;
  return { recoveryRunId: reference.recoveryRunId, requestKey: reference.requestKey,
    resultContentHash: saved.contentHash };
}

/** Reads the outer state of one target; `undefined` when it was never written or does not name the same result. */
export function readCiRecoveryTaskOuterState(input: {
  readonly runsDirectory: string;
  readonly targetSlug: string;
  readonly evidence: { readonly recoveryRunId: string; readonly requestKey: string; readonly resultContentHash: string };
}): CiRecoveryTaskOuterState | undefined {
  const runPaths = buildRunPathsFromRunsDirectory(input.runsDirectory, input.targetSlug);
  const snapshot = readPrivateFileState(taskOuterStatePath(runPaths));
  if (!('content' in snapshot)) return undefined;
  const saved = JSON.parse(snapshot.content.toString('utf8')) as CiRecoveryTaskOuterState;
  if (saved.format !== 'takt.ci-recovery-task-outer-state/1'
    || saved.recoveryRunId !== input.evidence.recoveryRunId
    || saved.requestKey !== input.evidence.requestKey
    || saved.targetSlug !== input.targetSlug
    || saved.resultContentHash !== input.evidence.resultContentHash) {
    return undefined;
  }
  return saved;
}

/** The outer state of a run, derived from the run's own files; `undefined` when unreadable or never written. */
export function readCiRecoveryTaskOuterStateForRun(runPaths: RunPaths): CiRecoveryTaskOuterState | undefined {
  const evidence = evidenceFromRun(runPaths);
  const snapshot = readPrivateFileState(taskOuterStatePath(runPaths));
  if (!('content' in snapshot)) return undefined;
  const saved = JSON.parse(snapshot.content.toString('utf8')) as CiRecoveryTaskOuterState;
  if (evidence === undefined || saved.format !== 'takt.ci-recovery-task-outer-state/1'
    || saved.recoveryRunId !== evidence.recoveryRunId || saved.requestKey !== evidence.requestKey
    || saved.resultContentHash !== evidence.resultContentHash || saved.targetSlug !== runPaths.slug) {
    return undefined;
  }
  return saved;
}

/** Advances the outer state of a run under its lock, returning `true` only when this call performed the transition. */
export function advanceCiRecoveryTaskOuterStateForRun(input: {
  readonly runPaths: RunPaths;
  readonly state: 'not-started' | 'started' | 'completed';
}): boolean {
  const evidence = evidenceFromRun(input.runPaths);
  if (evidence === undefined) {
    throw new CiRecoveryLedgerError('CI recovery task outer state has no workflow terminal result to reference');
  }
  const path = taskOuterStatePath(input.runPaths);
  const next: CiRecoveryTaskOuterState = {
    format: 'takt.ci-recovery-task-outer-state/1',
    recoveryRunId: evidence.recoveryRunId, requestKey: evidence.requestKey,
    targetSlug: input.runPaths.slug, resultContentHash: evidence.resultContentHash,
    runSlug: input.runPaths.slug, state: input.state, updatedAt: new Date().toISOString(),
  };
  return runLedgerExclusive(`${path}.lock`, () => {
    const existing = readCiRecoveryTaskOuterStateForRun(input.runPaths);
    if (existing !== undefined) {
      if (existing.state === next.state) return false;
      const order = { 'not-started': 0, started: 1, completed: 2 } as const;
      if (order[next.state] <= order[existing.state]) {
        throw new CiRecoveryLedgerError('CI recovery task outer state cannot move backwards');
      }
    }
    ensurePrivateDirectory(dirname(path));
    writeDurableLedgerFile(path, `${JSON.stringify(next, null, 2)}\n`);
    return true;
  });
}

/**
 * Advances the outer state under the target's lock. Forward-only: `not-started` and `started` are written once per
 * step, `completed` is terminal. A backward or conflicting transition is refused, never overwritten.
 */
export function advanceCiRecoveryTaskOuterState(input: {
  readonly runsDirectory: string;
  readonly targetSlug: string;
  readonly evidence: { readonly recoveryRunId: string; readonly requestKey: string; readonly resultContentHash: string };
  readonly state: 'not-started' | 'started' | 'completed';
}): void {
  const runPaths = buildRunPathsFromRunsDirectory(input.runsDirectory, input.targetSlug);
  const path = taskOuterStatePath(runPaths);
  const next: CiRecoveryTaskOuterState = {
    format: 'takt.ci-recovery-task-outer-state/1',
    recoveryRunId: input.evidence.recoveryRunId, requestKey: input.evidence.requestKey,
    targetSlug: input.targetSlug, resultContentHash: input.evidence.resultContentHash,
    runSlug: input.targetSlug, state: input.state, updatedAt: new Date().toISOString(),
  };
  runLedgerExclusive(`${path}.lock`, () => {
    const existing = readCiRecoveryTaskOuterState(input);
    if (existing !== undefined) {
      if (existing.state === next.state) return;
      const order = { 'not-started': 0, started: 1, completed: 2 } as const;
      if (order[next.state] <= order[existing.state]) {
        throw new CiRecoveryLedgerError('CI recovery task outer state cannot move backwards');
      }
    }
    ensurePrivateDirectory(dirname(path));
    writeDurableLedgerFile(path, `${JSON.stringify(next, null, 2)}\n`);
  });
}

/**
 * The outer task completion record for one continuation: proof that the task-level post-processing (result save,
 * finish hook) completed for the exact workflow terminal identified by `resultContentHash`. It is written only after
 * that post-processing succeeded, so a repeated request can answer from it instead of re-running the outer steps.
 */
export interface CiRecoveryTaskCompletion {
  readonly format: 'takt.ci-recovery-task-completion/1';
  readonly recoveryRunId: string;
  readonly requestKey: string;
  readonly targetSlug: string;
  readonly resultContentHash: string;
  /** The run whose outer task processing this record attests. */
  readonly runSlug: string;
  readonly completedAt: string;
}

function taskCompletionPath(runPaths: RunPaths): string {
  return join(runPaths.runRootAbs, 'ci-recovery-task-completion.json');
}

/** The outer completion record, only if it names exactly the given terminal result. */
export function readCiRecoveryTaskCompletion(input: {
  readonly runsDirectory: string;
  readonly targetSlug: string;
  readonly evidence: { readonly recoveryRunId: string; readonly requestKey: string; readonly resultContentHash: string };
  readonly runSlug: string;
}): CiRecoveryTaskCompletion | undefined {
  const runPaths = buildRunPathsFromRunsDirectory(input.runsDirectory, input.targetSlug);
  const snapshot = readPrivateFileState(taskCompletionPath(runPaths));
  if (!('content' in snapshot)) return undefined;
  const saved = JSON.parse(snapshot.content.toString('utf8')) as CiRecoveryTaskCompletion;
  if (saved.format !== 'takt.ci-recovery-task-completion/1'
    || saved.recoveryRunId !== input.evidence.recoveryRunId
    || saved.requestKey !== input.evidence.requestKey
    || saved.targetSlug !== input.targetSlug
    || saved.resultContentHash !== input.evidence.resultContentHash
    || saved.runSlug !== input.runSlug) {
    return undefined;
  }
  return saved;
}

/**
 * Records the original attempt's outer completion, deriving every piece from this target's own stored files: the
 * reference names the request and recovery id, the terminal result carries the content hash. It is written only when
 * all three exist and agree, so no caller can attest a completion that was never produced.
 */
export function recordCiRecoveryTaskCompletionFromRun(runPaths: RunPaths): void {
  const targetSlug = runPaths.slug;
  const reference = readReference(runPaths);
  const saved = readStoredTerminalResult(runPaths);
  if (reference === undefined || saved === undefined || reference.requestKey === undefined
    || saved.contentHash === undefined) {
    throw new CiRecoveryLedgerError('CI recovery task completion has no workflow terminal result to reference');
  }
  if (saved.requestKey !== reference.requestKey || saved.recoveryRunId !== reference.recoveryRunId
    || saved.targetSlug !== targetSlug || saved.ownerGeneration !== reference.ownerGeneration) {
    throw new CiRecoveryLedgerError('CI recovery task completion does not match the stored workflow terminal');
  }
  recordCiRecoveryTaskCompletion({
    runsDirectory: dirname(runPaths.runRootAbs),
    targetSlug: targetSlug,
    evidence: { recoveryRunId: reference.recoveryRunId, requestKey: reference.requestKey,
      resultContentHash: saved.contentHash },
    runSlug: targetSlug,
  });
}

/**
 * Records the outer completion once, after the result save and the finish hook succeeded. It is written under the
 * target run's own lock together with the named evidence, so a concurrent duplicate writes the same record rather than
 * two; a different existing record is refused, never overwritten.
 */
export function recordCiRecoveryTaskCompletion(input: {
  readonly runsDirectory: string;
  readonly targetSlug: string;
  readonly evidence: { readonly recoveryRunId: string; readonly requestKey: string; readonly resultContentHash: string };
  readonly runSlug: string;
}): void {
  const runPaths = buildRunPathsFromRunsDirectory(input.runsDirectory, input.targetSlug);
  const path = taskCompletionPath(runPaths);
  const record: CiRecoveryTaskCompletion = {
    format: 'takt.ci-recovery-task-completion/1',
    recoveryRunId: input.evidence.recoveryRunId, requestKey: input.evidence.requestKey,
    targetSlug: input.targetSlug, resultContentHash: input.evidence.resultContentHash,
    runSlug: input.runSlug, completedAt: new Date().toISOString(),
  };
  runLedgerExclusive(`${path}.lock`, () => {
    const existing = readPrivateFileState(path);
    if ('content' in existing) {
      const saved = JSON.parse(existing.content.toString('utf8')) as CiRecoveryTaskCompletion;
      if (saved.resultContentHash !== record.resultContentHash || saved.requestKey !== record.requestKey
        || saved.recoveryRunId !== record.recoveryRunId || saved.targetSlug !== record.targetSlug) {
        throw new CiRecoveryLedgerError('CI recovery task completion already holds a different result');
      }
      return;
    }
    ensurePrivateDirectory(dirname(path));
    writeDurableLedgerFile(path, `${JSON.stringify(record, null, 2)}\n`);
  });
}

/** The lineage entry for a request key, or `undefined` when this key was never consumed. */
export function findCiRecoveryLineage(record: CiRecoveryLedgerRecord, requestKey: string): CiRecoveryLineageEntry | undefined {
  return (record.lineage ?? []).find((entry) => entry.requestKey === requestKey);
}

/**
 * #292 old-record migration (design "旧形式の移行"). A v1 record is imported once, addressed by its content hash, and
 * its consumed fix/rerun counts are kept as-is. A `confirmed` fix is never turned into a new-format push receipt:
 * the imported record simply carries the counts, so a managed action that needs an unsent/applied proof still stops
 * at the stage-1 gates. The migration is fenced: it only runs when the caller can prove the old writer is stopped;
 * otherwise nothing is written and the caller must stop before any action.
 */
export async function migrateCiRecoveryLedgerV1(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
  readonly repository: string;
  readonly prNumber: number;
  readonly legacyHash: string;
  readonly legacyConsumedFixes: number;
  readonly legacyConsumedReruns: number;
  /** True only when the runtime has established that no old writer can act on this storage area. */
  readonly oldWriterStopped: boolean;
}): Promise<{ readonly ok: true; readonly migrated: boolean } | { readonly ok: false; readonly reason: string }> {
  if (!input.oldWriterStopped) {
    return { ok: false, reason: 'CI recovery migration requires the old writer to be stopped' };
  }
  if (!/^[0-9a-f]{64}$/i.test(input.legacyHash)) {
    return { ok: false, reason: 'CI recovery migration requires the old record hash' };
  }
  const normalizedLegacyHash = input.legacyHash.toLowerCase();
  let refusal: string | undefined;
  let migrated = false;
  const { committed, record } = await updateRecord(input.runPaths, (current) => {
    if (current !== undefined) {
      if (current.recoveryRunId !== input.recoveryRunId) {
        refusal = 'CI recovery ledger belongs to another run';
        return undefined;
      }
      const migration = current.migration;
      if (migration !== undefined && migration.legacyHash === normalizedLegacyHash) {
        // Same hash: the earlier migration's result is returned without adding counts a second time.
        return undefined;
      }
      if (migration !== undefined) {
        refusal = 'CI recovery ledger was migrated from a different old record';
        return undefined;
      }
      refusal = 'CI recovery ledger already has a current-format record; nothing to migrate';
      return undefined;
    }
    migrated = true;
    return {
      format: 'takt.ci-recovery-ledger/1', recoveryRunId: input.recoveryRunId, repository: input.repository,
      prNumber: input.prNumber, generation: 0, version: 1,
      consumedFixes: input.legacyConsumedFixes, consumedReruns: input.legacyConsumedReruns, operations: [],
      migration: { legacyHash: normalizedLegacyHash, migratedAt: new Date().toISOString() },
    };
  });
  if (record === undefined) return { ok: false, reason: refusal ?? 'CI recovery migration could not persist' };
  if (!committed && refusal !== undefined) return { ok: false, reason: refusal };
  return { ok: true, migrated };
}

/** The receipt that proves the design's `push_ci_fix` restart may continue: a push bound to the latest fix round of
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
 *
 * A reference-only target resolves to the canonical source record and the same recovery id, so a target never
 * re-initialises the lineage. A reference that is present but unreadable, old-owner or mismatched throws. A
 * missing reference is reported as "no record" here; the entrances that may write call
 * `withholdCiRecoveryAction` first, which stops a canonical-lineage target instead of opening a new ledger.
 */
export async function readCiRecoveryLedgerForResume(input: {
  readonly runPaths: RunPaths;
  readonly recoveryRunId: string;
}): Promise<CiRecoveryLedgerReconciliation | undefined> {
  const stop = await continuationStopFor(input.runPaths, input.recoveryRunId);
  if (stop !== undefined) throw new CiRecoveryLedgerError(stop);
  const target = await resolveLedgerTarget(input.runPaths, input.recoveryRunId);
  const path = ledgerPath(target.runPaths);
  const record = await withPathMutex(path, () => readRecord(path));
  if (record === undefined) return undefined;
  if (record.recoveryRunId !== target.recoveryRunId) {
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
