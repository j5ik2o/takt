import * as path from 'node:path';
import {
  isCanonicalPathInside,
  isMissingLikePathError,
  realpathNative,
  type PathPlatform,
} from '../../shared/utils/pathBoundary.js';
import { createFrozenMcpPathScope, createMcpPathScope, McpPathScopeError } from './scope/pathScope.js';

export interface FrozenMcpRoot {
  readonly kind: 'frozen-mcp-root';
  readonly path: string;
}

export type AllowedMcpRoot = string | FrozenMcpRoot;

export type McpRootPathApi = Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>;

function platformOf(paths: McpRootPathApi): PathPlatform {
  return paths.sep === '\\' ? 'win32' : 'posix';
}

export function isFrozenMcpRoot(value: unknown): value is FrozenMcpRoot {
  return typeof value === 'object'
    && value !== null
    && (value as { kind?: unknown }).kind === 'frozen-mcp-root'
    && typeof (value as { path?: unknown }).path === 'string';
}

export function freezeMcpRoot(root: AllowedMcpRoot): FrozenMcpRoot {
  if (isFrozenMcpRoot(root)) {
    return root;
  }
  return Object.freeze({
    kind: 'frozen-mcp-root',
    path: realpathNative(root),
  });
}

export function mcpRootPath(root: AllowedMcpRoot): string {
  return isFrozenMcpRoot(root) ? root.path : root;
}

export function isInsideDirectory(
  target: string,
  root: string,
  paths: McpRootPathApi = path,
): boolean {
  return isCanonicalPathInside(target, root, platformOf(paths));
}

export function isPathAllowedByFrozenMcpRoot(
  target: string,
  allowedProjectRoot: FrozenMcpRoot,
): boolean {
  try {
    return isCanonicalPathInside(realpathNative(target), allowedProjectRoot.path);
  } catch (error) {
    if (error instanceof McpPathScopeError || isMissingLikePathError(error)) return false;
    throw error;
  }
}

export function assertCwdAllowedByFrozenMcpRoot(
  cwd: string,
  allowedProjectRoot: FrozenMcpRoot,
): void {
  createFrozenMcpPathScope(allowedProjectRoot.path).assertCwdAllowed(cwd);
}

export function isPathAllowedByMcpRoot(
  target: string,
  allowedProjectRoot: AllowedMcpRoot | undefined,
): boolean {
  if (allowedProjectRoot === undefined) {
    return true;
  }
  if (isFrozenMcpRoot(allowedProjectRoot)) {
    return isPathAllowedByFrozenMcpRoot(target, allowedProjectRoot);
  }
  try {
    return createMcpPathScope(allowedProjectRoot).isPathInside(target);
  } catch (error) {
    if (error instanceof McpPathScopeError) return false;
    throw error;
  }
}

export function assertCwdAllowedByMcpRoot(
  cwd: string,
  allowedProjectRoot: AllowedMcpRoot | undefined,
): void {
  if (allowedProjectRoot === undefined) {
    return;
  }
  if (isFrozenMcpRoot(allowedProjectRoot)) {
    assertCwdAllowedByFrozenMcpRoot(cwd, allowedProjectRoot);
    return;
  }
  createMcpPathScope(allowedProjectRoot).assertCwdAllowed(cwd);
}
