import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';

import { readPrivateFileState, writeNewPrivateFileWithMode, writePrivateFile } from '../../shared/utils/private-file.js';
import { tryAcquirePrivateFileLockHandle } from '../../shared/utils/private-file-lock.js';

import { GitProcessExitUnconfirmedError, runGitCommandBytes } from './clone-exec.js';
import { suppressMergeDrivers } from './git-merge-environment.js';
import { lstatOrUndefined } from '../../shared/utils/private-path-identity.js';

const log = createLogger('git-merge-gate');

export type GitMergeFastForwardMode = 'ff' | 'no-ff' | 'ff-only';

export type GitMergeArgsSpec =
  | {
      readonly kind: 'merge';
      readonly ffMode: GitMergeFastForwardMode;
      readonly ref: string;
      readonly noEdit?: boolean;
      readonly noCommit?: boolean;
      /** Pass `--no-autostash` for merges that finalizeMergeCommit concludes (it refuses MERGE_AUTOSTASH). */
      readonly noAutostash?: boolean;
    }
  | {
      readonly kind: 'squash';
      readonly ref: string;
    }
  | {
      readonly kind: 'abort';
    };

export interface MergeTreeInvariantCheck {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly firstParent: string;
  readonly secondParent: string;
  readonly resultTreeOid: string;
}

export type MergeTreeCollapseViolation =
  | {
      readonly collapsedTo: 'first_parent';
      readonly resultTreeOid: string;
      readonly firstParentTreeOid: string;
      readonly secondParentTreeOid: string;
    }
  | {
      readonly collapsedTo: 'second_parent';
      readonly resultTreeOid: string;
      readonly firstParentTreeOid: string;
      readonly secondParentTreeOid: string;
    };

/** HEAD, its symbolic ref, and the commit being merged, read by the caller before it runs `git merge`. */
export interface MergeStart {
  readonly head: string;
  readonly ref: string;
  readonly mergeHead: string;
}

export interface FinalizeMergeCommitOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly noVerify?: boolean;
  readonly signal?: AbortSignal;
  /** Use native merge hooks for the conflict-free merge this operation just started. */
  readonly automatic?: 'inherit' | 'safe';
  readonly lease?: MergeLease;
  /** Set only when this call started the merge; without it a failure is never reported as abortable. */
  readonly start?: MergeStart;
}

/**
 * - `abortable`: nothing was published and the merge state is still the one `start` describes.
 * - `preserve`: publication or worktree identity could not be verified.
 * - `busy`: another operation owns the worktree, or its lock remains for recovery.
 * - `committed`: the merge commit is on the branch but cleanup (`merge --quit`) is unfinished.
 *   Never abort, never report as a conflict, never push; calling finalize again only cleans up, except when the
 *   worktree no longer matched the published merge: then everything was left in place and a re-run does not clean up.
 */
export type MergeFinalizeFailureKind = 'abortable' | 'preserve' | 'committed' | 'busy';

export class MergeFinalizeError extends Error {
  constructor(readonly kind: MergeFinalizeFailureKind, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'MergeFinalizeError';
  }
}

/** True when a caller may run `git merge --abort` after `error` (errors not raised by finalize keep the old rule). */
export function mayAbortAfterFinalizeFailure(error: unknown): boolean {
  return !(error instanceof MergeFinalizeError) || error.kind === 'abortable';
}

export function buildGitMergeArgs(spec: GitMergeArgsSpec): string[] {
  if (spec.kind === 'abort') {
    return ['merge', '--abort'];
  }
  if (spec.kind === 'squash') {
    return ['merge', '--ff', '--squash', spec.ref];
  }
  if (spec.ffMode === 'ff-only') {
    return ['merge', '--ff-only', spec.ref];
  }
  const ffFlag = spec.ffMode === 'no-ff' ? '--no-ff' : '--ff';
  return [
    'merge',
    ffFlag,
    ...(spec.noEdit === false ? [] : ['--no-edit']),
    ...(spec.noAutostash === true ? ['--no-autostash'] : []),
    ...(spec.noCommit === true ? ['--no-commit'] : []),
    spec.ref,
  ];
}

function runGitText(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

function isExitStatusOne(error: unknown): boolean {
  return error instanceof Error && 'status' in error && error.status === 1;
}

function isAncestor(cwd: string, ancestor: string, descendant: string, env?: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return true;
  } catch (error) {
    if (isExitStatusOne(error)) return false;
    throw error;
  }
}

function resolveMergeBase(
  cwd: string,
  firstParentOid: string,
  secondParentOid: string,
  env?: NodeJS.ProcessEnv,
): string | undefined {
  try {
    const bases = runGitText(cwd, ['merge-base', '--all', firstParentOid, secondParentOid], env);
    return OID.test(bases) ? bases : undefined;
  } catch (error) {
    if (isExitStatusOne(error)) return undefined;
    throw error;
  }
}

function changedPathsBetween(
  cwd: string,
  fromCommit: string,
  toCommit: string,
  env?: NodeJS.ProcessEnv,
): Set<string> {
  // Pin rename, submodule, and relative-path handling so user diff config cannot shrink the set.
  const output = execFileSync('git', [
    'diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', '--no-relative', fromCommit, toCommit,
  ], {
    cwd,
    env,
    stdio: 'pipe',
  });
  const names = output.toString('utf8');
  if (!Buffer.from(names).equals(output)) throw new Error('Cannot compare merge paths with invalid UTF-8');
  return new Set(names.split('\0').filter(Boolean));
}

