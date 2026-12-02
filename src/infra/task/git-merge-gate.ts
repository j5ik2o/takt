import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';

const log = createLogger('git-merge-gate');

export type GitMergeFastForwardMode = 'ff' | 'no-ff' | 'ff-only';

export type GitMergeArgsSpec =
  | {
      readonly kind: 'merge';
      readonly ffMode: GitMergeFastForwardMode;
      readonly ref: string;
      readonly noEdit?: boolean;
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
  /** Set only when this call started the merge; without it a failure is never reported as abortable. */
  readonly start?: MergeStart;
}

/**
 * - `abortable`: nothing was published and the merge state is still the one `start` describes.
 * - `preserve`: nothing was published; the merge state must be left for the user (unknown origin,
 *   moved branch, hook-changed index, autostash, missing ORIG_HEAD).
 * - `committed`: the merge commit is on the branch but cleanup (`merge --quit`) is unfinished.
 *   Never abort, never report as a conflict, never push; calling finalize again only cleans up, except when the
 *   worktree no longer matched the published merge: then everything was left in place and a re-run does not clean up.
 */
export type MergeFinalizeFailureKind = 'abortable' | 'preserve' | 'committed';

export class MergeFinalizeError extends Error {
  constructor(readonly kind: MergeFinalizeFailureKind, message: string) {
    super(message);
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
    return runGitText(cwd, ['merge-base', firstParentOid, secondParentOid], env);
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
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return new Set(output.split('\0').filter(Boolean));
}

function isSinglePathMutualConflict(
  cwd: string,
  discardedParentOid: string,
  keptParentOid: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  const mergeBase = resolveMergeBase(cwd, discardedParentOid, keptParentOid, env);
  if (mergeBase === undefined || mergeBase === '') return false;
  const discardedChanged = changedPathsBetween(cwd, mergeBase, discardedParentOid, env);
  if (discardedChanged.size > 1) return false;
  const keptChanged = changedPathsBetween(cwd, mergeBase, keptParentOid, env);
  for (const path of discardedChanged) {
    if (!keptChanged.has(path)) return false;
  }
  return true;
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
    if (isSinglePathMutualConflict(cwd, secondParentOid, firstParentOid, env)) {
      return undefined;
    }
    return {
      collapsedTo: 'first_parent',
      resultTreeOid,
      firstParentTreeOid,
      secondParentTreeOid,
    };
  }
  if (resultTreeOid === secondParentTreeOid) {
    if (isSinglePathMutualConflict(cwd, firstParentOid, secondParentOid, env)) {
      return undefined;
    }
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
    mergeHead: tryRevParse(cwd, 'MERGE_HEAD', env),
    origHead: tryRevParse(cwd, 'ORIG_HEAD', env),
  };
}

function isStartedState(state: MergeState, start: MergeStart): boolean {
  return state.mergeHead === start.mergeHead && state.origHead === start.head
    && state.head === start.head && state.ref === start.ref;
}

/**
 * Binds one finalize attempt to its worktree (W = absolute git dir), target ref (R), merge (M),
 * first parent (P = ORIG_HEAD), checked tree (T), and the commit it built (C). Written after
 * commit-tree and before the CAS; only a record whose C is on the branch lets a re-run skip to cleanup.
 */
interface FinalizeRecord {
  readonly gitDir: string;
  readonly ref: string;
  readonly mergeHead: string;
  readonly origHead: string;
  readonly tree: string;
  readonly commit: string;
}

const RECORD_FIELDS = ['gitDir', 'ref', 'mergeHead', 'origHead', 'tree', 'commit'] as const;

function readRecord(path: string): FinalizeRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const fields = parsed as Record<string, unknown>;
  if (!RECORD_FIELDS.every((field) => typeof fields[field] === 'string')) return undefined;
  return parsed as FinalizeRecord;
}

