/**
 * Keeps a test process away from the developer's real TAKT directory (#124).
 *
 * Vitest marks its processes with VITEST, and scripts/test-user-isolation.mjs
 * marks every process below an isolated run with TEST_USER_ISOLATION_ROOT. Such
 * a process must name its TAKT_CONFIG_DIR, and the directory must not reach the
 * account's `~/.takt`, the one the run started with, or, outside an isolated
 * run, `.takt` of the current HOME. A normal launch has neither marker and keeps
 * the usual TAKT_CONFIG_DIR / `~/.takt` resolution.
 */
// eslint-disable-next-line @typescript-eslint/no-restricted-imports, no-restricted-syntax -- see the require below.
import { createRequire } from 'node:module';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

// Loaded through require so that a test mocking node:fs cannot steer the guard or see its calls.
// Sync fs runs only in a test process (isTestProcess); a normal daemon or MCP launch never reaches it.
// eslint-disable-next-line no-restricted-syntax -- test processes only, as above.
const { readlinkSync, realpathSync } = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');

// Same names as scripts/test-user-isolation.mjs, which cannot be imported from src.
const ISOLATION_ROOT_ENV = 'TEST_USER_ISOLATION_ROOT';
const ORIGINAL_HOME_ENV = 'TEST_USER_ISOLATION_ORIGINAL_HOME';
const ORIGINAL_TAKT_CONFIG_DIR_ENV = 'TEST_USER_ISOLATION_ORIGINAL_TAKT_CONFIG_DIR';

/** The OS gives up on a symlink chain at about this depth (ELOOP). */
const MAX_SYMLINK_HOPS = 40;

export class TestConfigDirectoryRefusedError extends Error {}

export function isTestProcess(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.VITEST) || Boolean(env[ISOLATION_ROOT_ENV]);
}

/** Path separators of this platform: a backslash is part of a file name on POSIX. */
const SEPARATORS = sep === '\\' ? /[\\/]+/ : /\/+/;

/**
 * Resolve a path the way a write through it would: follow every existing
 * component's symlink, including a dangling one, before applying the next `..`,
 * and keep a missing tail as written.
 */
function resolveForWrite(path: string, hops = 0): string {
  // Not path.resolve(): it would apply `..` before the symlink in front of it is followed.
  const absolute = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  try {
    return realpathSync.native(absolute);
  } catch {
    // Walk the components for a path whose tail does not exist yet.
  }
  const { root } = parse(absolute);
  let current = root;
  for (const segment of absolute.slice(root.length).split(SEPARATORS)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, segment);
    try {
      current = realpathSync.native(next);
    } catch {
      let target: string | undefined;
      try {
        target = hops < MAX_SYMLINK_HOPS ? readlinkSync(next, 'utf-8') : undefined;
      } catch {
        target = undefined;
      }
      current = target === undefined ? next : resolveForWrite(isAbsolute(target) ? target : `${current}${sep}${target}`, hops + 1);
    }
  }
  return current;
}

function isWithinOrEqual(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function protectedTaktDirectories(env: NodeJS.ProcessEnv): string[] {
  const homes: string[] = [];
  try {
    homes.push(userInfo().homedir);
  } catch {
    // No account database entry (some containers): the environment is all there is.
  }
  const originalHome = env[ORIGINAL_HOME_ENV];
  if (originalHome) homes.push(originalHome);
  // Below an isolated run the original HOME is recorded above, and HOME is the
  // run's or a fixture's. Without one, HOME is the user's own.
  if (!env[ISOLATION_ROOT_ENV]) {
    for (const home of [env.HOME, env.USERPROFILE]) if (home) homes.push(home);
  }
  const directories = homes.map((home) => join(home, '.takt'));
  const originalConfigDirectory = env[ORIGINAL_TAKT_CONFIG_DIR_ENV];
  if (originalConfigDirectory) directories.push(originalConfigDirectory);
  return directories.map((directory) => resolveForWrite(directory));
}

/** Return `directory` when a test process may use it as the TAKT config directory. */
export function assertTestConfigDirectory(directory: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (directory === undefined || directory === '') {
    throw new TestConfigDirectoryRefusedError(
      'Refusing to use the TAKT config directory in a test process: TAKT_CONFIG_DIR is not set. '
      + 'Point it at a temporary directory.',
    );
  }
  const candidates = [resolve(directory), resolveForWrite(directory)];
  for (const protectedDirectory of protectedTaktDirectories(env)) {
    if (candidates.some((candidate) => isWithinOrEqual(protectedDirectory, candidate))) {
      throw new TestConfigDirectoryRefusedError(
        `Refusing to use the TAKT config directory "${directory}" in a test process: it reaches the protected TAKT directory `
        + `"${protectedDirectory}". Point TAKT_CONFIG_DIR at a temporary directory.`,
      );
    }
  }
  return directory;
}

/** The global config directory: TAKT_CONFIG_DIR or `~/.takt`, and in a test process a permitted TAKT_CONFIG_DIR only. */
export function resolveGlobalConfigDirectory(configured: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (isTestProcess(env)) return assertTestConfigDirectory(configured, env);
  return configured || join(homedir(), '.takt');
}
