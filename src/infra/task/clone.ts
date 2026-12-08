import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseYaml } from '../../shared/utils/yaml.js';
import { createTimestampedTaktBranchName } from '../../shared/utils/takt-branch-name.js';
import { createLogger } from '../../shared/utils/index.js';
import { resolveConfigValue } from '../config/index.js';
import type { WorktreeOptions, WorktreeResult } from './types.js';
import {
  localBranchExists,
  localBranchExistsAbortable,
  remoteBranchExists,
  remoteBranchExistsAbortable,
  resolveBaseBranch as resolveBaseBranchInternal,
  resolveBaseBranchName as resolveBaseBranchNameInternal,
  resolveBaseBranchAbortable,
} from './clone-base-branch.js';
import {
  cloneAndIsolate,
  cloneAndIsolateAbortable,
  fetchPullRequestBaseIntoIsolatedClone,
  fetchPullRequestBaseIntoIsolatedCloneAbortable,
  fetchRemoteBranchIntoIsolatedClone,
  fetchRemoteBranchIntoIsolatedCloneAbortable,
  fetchCommitIntoIsolatedClone,
  fetchCommitIntoIsolatedCloneAbortable,
  REMOTE_BRANCH_FETCH_FAILED_MESSAGE,
  resolveCloneSubmoduleOptions,
  runGitCommandAbortable,
} from './clone-exec.js';
import { loadCloneMeta, removeCloneMeta as removeCloneMetaFile, saveCloneMeta as saveCloneMetaFile, saveGeneratedCloneMeta } from './clone-meta.js';
import { syncProjectLocalTaktForRetry } from './projectLocalTaktSync.js';
import {
  toCloneBaseRef,
  toLocalBranchRef,
  toPullRequestBaseRef,
  toRemoteTrackingBranchRef,
} from '../../shared/utils/gitBranchValidation.js';
import { isTaskAbortError, TASK_EXECUTION_ABORTED_MESSAGE } from './clone-errors.js';
import { createTaskClonePath, createTempClonePath } from './clone-path.js';
import { resolveGeneratedBranch, resolveGeneratedBranchAbortable } from './clone-generated-branch.js';
import {
  PR_MERGE_CLONE_BACKUP_REMOVAL_ENABLED, registerJournalClose, type CloneSwapOwnedJournalOperation,
} from '../../features/merge/pr-merge-clone-swap.js';

export type { WorktreeOptions, WorktreeResult };

declare const freshCloneBrand: unique symbol;

/** 作ったばかりのクローンであることを示す目印つきの作成結果。 */
export type FreshClone = WorktreeResult & { readonly [freshCloneBrand]: true };

export interface CloneRetirementRequest {
  readonly projectDir: string;
  /** 手放すタスクの記録。呼び出し側が、外す・取り込む記録そのものを渡す */
  readonly task: { readonly name: string; readonly branch?: string; readonly worktreePath?: string };
  /** Web UI の中央の実行だけが渡す。省くと CloneManager.resolveCloneBaseDir と既定の meta の置き場 */
  readonly placement?: { readonly cloneBaseDir: string; readonly metadataDirectory: string };
}

export type CloneRetirement =
  | { readonly outcome: 'none' }
  | { readonly outcome: 'kept';
      readonly location: { readonly verified: true; readonly path: string; readonly name: string } | { readonly verified: false } }
  | { readonly outcome: 'kept-ownership-unknown' };

const CLONE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

function realPathOrUndefined(candidate: string): string | undefined {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return undefined;
  }
}