function writeRecord(path: string, record: FinalizeRecord): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record)}\n`);
  renameSync(temporary, path);
}

function removeOwnRecord(path: string, commit: string): void {
  try {
    if (readRecord(path)?.commit === commit) unlinkSync(path);
  } catch (error) {
    log.info('Could not remove merge finalize record; it is ignored once the merge is concluded', {
      path, error: getErrorMessage(error),
    });
  }
}

function commitExists(cwd: string, oid: string, env?: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${oid}^{commit}`], { cwd, env, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function writeTreeOrUndefined(cwd: string, env?: NodeJS.ProcessEnv): string | undefined {
  if (runGitText(cwd, ['ls-files', '-u'], env) !== '') return undefined;
  return runGitText(cwd, ['write-tree'], env);
}

/** Rule 2: this worktree's record names a commit built for the current merge, and it is on the branch. */
function isRecordedCommitOnBranch(
  cwd: string,
  record: FinalizeRecord,
  gitDir: string,
  state: MergeState,
  env?: NodeJS.ProcessEnv,
): boolean {
  if (record.gitDir !== gitDir || record.ref !== state.ref) return false;
  if (record.mergeHead !== state.mergeHead || record.origHead !== state.origHead) return false;
  if (!commitExists(cwd, record.commit, env)) return false;
  const parents = runGitText(cwd, ['rev-parse', `${record.commit}^@`], env).split('\n');
  if (parents.length !== 2 || parents[0] !== record.origHead || parents[1] !== record.mergeHead) return false;
  if (runGitText(cwd, ['rev-parse', `${record.commit}^{tree}`], env) !== record.tree) return false;
  if (!isAncestor(cwd, record.commit, state.head, env)) return false;
  return writeTreeOrUndefined(cwd, env) === record.tree;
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
function cleanMessage(cwd: string, message: Buffer, mode: CommitCleanupMode, env?: NodeJS.ProcessEnv): Buffer {
  if (mode === 'verbatim') return message;
  const args = mode === 'strip' ? ['stripspace', '--strip-comments'] : ['stripspace'];
  return execFileSync('git', args, { cwd, env, input: message, stdio: 'pipe' });
}

function readGpgSign(cwd: string, env?: NodeJS.ProcessEnv): boolean {
  try {
    return runGitText(cwd, ['config', '--type=bool', '--get', 'commit.gpgSign'], env) === 'true';
  } catch (error) {
    if (isExitStatusOne(error)) return false;
    throw error;
  }
}

function runHook(cwd: string, env: NodeJS.ProcessEnv, name: string, args: readonly string[] = []): void {
  execFileSync('git', ['hook', 'run', '--ignore-missing', name, ...(args.length > 0 ? ['--', ...args] : [])], {
    cwd, env, stdio: 'pipe',
  });
}

function isSameRecord(a: FinalizeRecord | undefined, b: FinalizeRecord): boolean {
  return a !== undefined && RECORD_FIELDS.every((field) => a[field] === b[field]);
}

/**
 * After the CAS: re-check that the worktree is still this attempt's (record, ref, parents, MERGE_HEAD,
 * index tree), then rerere, `merge --quit` (which drops MERGE_RR), the record, and post-commit.
 * On a mismatch nothing shared is touched: rerere, MERGE_HEAD, the index, and the record stay.
 */
function concludePublishedMerge(
  cwd: string,
  hookEnv: NodeJS.ProcessEnv,
  recordPath: string,
  record: FinalizeRecord,
  env?: NodeJS.ProcessEnv,
): void {
  const { commit, mergeHead } = record;
  let matches: boolean;
  try {
    matches = isSameRecord(readRecord(recordPath), record)
      && isRecordedCommitOnBranch(
        cwd, record, runGitText(cwd, ['rev-parse', '--absolute-git-dir'], env), readMergeState(cwd, env), env,
      );
  } catch {
    matches = false;
  }
  if (!matches) {
    throw new MergeFinalizeError('committed',
      `Merge commit ${commit} was published to ${record.ref}, but the worktree no longer matches that merge `
      + '(the checked-out ref, ORIG_HEAD, MERGE_HEAD, the index, or the finalize record changed). '
      + 'The merge state, the index, and the record are left in place; inspect them yourself. Do not run `git merge --abort`.');
  }
  const committed = (reason: string) => new MergeFinalizeError('committed',
    `Merge commit ${commit} is on the branch but the merge state was not cleaned up (${reason}). `
    + 'Run the same operation again to finish cleanup, or run `git merge --quit`. Do not run `git merge --abort`.');
  try {
    runGitText(cwd, ['rerere'], env);
  } catch (error) {
    log.info('git rerere failed after the merge commit; continuing', { cwd, error: getErrorMessage(error) });
  }
  try {
    if (tryRevParse(cwd, 'MERGE_HEAD', env) !== mergeHead) throw committed('MERGE_HEAD changed after the commit');
    execFileSync('git', ['merge', '--quit'], { cwd, env, stdio: 'pipe' });
  } catch (error) {
    if (error instanceof MergeFinalizeError) throw error;
    throw committed(getErrorMessage(error));
  }
  removeOwnRecord(recordPath, commit);
  try {
    runHook(cwd, hookEnv, 'post-commit');
  } catch (error) {
    log.info('post-commit hook failed; ignored like git commit', { cwd, error: getErrorMessage(error) });
  }
}

interface FinalizeContext {
  readonly state: MergeState;
  readonly gitDir: string;
  readonly recordPath: string;
  readonly hookEnv: NodeJS.ProcessEnv;
  readonly hasAutostash: boolean;
}

function readFinalizeContext(cwd: string, env?: NodeJS.ProcessEnv): FinalizeContext {
  return {
    state: readMergeState(cwd, env),
    gitDir: runGitText(cwd, ['rev-parse', '--absolute-git-dir'], env),
    recordPath: gitPath(cwd, 'takt-merge-finalize', env),
    hookEnv: {
      ...(env ?? process.env),
      GIT_EDITOR: ':',
      GIT_INDEX_FILE: (env ?? process.env).GIT_INDEX_FILE ?? gitPath(cwd, 'index', env),
    },
    hasAutostash: existsSync(gitPath(cwd, 'MERGE_AUTOSTASH', env)),
  };
}

/**
 * Cleanup-only entry for callers that would otherwise start a new merge or abort: when this worktree's
 * record shows the in-progress merge was already published (rule 2), finish its cleanup and return true.
 * Returns false and touches nothing in every other case. Throws MergeFinalizeError('committed') when
 * the cleanup itself fails.
 */
export function finishPublishedMerge(cwd: string, env?: NodeJS.ProcessEnv): boolean {
  let context: FinalizeContext;
  let record: FinalizeRecord | undefined;
  try {
    context = readFinalizeContext(cwd, env);
    if (context.state.ref === 'HEAD' || context.state.mergeHead === undefined || context.hasAutostash) return false;
    record = readRecord(context.recordPath);
    if (record === undefined || !isRecordedCommitOnBranch(cwd, record, context.gitDir, context.state, env)) return false;
  } catch {
    return false;
  }
  concludePublishedMerge(cwd, context.hookEnv, context.recordPath, record, env);
  return true;
}

/**
 * Concludes the in-progress merge with the tree that was checked, on the first parent the merge
 * started from, publishing through a compare-and-swap on the named branch HEAD pointed to. Every product caller
 * concludes on a branch it checked out itself, so a detached HEAD is refused before anything is written.
 * Hooks, message cleanup, signing, rerere, and post-commit follow `git commit --no-edit`. Throws MergeFinalizeError only.
 */
export function finalizeMergeCommit(cwd: string, options: FinalizeMergeCommitOptions = {}): void {
  const { env, start } = options;
  const preserve = (message: string) => new MergeFinalizeError('preserve', message);
  let context: FinalizeContext;
  try {
    context = readFinalizeContext(cwd, env);
  } catch (error) {
    throw preserve(`Cannot finalize merge commit: ${getErrorMessage(error)}`);
  }
  const { state, gitDir, recordPath, hookEnv } = context;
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
  if (context.hasAutostash) {
    throw preserve('Cannot finalize merge commit: the merge has an autostash (MERGE_AUTOSTASH). '
      + 'Commit or stash the working tree changes, then run `git merge --abort` (which restores the autostash) '
      + 'and merge again. The merge state is left in place.');
  }

  const record = readRecord(recordPath);
  let alreadyPublished: boolean;
  try {
    alreadyPublished = record !== undefined && isRecordedCommitOnBranch(cwd, record, gitDir, state, env);
  } catch (error) {
    throw preserve(`Cannot finalize merge commit: ${getErrorMessage(error)}`);
  }
  if (alreadyPublished && record !== undefined) {
    concludePublishedMerge(cwd, hookEnv, recordPath, record, env);
    return;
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

  const prePublishFailure = (message: string): MergeFinalizeError => {
    if (start === undefined) return preserve(message);
    try {
      if (isStartedState(readMergeState(cwd, env), start)) return new MergeFinalizeError('abortable', message);
    } catch {
      // Unknown state: keep it.
    }
    return preserve(`${message}; the merge state no longer matches the merge this operation started and is left in place`);
  };
  const indexChanged = (when: string) => preserve(`Cannot finalize merge commit: the index changed ${when}, `
    + 'so the checked tree is no longer what would be committed. The merge state and the index are left as they are; '
    + 'review the staged changes and run the operation again.');

  let published: FinalizeRecord;
  let reflogMessage: string;
  try {
    if (runGitText(cwd, ['ls-files', '-u'], env) !== '') {
      throw prePublishFailure('Cannot finalize merge commit: unmerged files remain');
    }
    const tree = runGitText(cwd, ['write-tree'], env);
    assertMergePreservesBothParents({ cwd, env, firstParent: origHead, secondParent: mergeHead, resultTreeOid: tree });

    if (options.noVerify !== true) {
      runHook(cwd, hookEnv, 'pre-commit');
      if (writeTreeOrUndefined(cwd, env) !== tree) throw indexChanged('in the pre-commit hook');
    }
    const editMessagePath = gitPath(cwd, 'COMMIT_EDITMSG', env);
    writeFileSync(editMessagePath, readFileSync(gitPath(cwd, 'MERGE_MSG', env)));
    runHook(cwd, hookEnv, 'prepare-commit-msg', [editMessagePath, 'merge']);
    if (options.noVerify !== true) runHook(cwd, hookEnv, 'commit-msg', [editMessagePath]);
    if (writeTreeOrUndefined(cwd, env) !== tree) throw indexChanged('in a commit hook');

    const message = cleanMessage(cwd, readFileSync(editMessagePath), readCleanupMode(cwd, env), env);
    if (message.toString('latin1').trim() === '') throw prePublishFailure('Cannot finalize merge commit: empty commit message');
    reflogMessage = `commit (merge): ${message.toString('utf8').split('\n', 1)[0] ?? ''}`;
    const commit = execFileSync('git', [
      'commit-tree', ...(readGpgSign(cwd, env) ? ['-S'] : []), '-p', origHead, '-p', mergeHead, '-F', '-', tree,
    ], { cwd, env, input: message, encoding: 'utf8', stdio: 'pipe' }).trim();
    published = { gitDir, ref: state.ref, mergeHead, origHead, tree, commit };
    writeRecord(recordPath, published);

    const beforeSwap = readMergeState(cwd, env);
    if (beforeSwap.mergeHead !== mergeHead || beforeSwap.origHead !== origHead || beforeSwap.ref !== state.ref) {
      throw prePublishFailure('Cannot finalize merge commit: the merge state changed while finalizing');
    }
    if (writeTreeOrUndefined(cwd, env) !== tree) throw indexChanged('while finalizing');
  } catch (error) {
    if (error instanceof MergeFinalizeError) throw error;
    throw prePublishFailure(getErrorMessage(error));
  }
  // The CAS names the checked ref itself, so a HEAD switched to another branch after the check above
  // cannot redirect it; updating the branch HEAD points to also writes HEAD's reflog, like `git commit`.
  // Limit: the check above and this update are not atomic, and Git 2.38 has no `symref-verify` (2.46+).
  // On a branch, a HEAD switched inside that window (or the branch then checked out by another worktree) is
  // caught only by concludePublishedMerge, after the commit is published to the checked branch.
  try {
    execFileSync('git', ['update-ref', '-m', reflogMessage, state.ref, published.commit, origHead], {
      cwd, env, stdio: 'pipe',
    });
  } catch (error) {
    throw prePublishFailure(`Cannot finalize merge commit: ${state.ref} moved before the merge commit was published `
      + `(${getErrorMessage(error)})`);
  }
  concludePublishedMerge(cwd, hookEnv, recordPath, published, env);
}
