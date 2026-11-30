import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, readdirSync,
  renameSync, statSync, writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import { resolveCloneRealPath } from '../tasks/execute/prMergeCloneQuietCheck.js';

const log = createLogger('merge-clone-swap');

/**
 * #294 / PR #309: an unfinished PR merge clone is replaced only through a sibling candidate whose
 * fetched tags match the old clone by full ref name and full OID. The old clone is moved to an
 * owned backup until every later step passes, and the journal records each step so a restart
 * keeps both copies instead of guessing. Removing the backup stays disabled until the
 * fault-injection suite proves every interruption point.
 */
export const PR_MERGE_CLONE_BACKUP_REMOVAL_ENABLED = false;

export type CloneSwapStage =
  | 'staged' | 'checked' | 'held'
  | 'parkIntent' | 'parked' | 'installIntent' | 'installed'
  | 'restoreIntent' | 'restoreFailed' | 'restored'
  | 'prepareIntent' | 'preparedWritten' | 'done'
  | 'committed' | 'cleanupStarted' | 'partial' | 'backupRemoved';

/** Values compared before the swap and read again at every later step. */
export interface CloneSwapEvidence {
  readonly head: string;
  readonly refs: string;
  readonly worktree: string;
  readonly prHead: string;
}

export interface CloneSwapOperation {
  readonly operationId: string;
  readonly projectDir: string;
  readonly taskName: string;
  readonly prNumber: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly baseRepositoryUrl: string;
  readonly cwd: string;
  readonly candidatePath: string;
  readonly backupPath: string;
  readonly journalDirectory: string;
  readonly checked: CloneSwapEvidence;
  /** Side effects of a completed swap (the candidate's clone metadata) run after the journal closes. */
  readonly onClosed?: () => void;
}

/** What the journal close sees: the three owned paths next to the recorded clone. */
export type CloneSwapOwnedJournalOperation = Pick<CloneSwapOperation,
  'cwd' | 'candidatePath' | 'backupPath' | 'journalDirectory'>;

export type CloneSwapJournalRecord = {
  readonly type: 'start';
  readonly operationId: string;
  readonly projectDir: string;
  readonly taskName: string;
  readonly prNumber: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly baseRepositoryUrl: string;
  readonly cwd: string;
  readonly candidatePath: string;
  readonly backupPath: string;
  readonly journalDirectory: string;
  readonly checked: CloneSwapEvidence;
  readonly candidate: CloneSwapEvidence;
  readonly git: { readonly headRepositoryUrl: string; readonly baseRepositoryUrl: string };
} | {
  readonly type: 'stage';
  readonly operationId: string;
  readonly stage: CloneSwapStage;
  readonly detail?: string;
} | {
  readonly type: 'done';
  readonly operationId: string;
};

export type CloneSwapRecovery =
  | { readonly outcome: 'none' }
  | { readonly outcome: 'unfinished'; readonly operation: CloneSwapOperation; readonly stage: CloneSwapStage }
  | { readonly outcome: 'unknown'; readonly reason: string };

export interface PrCloneGit {
  readonly headRepositoryUrl: string;
  readonly headRepositoryPushUrls: string[];
  readonly baseRepositoryUrl: string;
  readonly operations: {
    fetch(remote: 'origin' | 'base', refspec: string): Promise<void>;
    push(refspec: string): Promise<void>;
  };
}

export type CloneSwapRequest = {
  readonly projectDir: string;
  readonly cwd: string;
  readonly taskName: string;
  /**
   * #294: the operation ID the task was created with. A new run that finds only its own ID and no
   * prepared flag is the first attempt at this clone, not another operation's saved value.
   */
  readonly freshOperationId?: string;
  readonly prNumber: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly headRepositoryUrl: string;
  readonly headRepositoryPushUrls: string[];
  readonly baseRepositoryUrl: string;
  readonly abortSignal?: AbortSignal;
  /** Runs once the journal is closed; the candidate metadata of the new clone is written here. */
  readonly finalizeCandidate?: () => void;
  /**
   * The task store record that proves this swap. Without it the swap stops before the prepared
   * step and keeps both copies: an operation ID cannot be inferred from an older boolean alone.
   */
  readonly preparedRecord?: {
    readonly expectedExecutionId?: string;
    readonly read: () => { readonly prepared: boolean | undefined; readonly operationId: string | undefined };
    readonly write: (operationId: string) => { readonly prepared: boolean; readonly operationId: string | undefined };
  };
};

