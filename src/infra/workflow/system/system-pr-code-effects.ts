import { execFileSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { SystemStepServicesOptions } from '../../../core/workflow/system/system-step-services.js';
import { stageAndCommit } from '../../task/git.js';
import { buildSafeGitEnvironment } from '../../task/git-environment.js';
import { suppressMergeDrivers } from '../../task/git-merge-environment.js';
import {
  acquireMergeLease,
  assertMergeCloneDisposable,
  assertMergeEnvironment,
  buildGitMergeArgs,
  canAbortStartedMerge,
  captureMergeStart,
  finalizeCleanMerge,
  finalizeMergeCommit,
  finishPublishedMerge,
  MergeFinalizeError,
  type MergeStart,
  type MergeLease,
  mayAbortAfterFinalizeFailure,
} from '../../task/git-merge-gate.js';
import { toLocalBranchRef, toPullRequestBaseRef } from '../../../shared/utils/gitBranchValidation.js';
import { runSyncConflictResolver } from '../../service/runSyncConflictResolver.js';
import { captureSyncConflictFiles } from '../../service/syncConflictFiles.js';
import { getCommandErrorDetail } from './system-git-context.js';
import { runGitCommandAbortable } from '../../task/clone-exec.js';

function requirePrClone(options: SystemStepServicesOptions, pr: number) {
  const context = options.prExecutionContext;
  if (!context || context.prNumber !== pr || options.cwd === options.projectCwd) {
    throw new Error('A matching isolated PR execution context is required');
  }
  return context;
}

function assertPrCloneBranch(options: SystemStepServicesOptions, headBranch: string, env?: NodeJS.ProcessEnv): void {
  const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
    cwd: options.cwd, encoding: 'utf8', stdio: 'pipe', env,
  }).trim();
  if (branch !== headBranch) throw new Error('PR clone is on a different head branch');
}

function hasMergeHead(git: (args: string[]) => string): boolean {
  try {
    git(['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
    return true;
  } catch (error) {
    if (error instanceof Error && 'status' in error && error.status === 1) return false;
    throw error;
  }
}

function sanitizePushDestination(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username !== '' || parsed.password !== '') {
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    }
    return url;
  } catch {
    return url;
  }
}

export async function commitAndPushEffect(
  options: SystemStepServicesOptions,
  payload: { pr: number },
): Promise<Record<string, unknown>> {
  // #292 per-action outcomes (design "作用結果と試行枠"): the local commit and each push destination is reported
  // separately. A destination whose push was attempted but whose result is unknown stops the later destinations;
  // the ones after it stay `notSent`, so a caller can record the delivered prefix and never resend it.
  const commitOutcome: { status: 'pending' | 'delivered' | 'unknown' } = { status: 'pending' };
  const pushOutcomes: Array<{ destination: string; status: 'notSent' | 'delivered' | 'unknown' }> = [];
  let lease: MergeLease | undefined;
  try {
    const context = requirePrClone(options, payload.pr);
    assertPrCloneBranch(options, context.headBranch);
    const environment = await buildSafeGitEnvironment(options.cwd, options);
    lease = acquireMergeLease(options.cwd, environment);
    assertMergeEnvironment(options.cwd, lease, environment);
    assertMergeCloneDisposable(options.cwd, lease, environment,
      'Use the conflict resolution step (resolve_conflicts_with_ai) to conclude the merge.');
    await stageAndCommit(options.cwd, 'fix: apply TAKT PR review changes', options);
    commitOutcome.status = 'delivered';
    options.abortSignal?.throwIfAborted();
    const refspec = `HEAD:${toLocalBranchRef(context.headBranch)}`;
    if (options.prGitOperations) {
      pushOutcomes.push({ destination: 'pr-git-operations', status: 'unknown' });
      await options.prGitOperations.push(refspec);
      pushOutcomes[0]!.status = 'delivered';
    } else {
      const urls = context.headRepositoryPushUrls;
      if (urls.length === 0 || urls.some((url) => !isAbsolute(url)
        && !/^[a-z][a-z\d+.-]*:\/\//iu.test(url) && !/^[^\s/:]+(?:@[^\s/:]+)?:.+/u.test(url))) {
        throw new Error('Explicit PR head push URLs are required');
      }
      const env = await buildSafeGitEnvironment(options.cwd, options);
      for (const url of urls) pushOutcomes.push({ destination: sanitizePushDestination(url), status: 'notSent' });
      for (let index = 0; index < urls.length; index += 1) {
        const outcome = pushOutcomes[index]!;
        outcome.status = 'unknown';
        await runGitCommandAbortable(options.cwd, ['push', urls[index]!, refspec],
          options.abortSignal, env, undefined, { waitForCloseOnAbort: true });
        outcome.status = 'delivered';
      }
    }
    const env = await buildSafeGitEnvironment(options.cwd, options);
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: options.cwd, encoding: 'utf8', stdio: 'pipe', env,
    }).trim();
    return { success: true, failed: false, headSha, commitOutcome, pushOutcomes };
  } catch (error) {
    return { success: false, failed: true, error: getCommandErrorDetail(error), commitOutcome, pushOutcomes };
  } finally {
    lease?.release();
  }
}

function abortFailedMerge(
  abortMerge: (() => void) | undefined,
  failure: { failed: boolean; conflicted: boolean; error: string },
): Record<string, unknown> {
  try {
    abortMerge?.();
    return { success: false, ...failure };
  } catch (cleanupError) {
    return {
      success: false, ...failure, failed: true,
      error: `${failure.error}; merge abort failed: ${getCommandErrorDetail(cleanupError)}`,
    };
  }
}

