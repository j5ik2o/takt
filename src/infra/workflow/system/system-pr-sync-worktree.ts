import * as fs from 'node:fs';
import type { SystemStepRuntimeState } from '../../../core/workflow/system/system-step-services.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { cloneAndIsolate } from '../../task/clone-exec.js';
import { acquireMergeLease, assertMergeCloneDisposable, type MergeLease } from '../../task/git-merge-gate.js';
import { createGitEnvironment } from '../../task/git-environment-settings.js';
import { createPrSyncWorktreePath } from '../../task/clone-path.js';
import { resolveCloneBaseDir } from '../../task/index.js';
import { checkoutWorktreeBranchFromOrigin } from './system-effect-git-helpers.js';

const PR_SYNC_SESSION_STORE_KEY = 'pr-sync-session-store';
const PR_SYNC_SESSION_CLEANUP_KEY = 'pr-sync-session-cleanup';

export interface PrSyncSession {
  readonly projectCwd: string;
  readonly branch: string;
  readonly worktreePath: string;
  preserveOnRelease?: boolean;
  removalFailed?: boolean;
}

const log = createLogger('system-pr-sync-worktree');

function removePrSyncClone(worktreePath: string): boolean {
  try {
    fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    return true;
  } catch (error) {
    log.warn('Failed to remove the PR sync clone; leaving it in place', { worktreePath, error: getErrorMessage(error) });
    return false;
  }
}

function buildWorktreePath(projectCwd: string): string {
  return createPrSyncWorktreePath(resolveCloneBaseDir(projectCwd), Date.now());
}

function createPrSyncSession(projectCwd: string, branch: string): PrSyncSession {
  const worktreePath = buildWorktreePath(projectCwd);

  try {
    cloneAndIsolate(projectCwd, worktreePath);
    checkoutWorktreeBranchFromOrigin(projectCwd, worktreePath, branch);
    return { projectCwd, branch, worktreePath };
  } catch (error) {
    removePrSyncClone(worktreePath);
    throw error;
  }
}

export function resolvePrSyncSessionStore(runtimeState?: SystemStepRuntimeState): Map<number, PrSyncSession> {
  if (!runtimeState) {
    return new Map<number, PrSyncSession>();
  }

  const cachedStore = runtimeState.cache.get(PR_SYNC_SESSION_STORE_KEY);
  if (cachedStore instanceof Map) {
    return cachedStore as Map<number, PrSyncSession>;
  }

  const store = new Map<number, PrSyncSession>();
  runtimeState.cache.set(PR_SYNC_SESSION_STORE_KEY, store);

  if (!runtimeState.cache.has(PR_SYNC_SESSION_CLEANUP_KEY)) {
    runtimeState.cleanupHandlers.add(() => releaseAllPrSyncSessions(store));
    runtimeState.cache.set(PR_SYNC_SESSION_CLEANUP_KEY, true);
  }

  return store;
}

export function acquirePrSyncSession(
  store: Map<number, PrSyncSession>,
  projectCwd: string,
  prNumber: number,
  branch: string,
): PrSyncSession {
  const existingSession = store.get(prNumber);
  if (existingSession) {
    if (existingSession.projectCwd !== projectCwd || existingSession.branch !== branch) {
      throw new Error(`PR sync session mismatch for PR #${prNumber}`);
    }
    if (existingSession.removalFailed) {
      throw new Error(`Cannot reuse a PR sync clone after failed removal: ${existingSession.worktreePath}.`);
    }
    return existingSession;
  }

  const session = createPrSyncSession(projectCwd, branch);
  store.set(prNumber, session);
  return session;
}

export function releasePrSyncSession(store: Map<number, PrSyncSession>, prNumber: number): void {
  const session = store.get(prNumber);
  if (!session) {
    return;
  }

  const { worktreePath } = session;
  if (session.preserveOnRelease) {
    log.warn('Preserving PR sync clone', { worktreePath });
    return;
  }
  let lease: MergeLease | undefined;
  try {
    const env = createGitEnvironment(false);
    lease = acquireMergeLease(worktreePath, env);
    assertMergeCloneDisposable(worktreePath, lease, env);
    if (removePrSyncClone(worktreePath)) store.delete(prNumber);
    else session.removalFailed = true;
  } catch (error) {
    log.warn('Preserving PR sync clone', { worktreePath, error: getErrorMessage(error) });
  } finally {
    lease?.release();
  }
}

export function releaseAllPrSyncSessions(store: Map<number, PrSyncSession>): void {
  for (const prNumber of Array.from(store.keys())) {
    releasePrSyncSession(store, prNumber);
  }
}