export interface CloneSwapHooks {
  /** Run before every change to the clone pair; this is the clone gate of the executing task. */
  gated(): Promise<void>;
  /** Persist `merge_clone_prepared` for the running task and wait until the store is durable. */
  recordPrepared(operationId: string): Promise<void>;
  /** The saved prepared record of this task, read under the gate before any write. */
  readPreparedRecord?: () => { readonly prepared: boolean | undefined; readonly operationId: string | undefined };
  /**
   * #294: sync the task store file and its parent directory after the prepared write. The swap
   * treats a missing or failing sync as an incomplete step and keeps both copies.
   */
  syncPreparedRecord?: () => void;
  /** Persist a swapped clone's `prepared` and operation ID in one update and read it back. */
  writePreparedRecord?: (operationId: string) => { readonly prepared: boolean; readonly operationId: string | undefined };
  /** The branch the clone has checked out, read with Git; empty or undefined for a detached HEAD. */
  checkedOutBranch(cwd: string): Promise<string | undefined>;
  /** Evidence of a clone; `checkedOutBranch` is the branch its HEAD refers to. */
  evidence(cwd: string, checkedOutBranch: string): Promise<CloneSwapEvidence>;
  /** Prepare the candidate exactly as the old clone is prepared, then return its evidence. */
  prepareCandidate(candidatePath: string, git: PrCloneGit, operationId: string): Promise<void>;
}

const OPERATION_ID_PATTERN = /^[0-9a-f]{32}$/u;
const SIBLING_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;
// Complete ref name and complete OID. `%(objectname)` is the tag object for annotated tags.
const EVIDENCE_REF_NAMESPACES = ['refs/heads', 'refs/tags', 'refs/stash', 'refs/remotes', 'refs/notes'] as const;

export function parseRefListing(stdout: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    if (line === '') continue;
    const [name, oid] = line.split('\t');
    if (name !== undefined && oid !== undefined) refs.set(name, oid);
  }
  return refs;
}

/** Every old tag must exist in the candidate under the same full ref name with the same full OID. */
export function unmatchedOldTags(oldRefs: ReadonlyMap<string, string>, candidateRefs: ReadonlyMap<string, string>): string[] {
  return [...oldRefs.entries()]
    .filter(([name]) => name.startsWith('refs/tags/'))
    .filter(([name, oid]) => candidateRefs.get(name) !== oid)
    .map(([name]) => name);
}

/** Refs other than the branch currently checked out in the old clone: stash, tags, extra branches or notes. */
/**
 * #294: the refs that keep the old clone. The branch the old clone has checked out is the one the
 * swap re-prepares, so it alone is excluded — but only when the branch is known: a detached HEAD
 * or an unreadable branch name names none, and excluding every ref would let a clone with stashes
 * or other history be replaced. With no known branch, nothing is excluded.
 */
export function protectedRefNames(oldRefs: ReadonlyMap<string, string>, checkedOutBranch: string): string[] {
  const names = [...oldRefs.keys()];
  if (checkedOutBranch === '') return names;
  const checkedOutRef = `refs/heads/${checkedOutBranch}`;
  return names.filter((name) => name !== checkedOutRef);
}

export function ownedSiblingName(recordedName: string, suffix: string, operationId: string): string {
  return `${recordedName}--${operationId}${suffix}`;
}

/**
 * #294: the journal directory name of one swap. The writer and every reader (the swap's own
 * restart scan and the read-only claim/retry check) use the same `<clone>--journal-<operation ID>`
 * form, so an interruption is always seen by the next entry.
 */