function removeFreshCloneTree(clonePath: string): void {
  log.info('Removing clone', { path: clonePath });
  try {
    fs.rmSync(clonePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    log.info('Clone removed', { path: clonePath });
  } catch (err) {
    log.error('Failed to remove clone', { path: clonePath, error: String(err) });
  }
}

function removeDirectoryIfEmpty(directory: string): void {
  try {
    fs.rmdirSync(directory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.error('Failed to remove an empty clone swap journal', { path: directory, error: String(err) });
    }
  }
}

/**
 * #294: close a finished clone swap journal. Owned candidate and backup names next to the recorded
 * clone are removed one file at a time only when their journal recorded that they are walkable
 * directories. The old clone backup is never removed while backup removal stays disabled.
 */
function closeCloneSwapJournal(operation: CloneSwapOwnedJournalOperation): void {
  const recorded = operation.cwd;
  const base = path.dirname(recorded);
  const own = (candidate: string): boolean => removeOwnedCloneSwapEntry(base, candidate, recorded,
    (candidateReal) => fs.lstatSync(candidateReal).isDirectory()
      && fs.realpathSync(path.dirname(candidateReal)) === fs.realpathSync(base));
  own(operation.journalDirectory);
  if (!PR_MERGE_CLONE_BACKUP_REMOVAL_ENABLED) return;
  for (const candidate of [operation.candidatePath, `${operation.candidatePath}--unchecked`]) {
    if (own(candidate)) collectFreshCloneTree(candidate);
  }
  if (own(operation.backupPath)) collectFreshCloneTree(operation.backupPath);
}

/** Walk a clone directory that removal collected at the call site above. */
function collectFreshCloneTree(clonePath: string): void {
  walkOwnedCloneSwapEntry(clonePath);
}

/** Walk an owned journal or clone directory and remove files and empty directories only. */
function removeOwnedCloneSwapEntry(
  base: string, candidate: string, recorded: string, owned: (candidateReal: string) => boolean,
): boolean {
  if (candidate === '' || path.dirname(candidate) !== base || !fs.existsSync(candidate)) return true;
  const candidateReal = realPathOrUndefined(candidate);
  if (candidateReal === undefined || fs.lstatSync(candidate).isSymbolicLink() || !owned(candidateReal)) {
    log.error('Refusing to remove an entry that is not an owned clone swap directory', { path: candidate });
    return false;
  }
  return walkOwnedCloneSwapEntry(candidateReal) && realPathOrUndefined(recorded) !== undefined;
}

function walkOwnedCloneSwapEntry(directory: string): boolean {
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch (err) {
    log.error('Failed to read an owned clone swap directory', { path: directory, error: String(err) });
    return false;
  }
  for (const entry of entries) {
    const target = path.join(directory, entry);
    const stats = fs.lstatSync(target);
    if (stats.isDirectory()) {
      if (!walkOwnedCloneSwapEntry(target)) return false;
    } else if (stats.isSymbolicLink() || stats.isFile()) {
      fs.unlinkSync(target);
    } else {
      return false;
    }
  }
  removeDirectoryIfEmpty(directory);
  return true;
}

registerJournalClose(closeCloneSwapJournal);

export function retireClone(request: CloneRetirementRequest): CloneRetirement {
  const { projectDir, task, placement } = request;
  const meta = task.branch === undefined
    ? null
    : loadCloneMeta(projectDir, task.branch, placement?.metadataDirectory);
  const recorded = typeof task.worktreePath === 'string' && task.worktreePath !== '' ? task.worktreePath : undefined;
  if (recorded === undefined) {
    if (meta !== null) {
      try {
        fs.lstatSync(meta.clonePath);
        return { outcome: 'kept-ownership-unknown' };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { outcome: 'none' };
        return { outcome: 'kept-ownership-unknown' };
      }
    }
    return { outcome: 'none' };
  }
  try {
    fs.lstatSync(recorded);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { outcome: 'none' };
    return { outcome: 'kept', location: { verified: false } };
  }
  const recordedReal = realPathOrUndefined(recorded);
  if (meta !== null) {
    const metaReal = realPathOrUndefined(meta.clonePath);
    if (metaReal !== undefined && recordedReal !== undefined && metaReal !== recordedReal) {
      return { outcome: 'kept-ownership-unknown' };
    }
  }
  if (placement === undefined && recordedReal !== undefined) {
    const tasksFile = path.join(projectDir, '.takt', 'tasks.yaml');
    if (fs.existsSync(tasksFile)) {
      let parsed: unknown;
      try {
        parsed = parseYaml(fs.readFileSync(tasksFile, 'utf-8'), { warningPolicy: 'suppress' });
      } catch {
        return { outcome: 'kept-ownership-unknown' };
      }
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray((parsed as { tasks?: unknown }).tasks)) {
        return { outcome: 'kept-ownership-unknown' };
      }
      for (const other of (parsed as { tasks: unknown[] }).tasks) {
        if (other === null || typeof other !== 'object') continue;
        const entry = other as { name?: unknown; worktree_path?: unknown };
        if (entry.name === task.name || typeof entry.worktree_path !== 'string' || entry.worktree_path === '') continue;
        if (realPathOrUndefined(entry.worktree_path) === recordedReal) {
          return { outcome: 'kept-ownership-unknown' };
        }
      }
    }
  }
  const baseDir = placement?.cloneBaseDir ?? CloneManager.resolveCloneBaseDir(projectDir);
  const baseReal = realPathOrUndefined(baseDir);
  if (baseReal === undefined || recordedReal === undefined) {
    return { outcome: 'kept', location: { verified: false } };
  }
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(recordedReal).isDirectory();
  } catch {
    return { outcome: 'kept', location: { verified: false } };
  }
  const relative = path.relative(baseReal, recordedReal);
  if (!isDirectory || relative === '' || relative === '.' || relative === '..'
    || relative.includes(path.sep) || !CLONE_NAME_PATTERN.test(relative)) {
    return { outcome: 'kept', location: { verified: false } };
  }
  return { outcome: 'kept', location: { verified: true, path: recordedReal, name: relative } };
}