function readMergeBlob(cwd: string, commit: string, path: string, env: NodeJS.ProcessEnv): { mode: string; bytes: Buffer } | null | undefined {
  const entry = runGitText(cwd, ['--literal-pathspecs', 'ls-tree', '--full-tree', '-z', commit, '--', path], env);
  if (entry === '') return null;
  const match = /^(100644|100755|120000) blob ([0-9a-f]+)\t/u.exec(entry);
  if (!match) return undefined;
  const bytes = execFileSync('git', ['cat-file', 'blob', match[2]!], { cwd, env, stdio: 'pipe' });
  return { mode: match[1]!, bytes };
}

function keepsNonconflictingChanges(
  check: MergeTreeInvariantCheck,
  discardedParent: string,
  keptParent: string,
  simulatedTree: string,
  path: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const { cwd } = check;
  const base = resolveMergeBase(cwd, keptParent, discardedParent, env);
  if (base === undefined) return false;
  const discardedPaths = changedPathsBetween(cwd, base, discardedParent, env);
  if (discardedPaths.size !== 1 || !discardedPaths.has(path) || !changedPathsBetween(cwd, base, keptParent, env).has(path)) return false;
  const remainingPaths = changedPathsBetween(cwd, simulatedTree, keptParent, env);
  if (remainingPaths.size > 1 || (remainingPaths.size === 1 && !remainingPaths.has(path))) return false;
  const kept = readMergeBlob(cwd, keptParent, path, env);
  const ancestor = readMergeBlob(cwd, base, path, env);
  const discarded = readMergeBlob(cwd, discardedParent, path, env);
  if (!ancestor || kept === undefined || discarded === undefined) return false;
  // A verified modify/delete conflict has no separate text hunks on the deleting side.
  if (kept === null || discarded === null) return kept !== discarded;
  if (kept.mode !== ancestor.mode || discarded.mode !== ancestor.mode) return false;
  // Git resolves symlink targets and binary blobs as whole values. Use Git's
  // NUL-byte probe length so regular text still goes through the hunk check.
  if (kept.mode === '120000' || [kept, ancestor, discarded].some(({ bytes }) => bytes.subarray(0, 8000).includes(0))) return true;

  const dir = mkdtempSync(resolve(tmpdir(), 'takt-merge-blob-'));
  const files = ['kept', 'base', 'discarded'].map((name) => resolve(dir, name));
  try {
    [kept, ancestor, discarded].forEach(({ bytes }, index) => writeFileSync(files[index]!, bytes, { mode: 0o600 }));
    // Git resolves overlapping hunks to the kept side and carries over every other hunk.
    const resolved = execFileSync('git', ['merge-file', '--ours', '-p', ...files], { cwd, env, stdio: 'pipe' });
    return resolved.equals(kept.bytes);
  } catch {
    return false;
  } finally {
    for (const file of files) rmSync(file, { force: true });
    rmdirSync(dir);
  }
}

export function detectSingleParentTreeCollapse(
  check: MergeTreeInvariantCheck,
): MergeTreeCollapseViolation | undefined {
  const { cwd, env, firstParent, secondParent } = check;
  const resultTreeOid = check.resultTreeOid.trim();
  const firstParentOid = runGitText(cwd, ['rev-parse', '--verify', `${firstParent}^{commit}`], env);
  const secondParentOid = runGitText(cwd, ['rev-parse', '--verify', `${secondParent}^{commit}`], env);

  if (isAncestor(cwd, firstParentOid, secondParentOid, env) || isAncestor(cwd, secondParentOid, firstParentOid, env)) {
    return undefined;
  }

  const firstParentTreeOid = runGitText(cwd, ['rev-parse', '--verify', `${firstParentOid}^{tree}`], env);
  const secondParentTreeOid = runGitText(cwd, ['rev-parse', '--verify', `${secondParentOid}^{tree}`], env);
  if (firstParentTreeOid === secondParentTreeOid) {
    return undefined;
  }

  if (resultTreeOid === firstParentTreeOid) {
    return {
      collapsedTo: 'first_parent',
      resultTreeOid,
      firstParentTreeOid,
      secondParentTreeOid,
    };
  }
  if (resultTreeOid === secondParentTreeOid) {
    return {
      collapsedTo: 'second_parent',
      resultTreeOid,
      firstParentTreeOid,
      secondParentTreeOid,
    };
  }
  return undefined;
}

export function assertMergePreservesBothParents(check: MergeTreeInvariantCheck): void {
  const violation = detectSingleParentTreeCollapse(check);
  if (violation === undefined) return;
  const { cwd, env, firstParent, secondParent } = check;
  const comparisonEnv = suppressMergeDrivers(cwd, env ?? process.env);
  try {
    const output = runGitText(cwd, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', firstParent, secondParent], comparisonEnv);
    if (output.replace(/\0$/u, '') === violation.resultTreeOid) return;
  } catch (error) {
    if (!isExitStatusOne(error)) throw error;
    if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string') {
      const [tree, path, trailing, ...rest] = error.stdout.split('\0');
      const kept = violation.collapsedTo === 'first_parent' ? firstParent : secondParent;
      const discarded = violation.collapsedTo === 'first_parent' ? secondParent : firstParent;
      if (tree && OID.test(tree) && path && trailing === '' && rest.length === 0
        && keepsNonconflictingChanges(check, discarded, kept, tree, path, comparisonEnv)) return;
    }
  }
  const collapsedParent = violation.collapsedTo === 'first_parent'
    ? `${check.firstParent} (first_parent)`
    : `${check.secondParent} (second_parent)`;
  throw new Error(
    `Refusing destructive merge: resulting tree ${violation.resultTreeOid} is identical to ${collapsedParent} tree, discarding the other parent's changes`,
  );
}

