import { enableSqliteLocksForTests } from '../../shared/utils/sqlite-lock-activation.js';
import { initializeLockRoot, issueLockKeys, repositoryManagerKeys, workspaceKeys } from '../../infra/locks/registry.js';

/**
 * Prepares the lock storage that the lock-race scenarios use: a new configuration root and repository root,
 * initialized explicitly as a test-created, never-used root, with every key the scenarios take issued.
 */
export interface LockRaceRoots {
  readonly config: string;
  readonly repository: string;
  readonly workspaceId: string;
  readonly managerId: string;
  readonly goalId: string;
}

export async function prepareLockRoots(roots: LockRaceRoots, options: { readonly reserveRepository?: boolean } = {}): Promise<void> {
  await initializeLockRoot('repository', roots.repository, [{ kind: 'goal-execution' }, { kind: 'tasks' }, { kind: 'goal', goalId: roots.goalId }]);
  await initializeLockRoot('config', roots.config, workspaceKeys(roots.workspaceId));
  if (options.reserveRepository !== false) await issueLockKeys({ side: 'config', directory: roots.config }, repositoryManagerKeys(roots.repository));
}

/** Runs in each lock-race child before it touches a lock. */
export function useLockImplementationInThisProcess(): void {
  enableSqliteLocksForTests(true);
}
