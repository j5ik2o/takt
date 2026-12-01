export const PROCESS_TREE_CLEANUP_GRACE_MS: number;

export interface WindowsProcessTreeOptions {
  /** Clock used for every Windows cleanup deadline. Defaults to Date.now. */
  readonly now?: () => number;
  /** Wait primitive used for retry and polling delays. Defaults to setTimeout. */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Liveness probe for a target PID.
   * Returns true while the process is alive and false once it is gone.
   * Throws an Error to signal an unexpected probe failure.
   */
  readonly isProcessAlive?: (pid: number) => boolean;
}

export function startProcessTreeCleanup(pid: number | undefined): Promise<void>;

export function terminateProcessTree(pid: number | undefined): Promise<void>;

export function terminateWindowsProcessTree(
  pid: number,
  executeFile: (file: string, args: readonly string[], options: { timeout: number }) => Promise<unknown>,
  options?: WindowsProcessTreeOptions,
): Promise<void>;