function tryRevParse(cwd: string, name: string, env?: NodeJS.ProcessEnv): string | undefined {
  try {
    return runGitText(cwd, ['rev-parse', '-q', '--verify', name], env);
  } catch (error) {
    if (isExitStatusOne(error)) return undefined;
    throw error;
  }
}

/** The ref HEAD points to, or `HEAD` when detached. */
function currentRef(cwd: string, env?: NodeJS.ProcessEnv): string {
  try {
    return runGitText(cwd, ['symbolic-ref', '-q', 'HEAD'], env);
  } catch (error) {
    if (isExitStatusOne(error)) return 'HEAD';
    throw error;
  }
}

function gitPath(cwd: string, name: string, env?: NodeJS.ProcessEnv): string {
  return resolve(cwd, runGitText(cwd, ['rev-parse', '--git-path', name], env));
}

/** Read by a caller right before it runs the `git merge` that finalizeMergeCommit will conclude. */
export function captureMergeStart(cwd: string, mergeRef: string, env?: NodeJS.ProcessEnv): MergeStart {
  return {
    head: runGitText(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'], env),
    ref: currentRef(cwd, env),
    mergeHead: runGitText(cwd, ['rev-parse', '--verify', `${mergeRef}^{commit}`], env),
  };
}

interface MergeState {
  readonly head: string;
  readonly ref: string;
  readonly mergeHead: string | undefined;
  readonly origHead: string | undefined;
}

function readMergeState(cwd: string, env?: NodeJS.ProcessEnv): MergeState {
  return {
    head: runGitText(cwd, ['rev-parse', '--verify', 'HEAD'], env),
    ref: currentRef(cwd, env),
    mergeHead: readMergeHead(cwd, env),
    origHead: tryRevParse(cwd, 'ORIG_HEAD', env),
  };
}

function isStartedState(state: MergeState, start: MergeStart): boolean {
  return state.mergeHead === start.mergeHead && state.origHead === start.head
    && state.head === start.head && state.ref === start.ref;
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const JOURNAL = 'takt-merge-reentry';

function present(path: string): boolean {
  return lstatOrUndefined(path) !== undefined;
}

function readMergeHead(cwd: string, env?: NodeJS.ProcessEnv): string | undefined {
  const path = gitPath(cwd, 'MERGE_HEAD', env);
  if (!present(path)) return undefined;
  const oid = readFileSync(path, 'utf8').trimEnd();
  if (!OID.test(oid)) throw new Error('MERGE_HEAD does not name a single commit');
  return oid;
}

export interface MergeLease {
  readonly retain: () => void;
  readonly release: () => void;
}

const activeLeases = new WeakMap<MergeLease, string>();

function absoluteGitDir(cwd: string, env?: NodeJS.ProcessEnv): string {
  return runGitText(cwd, ['rev-parse', '--absolute-git-dir'], env);
}

export function acquireMergeLease(cwd: string, env?: NodeJS.ProcessEnv): MergeLease {
  let gitDir: string;
  let lock: ReturnType<typeof tryAcquirePrivateFileLockHandle>;
  try {
    gitDir = absoluteGitDir(cwd, env);
    lock = tryAcquirePrivateFileLockHandle(resolve(gitDir, JOURNAL, 'lock'), { recover: false });
  } catch {
    throw new MergeFinalizeError('preserve', `Cannot establish merge ownership in ${cwd}. Keep the worktree in place.`);
  }
  if (!lock.acquired) {
    throw new MergeFinalizeError('busy', `Merge worktree is in use or has a retained lock in ${cwd}.`);
  }
  let retained = false;
  const lease = {
    retain() { retained = true; },
    release() {
      activeLeases.delete(lease);
      if (retained) return;
      const error = lock.release();
      if (error !== undefined) {
        // A clone deletion or replacement may have removed this path under the lease.
        try {
          if (!present(resolve(gitDir, JOURNAL, 'lock'))) return;
        } catch {
          // An unreadable path still needs a diagnostic.
        }
        log.warn('Merge lock could not be released', { cwd });
      }
    },
  };
  activeLeases.set(lease, gitDir);
  return lease;
}

function assertLease(cwd: string, lease: MergeLease, env?: NodeJS.ProcessEnv): string {
  const gitDir = absoluteGitDir(cwd, env);
  if (activeLeases.get(lease) !== gitDir) throw new Error('Merge lease does not own this worktree');
  return gitDir;
}

interface FinalizeRecord {
  readonly gitDir: string;
  readonly ref: string;
  readonly mergeHead: string;
  readonly origHead: string;
  readonly tree: string;
  readonly commit: string;
  readonly index?: string;
  readonly automatic?: FinalizeMergeCommitOptions['automatic'];
}

type CandidatePhase = 'prepared' | 'attempted' | 'post-merge' | 'quitting' | 'hook';
interface Candidate {
  readonly record: FinalizeRecord;
  readonly phase: CandidatePhase;
}

const RECORD_FIELDS = ['gitDir', 'ref', 'mergeHead', 'origHead', 'tree', 'commit'] as const;

function readCandidate(path: string, legacy: boolean): Candidate | undefined {
  const snapshot = readPrivateFileState(path);
  if (!('content' in snapshot)) return undefined;
  const parsed: unknown = JSON.parse(snapshot.content.toString('utf8'));
  if (typeof parsed !== 'object' || parsed === null) throw new Error('Invalid merge finalize record');
  const data = parsed as Record<string, unknown>;
  const { gitDir, ref, mergeHead, origHead, tree, commit, index, automatic } = data;
  const phase = legacy ? 'attempted' : data.phase;
  if (typeof gitDir !== 'string' || typeof ref !== 'string' || !ref.startsWith('refs/heads/')
    || typeof mergeHead !== 'string' || !OID.test(mergeHead)
    || typeof origHead !== 'string' || !OID.test(origHead)
    || typeof tree !== 'string' || !OID.test(tree)
    || typeof commit !== 'string' || !OID.test(commit)
    || (automatic !== undefined && automatic !== 'inherit' && automatic !== 'safe')
    || (!legacy && typeof index !== 'string')
    || (phase !== 'prepared' && phase !== 'attempted' && phase !== 'post-merge' && phase !== 'quitting' && phase !== 'hook')) {
    throw new Error('Invalid merge finalize record');
  }
  return { record: { gitDir, ref, mergeHead, origHead, tree, commit,
    ...(typeof index === 'string' ? { index } : {}), automatic }, phase };
}

function sameRecord(a: FinalizeRecord, b: FinalizeRecord): boolean {
  return RECORD_FIELDS.every((field) => a[field] === b[field]) && a.automatic === b.automatic;
}

function candidatePath(record: FinalizeRecord): string {
  return resolve(record.gitDir, JOURNAL, `${record.commit}.json`);
}

function legacyPath(gitDir: string): string {
  return resolve(gitDir, 'takt-merge-finalize');
}

function readCandidates(gitDir: string): Candidate[] {
  const candidates = new Map<string, Candidate>();
  for (const name of readdirSync(resolve(gitDir, JOURNAL))) {
    if (!name.endsWith('.json') || !OID.test(name.slice(0, -5))) continue;
    const candidate = readCandidate(resolve(gitDir, JOURNAL, name), false);
    if (!candidate || candidate.record.gitDir !== gitDir || name !== `${candidate.record.commit}.json`) {
      throw new Error('Merge finalize candidate identity changed');
    }
    candidates.set(candidate.record.commit, candidate);
  }
  const legacy = readCandidate(legacyPath(gitDir), true);
  if (legacy) {
    const duplicate = candidates.get(legacy.record.commit);
    if (legacy.record.gitDir !== gitDir || (duplicate && !sameRecord(duplicate.record, legacy.record))) {
      throw new Error('Legacy merge finalize record identity changed');
    }
    if (!duplicate) candidates.set(legacy.record.commit, legacy);
  }
  return Array.from(candidates.values());
}

function isRecordedCommitOnBranch(cwd: string, record: FinalizeRecord, env?: NodeJS.ProcessEnv): boolean {
  const tip = runGitText(cwd, ['rev-parse', '--verify', record.ref], env);
  const parents = runGitText(cwd, ['rev-parse', `${record.commit}^@`], env).split('\n');
  if (parents.length !== 2 || parents[0] !== record.origHead || parents[1] !== record.mergeHead
    || runGitText(cwd, ['rev-parse', `${record.commit}^{tree}`], env) !== record.tree) {
    throw new Error('Recorded merge commit has different parents or tree');
  }
  return isAncestor(cwd, record.commit, tip, env);
}

function writeTreeOrUndefined(cwd: string, env?: NodeJS.ProcessEnv): string | undefined {
  if (runGitText(cwd, ['ls-files', '-u'], env) !== '') return undefined;
  return runGitText(cwd, ['write-tree'], env);
}

type CommitCleanupMode = 'whitespace' | 'strip' | 'verbatim';

/** `git commit --no-edit` maps default and scissors to whitespace because no editor runs. */
function readCleanupMode(cwd: string, env?: NodeJS.ProcessEnv): CommitCleanupMode {
  let configured: string;
  try {
    configured = runGitText(cwd, ['config', '--get', 'commit.cleanup'], env);
  } catch (error) {
    if (isExitStatusOne(error)) return 'whitespace';
    throw error;
  }
  if (configured === 'strip' || configured === 'verbatim') return configured;
  if (configured === 'default' || configured === 'scissors' || configured === 'whitespace') return 'whitespace';
  throw new Error(`Invalid commit.cleanup value: ${configured}`);
}

/** Works on bytes so a message in i18n.commitEncoding reaches commit-tree unchanged. */
async function cleanMessage(cwd: string, message: Buffer, mode: CommitCleanupMode, env: NodeJS.ProcessEnv | undefined, signal?: AbortSignal): Promise<Buffer> {
  if (mode === 'verbatim') return message;
  const args = mode === 'strip' ? ['stripspace', '--strip-comments'] : ['stripspace'];
  return (await runGitCommandBytes(cwd, args, signal, env, undefined, { input: message, confirmGroupExit: true })).stdout;
}

function isEmptyCommitMessage(message: Buffer, mode: CommitCleanupMode): boolean {
  if (mode === 'verbatim') return message.length === 0;
  // Git treats blank lines and exact sign-off lines as empty after cleanup.
  return message.toString('latin1').split('\n')
    .every((line) => /^[ \t\r]*$/u.test(line) || line.startsWith('Signed-off-by: '));
}

function readGpgSign(cwd: string, env?: NodeJS.ProcessEnv): boolean {
  try {
    return runGitText(cwd, ['config', '--type=bool', '--get', 'commit.gpgSign'], env) === 'true';
  } catch (error) {
    if (isExitStatusOne(error)) return false;
    throw error;
  }
}

async function runHook(cwd: string, env: NodeJS.ProcessEnv, name: string, args: readonly string[] = [], signal?: AbortSignal): Promise<void> {
  await runGitCommandBytes(cwd, ['hook', 'run', '--ignore-missing', name, ...(args.length > 0 ? ['--', ...args] : [])],
    signal, env, undefined, { confirmGroupExit: true });
}

const QUIT_FILES = ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'MERGE_RR', 'AUTO_MERGE'] as const;

function readIndexPath(cwd: string, env?: NodeJS.ProcessEnv): string {
  return realpathSync(gitPath(cwd, 'index', env));
}

/** Some callers keep their normal Git environment for merge hooks and use a restricted one for finalization. */
export function assertMergeEnvironment(cwd: string, lease: MergeLease, env: NodeJS.ProcessEnv): void {
  try {
    assertLease(cwd, lease);
    if (readIndexPath(cwd) === readIndexPath(cwd, env)) return;
  } catch {
    // A different or unreadable worktree cannot share the lease.
  }
  throw new MergeFinalizeError('preserve', `Git environments address different merge state in ${cwd}.`);
}

function readHookEnv(cwd: string, env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...(env ?? process.env), GIT_EDITOR: ':', GIT_INDEX_FILE: gitPath(cwd, 'index', env) };
}

