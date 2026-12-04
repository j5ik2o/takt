import type { SystemStepServicesOptions } from '../../../core/workflow/system/system-step-services.js';
import { syncPrCloneEffect } from './system-pr-code-effects.js';
import { runSyncConflictResolver } from '../../service/runSyncConflictResolver.js';
import { captureSyncConflictFiles } from '../../service/syncConflictFiles.js';
import { buildSafeGitEnvironment } from '../../task/git-environment.js';
import {
  acquireMergeLease,
  assertMergeEnvironment,
  canAbortStartedMerge,
  finalizeCleanMerge,
  finalizeMergeCommit,
  finishPublishedMerge,
  type MergeLease,
  mayAbortAfterFinalizeFailure,
} from '../../task/git-merge-gate.js';
import {
  abortMerge,
  captureBaseMergeStart,
  fastForwardPrBranch,
  fetchRemoteBranch,
  mergeBaseBranch,
  pushSynced,
} from './system-effect-git-helpers.js';
import {
  acquirePrSyncSession,
  releasePrSyncSession,
  type PrSyncSession,
  resolvePrSyncSessionStore,
} from './system-pr-sync-worktree.js';
import {
  appendSecondaryError,
  fetchPrContext,
  getCommandErrorDetail,
  isMergeConflictError,
} from './system-git-context.js';

function updatePrHeadBranch(projectCwd: string, worktreePath: string, headRefName: string): void {
  fetchRemoteBranch(projectCwd, worktreePath, headRefName);
  fastForwardPrBranch(worktreePath, headRefName);
}

function retainSessionUntilPush(session: PrSyncSession, signal?: AbortSignal): void {
  session.preserveOnRelease = true;
  signal?.throwIfAborted();
}

async function prepareSyncSession(session: PrSyncSession, env: NodeJS.ProcessEnv, lease: MergeLease, signal: AbortSignal | undefined, preserveOnFailure: boolean): Promise<void> {
  const { worktreePath } = session;
  assertMergeEnvironment(worktreePath, lease, env);
  const state = await finishPublishedMerge(worktreePath, env, lease);
  if (state === 'unpublished') {
    throw new Error(`An unfinished merge remains in ${worktreePath}.`);
  }
  signal?.throwIfAborted();
  session.preserveOnRelease = preserveOnFailure || state === 'cleaned';
}

function getPrSyncSession(
  prSyncSessionStore: Map<number, PrSyncSession>,
  projectCwd: string,
  prNumber: number,
  headRefName: string,
): PrSyncSession {
  return acquirePrSyncSession(prSyncSessionStore, projectCwd, prNumber, headRefName);
}

export async function syncWithRootEffect(
  options: SystemStepServicesOptions,
  payload: { pr: number },
): Promise<Record<string, unknown>> {
  if (options.prExecutionContext) return syncPrCloneEffect(options, payload, false);
  const pr = fetchPrContext(options.projectCwd, payload.pr, options.gitProvider);
  const baseRefName = pr.baseRefName;
  if (!baseRefName) {
    return { success: false, failed: true, conflicted: false, error: 'PR base branch is not available' };
  }

  const prSyncSessionStore = resolvePrSyncSessionStore(options.runtimeState);
  let retainSession = false;
  let lease: MergeLease | undefined;
  try {
    const session = getPrSyncSession(prSyncSessionStore, options.projectCwd, payload.pr, pr.headRefName);
    const worktreePath = session.worktreePath;
    const preserveOnFailure = session.preserveOnRelease === true;
    session.preserveOnRelease = true;

    const env = await buildSafeGitEnvironment(worktreePath, { allowGitHooks: false, allowGitFilters: false });
    lease = acquireMergeLease(worktreePath, env);
    await prepareSyncSession(session, env, lease, options.abortSignal, preserveOnFailure);
    let mergeStart: ReturnType<typeof captureBaseMergeStart> | undefined;
    try {
      updatePrHeadBranch(options.projectCwd, worktreePath, pr.headRefName);
      fetchRemoteBranch(options.projectCwd, worktreePath, baseRefName);
      mergeStart = captureBaseMergeStart(worktreePath, baseRefName);
      mergeBaseBranch(worktreePath, baseRefName);
    } catch (error) {
      const detail = getCommandErrorDetail(error);
      if (mergeStart && isMergeConflictError(error) && canAbortStartedMerge(worktreePath, mergeStart, lease, env)) {
        const abortError = abortMerge(worktreePath);
        if (abortError) {
          return {
            success: false,
            failed: true,
            conflicted: false,
            error: appendSecondaryError(detail, 'merge abort failed', abortError),
          };
        }
        retainSession = options.runtimeState !== undefined;
        return { success: false, failed: false, conflicted: true, error: detail };
      }
      return { success: false, failed: true, conflicted: false, error: detail };
    }

    try {
      await finalizeCleanMerge(worktreePath, { env, start: mergeStart, lease, automatic: 'inherit', signal: options.abortSignal });
    } catch (error) {
      const abortError = mayAbortAfterFinalizeFailure(error) && canAbortStartedMerge(worktreePath, mergeStart, lease, env)
        ? abortMerge(worktreePath) : undefined;
      session.preserveOnRelease ||= !mayAbortAfterFinalizeFailure(error) || abortError !== undefined;
      const detail = getCommandErrorDetail(error);
      return { success: false, failed: true, conflicted: false,
        error: abortError ? appendSecondaryError(detail, 'merge abort failed', abortError) : detail };
    }

    retainSessionUntilPush(session, options.abortSignal);
    try {
      pushSynced(worktreePath, options.projectCwd, pr.headRefName);
      session.preserveOnRelease = false;
      return { success: true, failed: false, conflicted: false };
    } catch (error) {
      return { success: false, failed: true, conflicted: false, error: String(error) };
    }
  } catch (error) {
    return { success: false, failed: true, conflicted: false, error: getCommandErrorDetail(error) };
  } finally {
    lease?.release();
    if (!retainSession) {
      releasePrSyncSession(prSyncSessionStore, payload.pr);
    }
  }
}

