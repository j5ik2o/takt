import { readWorkspaceRegistry } from '../../infra/config/global/workspaceRegistry.js';
import { GoalStore } from '../../infra/goals/store.js';
import type { LockKey } from '../../infra/locks/keys.js';
import {
  initializeLockRoot, recoverLockRoot, reserveRepositoryLockKeys, workspaceKeys, type LockRootInitialization,
} from '../../infra/locks/registry.js';
import { resolveGitRepositoryDirectory } from '../../infra/task/gitRepositoryDirectory.js';
import { sqliteLocksEnabled } from '../../shared/utils/sqlite-lock-activation.js';

export interface InitLocksOptions {
  readonly repositoryDirectory: string;
  readonly configDirectory: string;
  /** Replace both generations after a lost lock database. Only while every TAKT process is stopped. */
  readonly recover?: boolean;
}

export interface InitLocksResult {
  readonly repository: LockRootInitialization | 'recovered';
  readonly config: LockRootInitialization | 'recovered';
  readonly repositoryDirectory: string;
}

async function repositoryBaseKeys(repository: string): Promise<LockKey[]> {
  const listed = await new GoalStore(repository).list((goal) => goal.id);
  if (listed.errors.length > 0) {
    throw new Error(`Cannot initialize locks while goals cannot be read in ${repository}; repair them first`);
  }
  return [{ kind: 'goal-execution' }, { kind: 'tasks' }, ...listed.goals.map((goalId) => ({ kind: 'goal' as const, goalId }))];
}

async function configBaseKeys(configDirectory: string): Promise<LockKey[]> {
  return (await readWorkspaceRegistry(configDirectory)).flatMap((workspace) => workspaceKeys(workspace.id));
}

/**
 * `takt locks init`: prepares the repository's and the configuration's lock storage in one explicit step and
 * reserves the repository's 2b, 3 and 4. It never registers the repository with a director or a workspace.
 */
export async function initLocks(options: InitLocksOptions): Promise<InitLocksResult> {
  if (!sqliteLocksEnabled()) throw new Error('This TAKT build does not use the SQLite lock storage');
  const repository = await resolveGitRepositoryDirectory(options.repositoryDirectory);
  const repositoryKeys = await repositoryBaseKeys(repository);
  const configKeys = await configBaseKeys(options.configDirectory);
  if (options.recover === true) {
    await recoverLockRoot('repository', repository, repositoryKeys);
    await recoverLockRoot('config', options.configDirectory, configKeys);
    await reserveRepositoryLockKeys(options.configDirectory, repository);
    return { repository: 'recovered', config: 'recovered', repositoryDirectory: repository };
  }
  const repositoryResult = await initializeLockRoot('repository', repository, repositoryKeys);
  const configResult = await initializeLockRoot('config', options.configDirectory, configKeys);
  await reserveRepositoryLockKeys(options.configDirectory, repository);
  return { repository: repositoryResult, config: configResult, repositoryDirectory: repository };
}