function matchesPublishedWorktree(
  cwd: string, candidate: Candidate, env?: NodeJS.ProcessEnv,
): 'pending' | 'quit' | 'changed' {
  const { record, phase } = candidate;
  const state = readMergeState(cwd, env);
  const index = record.index ?? realpathSync(resolve(record.gitDir, 'index'));
  if (state.ref !== record.ref || state.origHead !== record.origHead || readIndexPath(cwd, env) !== index
    || present(gitPath(cwd, 'MERGE_AUTOSTASH', env)) || runGitText(cwd, ['ls-files', '-u'], env) !== '') {
    return 'changed';
  }
  try {
    runGitText(cwd, ['diff-index', '--cached', '--quiet', '--no-ext-diff', '--ignore-submodules=none',
      '--ita-visible-in-index', record.tree, '--'], env);
  } catch (error) {
    if (isExitStatusOne(error)) return 'changed';
    throw error;
  }
  if (phase !== 'hook' && state.mergeHead === record.mergeHead && present(gitPath(cwd, 'MERGE_MSG', env))
    && present(gitPath(cwd, 'MERGE_MODE', env))) return 'pending';
  if ((phase === 'quitting' || phase === 'hook')
    && QUIT_FILES.every((file) => !present(gitPath(cwd, file, env)))) return 'quit';
  return 'changed';
}

