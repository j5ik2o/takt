/**
 * Prepares the lock storage that the lock-race scenarios use. The file-record locks need nothing,
 * so this is where a lock implementation that needs prepared storage sets it up.
 */
export interface LockRaceRoots {
  readonly config: string;
  readonly repository: string;
  readonly workspaceId: string;
  readonly managerId: string;
  readonly goalId: string;
}

export async function prepareLockRoots(_roots: LockRaceRoots): Promise<void> {}

/** Runs in each lock-race child before it touches a lock. */
export function useLockImplementationInThisProcess(): void {}
