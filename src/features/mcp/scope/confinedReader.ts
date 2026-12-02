import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type BigIntStats,
  type Dirent,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export type ConfinedReadErrorCode =
  | 'PATH_NOT_ALLOWED'
  | 'NOT_FOUND'
  | 'NOT_REGULAR_FILE'
  | 'FILE_TOO_LARGE';

export class ConfinedReadError extends Error {
  readonly code: ConfinedReadErrorCode;

  constructor(code: ConfinedReadErrorCode, message: string) {
    super(message);
    this.name = 'ConfinedReadError';
    this.code = code;
  }
}

export type AllowedRootKind = 'project' | 'user' | 'repertoire' | 'builtin' | 'config' | 'resource';

export interface AllowedRoot {
  readonly canonicalRoot: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly kind: AllowedRootKind;
  readonly label?: string;
}

export interface ConfinedReaderHooks {
  readonly beforeOpen?: (targetPath: string) => void;
  readonly afterOpen?: (targetPath: string, fd: number) => void;
  readonly afterFstat?: (targetPath: string, fd: number, stat: BigIntStats) => void;
}

export interface ConfinedReadResult {
  readonly content: string;
  readonly canonicalPath: string;
  readonly root: AllowedRoot;
}

export interface ConfinedDirectoryEntry {
  readonly name: string;
  readonly path: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
}

interface VerifiedPath {
  readonly root: AllowedRoot;
  readonly canonicalPath: string;
  readonly stat: BigIntStats;
  readonly ancestors: readonly { readonly path: string; readonly dev: bigint; readonly ino: bigint }[];
}

const READ_CHUNK_BYTES = 64 * 1024;