export async function resolveConflictsWithAiEffect(
  options: SystemStepServicesOptions,
  payload: { pr: number },
): Promise<Record<string, unknown>> {
  if (options.prExecutionContext) return syncPrCloneEffect(options, payload, true);
  const pr = fetchPrContext(options.projectCwd, payload.pr, options.gitProvider);
  const baseRefName = pr.baseRefName;
  if (!baseRefName) {
    return { success: false, failed: true, conflicted: false, error: 'PR base branch is not available' };
  }

  const prSyncSessionStore = resolvePrSyncSessionStore(options.runtimeState);
  let lease: MergeLease | undefined;
  try {
    const session = getPrSyncSession(prSyncSessionStore, options.projectCwd, payload.pr, pr.headRefName);
    const worktreePath = session.worktreePath;
    const preserveOnFailure = session.preserveOnRelease === true;
    session.preserveOnRelease = true;

    const env = await buildSafeGitEnvironment(worktreePath, { allowGitHooks: false, allowGitFilters: false });
    const owner = acquireMergeLease(worktreePath, env);
    lease = owner;
    await prepareSyncSession(session, env, owner, options.abortSignal, preserveOnFailure);
    updatePrHeadBranch(options.projectCwd, worktreePath, pr.headRefName);
    fetchRemoteBranch(options.projectCwd, worktreePath, baseRefName);
    const mergeStart = captureBaseMergeStart(worktreePath, baseRefName);
    const ownsUnpublished = () => canAbortStartedMerge(worktreePath, mergeStart, owner, env);
    const abortOwned = () => ownsUnpublished() ? abortMerge(worktreePath) : 'merge ownership could not be verified';
    let hasConflict = false;
    try {
      mergeBaseBranch(worktreePath, baseRefName);
    } catch (error) {
      if (!isMergeConflictError(error) || !ownsUnpublished()) throw error;
      hasConflict = true;
    }

    if (!hasConflict) {
      try {
        await finalizeCleanMerge(worktreePath, { env, start: mergeStart, lease: owner,
          automatic: 'inherit', signal: options.abortSignal });
      } catch (error) {
        if (!mayAbortAfterFinalizeFailure(error)) session.preserveOnRelease = true;
        const abortError = mayAbortAfterFinalizeFailure(error) ? abortOwned() : undefined;
        if (abortError) session.preserveOnRelease = true;
        const detail = getCommandErrorDetail(error);
        return { success: false, failed: true, conflicted: false,
          error: abortError ? appendSecondaryError(detail, 'merge abort failed', abortError) : detail };
      }
      retainSessionUntilPush(session, options.abortSignal);
      try {
        pushSynced(worktreePath, options.projectCwd, pr.headRefName);
        session.preserveOnRelease = false;
        return { success: true, failed: false, conflicted: false };
      } catch (error) {
        return { success: false, failed: true, conflicted: false, error: String(error) };
      }
    }

    let conflictFiles: ReturnType<typeof captureSyncConflictFiles>;
    try {
      conflictFiles = captureSyncConflictFiles(worktreePath, env);
    } catch (error) {
      const abortError = abortOwned();
      return {
        success: false, failed: true, conflicted: true,
        error: abortError
          ? appendSecondaryError(getCommandErrorDetail(error), 'merge abort failed', abortError)
          : getCommandErrorDetail(error),
      };
    }
    const response = await runSyncConflictResolver({
      projectCwd: options.projectCwd,
      cwd: worktreePath,
      originalInstruction: options.task,
      abortSignal: options.abortSignal,
      ...(options.createProviderStream === undefined ? {} : { createProviderStream: options.createProviderStream }),
    });

    if (options.abortSignal?.aborted || response.status !== 'done') {
      const abortError = abortOwned();
      const responseError = options.abortSignal?.aborted ? getCommandErrorDetail(options.abortSignal.reason)
        : response.error ?? 'AI conflict resolution failed';
      return {
        success: false,
        failed: true,
        conflicted: true,
        error: abortError
          ? appendSecondaryError(responseError, 'merge abort failed', abortError)
          : responseError,
      };
    }

    try {
      conflictFiles.validateAndStage();
      await finalizeMergeCommit(worktreePath, { env, noVerify: true, start: mergeStart, lease: owner, signal: options.abortSignal });
    } catch (error) {
      if (!mayAbortAfterFinalizeFailure(error)) {
        session.preserveOnRelease = true;
        return { success: false, failed: true, conflicted: false, error: getCommandErrorDetail(error) };
      }
      const abortError = abortOwned();
      return {
        success: false, failed: true, conflicted: true,
        error: abortError
          ? appendSecondaryError(getCommandErrorDetail(error), 'merge abort failed', abortError)
          : getCommandErrorDetail(error),
      };
    }

    retainSessionUntilPush(session, options.abortSignal);
    try {
      pushSynced(worktreePath, options.projectCwd, pr.headRefName);
      session.preserveOnRelease = false;
    } catch (error) {
      return { success: false, failed: true, conflicted: false, error: getCommandErrorDetail(error) };
    }

    return { success: true, failed: false, conflicted: false };
  } catch (error) {
    return { success: false, failed: true, conflicted: false, error: getCommandErrorDetail(error) };
  } finally {
    lease?.release();
    releasePrSyncSession(prSyncSessionStore, payload.pr);
  }
}