function saveCandidate(candidate: Candidate): void {
  const path = candidatePath(candidate.record);
  const old = readCandidate(path, false);
  if (old && (!sameRecord(old.record, candidate.record) || old.record.index !== candidate.record.index)) {
    throw new Error('Existing merge finalize candidate differs');
  }
  const content = JSON.stringify({ ...candidate.record, phase: candidate.phase });
  if (old) writePrivateFile(path, content);
  else writeNewPrivateFileWithMode(path, content, 0o600);
}

function retireCandidate(candidate: Candidate): void {
  const { record } = candidate;
  const legacy = legacyPath(record.gitDir);
  if (readCandidate(legacy, true)?.record.commit === record.commit) unlinkSync(legacy);
  const path = candidatePath(record);
  if (present(path)) unlinkSync(path);
}

async function runCompletionHook(
  cwd: string, record: FinalizeRecord, lease: MergeLease, env?: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    if (record.automatic) {
      await runHook(cwd, record.automatic === 'inherit' ? process.env : env ?? process.env, 'post-merge', ['0']);
    } else {
      await runHook(cwd, readHookEnv(cwd, env), 'post-commit');
    }
  } catch (error) {
    if (error instanceof GitProcessExitUnconfirmedError) {
      lease.retain();
      throw error;
    }
    log.info('Merge completion hook failed', { cwd, error: error instanceof Error ? error.name : 'unknown' });
  }
}

