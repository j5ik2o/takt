import type { PrGitOperations } from '../../core/workflow/system/pr-execution-context.js';
import { GitProcessExitUnconfirmedError, runGitCommandAbortable } from '../../infra/task/clone-exec.js';
import { suppressMergeDrivers } from '../../infra/task/git-merge-environment.js';
import {
  acquireMergeLease,
  buildGitMergeArgs,
  canAbortStartedMerge,
  captureMergeStart,
  finalizeCleanMerge,
  finalizeMergeCommit,
  finishPublishedMerge,
  mayAbortAfterFinalizeFailure,
  type MergeLease,
} from '../../infra/task/git-merge-gate.js';
import { captureSyncConflictFiles } from '../../infra/service/syncConflictFiles.js';
import { runSyncConflictResolver } from '../../infra/service/runSyncConflictResolver.js';
import { getErrorMessage } from '../../shared/utils/index.js';

interface RetrySyncOptions {
  readonly projectCwd: string;
  readonly cwd: string;
  readonly headSha: string;
  readonly headRef: string;
  readonly knownRemoteHeadSha: string;
  readonly isFork: boolean;
  readonly operations: PrGitOperations;
  readonly environment: NodeJS.ProcessEnv;
  readonly abortSignal?: AbortSignal;
}

export async function synchronizeRetryPrHead(options: RetrySyncOptions): Promise<string> {
  const env = suppressMergeDrivers(options.cwd, options.environment);
  const lease = acquireMergeLease(options.cwd, env);
  try {
    return await synchronizeOwnedRetry(options, env, lease);
  } catch (error) {
    if (error instanceof GitProcessExitUnconfirmedError) lease.retain();
    throw error;
  } finally {
    lease.release();
  }
}

async function synchronizeOwnedRetry(
  options: RetrySyncOptions, env: NodeJS.ProcessEnv, lease: MergeLease,
): Promise<string> {
  const { cwd, headSha, abortSignal } = options;
  if (await finishPublishedMerge(cwd, env, lease) === 'unpublished') {
    throw new Error(`PR retry clone has an unfinished merge in ${cwd}`);
  }
  const git = async (args: string[]) => (await runGitCommandAbortable(
    cwd, args, abortSignal, env, undefined,
    args[0] === 'merge' ? { confirmGroupExit: true } : { waitForCloseOnAbort: true },
  )).stdout.trim();
  const originalHead = await git(['rev-parse', 'HEAD']);
  await options.operations.fetch('origin', options.headRef);
  if (await git(['rev-parse', 'FETCH_HEAD']) !== headSha) {
    throw new Error('PR head changed during retry synchronization');
  }
  try {
    await git(['merge-base', '--is-ancestor', options.knownRemoteHeadSha, headSha]);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 1) {
      throw new Error('PR head history was rewritten since the last known remote head');
    }
    throw error;
  }
  if (originalHead !== headSha) {
    const mergeBase = await git(['merge-base', originalHead, headSha]);
    if (mergeBase === originalHead) {
      await git(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff-only', ref: headSha }));
    } else if (mergeBase !== headSha) {
      const mergeStart = captureMergeStart(cwd, headSha, env);
      try {
        let mergeFailure: { error: unknown } | undefined;
        try {
          await git(buildGitMergeArgs({ kind: 'merge', ffMode: 'no-ff', ref: headSha, noAutostash: true, noCommit: true }));
        } catch (error) {
          mergeFailure = { error };
        }
        if (mergeFailure === undefined) {
          await finalizeCleanMerge(cwd, { env, start: mergeStart, lease, signal: abortSignal, automatic: 'safe' });
        } else {
          if (mergeFailure.error instanceof GitProcessExitUnconfirmedError
            || !canAbortStartedMerge(cwd, mergeStart, lease, env)) throw mergeFailure.error;
          abortSignal?.throwIfAborted();
          if (await git(['ls-files', '-u']) === '') throw mergeFailure.error;
          if (options.isFork) throw new Error('Cannot resolve retry merge conflicts for a fork PR before threat checking');
          const conflictFiles = captureSyncConflictFiles(cwd, env);
          const response = await runSyncConflictResolver({
            projectCwd: options.projectCwd, cwd, abortSignal,
            originalInstruction: `Prepare a requeued PR merge task by incorporating PR head ${headSha} into clone HEAD ${originalHead}. Preserve both histories and resolve the current conflicts. Edit files only; TAKT will validate, stage, and complete the merge. Do not push or merge the base branch.`,
          });
          abortSignal?.throwIfAborted();
          if (response.status !== 'done') {
            throw new Error(response.error ?? 'AI conflict resolution failed');
          }
          conflictFiles.validateAndStage();
          await finalizeMergeCommit(cwd, { env, start: mergeStart, lease, signal: abortSignal });
        }
      } catch (error) {
        // A published merge commit or a merge state that is no longer this attempt's must not be aborted.
        if (error instanceof GitProcessExitUnconfirmedError
          || !mayAbortAfterFinalizeFailure(error) || !canAbortStartedMerge(cwd, mergeStart, lease, env)) throw error;
        try {
          // Cleanup must still run when the task signal has been aborted.
          await runGitCommandAbortable(cwd, buildGitMergeArgs({ kind: 'abort' }),
            undefined, env, undefined, { confirmGroupExit: true });
        } catch (cleanupError) {
          if (cleanupError instanceof GitProcessExitUnconfirmedError) lease.retain();
          throw new Error(`${getErrorMessage(error)}; merge abort failed: ${getErrorMessage(cleanupError)}`, { cause: error });
        }
        throw error;
      }
    }
  }
  abortSignal?.throwIfAborted();
  if (await finishPublishedMerge(cwd, env, lease) === 'unpublished') {
    throw new Error('PR retry merge did not complete');
  }
  const synchronizedHead = await git(['rev-parse', 'HEAD']);
  for (const requiredHead of [originalHead, headSha]) {
    if (await git(['merge-base', requiredHead, synchronizedHead]) !== requiredHead) {
      throw new Error('PR retry synchronization did not preserve both histories');
    }
  }
  return synchronizedHead;
}
