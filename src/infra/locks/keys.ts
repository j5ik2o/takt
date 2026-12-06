import { join } from 'node:path';
import { z } from 'zod/v4';

const uuid = z.uuid();
const managerId = z.string().regex(/^manager-[a-f0-9]{64}$/);

/**
 * The seven shared keys that move to SQLite. Keys 1 to 4 live in the configuration root,
 * keys 5 to 7 in the repository root. Two manager lifecycle keys (2a for a workspace manager,
 * 2b for a repository manager) share one family keyed by the manager ID.
 */
export type LockKey =
  | { readonly kind: 'workspace-epics'; readonly workspaceId: string }
  | { readonly kind: 'manager-lifecycle'; readonly managerId: string }
  | { readonly kind: 'repository-assignment'; readonly repositoryManagerId: string }
  | { readonly kind: 'goal-reference'; readonly repositoryManagerId: string }
  | { readonly kind: 'goal'; readonly goalId: string }
  | { readonly kind: 'goal-execution' }
  | { readonly kind: 'tasks' };

export type LockRootSide = 'config' | 'repository';

/** A configuration or repository directory. Its lock storage lives inside it, so any alias reaches the same files. */
export interface LockRoot {
  readonly side: LockRootSide;
  readonly directory: string;
}

/** The wait order 1 → 2 → 3 → 4 → 5 → 6 → 7; a batch takes lower ranks first and same-rank keys by name. */
export function lockKeyRank(key: LockKey): number {
  switch (key.kind) {
    case 'workspace-epics': return 1;
    case 'manager-lifecycle': return 2;
    case 'repository-assignment': return 3;
    case 'goal-reference': return 4;
    case 'goal': return 5;
    case 'goal-execution': return 6;
    case 'tasks': return 7;
  }
}

export function lockKeySide(key: LockKey): LockRootSide {
  switch (key.kind) {
    case 'workspace-epics':
    case 'manager-lifecycle':
    case 'repository-assignment':
    case 'goal-reference':
      return 'config';
    case 'goal':
    case 'goal-execution':
    case 'tasks':
      return 'repository';
  }
}

/** The registry name of a key; it also names the key's database file, so every ID is validated here. */
export function lockKeyName(key: LockKey): string {
  switch (key.kind) {
    case 'workspace-epics': return `workspace-epics-${uuid.parse(key.workspaceId)}`;
    case 'manager-lifecycle': return `manager-lifecycle-${managerId.parse(key.managerId)}`;
    case 'repository-assignment': return `repository-assignment-${managerId.parse(key.repositoryManagerId)}`;
    case 'goal-reference': return `goal-reference-${managerId.parse(key.repositoryManagerId)}`;
    case 'goal': return `goal-${uuid.parse(key.goalId)}`;
    case 'goal-execution': return 'goal-execution';
    case 'tasks': return 'tasks';
  }
}

/** The lock storage directory of a root. */
export function lockStorageDirectory(root: LockRoot): string {
  return root.side === 'repository' ? join(root.directory, '.takt', 'locks-v3') : join(root.directory, 'locks-v3');
}

/** The registry of a root: its current generation and every key it issued, with each key's identity token. */
export const REGISTRY_DATABASE = 'registry.db';

export function registryDatabasePath(root: LockRoot): string {
  return join(lockStorageDirectory(root), REGISTRY_DATABASE);
}

export function generationDirectory(root: LockRoot, generation: string): string {
  return join(lockStorageDirectory(root), uuid.parse(generation));
}

export function keyDatabasePath(root: LockRoot, generation: string, name: string): string {
  return join(generationDirectory(root, generation), `${name}.db`);
}