export function cloneSwapJournalName(recordedName: string, operationId: string): string {
  return `${recordedName}--journal-${operationId}`;
}

/** Journal names an earlier product wrote as `<clone>--<operation ID>--journal`; still recognised. */
export function legacyCloneSwapJournalNames(recordedName: string): RegExp {
  const escaped = recordedName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`^${escaped}--([0-9a-f]{32})--journal$`, 'u');
}

export function cloneSwapSibling(cwd: string, operationId: string) {
  const base = dirname(cwd);
  const name = basename(cwd);
  return {
    candidatePath: join(base, ownedSiblingName(name, '--candidate', operationId)),
    backupPath: join(base, ownedSiblingName(name, '--backup', operationId)),
    journalDirectory: join(base, cloneSwapJournalName(name, operationId)),
  };
}

export function createOperationId(): string {
  return randomBytes(16).toString('hex');
}

export function isOperationId(value: string): boolean {
  return OPERATION_ID_PATTERN.test(value);
}

export function evidenceArguments(): string[] {
  return ['for-each-ref', '--format=%(refname)%09%(objectname)', ...EVIDENCE_REF_NAMESPACES];
}

export function realIdentity(candidate: string): string | undefined {
  return resolveCloneRealPath(candidate);
}

export function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

export function isSymlink(candidate: string): boolean {
  try {
    return lstatSync(candidate).isSymbolicLink();
  } catch {
    return false;
  }
}

export function existsAsDirectoryOrMissing(candidate: string): boolean {
  return !existsSync(candidate) || (isDirectory(candidate) && !isSymlink(candidate));
}

/** Only a direct, owned, non-symlink child of the managed clone directory is moved or removed. */
export function ownedSibling(cloneBaseDir: string, candidate: string, recordedPath: string): boolean {
  if (dirname(candidate) !== cloneBaseDir || !SIBLING_NAME_PATTERN.test(basename(candidate)) || isSymlink(candidate)) {
    return false;
  }
  const baseReal = realIdentity(cloneBaseDir);
  const candidateReal = realIdentity(candidate);
  const recordedReal = realIdentity(recordedPath);
  return baseReal !== undefined && candidateReal !== undefined && recordedReal !== undefined
    && dirname(candidateReal) === baseReal && candidateReal !== recordedReal;
}

export function ensureCloneBaseDirectory(cloneBaseDir: string): void {
  if (!existsSync(cloneBaseDir)) mkdirSync(cloneBaseDir, { recursive: true });
}

