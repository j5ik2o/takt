import { AsyncLocalStorage } from 'node:async_hooks';
import type { WorkflowTrustSource } from './workflowTrustSource.js';

export interface WorkflowReadPortDirEntry {
  readonly name: string;
  readonly path: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
}

export interface WorkflowReadPort {
  /** Read a text file after validating it is inside the allowed roots (no symlinks). */
  readFile(
    filePath: string,
    baseDir?: string,
    options?: { readonly maxBytes?: number },
  ): { readonly content: string; readonly canonicalPath: string };
  /** Check if a file exists inside the allowed roots. Throws on boundary violation or symlink. */
  fileExists(filePath: string, baseDir?: string): boolean;
  /**
   * Check whether an explicit target path exists as a regular file inside the allowed roots.
   * Returns false if absent; throws NOT_REGULAR_FILE if it exists as a non-regular file (e.g. directory).
   */
  assertRegularFileOrAbsent(filePath: string, baseDir?: string): boolean;
  /** Resolve canonical path inside the allowed roots. Throws on boundary violation or symlink. */
  realpath(filePath: string, baseDir?: string): string;
  /** Check if a directory exists inside the allowed roots. Throws on symlinked managed dir. */
  directoryExists(dirPath: string, baseDir?: string): boolean;
  /** List non-symlink entries of a confined directory. */
  listDir(dirPath: string, baseDir?: string): readonly WorkflowReadPortDirEntry[];
  /** Assert a workflow_call path target is allowed relative to the parent workflow source and path. */
  assertWorkflowCallPathAllowed(
    callIdentifier: string,
    parentSourcePath: string | undefined,
    parentSource: WorkflowTrustSource | undefined,
    basePath: string,
  ): string;
  /** Assert a managed workflow lookup directory is not a symlink (returns false if absent). */
  checkManagedWorkflowDir(dirPath: string, source: WorkflowTrustSource): boolean;
  /** Assert a config or runtime file path is allowed and read it (returns undefined if absent). */
  readOptionalConfigFile(filePath: string): string | undefined;
}

const workflowReadPortStorage = new AsyncLocalStorage<WorkflowReadPort>();

export function withWorkflowReadPort<T>(port: WorkflowReadPort, action: () => T): T {
  return workflowReadPortStorage.run(port, action);
}

export function getWorkflowReadPort(): WorkflowReadPort | undefined {
  return workflowReadPortStorage.getStore();
}
