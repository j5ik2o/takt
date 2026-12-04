import { lstatSync, statSync, type BigIntStats } from 'node:fs';
import { dirname } from 'node:path';
import {
  parseCanonicalPath,
  realpathNative,
  type ParsedCanonicalPath,
} from '../../shared/utils/pathBoundary.js';
import type { StagedAgyHookDir } from './hooks.js';
import type { AgyAddDir } from './settings.js';

export function hasSameIdentity(expected: BigIntStats, actual: BigIntStats): boolean {
  return expected.ino > 0n && expected.dev > 0n
    && expected.dev === actual.dev && expected.ino === actual.ino
    && expected.birthtimeNs > 0n && expected.birthtimeNs === actual.birthtimeNs
    && expected.isDirectory() === actual.isDirectory()
    && expected.isFile() === actual.isFile();
}

interface ResolvedDirectory {
  readonly path: string;
  readonly stat: BigIntStats;
  readonly shape: ParsedCanonicalPath;
}

function resolveDirectory(input: string): ResolvedDirectory {
  try {
    const path = realpathNative(input);
    const stat = lstatSync(path, { bigint: true });
    const shape = parseCanonicalPath(path);
    if (!stat.isDirectory() || !hasSameIdentity(stat, statSync(input, { bigint: true }))) {
      throw new Error('Directory identity is unavailable');
    }
    if (shape === null || shape.segments.some((segment) => segment.length === 0)) {
      throw new Error('Canonical directory cannot be parsed');
    }
    return { path, stat, shape };
  } catch (cause) {
    throw new Error(`agy sandbox hook could not resolve directory: ${input}`, { cause });
  }
}

function isSameOrDescendant(target: ParsedCanonicalPath, root: ParsedCanonicalPath): boolean {
  const normalize = (segment: string): string => target.platform === 'win32' ? segment.toUpperCase() : segment;
  return target.rootKey === root.rootKey
    && target.segments.length >= root.segments.length
    && root.segments.every((segment, index) => {
      const candidate = target.segments[index];
      return candidate !== undefined && normalize(candidate) === normalize(segment);
    });
}

function resolveAncestors(directory: ResolvedDirectory): ResolvedDirectory[] {
  const ancestors = [directory];
  for (let path = directory.path; dirname(path) !== path;) {
    path = dirname(path);
    ancestors.push(resolveDirectory(path));
  }
  return ancestors;
}

export function guardHookBoundary(
  cwd: string,
  addDirs: readonly AgyAddDir[],
  staged: StagedAgyHookDir,
): () => void {
  const isOwnStaging = (source: AgyAddDir['sources'][number]): boolean =>
    source.kind === 'staging' && source.hook === staged;
  const hookArg = addDirs.find((entry) => entry.sources.some(isOwnStaging));
  if (hookArg?.path !== staged.hookDir) {
    throw new Error('agy sandbox hook staging origin does not match its invocation directory');
  }
  const hook = resolveDirectory(hookArg.path);
  if (hook.path !== staged.hookDir || !hasSameIdentity(staged.identity, hook.stat)) {
    throw new Error('agy sandbox hook directory identity changed after staging');
  }
  const hookAncestors = resolveAncestors(hook);
  const roots = [cwd, ...addDirs
    .filter((entry) => entry !== hookArg || entry.sources.some((source) => !isOwnStaging(source)))
    .map((entry) => entry.path)];
  const protectedDirs = roots.map((input) => ({ input, root: resolveDirectory(input) }));
  const checkedAncestors = [...hookAncestors];
  for (const { root } of protectedDirs) {
    if (isSameOrDescendant(hook.shape, root.shape)
      || hookAncestors.some((ancestor) => hasSameIdentity(ancestor.stat, root.stat))) {
      throw new Error(`agy sandbox hook directory is inside a protected directory: ${root.path}`);
    }
    // Compare Windows paths only within a drive and volume whose identities can be corroborated.
    if (hook.shape.platform === 'win32') {
      const ancestors = resolveAncestors(root);
      if (!/^[A-Z]:$/u.test(hook.shape.rootKey)
        || hook.shape.rootKey !== root.shape.rootKey
        || [...ancestors, ...hookAncestors].some((ancestor) => ancestor.stat.dev !== hook.stat.dev)) {
        throw new Error('agy sandbox hook cannot establish Windows directory identity across roots');
      }
      checkedAncestors.push(...ancestors.slice(1));
    } else if (hookAncestors.some((ancestor) => ancestor.stat.dev === root.stat.dev)) {
      const parent = resolveDirectory(dirname(root.path));
      if (parent.stat.dev !== root.stat.dev) {
        throw new Error('agy sandbox hook cannot establish directory identity across a mount boundary');
      }
      checkedAncestors.push(parent);
    }
  }

  return (): void => {
    for (const { input, root } of protectedDirs) {
      assertUnchanged(input, root);
    }
    for (const original of checkedAncestors) {
      assertUnchanged(original.path, original);
    }
  };
}

function assertUnchanged(input: string, original: ResolvedDirectory): void {
  const current = resolveDirectory(input);
  if (current.path !== original.path || !hasSameIdentity(original.stat, current.stat)) {
    throw new Error(`agy sandbox hook directory identity changed before spawning: ${input}`);
  }
}
