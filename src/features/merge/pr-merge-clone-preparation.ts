import { existsSync, lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { cloneAndIsolateAbortable, runGitCommandAbortable } from '../../infra/task/clone-exec.js';
import { buildSafeGitEnvironment } from '../../infra/task/git-environment.js';
import { createPrCloneGitOperations } from '../../infra/workflow/system/pr-clone-git.js';
import { toLocalBranchRef } from '../../shared/utils/gitBranchValidation.js';
import { acquireMergeLease, assertMergeCloneDisposable, type MergeLease } from '../../infra/task/git-merge-gate.js';
import { getErrorMessage } from '../../shared/utils/index.js';
import { lstatOrUndefined } from '../../shared/utils/private-path-identity.js';
import { saveCloneMeta } from '../../infra/task/clone-meta.js';
import { acquireCloneGateForPath, type CloneGateLease } from './clone-swap-gate.js';
import {
  evidenceArguments, findOpenJournal, swapUnpreparedPrMergeClone, unfinishedSwapReport,
  type CloneSwapEvidence,
} from './pr-merge-clone-swap.js';

export interface CloneSwapPreparationInput {
  readonly projectCwd: string;
  readonly cwd: string;
  readonly taskName: string;
  readonly prNumber: number;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha: string;
  /** #294: the initial PR head SHA saved when the task was created, still valid for clean re-preparation. */
  readonly initialHeadSha?: string;
  readonly headRepositoryUrl: string;
  readonly headRepositoryPushUrls: string[];
  readonly baseRepositoryUrl: string;
  readonly baseDiffRef: string;
  readonly abortSignal?: AbortSignal;
  readonly allowGitHooks: boolean;
  /**
   * The clone gate of the caller when the executing task already holds it. Every call that passes
   * the lease re-enters the same gate; a call without it takes the gate around this preparation.
   */
  readonly gateLease?: CloneGateLease;
  /** The running execution this preparation belongs to. */
  readonly recordExecutionId?: string;
  /** #294: the operation ID this task was created with; only it may stand in for "no swap yet". */
  readonly freshOperationId?: string;
  /** #294: sync the task store file and its parent after the prepared write; absent means no sync. */
  readonly syncPreparedRecord?: () => void;
  /** The saved prepared record of this task, read under the gate before any write. */
  readonly readPreparedRecord?: () => { readonly prepared: boolean | undefined; readonly operationId: string | undefined };
  /**
   * Persist `merge_clone_prepared` and the swap operation ID in one store update under the gate,
   * and return the value read back. Without it a swap cannot prove `prepared` and stops.
   */
  readonly recordPreparedForOperation?: (
    operationId: string,
  ) => { readonly prepared: boolean; readonly operationId: string | undefined };
  /** #294: only a saved, unprepared re-execution may replace its clone; a new task never does. */
  readonly allowReplacement?: boolean;
}

export type CloneSwapPreparationOutcome =
  | { readonly outcome: 'replaced'; readonly evidence: CloneSwapEvidence }
  | { readonly outcome: 'held'; readonly reason: string }
  | { readonly outcome: 'unfinished'; readonly report: string };

type Git = (directory: string, args: string[]) => Promise<string>;

export function buildCloneSwapGit(
  projectCwd: string, signal: AbortSignal | undefined, allowGitHooks: boolean,
): Git {
  return async (directory, args) => {
    const env = await buildSafeGitEnvironment(directory === '' ? projectCwd : directory,
      { allowGitHooks, allowGitFilters: false });
    return (await runGitCommandAbortable(directory === '' ? projectCwd : directory, args, signal, env)).stdout;
  };
}

/**
 * #294: the branch a clone has checked out, asked of Git in that clone (`symbolic-ref --short
 * HEAD`). A detached HEAD has no branch; `undefined` leaves every ref in the comparison.
 */
async function readCheckedOutBranch(git: Git, directory: string): Promise<string | undefined> {
  try {
    const branch = (await git(directory, ['symbolic-ref', '--short', 'HEAD'])).trim();
    return branch === '' ? undefined : branch;
  } catch {
    return undefined;
  }
}

async function readEvidence(git: Git, directory: string, headBranch: string, prHead: string): Promise<CloneSwapEvidence> {
  return {
    head: (await git(directory, ['rev-parse', 'HEAD'])).trim(),
    refs: await git(directory, evidenceArguments()),
    worktree: [
      await git(directory, ['status', '--porcelain=v1', '--untracked-files=all']),
      await git(directory, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']),
    ].join('\u0000'),
    prHead,
  };
}

/**
 * The checks that already kept an unfinished clone: unreadable Git data, an unfinished merge and
 * worktree changes stop before the swap starts.
 */
export async function assertCloneSwapEligible(input: CloneSwapPreparationInput): Promise<void> {
  // The swap starts only from a saved non-prepared clone; the caller checks the saved record and
  // the clone's journal under the gate before this function reads any Git data.
  const git = buildCloneSwapGit(input.projectCwd, input.abortSignal, input.allowGitHooks);
  const gitDirectory = join(input.cwd, '.git');
  if (!existsSync(gitDirectory)) return;
  if (!lstatSync(gitDirectory).isDirectory()) {
    throw new Error('Incomplete PR merge clone has an invalid Git directory');
  }
  const mergeHeadPath = resolve(input.cwd, (await git(input.cwd, ['rev-parse', '--git-path', 'MERGE_HEAD'])).trim());
  const status = await git(input.cwd, ['status', '--porcelain=v1', '--untracked-files=all']);
  const ignored = await git(input.cwd, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);
  if (status !== '' || ignored !== '' || existsSync(mergeHeadPath)) {
    throw new Error('Incomplete PR merge clone has local changes or an unfinished merge');
  }
  const cloneHead = (await git(input.cwd, ['rev-parse', 'HEAD'])).trim();
  const projectHead = (await git(input.projectCwd, ['rev-parse', 'HEAD'])).trim();
  if (cloneHead !== projectHead && cloneHead !== input.headSha
    && (input.initialHeadSha === undefined || cloneHead !== input.initialHeadSha)) {
    throw new Error('Incomplete PR merge clone has local commits');
  }
}

/** The same preparation the old clone received, applied to the candidate before it is compared. */
export async function prepareCloneSwapCandidate(
  git: Git, candidatePath: string,
  options: {
    readonly headBranch: string; readonly baseBranch: string; readonly baseDiffRef: string;
    readonly headRepositoryUrl: string; readonly headRepositoryPushUrls: readonly string[];
    readonly baseRepositoryUrl: string; readonly allowGitHooks: boolean; readonly abortSignal?: AbortSignal;
  },
): Promise<void> {
  const cloneGit = await createPrCloneGitOperations({
    cwd: candidatePath,
    headRepositoryUrl: options.headRepositoryUrl, headRepositoryPushUrls: options.headRepositoryPushUrls,
    baseRepositoryUrl: options.baseRepositoryUrl, allowGitHooks: options.allowGitHooks,
    allowGitFilters: false, abortSignal: options.abortSignal,
  });
  await git(candidatePath, ['remote', 'add', 'origin', cloneGit.headRepositoryUrl]);
  for (const url of cloneGit.headRepositoryPushUrls) {
    await git(candidatePath, ['remote', 'set-url', '--add', '--push', 'origin', url]);
  }
  await cloneGit.operations.fetch('origin', toLocalBranchRef(options.headBranch));
  await git(candidatePath, ['checkout', '-B', options.headBranch, 'FETCH_HEAD']);
  await git(candidatePath, ['remote', 'add', 'base', cloneGit.baseRepositoryUrl]);
  await cloneGit.operations.fetch('base',
    `${toLocalBranchRef(options.baseBranch)}:${options.baseDiffRef}`);
}

/**
 * Prepare the replacement of an unfinished PR merge clone through a verified sibling candidate.
 * The caller keeps the PR head check downstream; this function reports how preparation continues.
 * A resumed operation and the search for swap evidence run before any prepared/cwd decision, and
 * the prepared record is written with the operation ID under the clone gate.
 */
export async function preparePrMergeCloneReplacement(
  input: CloneSwapPreparationInput,
): Promise<CloneSwapPreparationOutcome> {
  if (input.allowReplacement !== true) {
    // The task was created prepared, so this entry keeps its existing clone check and never moves it.
    await assertCloneSwapEligible(input);
    return { outcome: 'held', reason: 'This PR merge task does not go through the clone replacement path' };
  }
  const gate = await acquireCloneGateForPath(input.projectCwd, input.cwd,
    input.gateLease === undefined ? {} : { lease: input.gateLease });
  if (gate.outcome !== 'acquired') {
    return { outcome: 'held', reason: `PR merge clone gate is unavailable: ${gate.reason}` };
  }
  try {
    return await prepareReplacementUnderGate(input, gate.lease);
  } finally {
    await gate.release();
  }
}

async function prepareReplacementUnderGate(
  input: CloneSwapPreparationInput,
  lease: CloneGateLease,
): Promise<CloneSwapPreparationOutcome> {
  // A previous attempt may have stopped after it moved the clone aside: its journal is read and
  // reported before the prepared flag or the cwd decides anything.
  const inFlight = findOpenJournal(input.projectCwd, dirname(input.cwd), input.cwd);
  if (inFlight.outcome === 'unfinished') {
    return { outcome: 'unfinished', report: unfinishedSwapReport(inFlight.operation, inFlight.stage) };
  }
  if (inFlight.outcome === 'unknown') {
    return { outcome: 'held', reason: inFlight.reason };
  }
  let mergeLease: MergeLease | undefined;
  try {
    if (lstatOrUndefined(join(input.cwd, '.git')) !== undefined) {
      const env = await buildSafeGitEnvironment(input.cwd, { allowGitHooks: false, allowGitFilters: false });
      mergeLease = acquireMergeLease(input.cwd, env);
      assertMergeCloneDisposable(input.cwd, mergeLease, env);
    }
  } catch (error) {
    mergeLease?.release();
    return { outcome: 'held', reason: `Preserving PR merge clone in ${input.cwd}: ${getErrorMessage(error)}` };
  }
  try {
    await assertCloneSwapEligible(input);
    return await replaceEligibleClone(input, lease);
  } finally {
    mergeLease?.release();
  }
}

async function replaceEligibleClone(
  input: CloneSwapPreparationInput, lease: CloneGateLease,
): Promise<CloneSwapPreparationOutcome> {
  const git = buildCloneSwapGit(input.projectCwd, input.abortSignal, input.allowGitHooks);
  const result = await swapUnpreparedPrMergeClone({
    projectDir: input.projectCwd, cwd: input.cwd, taskName: input.taskName, prNumber: input.prNumber,
    headBranch: input.headBranch, headSha: input.headSha,
    headRepositoryUrl: input.headRepositoryUrl, headRepositoryPushUrls: input.headRepositoryPushUrls,
    baseRepositoryUrl: input.baseRepositoryUrl, abortSignal: input.abortSignal,
    finalizeCandidate: () => saveCloneMeta(input.projectCwd, input.headBranch, input.cwd),
    ...(input.freshOperationId === undefined ? {} : { freshOperationId: input.freshOperationId }),
    preparedRecord: {
      ...(input.recordExecutionId === undefined ? {} : { expectedExecutionId: input.recordExecutionId }),
      read: () => input.readPreparedRecord?.() ?? { prepared: false, operationId: undefined },
      write: (operationId: string) => {
        if (input.recordPreparedForOperation === undefined) {
          throw new Error('The caller cannot record a clone swap operation for this task');
        }
        return input.recordPreparedForOperation(operationId);
      },
    },
  }, {
    // The gate is held for the whole preparation; the swap re-enters it with the same lease.
    async gated() {
      const verified = await acquireCloneGateForPath(input.projectCwd, input.cwd, { lease });
      if (verified.outcome !== 'acquired') {
        throw new Error(`PR merge clone gate is unavailable: ${verified.reason}`);
      }
    },
    async recordPrepared(operationId) {
      if (input.recordPreparedForOperation === undefined) {
        throw new Error('The caller cannot record a clone swap operation for this task');
      }
      input.recordPreparedForOperation(operationId);
    },
    ...(input.syncPreparedRecord === undefined ? {} : { syncPreparedRecord: input.syncPreparedRecord }),
    // #294: the checked-out branch and the evidence come from the same Git environment and
    // directory; a detached HEAD reports no branch, which excludes nothing.
    checkedOutBranch: (directory) => readCheckedOutBranch(git, directory),
    evidence: (directory, checkedOutBranch) => readEvidence(git, directory, checkedOutBranch, input.headSha),
    async prepareCandidate(candidatePath) {
      await cloneAndIsolateAbortable(input.projectCwd, candidatePath, undefined, input.abortSignal);
      await prepareCloneSwapCandidate(git, candidatePath, input);
      input.abortSignal?.throwIfAborted();
    },
  });
  return result.outcome === 'held' ? { outcome: 'held', reason: result.reason }
    : { outcome: 'replaced', evidence: result.evidence };
}