async function concludePublishedMerge(
  cwd: string, candidate: Candidate, candidates: readonly Candidate[], lease: MergeLease, env?: NodeJS.ProcessEnv,
): Promise<void> {
  const { record } = candidate;
  try {
    const match = matchesPublishedWorktree(cwd, candidate, env);
    if (match === 'changed') throw new Error('the ref, merge metadata, or index differs');
    if (match === 'pending') {
      try {
        runGitText(cwd, ['-c', 'rerere.autoupdate=false', 'rerere'], env);
      } catch (error) {
        log.info('git rerere failed after the merge commit', { cwd, error: error instanceof Error ? error.name : 'unknown' });
      }
      if (record.automatic && candidate.phase === 'attempted') {
        const hooking: Candidate = {
          record: { ...record, index: readIndexPath(cwd, env) }, phase: 'post-merge',
        };
        saveCandidate(hooking);
        if (!isRecordedCommitOnBranch(cwd, record, env) || matchesPublishedWorktree(cwd, hooking, env) !== 'pending') {
          throw new Error('the worktree changed before the completion hook');
        }
        await runCompletionHook(cwd, record, lease, env);
      }
      const quitting: Candidate = {
        record: { ...record, index: readIndexPath(cwd, env) }, phase: 'quitting',
      };
      saveCandidate(quitting);
      if (!isRecordedCommitOnBranch(cwd, record, env) || matchesPublishedWorktree(cwd, candidate, env) !== 'pending') {
        throw new Error('the worktree changed before cleanup');
      }
      runGitText(cwd, ['merge', '--quit'], env);
      if (!isRecordedCommitOnBranch(cwd, record, env) || matchesPublishedWorktree(cwd, quitting, env) !== 'quit') {
        throw new Error('cleanup could not be confirmed');
      }
      if (!record.automatic) {
        saveCandidate({ ...quitting, phase: 'hook' });
        await runCompletionHook(cwd, record, lease, env);
      }
    } else {
      log.info('Recovered merge cleanup with an unknown completion hook outcome', { cwd });
    }
    for (const loser of candidates) {
      if (loser.phase === 'prepared' && loser.record.ref === record.ref
        && loser.record.origHead === record.origHead && loser.record.mergeHead === record.mergeHead
        && loser.record.index === (record.index ?? readIndexPath(cwd, env))) retireCandidate(loser);
    }
    retireCandidate(candidate);
  } catch (error) {
    const detail = error instanceof Error && 'status' in error ? 'a Git check failed' : getErrorMessage(error);
    throw new MergeFinalizeError('committed', `Merge commit ${record.commit} is on ${record.ref}, but cleanup stopped in ${cwd}: ${detail}. Keep the worktree in place.`);
  }
}

type MergeReentry =
  | { readonly kind: 'published'; readonly candidate: Candidate; readonly candidates: readonly Candidate[] }
  | { readonly kind: 'clean' | 'unpublished' };

function inspectMerge(cwd: string, lease: MergeLease, env?: NodeJS.ProcessEnv): MergeReentry {
  try {
    const candidates = readCandidates(assertLease(cwd, lease, env));
    const published = candidates.filter((candidate) => candidate.phase !== 'prepared'
      && isRecordedCommitOnBranch(cwd, candidate.record, env));
    if (published.length > 1 || candidates.some((candidate) => candidate.phase !== 'prepared'
      && !published.includes(candidate))) throw new Error('Merge publication is uncertain');
    const candidate = published[0];
    if (candidate) return { kind: 'published', candidate, candidates };
    if (present(gitPath(cwd, 'MERGE_AUTOSTASH', env))) {
      throw new MergeFinalizeError('preserve', `Merge autostash (MERGE_AUTOSTASH) remains in ${cwd}. Keep the worktree in place.`);
    }
    if (readMergeHead(cwd, env) !== undefined) {
      const { head, origHead } = readMergeState(cwd, env);
      if (head !== origHead || !present(gitPath(cwd, 'MERGE_MSG', env))) {
        throw new Error('Merge start could not be verified');
      }
      return { kind: 'unpublished' };
    }
    if (QUIT_FILES.some((file) => present(gitPath(cwd, file, env)))
      || runGitText(cwd, ['ls-files', '-u'], env) !== '') throw new Error('Incomplete merge metadata');
    return { kind: 'clean' };
  } catch (error) {
    if (error instanceof MergeFinalizeError) throw error;
    throw new MergeFinalizeError('preserve', `Cannot verify merge state in ${cwd}. Keep the worktree in place.`, error);
  }
}

export type MergeReentryResult = 'clean' | 'unpublished' | 'cleaned';

export async function finishPublishedMerge(cwd: string, env?: NodeJS.ProcessEnv, owner?: MergeLease): Promise<MergeReentryResult> {
  const lease = owner ?? acquireMergeLease(cwd, env);
  try {
    const result = inspectMerge(cwd, lease, env);
    if (result.kind !== 'published') return result.kind;
    await concludePublishedMerge(cwd, result.candidate, result.candidates, lease, env);
    return 'cleaned';
  } finally {
    if (!owner) lease.release();
  }
}

/** Deletion and replacement preserve any unfinished merge and any retained evidence. */
export function assertMergeCloneDisposable(
  cwd: string, lease: MergeLease, env?: NodeJS.ProcessEnv, unfinishedMergeHint?: string,
): void {
  const state = inspectMerge(cwd, lease, env);
  if (state.kind !== 'clean'
    || readCandidates(assertLease(cwd, lease, env)).length > 0) {
    const hint = state.kind === 'unpublished' && unfinishedMergeHint ? ` ${unfinishedMergeHint}` : '';
    throw new MergeFinalizeError('preserve', `Merge evidence remains in ${cwd}. Keep the clone in place.${hint}`);
  }
}

export function canAbortStartedMerge(
  cwd: string, start: MergeStart, lease: MergeLease, env?: NodeJS.ProcessEnv,
): boolean {
  try {
    return inspectMerge(cwd, lease, env).kind === 'unpublished'
      && !present(gitPath(cwd, 'MERGE_AUTOSTASH', env))
      && isStartedState(readMergeState(cwd, env), start);
  } catch {
    return false;
  }
}

export async function finalizeCleanMerge(
  cwd: string, options: FinalizeMergeCommitOptions & { readonly automatic: 'inherit' | 'safe'; readonly start: MergeStart },
): Promise<void> {
  const { env, start } = options;
  try {
    if (readMergeHead(cwd, env) === undefined) {
      const { head, ref } = readMergeState(cwd, env);
      if (ref === start.ref && isAncestor(cwd, start.head, head, env) && isAncestor(cwd, start.mergeHead, head, env)) return;
      throw new Error('The current branch does not contain both merge parents');
    }
  } catch (error) {
    throw new MergeFinalizeError('preserve', `Cannot verify the completed merge in ${cwd}. Keep the worktree in place.`, error);
  }
  await finalizeMergeCommit(cwd, options);
}

