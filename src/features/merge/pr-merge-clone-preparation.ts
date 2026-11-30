import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cloneAndIsolateAbortable, runGitCommandAbortable } from '../../infra/task/clone-exec.js';
import { buildSafeGitEnvironment } from '../../infra/task/git-environment.js';
import { createPrCloneGitOperations } from '../../infra/workflow/system/pr-clone-git.js';
import { toLocalBranchRef } from '../../shared/utils/gitBranchValidation.js';
import { saveCloneMeta } from '../../infra/task/clone-meta.js';
import {
  evidenceArguments, swapUnpreparedPrMergeClone,
  type CloneSwapEvidence, type PrCloneGit,
} from './pr-merge-clone-swap.js';

export interface CloneSwapPreparationInput {
  readonly projectCwd: string;
  readonly cwd: string;
  readonly taskName: string;
  readonly prNumber: number;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha: string;
  readonly headRepositoryUrl: string;
  readonly headRepositoryPushUrls: string[];
  readonly baseRepositoryUrl: string;
  readonly baseDiffRef: string;
  readonly abortSignal?: AbortSignal;
  readonly allowGitHooks: boolean;
  readonly recordPrepared: () => void;
}

export type CloneSwapPreparationOutcome =
  | { readonly outcome: 'replaced'; readonly git: PrCloneGit; readonly evidence: CloneSwapEvidence }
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
  const git = buildCloneSwapGit(input.projectCwd, input.abortSignal, input.allowGitHooks);
  const gitDirectory = join(input.cwd, '.git');
  if (!existsSync(gitDirectory)) {
    if (readdirSync(input.cwd).length > 0) {
      throw new Error('Incomplete PR merge clone contains files outside Git');
    }
    return;
  }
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
  if (cloneHead !== projectHead && cloneHead !== input.headSha) {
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
 */
export async function preparePrMergeCloneReplacement(
  input: CloneSwapPreparationInput,
): Promise<CloneSwapPreparationOutcome> {
  await assertCloneSwapEligible(input);
  const git = buildCloneSwapGit(input.projectCwd, input.abortSignal, input.allowGitHooks);
  const result = await swapUnpreparedPrMergeClone({
    projectDir: input.projectCwd, cwd: input.cwd, taskName: input.taskName, prNumber: input.prNumber,
    headBranch: input.headBranch, headSha: input.headSha,
    headRepositoryUrl: input.headRepositoryUrl, headRepositoryPushUrls: input.headRepositoryPushUrls,
    baseRepositoryUrl: input.baseRepositoryUrl, abortSignal: input.abortSignal,
    finalizeCandidate: () => saveCloneMeta(input.projectCwd, input.headBranch, input.cwd),
  }, {
    // The executing task holds the clone gate for the whole preparation, so this only re-reads
    // state; an unfinished journal is reported before any change is attempted.
    async gated() {},
    async recordPrepared() { input.recordPrepared(); },
    evidence: (directory, checkedOutBranch) => readEvidence(git, directory, checkedOutBranch, input.headSha),
    async prepareCandidate(candidatePath) {
      await cloneAndIsolateAbortable(input.projectCwd, candidatePath, undefined, input.abortSignal);
      await prepareCloneSwapCandidate(git, candidatePath, input);
    },
  });
  if (result.outcome === 'held') return result;
  return { outcome: 'replaced', git: result.git, evidence: result.evidence };
}