export async function syncPrCloneEffect(
  options: SystemStepServicesOptions,
  payload: { pr: number },
  resolveConflicts: boolean,
): Promise<Record<string, unknown>> {
  let lease: MergeLease | undefined;
  let conflicted = false;
  let abortMerge: (() => void) | undefined;
  try {
    const context = requirePrClone(options, payload.pr);
    const env = suppressMergeDrivers(options.cwd, await buildSafeGitEnvironment(options.cwd, {
      ...options, allowGitFilters: false,
    }));
    const owner = acquireMergeLease(options.cwd, env);
    lease = owner;
    assertPrCloneBranch(options, context.headBranch, env);
    const earlierMerge = await finishPublishedMerge(options.cwd, env, owner);
    if (earlierMerge === 'unpublished' && !context.preserveConflictState) {
      return { success: false, failed: true, conflicted: false, error: `An unfinished merge remains in ${options.cwd}.` };
    }
    const git = (args: string[]) => execFileSync('git', args, {
      cwd: options.cwd, encoding: 'utf8', stdio: 'pipe', env,
    }).trim();
    const baseRef = toPullRequestBaseRef(context.baseBranch);
    options.abortSignal?.throwIfAborted();
    const resolveCurrentConflicts = async (start?: MergeStart): Promise<Record<string, unknown> | undefined> => {
      const conflictFiles = captureSyncConflictFiles(options.cwd, env);
      const response = await runSyncConflictResolver({
        projectCwd: options.projectCwd, cwd: options.cwd, originalInstruction: options.task,
        ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
        ...(options.createProviderStream === undefined ? {} : { createProviderStream: options.createProviderStream }),
      });
      options.abortSignal?.throwIfAborted();
      if (response.status !== 'done') {
        if (context.preserveConflictState) return { success: false, failed: true, conflicted: true,
          error: response.error ?? 'AI conflict resolution failed' };
        return abortFailedMerge(abortMerge, {
          failed: true, conflicted: true, error: response.error ?? 'AI conflict resolution failed',
        });
      }
      conflictFiles.validateAndStage();
      await finalizeMergeCommit(options.cwd, { env, lease: owner, signal: options.abortSignal, ...(start === undefined ? {} : { start }) });
      abortMerge = undefined;
      return undefined;
    };
    if (earlierMerge === 'unpublished') {
      if (!hasMergeHead(git)) throw new Error(`Unrecognized merge state in ${options.cwd}`);
      if (git(['ls-files', '-u']) !== '') {
        if (!resolveConflicts) return { success: false, failed: false, conflicted: true };
        conflicted = true;
        const failure = await resolveCurrentConflicts();
        if (failure) return failure;
      } else if (resolveConflicts) {
        await finalizeMergeCommit(options.cwd, { env, lease: owner, signal: options.abortSignal });
      } else {
        return { success: false, failed: false, conflicted: true };
      }
    }
    const refspec = `${toLocalBranchRef(context.baseBranch)}:${baseRef}`;
    if (options.prGitOperations) {
      await options.prGitOperations.fetch('base', refspec);
    } else {
      await runGitCommandAbortable(options.cwd, ['fetch', '--force', 'base', refspec],
        options.abortSignal, env, undefined, { waitForCloseOnAbort: true });
    }
    let mergeStart: MergeStart | undefined;
    try {
      options.abortSignal?.throwIfAborted();
      mergeStart = captureMergeStart(options.cwd, baseRef, env);
      const start = mergeStart;
      abortMerge = () => {
        if (!canAbortStartedMerge(options.cwd, start, owner, env)) {
          throw new MergeFinalizeError('preserve', `Cannot verify merge ownership in ${options.cwd}`);
        }
        git(buildGitMergeArgs({ kind: 'abort' }));
      };
      git(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff', ref: baseRef, noAutostash: true, noCommit: true }));
    } catch (error) {
      const start = mergeStart;
      if (!start || !canAbortStartedMerge(options.cwd, start, owner, env)) {
        abortMerge = undefined;
        throw error;
      }
      if (git(['ls-files', '-u']) === '') {
        abortMerge = undefined;
        throw error;
      }
      conflicted = true;
      if (!resolveConflicts) {
        if (context.preserveConflictState) return { success: false, failed: false, conflicted: true };
        return abortFailedMerge(abortMerge, { failed: false, conflicted: true, error: getCommandErrorDetail(error) });
      }
    }
    if (conflicted && hasMergeHead(git)) {
      const failure = await resolveCurrentConflicts(mergeStart);
      if (failure) return failure;
    } else if (mergeStart) {
      await finalizeCleanMerge(options.cwd, { env, lease: owner, start: mergeStart,
        automatic: 'safe', signal: options.abortSignal });
    }
    abortMerge = undefined;
    options.abortSignal?.throwIfAborted();
    return { success: true, failed: false, conflicted: false };
  } catch (error) {
    // A committed merge is neither a conflict nor abortable; a preserved one is left for the user.
    const finalizeConflicted = error instanceof MergeFinalizeError && error.kind === 'committed' ? false : conflicted;
    if (options.prExecutionContext?.preserveConflictState || !mayAbortAfterFinalizeFailure(error)) {
      return { success: false, failed: true, conflicted: finalizeConflicted, error: getCommandErrorDetail(error) };
    }
    return abortFailedMerge(abortMerge, { failed: true, conflicted, error: getCommandErrorDetail(error) });
  } finally {
    lease?.release();
  }
}
