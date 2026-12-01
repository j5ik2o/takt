import * as fs from 'node:fs';
import * as path from 'node:path';

export interface FrozenMcpRoot {
  readonly kind: 'frozen-mcp-root';
  readonly path: string;
}

export type AllowedMcpRoot = string | FrozenMcpRoot;

export type McpRootPathApi = Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>;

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
    path: fs.realpathSync.native(root),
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
  const relative = paths.relative(root, target);
  return relative === ''
    || (relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative));
}

export function isPathAllowedByFrozenMcpRoot(
  target: string,
  allowedProjectRoot: FrozenMcpRoot,
): boolean {
  return isInsideDirectory(fs.realpathSync.native(target), allowedProjectRoot.path);
}

export function assertCwdAllowedByFrozenMcpRoot(
  cwd: string,
  allowedProjectRoot: FrozenMcpRoot,
): void {
  if (!isPathAllowedByFrozenMcpRoot(cwd, allowedProjectRoot)) {
    throw new Error(`MCP cwd is outside the allowed project root: ${cwd}`);
  }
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
  return isInsideDirectory(fs.realpathSync.native(target), fs.realpathSync.native(allowedProjectRoot));
}

export function assertCwdAllowedByMcpRoot(
  cwd: string,
  allowedProjectRoot: AllowedMcpRoot | undefined,
): void {
  if (!isPathAllowedByMcpRoot(cwd, allowedProjectRoot)) {
    throw new Error(`MCP cwd is outside the allowed project root: ${cwd}`);
  }
}