/**
 * Concludes the in-progress merge with the tree that was checked, on the first parent the merge
 * started from, publishing through a compare-and-swap on the named branch HEAD pointed to. Every product caller
 * concludes on a branch it checked out itself, so a detached HEAD is refused before anything is written.
 * Hooks, message cleanup, signing, rerere, and post-commit follow `git commit --no-edit`. Throws MergeFinalizeError only.
 */
export async function finalizeMergeCommit(cwd: string, options: FinalizeMergeCommitOptions = {}): Promise<void> {
  const lease = options.lease ?? acquireMergeLease(cwd, options.env);
  try {
    await finalizeOwnedMerge(cwd, options, lease);
  } finally {
    if (!options.lease) lease.release();
  }
}

async function finalizeOwnedMerge(cwd: string, options: FinalizeMergeCommitOptions, lease: MergeLease): Promise<void> {
  const { env, start, signal, automatic } = options;
  const commitEnv = automatic === 'inherit' ? process.env : env;
  const preserve = (message: string) => new MergeFinalizeError('preserve', message);
  if (await finishPublishedMerge(cwd, env, lease) === 'cleaned') return;
  let state: MergeState;
  let gitDir: string;
  let hookEnv: NodeJS.ProcessEnv;
  let hasAutostash: boolean;
  try {
    state = readMergeState(cwd, env);
    gitDir = assertLease(cwd, lease, env);
    if (automatic === 'inherit') assertMergeEnvironment(cwd, lease, env ?? process.env);
    hookEnv = automatic
      ? { ...(commitEnv ?? process.env), GIT_EDITOR: ':', GIT_INDEX_FILE: runGitText(cwd, ['rev-parse', '--git-path', 'index'], commitEnv) }
      : readHookEnv(cwd, env);
    hasAutostash = present(gitPath(cwd, 'MERGE_AUTOSTASH', env));
  } catch {
    throw preserve(`Cannot verify merge state in ${cwd}`);
  }
  const { mergeHead, origHead } = state;
  if (state.ref === 'HEAD') {
    throw preserve('Cannot finalize merge commit: HEAD is detached, and a merge is concluded only on a named branch. '
      + 'Nothing was changed; the merge state is left in place. Run `git merge --abort`, check out the branch, '
      + 'and run the operation again.');
  }
  if (mergeHead === undefined) throw preserve('Cannot finalize merge commit: MERGE_HEAD is not present');
  if (origHead === undefined) {
    throw preserve('Cannot finalize merge commit: ORIG_HEAD is not present, so the merge start is unknown. '
      + 'The merge state is left in place.');
  }
  if (hasAutostash) {
    throw preserve('Cannot finalize merge commit: the merge has an autostash (MERGE_AUTOSTASH). '
      + 'Commit or stash the working tree changes, then run `git merge --abort` (which restores the autostash) '
      + 'and merge again. The merge state is left in place.');
  }

  if (state.head !== origHead) {
    throw preserve('Cannot finalize merge commit: the branch moved after the merge started, MERGE_HEAD was '
      + 'integrated by another operation, or the finalize record names another commit. The merge state is left '
      + 'in place; inspect it and run `git merge --quit` or `git merge --abort` yourself.');
  }
  if (start !== undefined && !isStartedState(state, start)) {
    throw preserve('Cannot finalize merge commit: the merge in progress is not the one this operation started. '
      + 'The merge state is left in place.');
  }

  const prePublishFailure = (message: string, cause?: unknown): MergeFinalizeError => {
    if (start === undefined) return new MergeFinalizeError('preserve', message, cause);
    try {
      if (canAbortStartedMerge(cwd, start, lease, env)) return new MergeFinalizeError('abortable', message, cause);
    } catch {
      // Unknown state: keep it.
    }
    return new MergeFinalizeError('preserve', `${message}; the merge state no longer matches the merge this operation started and is left in place`, cause);
  };
  const indexChanged = (when: string) => preserve(`Cannot finalize merge commit: the index changed ${when}, `
    + 'so the checked tree is no longer what would be committed. The merge state and the index are left as they are; '
    + 'review the staged changes and run the operation again.');

  let published: FinalizeRecord;
  let reflogMessage: string;
  let originalIndex: { path: string; contents: Buffer; tree: string } | undefined;
  const originalMetadata = new Map<string, Buffer | undefined>();
  try {
    if (runGitText(cwd, ['ls-files', '-u'], env) !== '') {
      throw prePublishFailure('Cannot finalize merge commit: unmerged files remain');
    }
    const tree = runGitText(cwd, ['write-tree'], env);
    const index = readIndexPath(cwd, env);
    originalIndex = { path: index, contents: readFileSync(index), tree };
    for (const name of ['MERGE_MODE', 'MERGE_MSG', 'MERGE_RR', 'AUTO_MERGE']) {
      const path = gitPath(cwd, name, env);
      originalMetadata.set(path, present(path) ? readFileSync(path) : undefined);
    }
    signal?.throwIfAborted();
    assertMergePreservesBothParents({ cwd, env, firstParent: origHead, secondParent: mergeHead, resultTreeOid: tree });

    if (options.noVerify !== true) {
      await runHook(cwd, hookEnv, automatic ? 'pre-merge-commit' : 'pre-commit', [], signal);
      if (writeTreeOrUndefined(cwd, env) !== tree) throw indexChanged('in the first merge hook');
    }
    const mergeMessagePath = gitPath(cwd, 'MERGE_MSG', env);
    const editMessagePath = automatic ? mergeMessagePath : gitPath(cwd, 'COMMIT_EDITMSG', env);
    const mergeMessage = readFileSync(mergeMessagePath);
    const hookMessage = automatic
      ? (mergeMessage.at(-1) === 10 ? mergeMessage.subarray(0, -1) : mergeMessage)
      : await cleanMessage(cwd, mergeMessage, readCleanupMode(cwd, commitEnv) === 'verbatim' ? 'verbatim' : 'whitespace', commitEnv, signal);
    writeFileSync(editMessagePath, hookMessage);
    if (automatic) originalMetadata.set(mergeMessagePath, hookMessage);
    const hookPath = automatic ? runGitText(cwd, ['rev-parse', '--git-path', 'MERGE_MSG'], commitEnv) : editMessagePath;
    await runHook(cwd, hookEnv, 'prepare-commit-msg', [hookPath, 'merge'], signal);
    if (options.noVerify !== true) await runHook(cwd, hookEnv, 'commit-msg', [hookPath], signal);
    if (writeTreeOrUndefined(cwd, env) !== tree) throw indexChanged('in a commit hook');

    const cleanupMode = readCleanupMode(cwd, commitEnv);
    const message = await cleanMessage(cwd, readFileSync(editMessagePath), cleanupMode, commitEnv, signal);
    if (automatic ? message.length === 0 : isEmptyCommitMessage(message, cleanupMode)) throw prePublishFailure('Cannot finalize merge commit: empty commit message');
    const subject = message.toString('utf8').split('\n', 1)[0] ?? '';
    reflogMessage = automatic ? `merge: ${subject}` : `commit (merge): ${subject}`;
    const { stdout } = await runGitCommandBytes(cwd, [
      'commit-tree', ...(readGpgSign(cwd, commitEnv) ? ['-S'] : []), '-p', origHead, '-p', mergeHead, '-F', '-', tree,
    ], signal, commitEnv, undefined, { input: message, confirmGroupExit: true });
    const commit = stdout.toString('utf8').trim();
    if (!OID.test(commit)) throw new Error('Git did not return a merge commit object ID');
    published = { gitDir, ref: state.ref, mergeHead, origHead, tree, commit, index, automatic };

    const beforeSwap = readMergeState(cwd, env);
    if (beforeSwap.head !== origHead || beforeSwap.mergeHead !== mergeHead || beforeSwap.origHead !== origHead || beforeSwap.ref !== state.ref) {
      throw prePublishFailure('Cannot finalize merge commit: the merge state changed while finalizing');
    }
    if (readIndexPath(cwd, env) !== index || writeTreeOrUndefined(cwd, env) !== tree
      || present(gitPath(cwd, 'MERGE_AUTOSTASH', env))) throw indexChanged('while finalizing');
    signal?.throwIfAborted();
    saveCandidate({ record: published, phase: 'prepared' });
  } catch (error) {
    if (error instanceof GitProcessExitUnconfirmedError) {
      lease.retain();
      throw new MergeFinalizeError('preserve', error.message, error);
    }
    if (originalIndex && !(error instanceof MergeFinalizeError)) {
      try {
        if (readIndexPath(cwd, env) !== originalIndex.path
          || !readFileSync(originalIndex.path).equals(originalIndex.contents)
          || writeTreeOrUndefined(cwd, env) !== originalIndex.tree) throw indexChanged('while finalizing');
      } catch {
        throw new MergeFinalizeError('preserve', indexChanged('while finalizing').message, error);
      }
    }
    if (error instanceof MergeFinalizeError) throw error;
    try {
      for (const [path, contents] of originalMetadata) {
        const unchanged = contents === undefined ? !present(path) : readFileSync(path).equals(contents);
        if (!unchanged) throw new Error('Merge metadata changed');
      }
    } catch {
      throw new MergeFinalizeError('preserve', `Merge metadata changed while finalizing in ${cwd}. Keep the worktree in place.`, error);
    }
    throw prePublishFailure(getErrorMessage(error), error);
  }
  // The CAS names the checked ref itself, so a HEAD switched to another branch after the check above
  // cannot redirect it; updating the branch HEAD points to also writes HEAD's reflog, like `git commit`.
  // Limit: the check above and this update are not atomic, and Git 2.38 has no `symref-verify` (2.46+).
  // On a branch, a HEAD switched inside that window (or the branch then checked out by another worktree) is
  // caught only by concludePublishedMerge, after the commit is published to the checked branch.
  try {
    saveCandidate({ record: published, phase: 'attempted' });
  } catch {
    throw preserve(`Cannot record the merge publication attempt in ${cwd}`);
  }
  try {
    await runGitCommandBytes(cwd, ['update-ref', '-m', reflogMessage, state.ref, published.commit, origHead],
      undefined, commitEnv, undefined, { confirmGroupExit: true });
  } catch (error) {
    // A failed response can follow a successful ref update.
    if (error instanceof GitProcessExitUnconfirmedError) {
      lease.retain();
      const outcome = inspectMerge(cwd, lease, env);
      throw new MergeFinalizeError(outcome.kind === 'published' ? 'committed' : 'preserve', error.message, error);
    }
  }
  if (await finishPublishedMerge(cwd, env, lease) === 'cleaned') return;
  throw preserve(`Cannot verify the merge publication outcome in ${cwd}`);
}
