import * as path from 'node:path';
import { GoalStore, type GoalProjectionCacheEntry } from '../../infra/goals/store.js';
import { buildGoalGitEnvironment, isGoalCommitIncluded, resolveGoalBranchSha, runGoalGit } from '../../infra/goals/git-command.js';
import type { TaskState } from '../../infra/task/types.js';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';

type GoalBranchResolution = { sha: string } | { reason: string };

const MAX_GOAL_INTEGRATION_CACHE_ENTRIES = 2048;
const INTEGRATED_CACHE_TTL_MS = 30 * 60_000;
const NOT_INTEGRATED_CACHE_TTL_MS = 5 * 60_000;
const MAX_GOAL_BRANCH_CACHE_REPOS = 32;
const MAX_GOAL_BRANCH_CACHE_ENTRIES_PER_REPO = 512;
const GOAL_BRANCH_CACHE_TTL_MS = 5 * 60_000;

interface CachedInclusionEntry {
  readonly included: boolean;
  readonly cachedAt: number;
}

interface RepoGoalBranchCache {
  readonly entries: Map<string, GoalProjectionCacheEntry<string>>;
  updatedAt: number;
}

const inclusionCache = new Map<string, CachedInclusionEntry>();
const goalBranchCacheByRepo = new Map<string, RepoGoalBranchCache>();

function inclusionCacheKey(resolvedCwd: string, branchSha: string, completionSha: string): string {
  return `${resolvedCwd}\0${branchSha}\0${completionSha}`;
}

function getCachedInclusion(key: string, now: number): boolean | undefined {
  const entry = inclusionCache.get(key);
  if (entry === undefined) return undefined;
  const ttl = entry.included ? INTEGRATED_CACHE_TTL_MS : NOT_INTEGRATED_CACHE_TTL_MS;
  if (now - entry.cachedAt > ttl) {
    inclusionCache.delete(key);
    return undefined;
  }
  inclusionCache.delete(key);
  inclusionCache.set(key, entry);
  return entry.included;
}

function setCachedInclusion(key: string, included: boolean, now: number): void {
  if (inclusionCache.has(key)) {
    inclusionCache.delete(key);
  } else if (inclusionCache.size >= MAX_GOAL_INTEGRATION_CACHE_ENTRIES) {
    const oldest = inclusionCache.keys().next().value;
    if (oldest !== undefined) inclusionCache.delete(oldest);
  }
  inclusionCache.set(key, { included, cachedAt: now });
}

function getRepoGoalBranchCache(resolvedCwd: string, now: number): Map<string, GoalProjectionCacheEntry<string>> {
  let repoCache = goalBranchCacheByRepo.get(resolvedCwd);
  if (repoCache !== undefined) {
    goalBranchCacheByRepo.delete(resolvedCwd);
    if (now - repoCache.updatedAt > GOAL_BRANCH_CACHE_TTL_MS) {
      repoCache.entries.clear();
      repoCache.updatedAt = now;
    }
    goalBranchCacheByRepo.set(resolvedCwd, repoCache);
    return repoCache.entries;
  }
  if (goalBranchCacheByRepo.size >= MAX_GOAL_BRANCH_CACHE_REPOS) {
    const oldest = goalBranchCacheByRepo.keys().next().value;
    if (oldest !== undefined) goalBranchCacheByRepo.delete(oldest);
  }
  repoCache = { entries: new Map(), updatedAt: now };
  goalBranchCacheByRepo.set(resolvedCwd, repoCache);
  return repoCache.entries;
}

function trimRepoGoalBranchCache(entries: Map<string, GoalProjectionCacheEntry<string>>): void {
  while (entries.size > MAX_GOAL_BRANCH_CACHE_ENTRIES_PER_REPO) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

export function clearTaskGoalIntegrationCache(): void {
  inclusionCache.clear();
  goalBranchCacheByRepo.clear();
}

export async function getTaskGoalIntegrations(
  cwd: string, tasks: readonly TaskState[], signal: AbortSignal | undefined,
): Promise<Record<string, unknown>[]> {
  const store = new GoalStore(cwd);
  const resolvedCwd = path.resolve(cwd);
  const branches = new Map<string, GoalBranchResolution>();
  const integrations: Record<string, unknown>[] = [];
  let environment: Promise<NodeJS.ProcessEnv> | undefined;
  const gitEnvironment = () => (environment ??= buildGoalGitEnvironment(cwd, signal));
  for (const task of tasks) {
    if (task.mergeTask === true) {
      integrations.push({ goalIntegration: 'direct_push' });
      continue;
    }
    if (task.goalId === undefined) {
      integrations.push({});
      continue;
    }
    const sha = task.completion?.sha;
    if (task.status !== 'completed' || sha === undefined) {
      integrations.push({ goalIntegration: 'not_integrated' });
      continue;
    }
    let branch = branches.get(task.goalId);
    if (branch === undefined) {
      try {
        const now = Date.now();
        const repoBranchCache = getRepoGoalBranchCache(resolvedCwd, now);
        const goalBranch = await store.getProjected(task.goalId, repoBranchCache, (goal) => goal.branch);
        trimRepoGoalBranchCache(repoBranchCache);
        branch = { sha: await resolveGoalBranchSha(cwd, goalBranch, signal, await gitEnvironment()) };
      } catch (error) {
        signal?.throwIfAborted();
        branch = { reason: `Goal branch could not be resolved: ${safeExternalErrorMessage(error)}` };
      }
      branches.set(task.goalId, branch);
    }
    if ('reason' in branch) {
      integrations.push({ goalIntegration: 'unknown', goalIntegrationReason: branch.reason });
      continue;
    }
    const cacheKey = inclusionCacheKey(resolvedCwd, branch.sha, sha);
    const now = Date.now();
    const cached = getCachedInclusion(cacheKey, now);
    if (cached !== undefined) {
      integrations.push({ goalIntegration: cached ? 'integrated' : 'not_integrated' });
      continue;
    }
    try {
      const included = await isGoalCommitIncluded(cwd, sha, branch.sha, signal, await gitEnvironment());
      setCachedInclusion(cacheKey, included, Date.now());
      integrations.push({ goalIntegration: included ? 'integrated' : 'not_integrated' });
    } catch (error) {
      signal?.throwIfAborted();
      let reason = safeExternalErrorMessage(error);
      try {
        const commit = await runGoalGit(cwd, ['cat-file', '-e', '--', `${sha}^{commit}`], 0, signal, [0, 1, 128], await gitEnvironment());
        if (commit.code !== 0) reason = 'Completion commit not found or unreadable';
      } catch (checkError) {
        signal?.throwIfAborted();
        reason = `${reason}; completion commit check failed: ${safeExternalErrorMessage(checkError)}`;
      }
      integrations.push({ goalIntegration: 'unknown', goalIntegrationReason: reason });
    }
  }
  return integrations;
}