export function discardFreshClone(defaultCwd: string, result: FreshClone): void {
  removeFreshCloneTree(result.path);
  removeCloneMetaFile(defaultCwd, result.branch);
}

export function retireWorkerWorkspace(workspaceRoot: string): 'kept' | 'none' {
  try {
    fs.lstatSync(workspaceRoot);
    return 'kept';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'none';
    throw err;
  }
}

export {
  branchExists,
  createBaseBranchIfMissing,
  localBranchExists,
  remoteBranchExists,
  type CreateBaseBranchIfMissingConfig,
} from './clone-base-branch.js';

const log = createLogger('clone');

export class CloneManager {
  private static generateTimestamp(): string {
    return new Date().toISOString().replace(/[-:.]/g, '').slice(0, 13);
  }

  static resolveCloneBaseDir(projectDir: string): string {
    const worktreeDir = resolveConfigValue(projectDir, 'worktreeDir');
    if (worktreeDir) {
      return path.isAbsolute(worktreeDir)
        ? worktreeDir
        : path.resolve(projectDir, worktreeDir);
    }
    const defaultDir = path.join(projectDir, '..', 'takt-worktrees');
    if (!CloneManager.isParentWritable(defaultDir)) {
      log.info('Parent directory not writable, using fallback clone base dir', {
        defaultDir,
        fallback: path.join(projectDir, '.takt', 'worktrees'),
      });
      return path.join(projectDir, '.takt', 'worktrees');
    }
    return defaultDir;
  }

