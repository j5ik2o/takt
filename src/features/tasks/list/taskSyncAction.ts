import { execFileSync } from 'node:child_process';
import { success, error as logError, StreamDisplay } from '../../../shared/ui/index.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { runSyncConflictResolver } from '../../../infra/service/runSyncConflictResolver.js';
import { captureSyncConflictFiles } from '../../../infra/service/syncConflictFiles.js';
import { buildSafeGitEnvironment } from '../../../infra/task/git-environment.js';
import {
  acquireMergeLease,
  assertMergeEnvironment,
  buildGitMergeArgs,
  canAbortStartedMerge,
  captureMergeStart,
  finalizeCleanMerge,
  finalizeMergeCommit,
  finishPublishedMerge,
  mayAbortAfterFinalizeFailure,
  type MergeLease,
} from '../../../infra/task/git-merge-gate.js';
import {
  type BranchActionTarget,
  resolveTargetBranch,
  resolveTargetInstruction,
  validateWorktreeTarget,
  pushWorktreeToOrigin,
} from './taskActionTarget.js';

const log = createLogger('list-tasks');

const SYNC_REF = 'refs/remotes/root/sync-target';

function getGitCommandErrorDetail(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'stderr' in err) {
    const stderr = (err as { stderr?: string | Buffer }).stderr;
    if (typeof stderr === 'string' && stderr.trim()) {
      return stderr.trim();
    }
    if (Buffer.isBuffer(stderr)) {
      const text = stderr.toString('utf-8').trim();
      if (text) {
        return text;
      }
    }
  }

  return getErrorMessage(err);
}

export async function syncBranchWithRoot(
  projectDir: string,
  target: BranchActionTarget,
): Promise<boolean> {
  if (!validateWorktreeTarget(target, 'Sync')) {
    return false;
  }
  const worktreePath = target.worktreePath;
  try {
    const env = await buildSafeGitEnvironment(worktreePath, { allowGitHooks: false, allowGitFilters: false });
    const lease = acquireMergeLease(worktreePath, env);
    try {
      assertMergeEnvironment(worktreePath, lease, env);
      if (await finishPublishedMerge(worktreePath, env, lease) === 'unpublished') {
        logError(`An unfinished merge remains in ${worktreePath}.`);
        return false;
      }
      return await syncOwnedBranch(projectDir, target, env, lease);
    } finally {
      lease.release();
    }
  } catch (err) {
    logError(`Sync stopped: ${getGitCommandErrorDetail(err)}`);
    return false;
  }
}

async function syncOwnedBranch(
  projectDir: string, target: BranchActionTarget & { worktreePath: string }, env: NodeJS.ProcessEnv, lease: MergeLease,
): Promise<boolean> {
  const worktreePath = target.worktreePath;
  // origin is removed in worktrees; pass the project path directly as the remote
  try {
    execFileSync('git', ['fetch', projectDir, `HEAD:${SYNC_REF}`], {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: 'pipe',
    });
    log.info('Fetched root HEAD into sync-target ref', { worktreePath, projectDir });
  } catch (err) {
    const msg = getGitCommandErrorDetail(err);
    logError(`Failed to fetch from root: ${msg}`);
    log.error('git fetch failed', { worktreePath, projectDir, error: msg });
    return false;
  }

  let mergeConflict = false;
  const mergeStart = captureMergeStart(worktreePath, SYNC_REF, env);
  const abort = () => {
    if (!canAbortStartedMerge(worktreePath, mergeStart, lease, env)) return false;
    return abortMerge(worktreePath);
  };
  try {
    execFileSync('git', buildGitMergeArgs({ kind: 'merge', ffMode: 'ff', ref: SYNC_REF, noAutostash: true, noCommit: true }), {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: 'pipe',
    });
  } catch (err) {
    if (!canAbortStartedMerge(worktreePath, mergeStart, lease, env)) throw err;
    mergeConflict = true;
    log.info('Merge conflict detected, attempting AI resolution', {
      worktreePath,
      error: getGitCommandErrorDetail(err),
    });
  }

  if (!mergeConflict) {
    try {
      await finalizeCleanMerge(worktreePath, { env, start: mergeStart, lease, automatic: 'inherit' });
    } catch (error) {
      if (mayAbortAfterFinalizeFailure(error)) abort();
      throw error;
    }
    if (!pushSynced(worktreePath, projectDir, target)) {
      return false;
    }
    success('Synced & pushed.');
    log.info('Merge succeeded without conflicts', { worktreePath });
    return true;
  }

  let conflictFiles: ReturnType<typeof captureSyncConflictFiles>;
  try {
    conflictFiles = captureSyncConflictFiles(worktreePath, env);
  } catch (err) {
    abort();
    logError(`Cannot use AI conflict resolution: ${getGitCommandErrorDetail(err)}`);
    return false;
  }
  const display = new StreamDisplay('conflict-resolver', false);
  let response: Awaited<ReturnType<typeof runSyncConflictResolver>>;
  try {
    response = await runSyncConflictResolver({
      projectCwd: projectDir,
      cwd: worktreePath,
      originalInstruction: resolveTargetInstruction(target),
      onStream: display.createHandler(),
    });
  } finally {
    display.flush();
  }

  if (response.status === 'done') {
    try {
      conflictFiles.validateAndStage();
      await finalizeMergeCommit(worktreePath, { env, noVerify: true, start: mergeStart, lease });
    } catch (err) {
      if (mayAbortAfterFinalizeFailure(err)) abort();
      logError(`Failed to finalize conflict resolution: ${getGitCommandErrorDetail(err)}`);
      return false;
    }
    if (!pushSynced(worktreePath, projectDir, target)) {
      return false;
    }
    success('Conflicts resolved & pushed.');
    log.info('AI conflict resolution succeeded', { worktreePath });
    return true;
  }

  logError(abort() ? 'Failed to resolve conflicts. Merge aborted.' : `Merge preserved in ${worktreePath}.`);
  return false;
}

function pushSynced(worktreePath: string, projectDir: string, target: BranchActionTarget): boolean {
  const branch = resolveTargetBranch(target);
  try {
    pushWorktreeToOrigin(worktreePath, projectDir, branch);
  } catch (err) {
    const error = getGitCommandErrorDetail(err);
    logError(`Push failed after sync: ${error}`);
    log.error('pushWorktreeToOrigin failed', { worktreePath, projectDir, branch, error });
    return false;
  }
  return true;
}

function abortMerge(worktreePath: string): boolean {
  try {
    execFileSync('git', buildGitMergeArgs({ kind: 'abort' }), {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: 'pipe',
    });
    log.info('git merge --abort completed', { worktreePath });
    return true;
  } catch (err) {
    const error = getGitCommandErrorDetail(err);
    logError(`Failed to abort merge: ${error}`);
    log.error('git merge --abort failed', { worktreePath, error });
    return false;
  }
}