function hasControlChar(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertPosixPlatform(): void {
  if (process.platform === 'win32') {
    throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Confined reading is not supported on Windows');
  }
}

/** Stage 0: Input sanitization with 0 FS I/O. */
export function assertCleanPathInput(input: string): void {
  if (input.length === 0 || input.trim().length === 0 || hasControlChar(input)) {
    throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Path contains forbidden characters or is empty');
  }
}

/** Logical subpath check without startsWith prefix bugs or ..foo false positives. */
export function isLogicalSubpath(rel: string): boolean {
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function splitPathSegments(absolutePath: string): string[] {
  return absolutePath.split(sep).filter((segment) => segment.length > 0);
}

function errorCodeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function safeLstat(targetPath: string): BigIntStats | undefined {
  try {
    return lstatSync(targetPath, { bigint: true });
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Path cannot be inspected');
  }
}

/**
 * Stage 1: Validate an anchor root (such as projectRoot, globalConfigDir, or builtinRoot).
 * Returns undefined if the anchor does not exist; throws PATH_NOT_ALLOWED if unreadable or non-directory.
 */
export function resolveAnchorRoot(
  rootPath: string,
  kind: AllowedRootKind,
  label?: string,
): AllowedRoot | undefined {
  assertPosixPlatform();
  assertCleanPathInput(rootPath);
  const resolved = resolve(rootPath);
  const initialStat = safeLstat(resolved);
  if (initialStat === undefined) {
    return undefined;
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(resolved);
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Allowed root cannot be canonicalized');
  }
  const canonicalStat = safeLstat(canonicalRoot);
  if (canonicalStat === undefined || !canonicalStat.isDirectory()) {
    throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Allowed root is not a directory');
  }
  return {
    canonicalRoot,
    dev: canonicalStat.dev,
    ino: canonicalStat.ino,
    kind,
    label,
  };
}

/**
 * Stage 1 (managed subdirectory under a validated anchor):
 * Verifies every segment from anchor down to the subdirectory has no symlinks.
 * Returns undefined when any segment is ENOENT; throws PATH_NOT_ALLOWED if any segment is a symlink.
 */
export function resolveManagedSubRoot(
  anchor: AllowedRoot,
  relativeSegments: readonly string[],
  kind: AllowedRootKind,
  label?: string,
): AllowedRoot | undefined {
  assertPosixPlatform();
  let current = anchor.canonicalRoot;
  let currentStat: BigIntStats | undefined;
  for (const segment of relativeSegments) {
    assertCleanPathInput(segment);
    if (segment === '.' || segment === '..' || segment.includes(sep) || segment.includes('/')) {
      throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Invalid root segment');
    }
    current = join(current, segment);
    const stat = safeLstat(current);
    if (stat === undefined) {
      return undefined;
    }
    if (stat.isSymbolicLink()) {
      throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Managed root directory must not be a symlink');
    }
    if (!stat.isDirectory()) {
      throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Managed root path is not a directory');
    }
    currentStat = stat;
  }
  if (currentStat === undefined) {
    return { ...anchor, kind, label: label ?? anchor.label };
  }
  return {
    canonicalRoot: current,
    dev: currentStat.dev,
    ino: currentStat.ino,
    kind,
    label,
  };
}

/**
 * Stage 2: Logical containment pre-filter.
 * Performs 0 FS I/O on the candidate file or non-existent subdirectories.
 * Only for POSIX case-insensitive FS spelling differences, checks lstatSync on the root-depth prefix.
 */
export function matchAllowedRoot(
  candidatePath: string,
  baseDir: string,
  allowedRoots: readonly AllowedRoot[],
): { readonly root: AllowedRoot; readonly relativePath: string } {
  assertPosixPlatform();
  assertCleanPathInput(candidatePath);
  const resolved = resolve(baseDir, candidatePath);

  for (const root of allowedRoots) {
    const rel = relative(root.canonicalRoot, resolved);
    if (isLogicalSubpath(rel)) {
      return { root, relativePath: rel };
    }
  }

  // Case-insensitive FS prefix check (root-depth prefix only; never touches candidate or subdirs).
  const resolvedSegments = splitPathSegments(resolved);
  for (const root of allowedRoots) {
    const rootSegments = splitPathSegments(root.canonicalRoot);
    if (resolvedSegments.length < rootSegments.length) {
      continue;
    }
    let caseMatches = true;
    for (let i = 0; i < rootSegments.length; i += 1) {
      if (rootSegments[i]!.toLowerCase() !== resolvedSegments[i]!.toLowerCase()) {
        caseMatches = false;
        break;
      }
    }
    if (!caseMatches) {
      continue;
    }
    const rootDepthPrefix = `${sep}${resolvedSegments.slice(0, rootSegments.length).join(sep)}`;
    const prefixStat = safeLstat(rootDepthPrefix);
    if (prefixStat !== undefined && prefixStat.dev === root.dev && prefixStat.ino === root.ino) {
      const remaining = resolvedSegments.slice(rootSegments.length).join(sep);
      return { root, relativePath: remaining };
    }
  }

  throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Path is outside the allowed read scope');
}

/**
 * Stage 3: Downward segment-by-segment lstat verification under a matched AllowedRoot.
 * Rejects any symlink segment (including dangling symlinks) without following it.
 */
function verifyPathSegments(
  root: AllowedRoot,
  relativePath: string,
  expectDirectory: boolean,
): VerifiedPath {
  const segments = relativePath.length === 0 ? [] : relativePath.split(sep).filter((s) => s.length > 0);
  const ancestors: { readonly path: string; readonly dev: bigint; readonly ino: bigint }[] = [
    { path: root.canonicalRoot, dev: root.dev, ino: root.ino },
  ];

  const rootCheck = safeLstat(root.canonicalRoot);
  if (rootCheck === undefined || rootCheck.isSymbolicLink() || !rootCheck.isDirectory()
    || rootCheck.dev !== root.dev || rootCheck.ino !== root.ino) {
    throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Allowed root identity changed');
  }

  let current = root.canonicalRoot;
  let lastStat: BigIntStats = rootCheck;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const isLast = i === segments.length - 1;
    current = join(current, segment);
    const stat = safeLstat(current);
    if (stat === undefined) {
      throw new ConfinedReadError('NOT_FOUND', 'Target path not found');
    }
    if (stat.isSymbolicLink()) {
      throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Symlinks are not allowed in confined read path');
    }
    if (!isLast && !stat.isDirectory()) {
      throw new ConfinedReadError('NOT_FOUND', 'Intermediate path segment is not a directory');
    }
    if (isLast && expectDirectory && !stat.isDirectory()) {
      throw new ConfinedReadError('NOT_FOUND', 'Target path is not a directory');
    }
    ancestors.push({ path: current, dev: stat.dev, ino: stat.ino });
    lastStat = stat;
  }

  return {
    root,
    canonicalPath: current,
    stat: lastStat,
    ancestors,
  };
}

function reverifyAncestors(verified: VerifiedPath): void {
  for (const ancestor of verified.ancestors) {
    const stat = safeLstat(ancestor.path);
    if (stat === undefined || stat.isSymbolicLink() || stat.dev !== ancestor.dev || stat.ino !== ancestor.ino) {
      throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Path identity changed during open');
    }
  }
}

function readAllFromFd(fd: number, maxBytes?: number): string {
  const chunks: Buffer[] = [];
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let totalBytes = 0;
  for (;;) {
    const remaining = maxBytes === undefined ? buffer.length : Math.min(buffer.length, maxBytes - totalBytes + 1);
    const bytesRead = readSync(fd, buffer, 0, remaining, null);
    if (bytesRead === 0) {
      break;
    }
    totalBytes += bytesRead;
    if (maxBytes !== undefined && totalBytes > maxBytes) {
      throw new ConfinedReadError('FILE_TOO_LARGE', `Target file exceeds ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Inspect whether a path exists inside allowedRoots without reading its contents.
 * Throws PATH_NOT_ALLOWED if outside allowedRoots or if any segment is a symlink.
 * Returns { exists: false, root } if logically inside allowedRoots and absent.
 */
export function inspectConfinedPath(
  candidatePath: string,
  baseDir: string,
  allowedRoots: readonly AllowedRoot[],
): { readonly exists: boolean; readonly canonicalPath?: string; readonly isFile?: boolean; readonly isDirectory?: boolean; readonly root: AllowedRoot } {
  const matched = matchAllowedRoot(candidatePath, baseDir, allowedRoots);
  try {
    const verified = verifyPathSegments(matched.root, matched.relativePath, false);
    return {
      exists: true,
      canonicalPath: verified.canonicalPath,
      isFile: verified.stat.isFile(),
      isDirectory: verified.stat.isDirectory(),
      root: matched.root,
    };
  } catch (error) {
    if (error instanceof ConfinedReadError && error.code === 'NOT_FOUND') {
      return { exists: false, root: matched.root };
    }
    throw error;
  }
}

/**
 * Stage 0–4: Confined file reader.
 * Opens with O_RDONLY | O_NOFOLLOW | O_NONBLOCK, verifies fstat isFile and dev/ino,
 * re-verifies ancestors after open, and reads exclusively from the verified fd.
 */
export function readConfinedFile(
  candidatePath: string,
  baseDir: string,
  allowedRoots: readonly AllowedRoot[],
  hooks?: ConfinedReaderHooks,
  options?: { readonly maxBytes?: number },
): ConfinedReadResult {
  const matched = matchAllowedRoot(candidatePath, baseDir, allowedRoots);
  const verified = verifyPathSegments(matched.root, matched.relativePath, false);

  if (!verified.stat.isFile()) {
    throw new ConfinedReadError('NOT_REGULAR_FILE', 'Target is not a regular file');
  }

  hooks?.beforeOpen?.(verified.canonicalPath);

  const openFlags = constants.O_RDONLY
    | (constants.O_NOFOLLOW ?? 0)
    | (constants.O_NONBLOCK ?? 0);

  let fd: number | undefined;
  try {
    try {
      fd = openSync(verified.canonicalPath, openFlags);
    } catch (error) {
      const code = errorCodeOf(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new ConfinedReadError('NOT_FOUND', 'Target file not found');
      }
      if (code === 'EISDIR') {
        throw new ConfinedReadError('NOT_REGULAR_FILE', 'Target is not a regular file');
      }
      throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Target file cannot be opened safely');
    }

    hooks?.afterOpen?.(verified.canonicalPath, fd);

    const fdStat = fstatSync(fd, { bigint: true });
    hooks?.afterFstat?.(verified.canonicalPath, fd, fdStat);

    if (!fdStat.isFile()) {
      throw new ConfinedReadError('NOT_REGULAR_FILE', 'Target is not a regular file');
    }

    if (options?.maxBytes !== undefined && fdStat.size > BigInt(options.maxBytes)) {
      throw new ConfinedReadError('FILE_TOO_LARGE', `Target file exceeds ${options.maxBytes} bytes`);
    }

    if (fdStat.dev !== verified.stat.dev || fdStat.ino !== verified.stat.ino) {
      throw new ConfinedReadError('PATH_NOT_ALLOWED', 'File identity changed between stat and open');
    }

    reverifyAncestors(verified);

    const content = readAllFromFd(fd, options?.maxBytes);
    return {
      content,
      canonicalPath: verified.canonicalPath,
      root: verified.root,
    };
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/**
 * List entries in a confined directory, skipping all symlinks without following them.
 */
export function listConfinedDirectory(
  dirPath: string,
  baseDir: string,
  allowedRoots: readonly AllowedRoot[],
): readonly ConfinedDirectoryEntry[] {
  const matched = matchAllowedRoot(dirPath, baseDir, allowedRoots);
  const verified = verifyPathSegments(matched.root, matched.relativePath, true);
  let dirents: Dirent[];
  try {
    dirents = readdirSync(verified.canonicalPath, { withFileTypes: true });
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return [];
    }
    throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Directory cannot be listed');
  }

  const results: ConfinedDirectoryEntry[] = [];
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) {
      continue;
    }
    const entryPath = join(verified.canonicalPath, dirent.name);
    if (dirent.isFile() || dirent.isDirectory()) {
      results.push({
        name: dirent.name,
        path: entryPath,
        isFile: dirent.isFile(),
        isDirectory: dirent.isDirectory(),
      });
    } else {
      const stat = safeLstat(entryPath);
      if (stat === undefined || stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isFile() || stat.isDirectory()) {
        results.push({
          name: dirent.name,
          path: entryPath,
          isFile: stat.isFile(),
          isDirectory: stat.isDirectory(),
        });
      }
    }
  }
  return results;
}