  private static isParentWritable(targetDir: string): boolean {
    const parentDir = path.dirname(targetDir);
    try {
      fs.accessSync(parentDir, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  private static resolveClonePath(projectDir: string, options: WorktreeOptions): string {
    const timestamp = CloneManager.generateTimestamp();
    if (typeof options.worktree === 'string') {
      return path.isAbsolute(options.worktree)
        ? options.worktree
        : path.resolve(projectDir, options.worktree);
    }

    return createTaskClonePath(
      options.worktreeBaseDirectory ?? CloneManager.resolveCloneBaseDir(projectDir),
      timestamp,
      options.issueNumber,
      options.taskSlug,
    );
  }

  private static resolveBranchName(options: WorktreeOptions): string {
    const slug = options.taskSlug;

    if (options.issueNumber !== undefined && slug) {
      return `takt/${options.issueNumber}/${slug}`;
    }

    return createTimestampedTaktBranchName(slug);
  }

  static resolveBaseBranch(
    projectDir: string,
    explicitBaseBranch?: string,
  ): { branch: string; fetchedCommit?: string } {
    return resolveBaseBranchInternal(projectDir, explicitBaseBranch);
  }

  static resolveBaseBranchName(
    projectDir: string,
    explicitBaseBranch?: string,
  ): string {
    return resolveBaseBranchNameInternal(projectDir, explicitBaseBranch);
  }

  createSharedClone(projectDir: string, options: WorktreeOptions): FreshClone {
    const clonePath = CloneManager.resolveClonePath(projectDir, options);
    const requestedBranch = options.branch || CloneManager.resolveBranchName(options);
    let branch = options.branch
      ? requestedBranch
      : resolveGeneratedBranch(projectDir, requestedBranch, options.cloneMetadataDirectory);
    const cloneSubmoduleOptions = resolveCloneSubmoduleOptions(projectDir);
    let reviewBaseCommit: string | undefined;

    log.info(
      `Creating shared clone (${cloneSubmoduleOptions.label}, targets: ${cloneSubmoduleOptions.targets})`,
      { path: clonePath, branch }
    );

    if (options.branch) {
      try {
        execFileSync('git', [
          'fetch',
          '--force',
          'origin',
          `${toLocalBranchRef(branch)}:${toRemoteTrackingBranchRef(branch)}`,
        ], {
          cwd: projectDir,
          stdio: 'pipe',
        });
      } catch {
        if (options.pullRequestBaseBranch !== undefined) {
          throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
        }
        // eslint-disable-next-line takt/catch-log-includes-error -- The git error can contain the source repository path or credentials, so it is deliberately not logged
        log.info('Failed to prefetch branch from origin, continuing', {
          branch,
        });
      }
    }

    if (options.pullRequestBaseBranch !== undefined) {
      try {
        execFileSync('git', [
          'fetch',
          '--force',
          'origin',
          `${toLocalBranchRef(options.pullRequestBaseBranch)}:${toRemoteTrackingBranchRef(options.pullRequestBaseBranch)}`,
        ], {
          cwd: projectDir,
          stdio: 'pipe',
        });
      } catch {
        throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
      }
    }

    if (options.branch && remoteBranchExists(projectDir, branch)) {
      cloneAndIsolate(projectDir, clonePath);
      fetchRemoteBranchIntoIsolatedClone(projectDir, clonePath, branch);
      execFileSync('git', ['checkout', '-B', branch, toLocalBranchRef(branch)], {
        cwd: clonePath,
        stdio: 'pipe',
      });
    } else if (options.branch && localBranchExists(projectDir, branch)) {
      cloneAndIsolate(projectDir, clonePath, branch);
    } else {
      const { branch: baseBranch, fetchedCommit } = CloneManager.resolveBaseBranch(projectDir, options.baseBranch);
      let baseCommit = fetchedCommit;
      if (!baseCommit && !localBranchExists(projectDir, baseBranch) && remoteBranchExists(projectDir, baseBranch)) {
        baseCommit = execFileSync('git', ['rev-parse', toRemoteTrackingBranchRef(baseBranch)], {
          cwd: projectDir,
          encoding: 'utf-8',
          stdio: 'pipe',
        }).trim();
      }
      // Initialize from the base tree so source HEAD submodule URLs and commits are not used.
      cloneAndIsolate(projectDir, clonePath, baseCommit ? undefined : baseBranch, Boolean(baseCommit));
      if (baseCommit) {
        fetchCommitIntoIsolatedClone(projectDir, clonePath, baseCommit);
        execFileSync('git', ['reset', '--hard', baseCommit], { cwd: clonePath, stdio: 'pipe' });
        if (cloneSubmoduleOptions.updateArgs.length > 0) {
          execFileSync('git', ['submodule', 'update', ...cloneSubmoduleOptions.updateArgs], {
            cwd: clonePath,
            stdio: 'pipe',
          });
        }
        execFileSync('git', ['remote', 'remove', 'origin'], { cwd: clonePath, stdio: 'pipe' });
      }
      reviewBaseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: clonePath, encoding: 'utf-8', stdio: 'pipe',
      }).toString().trim();
      execFileSync('git', ['checkout', '-b', branch], { cwd: clonePath, stdio: 'pipe' });
    }

    if (options.pullRequestBaseBranch !== undefined) {
      fetchPullRequestBaseIntoIsolatedClone(projectDir, clonePath, options.pullRequestBaseBranch);
    }

    if (!options.skipProjectLocalTaktSync) syncProjectLocalTaktForRetry(projectDir, clonePath);
    if (options.branch) {
      this.saveCloneMeta(projectDir, branch, clonePath, options.cloneMetadataDirectory);
    } else {
      try {
        while (!saveGeneratedCloneMeta(projectDir, branch, clonePath, options.cloneMetadataDirectory)) {
          const nextBranch = resolveGeneratedBranch(projectDir, requestedBranch, options.cloneMetadataDirectory);
          execFileSync('git', ['branch', '-m', branch, nextBranch], { cwd: clonePath, stdio: 'pipe' });
          branch = nextBranch;
        }
      } catch (err) {
        removeFreshCloneTree(clonePath);
        throw err;
      }
    }
    if (reviewBaseCommit !== undefined) {
      try {
        execFileSync('git', ['update-ref', toCloneBaseRef(branch), reviewBaseCommit, ''], {
          cwd: clonePath, stdio: 'pipe',
        });
      } catch (err) {
        removeFreshCloneTree(clonePath);
        this.removeCloneMeta(projectDir, branch, options.cloneMetadataDirectory);
        throw err;
      }
    }
    log.info('Clone created', { path: clonePath, branch });

    return {
      path: clonePath,
      branch,
      ...(options.pullRequestBaseBranch === undefined
        ? {}
        : {
          pullRequestBaseRef: toPullRequestBaseRef(options.pullRequestBaseBranch),
          pullRequestHeadRef: toLocalBranchRef(branch),
        }),
    } as FreshClone;
  }

  async createSharedCloneAbortable(
    projectDir: string,
    options: WorktreeOptions,
    abortSignal?: AbortSignal,
  ): Promise<FreshClone> {
    const clonePath = CloneManager.resolveClonePath(projectDir, options);
    const requestedBranch = options.branch || CloneManager.resolveBranchName(options);
    let branch = options.branch
      ? requestedBranch
      : await resolveGeneratedBranchAbortable(projectDir, requestedBranch, abortSignal, options.cloneMetadataDirectory);
    const cloneSubmoduleOptions = resolveCloneSubmoduleOptions(projectDir);
    let reviewBaseCommit: string | undefined;

    log.info(
      `Creating shared clone (${cloneSubmoduleOptions.label}, targets: ${cloneSubmoduleOptions.targets})`,
      { path: clonePath, branch },
    );

    if (options.branch) {
      try {
        await runGitCommandAbortable(projectDir, [
          'fetch',
          '--force',
          'origin',
          `${toLocalBranchRef(branch)}:${toRemoteTrackingBranchRef(branch)}`,
        ], abortSignal);
      } catch (err) {
        if (options.pullRequestBaseBranch !== undefined) {
          if (isTaskAbortError(err)) {
            throw err;
          }
          throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
        }
        // The git error can contain the source repository path or credentials, so it is deliberately not logged
        log.info('Failed to prefetch branch from origin, continuing', {
          branch,
        });
      }
    }

    if (options.pullRequestBaseBranch !== undefined) {
      try {
        await runGitCommandAbortable(projectDir, [
          'fetch',
          '--force',
          'origin',
          `${toLocalBranchRef(options.pullRequestBaseBranch)}:${toRemoteTrackingBranchRef(options.pullRequestBaseBranch)}`,
        ], abortSignal);
      } catch (err) {
        if (isTaskAbortError(err)) {
          throw err;
        }
        throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
      }
    }

    if (options.branch && await remoteBranchExistsAbortable(projectDir, branch, abortSignal)) {
      await cloneAndIsolateAbortable(projectDir, clonePath, undefined, abortSignal);
      await fetchRemoteBranchIntoIsolatedCloneAbortable(projectDir, clonePath, branch, abortSignal);
      await runGitCommandAbortable(
        clonePath,
        ['checkout', '-B', branch, toLocalBranchRef(branch)],
        abortSignal,
      );
    } else if (options.branch && await localBranchExistsAbortable(projectDir, branch, abortSignal)) {
      await cloneAndIsolateAbortable(projectDir, clonePath, branch, abortSignal);
    } else {
      const { branch: baseBranch, fetchedCommit } = await resolveBaseBranchAbortable(
        projectDir,
        options.baseBranch,
        abortSignal,
      );
      let baseCommit = fetchedCommit;
      if (!baseCommit
        && !await localBranchExistsAbortable(projectDir, baseBranch, abortSignal)
        && await remoteBranchExistsAbortable(projectDir, baseBranch, abortSignal)) {
        const { stdout } = await runGitCommandAbortable(
          projectDir,
          ['rev-parse', toRemoteTrackingBranchRef(baseBranch)],
          abortSignal,
        );
        baseCommit = stdout.trim();
      }
      await cloneAndIsolateAbortable(
        projectDir, clonePath, baseCommit ? undefined : baseBranch, abortSignal, Boolean(baseCommit),
      );
      if (baseCommit) {
        await fetchCommitIntoIsolatedCloneAbortable(projectDir, clonePath, baseCommit, abortSignal);
        await runGitCommandAbortable(clonePath, ['reset', '--hard', baseCommit], abortSignal);
        if (cloneSubmoduleOptions.updateArgs.length > 0) {
          await runGitCommandAbortable(
            clonePath,
            ['submodule', 'update', ...cloneSubmoduleOptions.updateArgs],
            abortSignal,
          );
        }
        await runGitCommandAbortable(clonePath, ['remote', 'remove', 'origin'], abortSignal);
      }
      const { stdout: reviewBaseStdout } = await runGitCommandAbortable(clonePath, ['rev-parse', 'HEAD'], abortSignal);
      reviewBaseCommit = reviewBaseStdout.trim();
      await runGitCommandAbortable(clonePath, ['checkout', '-b', branch], abortSignal);
    }

    if (options.pullRequestBaseBranch !== undefined) {
      await fetchPullRequestBaseIntoIsolatedCloneAbortable(
        projectDir,
        clonePath,
        options.pullRequestBaseBranch,
        abortSignal,
      );
    }

    if (!options.skipProjectLocalTaktSync) syncProjectLocalTaktForRetry(projectDir, clonePath);
    if (options.branch) {
      this.saveCloneMeta(projectDir, branch, clonePath, options.cloneMetadataDirectory);
    } else {
      try {
        for (;;) {
          if (abortSignal?.aborted) throw new Error(TASK_EXECUTION_ABORTED_MESSAGE);
          if (saveGeneratedCloneMeta(projectDir, branch, clonePath, options.cloneMetadataDirectory)) break;
          const nextBranch = await resolveGeneratedBranchAbortable(
            projectDir, requestedBranch, abortSignal, options.cloneMetadataDirectory,
          );
          await runGitCommandAbortable(clonePath, ['branch', '-m', branch, nextBranch], abortSignal);
          branch = nextBranch;
        }
      } catch (err) {
        removeFreshCloneTree(clonePath);
        throw err;
      }
    }
    if (reviewBaseCommit !== undefined) {
      try {
        await runGitCommandAbortable(clonePath, ['update-ref', toCloneBaseRef(branch), reviewBaseCommit, ''], abortSignal);
      } catch (err) {
        removeFreshCloneTree(clonePath);
        this.removeCloneMeta(projectDir, branch, options.cloneMetadataDirectory);
        throw err;
      }
    }
    log.info('Clone created', { path: clonePath, branch });

    return {
      path: clonePath,
      branch,
      ...(options.pullRequestBaseBranch === undefined
        ? {}
        : {
          pullRequestBaseRef: toPullRequestBaseRef(options.pullRequestBaseBranch),
          pullRequestHeadRef: toLocalBranchRef(branch),
        }),
    } as FreshClone;
  }

  createTempCloneForBranch(projectDir: string, branch: string): WorktreeResult {
    CloneManager.resolveBaseBranch(projectDir);

    const timestamp = CloneManager.generateTimestamp();
    const clonePath = createTempClonePath(
      CloneManager.resolveCloneBaseDir(projectDir),
      timestamp,
    );

    log.info('Creating temp clone for branch', { path: clonePath, branch });

    cloneAndIsolate(projectDir, clonePath, branch);

    syncProjectLocalTaktForRetry(projectDir, clonePath);
    this.saveCloneMeta(projectDir, branch, clonePath);
    log.info('Temp clone created', { path: clonePath, branch });

    return { path: clonePath, branch };
  }

  saveCloneMeta(projectDir: string, branch: string, clonePath: string, metadataDirectory?: string): void {
    saveCloneMetaFile(projectDir, branch, clonePath, metadataDirectory);
  }

  removeCloneMeta(projectDir: string, branch: string, metadataDirectory?: string): void {
    removeCloneMetaFile(projectDir, branch, metadataDirectory);
  }

}

const defaultManager = new CloneManager();

export function createSharedClone(projectDir: string, options: WorktreeOptions): FreshClone {
  return defaultManager.createSharedClone(projectDir, options);
}

export function createSharedCloneAbortable(
  projectDir: string,
  options: WorktreeOptions,
  abortSignal?: AbortSignal,
): Promise<FreshClone> {
  return defaultManager.createSharedCloneAbortable(projectDir, options, abortSignal);
}

export function createTempCloneForBranch(projectDir: string, branch: string): WorktreeResult {
  return defaultManager.createTempCloneForBranch(projectDir, branch);
}

export function saveCloneMeta(projectDir: string, branch: string, clonePath: string, metadataDirectory?: string): void {
  defaultManager.saveCloneMeta(projectDir, branch, clonePath, metadataDirectory);
}


export function resolveBaseBranch(
  projectDir: string,
  explicitBaseBranch?: string,
): { branch: string; fetchedCommit?: string } {
  return CloneManager.resolveBaseBranch(projectDir, explicitBaseBranch);
}

export function resolveBaseBranchName(
  projectDir: string,
  explicitBaseBranch?: string,
): string {
  return CloneManager.resolveBaseBranchName(projectDir, explicitBaseBranch);
}

/**
 * #294: the clone base boundary without creating it. The gate uses this so a check never creates a
 * configured directory as a side effect; an absent boundary is still the same normalized path.
 */
function cloneParentIsWritable(targetDir: string): boolean {
  try {
    fs.accessSync(path.dirname(targetDir), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function cloneBaseDirectoryForGate(projectDir: string): string[] {
  const worktreeDir = resolveConfigValue(projectDir, 'worktreeDir');
  // The same decision as `CloneManager.resolveCloneBaseDir`, including the parent-writability
  // fallback, but without creating anything.
  const base = worktreeDir
    ? (path.isAbsolute(worktreeDir) ? worktreeDir : path.resolve(projectDir, worktreeDir))
    : cloneParentIsWritable(path.join(projectDir, '..', 'takt-worktrees'))
      ? path.join(projectDir, '..', 'takt-worktrees')
      : path.join(projectDir, '.takt', 'worktrees');
  const configuredReal = realPathOrUndefined(projectDir);
  const roots = [path.resolve(base)];
  if (configuredReal !== undefined) roots.push(path.join(configuredReal, '.takt', 'worktrees'));
  return roots;
}

export function resolveCloneBaseDir(projectDir: string): string {
  return CloneManager.resolveCloneBaseDir(projectDir);
}