export function syncDescriptor(descriptor: number): void {
  const { fsyncSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  fsyncSync(descriptor);
}

/** Sync a directory entry. A platform without directory fsync throws; the caller then keeps the old clone. */
export function syncDirectory(directory: string): void {
  const { fsyncSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  const descriptor = openSync(directory, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export function syncParent(target: string): void {
  syncDirectory(dirname(target));
}

function readText(target: string): string {
  const descriptor = openSync(target, 'r');
  try {
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const bytes = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytes === 0) break;
      chunks.push(Buffer.from(buffer.subarray(0, bytes)));
    }
    return Buffer.concat(chunks).toString('utf-8');
  } finally {
    closeSync(descriptor);
  }
}

export function readJournal(directory: string): CloneSwapJournalRecord[] | undefined {
  if (!existsSync(directory)) return undefined;
  const records: CloneSwapJournalRecord[] = [];
  for (const entry of readdirSync(directory).filter((name) => name.endsWith('.json')).sort()) {
    try {
      records.push(JSON.parse(readText(join(directory, entry))) as CloneSwapJournalRecord);
    } catch {
      return undefined;
    }
  }
  return records;
}

/** An open journal next to the clone means a previous swap stopped part way; never start a new one. */
export function findOpenJournal(projectDir: string, cloneBaseDir: string, recordedPath: string): CloneSwapRecovery {
  if (!existsSync(cloneBaseDir)) return { outcome: 'none' };
  if (isSymlink(cloneBaseDir)) return { outcome: 'unknown', reason: 'Clone parent is a symlink' };
  const recordedName = basename(recordedPath);
  const prefix = `${recordedName}--`;
  // A journal is named `<clone>--journal-<operation ID>`, so the ID itself proves it belongs here.
  // The `<clone>--<operation ID>--journal` form of the earlier product is scanned as well, so a
  // journal that attempt left behind is never mistaken for a fresh start.
  const journalSuffix = /^--journal-([0-9a-f]{32})$/u;
  const legacyJournalName = legacyCloneSwapJournalNames(recordedName);
  const directories = readdirSync(cloneBaseDir)
    .filter((name) => name.startsWith(prefix)
      && (journalSuffix.test(name.slice(recordedName.length)) || legacyJournalName.test(name)))
    .map((name) => join(cloneBaseDir, name));
  if (directories.length === 0) return { outcome: 'none' };
  if (directories.length > 1) return { outcome: 'unknown', reason: 'Multiple clone swap journals are open for this task' };
  const directory = directories[0]!;
  const records = readJournal(directory);
  if (records === undefined) return { outcome: 'unknown', reason: 'Clone swap journal cannot be read' };
  const start = records.find((record) => record.type === 'start');
  if (start?.type !== 'start' || start.projectDir !== projectDir || start.cwd !== recordedPath
    || start.journalDirectory !== directory || !isOperationId(start.operationId)) {
    return { outcome: 'unknown', reason: 'Clone swap journal does not describe this task clone' };
  }
  if (records[records.length - 1]?.type === 'done') return { outcome: 'none' };
  return {
    outcome: 'unfinished',
    operation: {
      operationId: start.operationId, projectDir: start.projectDir, taskName: start.taskName,
      prNumber: start.prNumber, headBranch: start.headBranch, headSha: start.headSha,
      baseRepositoryUrl: start.baseRepositoryUrl, cwd: start.cwd, candidatePath: start.candidatePath,
      backupPath: start.backupPath, journalDirectory: directory, checked: start.checked,
    },
    stage: [...records].reverse().find((record) => record.type === 'stage')?.stage ?? 'staged',
  };
}

let closeJournal: ((operation: CloneSwapOperation) => void) | undefined;

/**
 * Journal records live in their own owned directory and are removed one file at a time, so the
 * close path never needs a recursive delete. The owner is registered by clone.ts, whose fresh
 * removal is the only place allowed to delete an owned clone directory.
 */
export function registerJournalClose(close: (operation: CloneSwapOperation) => void): void {
  closeJournal = close;
}

export function createJournalSink(operation: CloneSwapOperation) {
  mkdirSync(operation.journalDirectory, { recursive: false });
  let sequence = 0;
  return {
    /** Write a new record file, sync it, rename it into place and sync the journal parent. */
    append(record: CloneSwapJournalRecord): void {
      sequence += 1;
      const target = join(operation.journalDirectory, `${String(sequence).padStart(3, '0')}.json`);
      const temporary = `${target}.tmp`;
      const descriptor = openSync(temporary, 'wx');
      try {
        writeSync(descriptor, `${JSON.stringify(record)}\n`);
        syncDescriptor(descriptor);
      } finally {
        closeSync(descriptor);
      }
      renameSync(temporary, target);
      syncDirectory(operation.journalDirectory);
    },
    /** Remove the journal after the swap is done. An unfinished journal is never removed. */
    close(): void {
      if (closeJournal === undefined) {
        log.error('No owner is registered for the clone swap journal', { operationId: operation.operationId });
        return;
      }
      closeJournal(operation);
      operation.onClosed?.();
    },
  };
}

/** Remove an owned directory that this module created during its own cleanup (fresh clones only). */
async function removeOwnedDirectory(candidate: string, recordedPath: string): Promise<boolean> {
  if (!existsSync(candidate)) return true;
  if (!ownedSibling(dirname(candidate), candidate, recordedPath)) return false;
  const { discardFreshClone } = await import('../../infra/task/clone.js');
  discardFreshClone(dirname(candidate), {
    path: candidate, branch: basename(candidate).split('--')[0] ?? basename(candidate),
  } as Parameters<typeof discardFreshClone>[1]);
  return !existsSync(candidate);
}

export function logHeld(reason: string, operation?: CloneSwapOperation): void {
  log.info('PR merge clone kept without replacement', {
    reason, ...(operation === undefined ? {} : { operationId: operation.operationId, cwd: operation.cwd }),
  });
}

export type CloneSwapOutcome =
  | { readonly outcome: 'replaced'; readonly evidence: CloneSwapEvidence; readonly git: PrCloneGit }
  | { readonly outcome: 'held'; readonly reason: string; readonly operation?: CloneSwapOperation;
    readonly stage?: CloneSwapStage; /** #294: the held clone has an unfinished swap journal. */
    readonly unfinished?: true };

/**
 * The branch the clone currently has checked out, so its base branch is not mistaken for a stray
 * ref. It is asked of Git in the same directory the evidence is collected from (`symbolic-ref
 * --short HEAD`), never read from `.git/HEAD` directly. A detached HEAD or an unreadable branch
 * name excludes nothing, so the comparison is never weakened by a branch Git cannot report.
 */
async function branchAt(hooks: CloneSwapHooks, cwd: string): Promise<string> {
  try {
    return (await hooks.checkedOutBranch(cwd))?.trim() ?? '';
  } catch (error) {
    log.warn('Checked-out branch of an unfinished clone could not be read; every ref is compared', {
      cwd, error: getErrorMessage(error),
    });
    return '';
  }
}

function held(reason: string, operation?: CloneSwapOperation, stage?: CloneSwapStage): CloneSwapOutcome {
  logHeld(reason, operation);
  return { outcome: 'held', reason, ...(operation === undefined ? {} : { operation }), ...(stage === undefined ? {} : { stage }) };
}

/**
 * #294: an unfinished swap is reported with its owned paths and the stage it stopped at, so the
 * caller can keep the candidate, the old clone and the journal exactly where the swap left them.
 */
function unfinished(recovery: Extract<CloneSwapRecovery, { outcome: 'unfinished' }>): CloneSwapOutcome {
  const reason = `An unfinished clone swap keeps this clone at ${recovery.stage}`;
  logHeld(reason, recovery.operation);
  return { outcome: 'held', reason, operation: recovery.operation, stage: recovery.stage, unfinished: true };
}

async function renamesDirectory(from: string, to: string): Promise<void> {
  if (!existsAsDirectoryOrMissing(to)) throw new Error('Replacement destination is occupied');
  renameSync(from, to);
  syncParent(to);
  syncParent(from);
}

async function restoreParked(operation: CloneSwapOperation, journal: ReturnType<typeof createJournalSink>): Promise<boolean> {
  journal.append({ type: 'stage', operationId: operation.operationId, stage: 'restoreIntent' });
  try {
    await renamesDirectory(operation.backupPath, operation.cwd);
  } catch (error) {
    journal.append({ type: 'stage', operationId: operation.operationId, stage: 'restoreFailed',
      detail: getErrorMessage(error) });
    return false;
  }
  journal.append({ type: 'stage', operationId: operation.operationId, stage: 'restored' });
  return true;
}

/** Move the installed candidate aside so the parked old clone can move back. */
async function moveInstalledAside(operation: CloneSwapOperation): Promise<string | undefined> {
  if (!existsSync(operation.cwd)) return undefined;
  if (!ownedSibling(dirname(operation.cwd), operation.cwd, operation.backupPath)) return undefined;
  const aside = `${operation.candidatePath}--unchecked`;
  if (existsSync(aside)) return undefined;
  try {
    await renamesDirectory(operation.cwd, aside);
    return aside;
  } catch (error) {
    log.error('Could not move the installed clone swap candidate aside', { error: getErrorMessage(error) });
    return undefined;
  }
}

/** Same values as `left`, compared for the old clone, the candidate and the installed clone. */
export function sameEvidence(left: CloneSwapEvidence, right: CloneSwapEvidence): boolean {
  return left.head === right.head && left.refs === right.refs
    && left.worktree === right.worktree && left.prHead === right.prHead;
}

/**
 * Replace an unfinished PR merge clone with a verified sibling candidate.
 * Every change starts from `hooks.gated()`, which is the clone gate of the executing task.
 */
export async function swapUnpreparedPrMergeClone(
  request: CloneSwapRequest, hooks: CloneSwapHooks,
): Promise<CloneSwapOutcome> {
  const cloneBaseDir = dirname(request.cwd);
  ensureCloneBaseDirectory(cloneBaseDir);
  // #294: a swap that stopped part way is reported through the journal it left, so the caller
  // keeps both copies and names the stage it stopped at; it is never treated as a fresh start.
  const open = findOpenJournal(request.projectDir, cloneBaseDir, request.cwd);
  if (open.outcome === 'unfinished') return unfinished(open);
  if (open.outcome === 'unknown') return held(open.reason);
  const operationId = createOperationId();
  // #294: a saved prepared value is decided before the current clone is compared or any path is
  // created. Only a value that still names no operation, or this operation, may be replaced.
  const savedRecord = (hooks.readPreparedRecord?.() ?? request.preparedRecord?.read()) ?? {
    prepared: undefined, operationId: undefined,
  };
  if (savedRecord.prepared === true) {
    return held('A clone swap of another operation is saved for this task', undefined,
      savedRecord.operationId === operationId ? 'preparedWritten' : undefined);
  }
  const ownFreshId = savedRecord.operationId !== undefined && request.freshOperationId !== undefined
    && savedRecord.operationId === request.freshOperationId;
  if (savedRecord.operationId !== undefined && !ownFreshId) {
    return held('The saved task store has another clone swap value for this clone');
  }
  const { candidatePath, backupPath, journalDirectory } = cloneSwapSibling(request.cwd, operationId);
  if (existsSync(candidatePath) || existsSync(backupPath) || existsSync(journalDirectory)) {
    return held('Replacement paths are already in use');
  }
  // The old clone can still be on the base branch; only the candidate is checked out to the PR head.
  const oldBranch = await branchAt(hooks, request.cwd);
  const oldEvidence = await hooks.evidence(request.cwd, oldBranch);
  if (oldEvidence.prHead !== request.headSha) return held('PR head changed before the clone was compared');
  const protectedRefs = protectedRefNames(parseRefListing(oldEvidence.refs), oldBranch);
  if (protectedRefs.includes('refs/stash') || protectedRefs.some((name) => !name.startsWith('refs/tags/'))) {
    return held('Old clone has stashed or non-tag history outside the prepared branch');
  }

  let candidateReady = false;
  try {
    await hooks.gated();
    mkdirSync(candidatePath, { recursive: false });
    candidateReady = true;
    const preparedGit: PrCloneGit = {
      headRepositoryUrl: request.headRepositoryUrl,
      headRepositoryPushUrls: request.headRepositoryPushUrls,
      baseRepositoryUrl: request.baseRepositoryUrl,
      operations: {
        fetch: async () => { throw new Error('Candidate fetch is provided by the preparation hook'); },
        push: async () => { throw new Error('Candidate push is provided by the preparation hook'); },
      },
    };
    await hooks.prepareCandidate(candidatePath, preparedGit, operationId);
    const candidateEvidence = await hooks.evidence(candidatePath, request.headBranch);
    const operation: CloneSwapOperation = {
      operationId, projectDir: request.projectDir, taskName: request.taskName, prNumber: request.prNumber,
      headBranch: request.headBranch, headSha: request.headSha, baseRepositoryUrl: request.baseRepositoryUrl,
      cwd: request.cwd, candidatePath, backupPath, journalDirectory, checked: oldEvidence,
    };
    const journal = createJournalSink(operation);
    // #294: the three paths are identified once; the committed stage compares the installed
    // directory with the candidate that was verified before the first rename.
    const recordedIdentity = {
      candidate: directoryIdentity(candidatePath), backup: directoryIdentity(backupPath), cwd: directoryIdentity(request.cwd),
    };
    journal.append({ type: 'start', operationId, projectDir: request.projectDir, taskName: request.taskName,
      prNumber: request.prNumber, headBranch: request.headBranch, headSha: request.headSha,
      baseRepositoryUrl: request.baseRepositoryUrl, cwd: request.cwd, candidatePath, backupPath, journalDirectory,
      checked: oldEvidence, candidate: candidateEvidence,
      git: { headRepositoryUrl: request.headRepositoryUrl, baseRepositoryUrl: request.baseRepositoryUrl } });
    journal.append({ type: 'stage', operationId, stage: 'staged' });

    const mismatched = unmatchedOldTags(parseRefListing(oldEvidence.refs), parseRefListing(candidateEvidence.refs));
    if (mismatched.length > 0) {
      return held(`Candidate clone does not carry ${mismatched.join(', ')} with the same OID`, operation, 'held');
    }
    // The same branch is handed in again, so the comparison cannot fail only because the branch
    // was read a second time; it fails when the clone itself changed.
    if (!sameEvidence(await hooks.evidence(request.cwd, oldBranch), oldEvidence)) {
      return held('Old clone changed while the replacement was prepared', operation, 'held');
    }
    if ((await hooks.evidence(candidatePath, request.headBranch)).refs !== candidateEvidence.refs) {
      return held('Candidate clone changed while it was compared', operation, 'held');
    }
    journal.append({ type: 'stage', operationId, stage: 'checked' });
    if (!existsAsDirectoryOrMissing(backupPath)) return held('Backup path is occupied', operation);

    mkdirSync(backupPath, { recursive: false });
    // #294: an environment where the prepared record cannot be made durable must not move the
    // old clone at all; the check runs before the first rename.
    if (request.preparedRecord !== undefined && hooks.syncPreparedRecord === undefined) {
      return held('The task store cannot be synced, so the old clone is kept', operation, 'checked');
    }
    journal.append({ type: 'stage', operationId, stage: 'parkIntent' });
    await hooks.gated();
    await renamesDirectory(request.cwd, backupPath);
    journal.append({ type: 'stage', operationId, stage: 'parked' });

    journal.append({ type: 'stage', operationId, stage: 'installIntent' });
    await hooks.gated();
    await renamesDirectory(candidatePath, request.cwd);
    journal.append({ type: 'stage', operationId, stage: 'installed' });
    const installed = await hooks.evidence(request.cwd, request.headBranch);
    if (!sameEvidence(installed, candidateEvidence) || installed.prHead !== request.headSha) {
      if (await moveInstalledAside(operation) !== undefined) {
        await restoreParked(operation, journal);
      }
      return held('Installed clone does not match the checked candidate', operation);
    }

    journal.append({ type: 'stage', operationId, stage: 'prepareIntent' });
    await hooks.gated();
    const preparedProof = await writePreparedProof(request, operationId, hooks);
    if (preparedProof !== undefined) {
      return held(preparedProof, operation, 'prepareIntent');
    }
    journal.append({ type: 'stage', operationId, stage: 'preparedWritten' });

    // #294: the durable record is confirmed on its own, after the store file and its parent are
    // synced; nothing is treated as committed before this stage.
    await hooks.gated();
    try {
      hooks.syncPreparedRecord?.();
    } catch (error) {
      return held(`The prepared record could not be synced: ${getErrorMessage(error)}`, operation, 'preparedWritten');
    }
    const committed = await hooks.evidence(request.cwd, request.headBranch);
    if (!sameEvidence(committed, installed) || committed.prHead !== request.headSha
      || !sameDirectoryIdentity(recordedIdentity.candidate, directoryIdentity(request.cwd))) {
      return held('The new clone changed before it was committed', operation, 'preparedWritten');
    }
    journal.append({ type: 'stage', operationId, stage: 'committed',
      detail: committed.head });

    if (PR_MERGE_CLONE_BACKUP_REMOVAL_ENABLED) {
      journal.append({ type: 'stage', operationId, stage: 'cleanupStarted' });
      if (await removeOwnedDirectory(backupPath, request.cwd)) {
        journal.append({ type: 'stage', operationId, stage: 'backupRemoved' });
      }
    }
    // #294: the record of the completed operation is kept, so a restart can tell a finished swap from
    // an unfinished one by the same operation ID; only the journal is removed to close the swap.
    journal.append({ type: 'stage', operationId, stage: 'done' });
    journal.close();
    return { outcome: 'replaced', evidence: installed, git: preparedGit };
  } catch (error) {
    if (candidateReady) {
      const interrupted = findOpenJournal(request.projectDir, cloneBaseDir, request.cwd);
      if (interrupted.outcome !== 'unfinished') {
        await removeOwnedDirectory(candidatePath, request.cwd);
      }
    }
    throw error;
  }
}

/**
 * Prove `prepared` for a swapped clone. Only a record that already names this operation, or one
 * that is still false or unset, may be written; the same operation ID is written in the same store
 * update and read back. Any other saved value stops the swap and keeps both copies.
 */
async function writePreparedProof(
  request: CloneSwapRequest, operationId: string, hooks: CloneSwapHooks,
): Promise<string | undefined> {
  const record = request.preparedRecord;
  if (record === undefined) {
    return 'The task store cannot save a clone swap operation, so the old clone is kept';
  }
  const saved = hooks.readPreparedRecord?.() ?? record.read();
  if (saved.prepared === true && saved.operationId === operationId) return undefined;
  if (saved.prepared !== true && (saved.operationId === undefined
    || (request.freshOperationId !== undefined && saved.operationId === request.freshOperationId))) {
    // #294: a new run proved the planned path unused and kept only its own fresh ID; no swap
    // record is written for it, and it continues with the new clone it just made.
    if (request.freshOperationId !== undefined && saved.operationId === request.freshOperationId) {
      // The swap still saves its own operation ID, so a restart of this task names the swap it did.
      await hooks.recordPrepared(operationId);
      return undefined;
    }
    const written = hooks.writePreparedRecord?.(operationId) ?? record.write(operationId);
    if (written.prepared === true && written.operationId === operationId) {
      await hooks.recordPrepared(operationId);
      return undefined;
    }
    return `The prepared record of ${operationId} was not saved for this clone`;
  }
  return `The task store has another clone swap value for this clone (${saved.prepared === true ? 'prepared' : 'not prepared'},`
    + ` ${saved.operationId ?? 'no operation'}), so neither copy is discarded`;
}

/** The file identity of a directory, or undefined when it cannot be read. */
function directoryIdentity(target: string): { readonly dev: number; readonly ino: number } | undefined {
  try {
    const stats = statSync(target);
    return stats.isDirectory() ? { dev: stats.dev, ino: stats.ino } : undefined;
  } catch {
    return undefined;
  }
}

function sameDirectoryIdentity(
  left: { readonly dev: number; readonly ino: number } | undefined,
  right: { readonly dev: number; readonly ino: number } | undefined,
): boolean {
  return left !== undefined && right !== undefined && left.dev === right.dev && left.ino === right.ino;
}

/** A resume reports an unfinished swap to its caller and leaves both copies in place. */
export function unfinishedSwapReport(operation: CloneSwapOperation, stage: CloneSwapStage): string {
  return `PR merge clone swap ${operation.operationId} stopped at ${stage};`
    + ` the old clone is ${existsSync(operation.backupPath) ? operation.backupPath : operation.cwd}`
    + ` and the candidate is ${existsSync(operation.candidatePath) ? operation.candidatePath : operation.cwd}`;
}
