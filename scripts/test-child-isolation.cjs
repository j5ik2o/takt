/**
 * Carries the real-TAKT fs guard and the isolation markers into every child a
 * test starts (#124).
 *
 * The Vitest parent installs this before any worker exists, and children load
 * it again through NODE_OPTIONS. Each process protects the real TAKT
 * directories, and every spawn path re-adds the preload and the markers when a
 * test clears NODE_OPTIONS or passes an environment of its own, so a child
 * cannot drop the guard or pass for a normal launch. A marker the caller sets,
 * even to '', is kept: that is how a test launches a child as a user would.
 * Non-Node children get the markers but no fs guard.
 */
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const workerThreads = require('node:worker_threads');
const { detectRealUserTaktDirectories, installRealUserHomeFsGuard, protectDirectory } = require('./real-user-home-guard.cjs');

const childIsolationPreload = __filename;
const preloadOption = `--require=${JSON.stringify(childIsolationPreload)}`;
const MARKERS = ['TEST_USER_ISOLATION_ROOT', 'TEST_USER_ISOLATION_ORIGINAL_HOME', 'TEST_USER_ISOLATION_ORIGINAL_TAKT_CONFIG_DIR'];
const installed = Symbol.for('takt.testChildIsolation');

function withChildIsolationEnv(env) {
  const next = { ...env };
  for (const key of MARKERS) {
    if (next[key] === undefined && process.env[key] !== undefined) next[key] = process.env[key];
  }
  const options = next.NODE_OPTIONS ?? '';
  next.NODE_OPTIONS = options.includes(preloadOption) ? options : `${preloadOption} ${options}`.trimEnd();
  return next;
}

function envFromPairs(pairs) {
  // Skip the first character: Windows keeps per-drive entries such as "=C:=C:\\".
  return Object.fromEntries(pairs.map((pair) => {
    const separator = pair.indexOf('=', 1);
    return [pair.slice(0, separator), pair.slice(separator + 1)];
  }));
}

/** The same overload checks Node applies, so an invalid call still fails in Node. */
function isPlainOptions(value, nullAllowed) {
  return value === undefined || (value === null ? nullAllowed : typeof value === 'object' && !Array.isArray(value));
}

function installChildIsolation() {
  if (globalThis[installed]) return;
  globalThis[installed] = true;
  for (const directory of detectRealUserTaktDirectories(process.env.TEST_USER_ISOLATION_ORIGINAL_HOME)) protectDirectory(directory);
  // A config dir the developer exported is real too.
  if (process.env.TEST_USER_ISOLATION_ORIGINAL_TAKT_CONFIG_DIR) protectDirectory(process.env.TEST_USER_ISOLATION_ORIGINAL_TAKT_CONFIG_DIR);
  installRealUserHomeFsGuard();
  process.env.NODE_OPTIONS = withChildIsolationEnv(process.env).NODE_OPTIONS;

  // spawn, exec, execFile, and fork, including their promisified forms, start here.
  const originalSpawn = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function (options) {
    const env = withChildIsolationEnv(envFromPairs(options.envPairs));
    return originalSpawn.call(this, { ...options, envPairs: Object.entries(env).map(([key, value]) => `${key}=${value}`) });
  };

  for (const method of ['spawnSync', 'execFileSync']) {
    const original = childProcess[method];
    childProcess[method] = function (file, args, options) {
      const hasArgs = Array.isArray(args) || args === undefined || args === null;
      const supplied = hasArgs ? options : args;
      if (typeof file !== 'string' || (!hasArgs && typeof args !== 'object') || !isPlainOptions(supplied, method === 'execFileSync')) {
        return original.apply(this, arguments);
      }
      const env = withChildIsolationEnv(supplied?.env ?? process.env);
      return original.call(this, file, hasArgs ? args : [], { ...supplied, env });
    };
  }

  const originalExecSync = childProcess.execSync;
  childProcess.execSync = function (command, options) {
    if (!isPlainOptions(options, true)) return originalExecSync.apply(this, arguments);
    return originalExecSync.call(this, command, { ...options, env: withChildIsolationEnv(options?.env ?? process.env) });
  };

  const OriginalWorker = workerThreads.Worker;
  workerThreads.Worker = class extends OriginalWorker {
    constructor(filename, options) {
      // A worker thread has its own node:fs; NODE_OPTIONS alone does not preload into it.
      const suppliedExecArgv = options?.execArgv;
      const canPreload = options !== null && (suppliedExecArgv === undefined || Array.isArray(suppliedExecArgv));
      const execArgv = suppliedExecArgv ?? process.execArgv;
      const env = options?.env;
      super(filename, canPreload ? {
        ...options,
        execArgv: execArgv.includes(childIsolationPreload) ? execArgv : ['--require', childIsolationPreload, ...execArgv],
        ...(env !== null && typeof env === 'object' ? { env: withChildIsolationEnv(env) } : {}),
      } : options);
    }
  };
  syncBuiltinESMExports();
}

module.exports = { installChildIsolation, withChildIsolationEnv, childIsolationPreload };

if (process.env.NODE_OPTIONS?.includes(preloadOption) || process.execArgv.includes(childIsolationPreload)) {
  installChildIsolation();
}
