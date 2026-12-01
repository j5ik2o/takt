// Fourth check for scripts/check-takt-runtime.sh, issue #259.
//
// The supervisor process owns the inspection child and the process
// observation helper. It starts the clock before any resource is acquired,
// bounds module loading, both owner reads, the IPC probe and the helper with
// one deadline, and reaps only the processes it launched. The inspection
// child owns the path snapshot, the record reads and the decision; it never
// writes. Public output is one safe line: raw records, exceptions, command
// lines and capabilities never reach it.
//
// The selected directory follows the runtime rule: an explicit non-empty
// TAKT_CONFIG_DIR, otherwise the effective HOME plus .takt. A relative value
// keeps its components and is anchored to the startup cwd, so a symlink is
// followed before a later `..` is applied.

import { spawn } from 'node:child_process';
import {
  closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';

const SELF = fileURLToPath(import.meta.url);
const INSPECTION_BUDGET_MS = 4750;
const HARD_BUDGET_MS = 5000;
const OBSERVATION_TIMEOUT_MS = 1500;
const MAX_OUTPUT_BYTES = 4096;
const QUIET_AFTER_EXIT_MS = 100;
const TIMER_INTERVAL_MS = 20;
const CHILD_VERDICTS = new Set([
  'absent', 'stale', 'ready',
  'unknown', 'changed', 'reread-error', 'unverifiable',
  'invalid-entry', 'wrong-installation', 'ipc-unconfirmed',
]);

function emit(line) {
  process.stdout.write(`${line}\n`);
  process.exitCode = line.startsWith('ok: ') ? 0 : 1;
}

function escapeText(value) {
  let escaped = '';
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code === 0x09) escaped += '\\t';
    else if (code === 0x0a) escaped += '\\n';
    else if (code === 0x0d) escaped += '\\r';
    else if (code < 0x20 || code === 0x7f) escaped += `\\x${code.toString(16).padStart(2, '0')}`;
    else escaped += character;
  }
  return escaped;
}

// The supervisor owns the observation command. Unlike the daemon's managed
// process path, a deadline can stop the helper directly and wait for its
// close inside the same cleanup budget.
function createBoundedCommand() {
  let active = null;
  return {
    // A helper that outlived the cleanup budget would otherwise hold a live
    // handle and keep the supervisor's event loop alive past its own exit.
    release() {
      const child = active;
      active = null;
      if (child === null) return;
      try { child.stdout?.destroy(); } catch { /* already closed */ }
      try { child.unref(); } catch { /* already gone */ }
    },
    run(request, options) {
      return new Promise((resolve) => {
        let child;
        try {
          child = spawn(request.executable, [...request.args], {
            cwd: request.cwd,
            env: { ...request.env },
            shell: false,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
            detached: process.platform !== 'win32',
          });
        } catch {
          resolve({ code: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false });
          return;
        }
        active = child;

        const chunks = [];
        let size = 0;
        let truncated = false;
        let finished = false;
        let timer;
        const stop = () => {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        };
        const onAbort = () => stop();
        const finish = (code, signal) => {
          if (finished) return;
          finished = true;
          if (active === child) active = null;
          clearTimeout(timer);
          options.signal.removeEventListener('abort', onAbort);
          try { child.stdout?.destroy(); } catch { /* already closed */ }
          resolve({ code, signal, stdout: Buffer.concat(chunks), stderr: Buffer.alloc(0), truncated });
        };

        options.signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(stop, Math.max(0, options.timeoutMs));
        child.stdout?.on('error', () => {});
        child.stdout?.on('data', (chunk) => {
          const keep = Math.min(Math.max(0, request.maxOutputBytes - size), chunk.length);
          if (keep > 0) {
            chunks.push(Buffer.from(chunk.subarray(0, keep)));
            size += keep;
          }
          if (keep < chunk.length) {
            truncated = true;
            stop();
          }
        });
        child.on('error', () => finish(null, null));
        child.on('close', (code, signal) => finish(code, signal));
        if (options.signal.aborted) onAbort();
      });
    },
  };
}

async function observe(pid, startTime, root, signal, timeoutMs, command) {
  const module = await import(pathToFileURL(join(root, 'dist/infra/daemon/process.js')).href);
  const result = await module.observeProcess({ pid, startTime }, { signal, timeoutMs }, command);
  return result.kind;
}

async function supervise(root) {
  if (typeof root !== 'string' || root === '') {
    emit('NG: initialization-failed');
    return;
  }

  const selected = process.env.TAKT_CONFIG_DIR || join(homedir(), '.takt');
  const requested = isAbsolute(selected) ? selected : process.cwd() + sep + selected;
  const start = performance.now();
  const inspectionEnd = start + INSPECTION_BUDGET_MS;
  const hardEnd = start + HARD_BUDGET_MS;

  let child;
  try {
    child = spawn(process.execPath, [SELF, '--inspect', root, requested], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  } catch {
    emit('NG: initialization-failed');
    return;
  }

  let settled = false;
  let failure;
  let exitState = null;
  let eof = false;
  let buffer = '';
  let outputBytes = 0;
  let verdict = null;
  let observation = null;
  let observing = false;
  let lastDataAt = performance.now();
  const abort = new AbortController();
  const observationCommand = createBoundedCommand();

  function waitForExit(milliseconds) {
    return new Promise((resolve) => {
      if (exitState !== null) {
        resolve(true);
        return;
      }
      if (milliseconds <= 0) {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        child.off('exit', onExit);
        resolve(false);
      }, milliseconds);
      function onExit() {
        clearTimeout(timer);
        resolve(true);
      }
      child.once('exit', onExit);
    });
  }

  async function finish() {
    if (settled) return;
    settled = true;
    clearInterval(timer);
    abort.abort();

    let cleanupFailed = false;
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        cleanupFailed = true;
      }
    }
    if (!await waitForExit(hardEnd - performance.now())) cleanupFailed = true;
    if (observation !== null) {
      let timer;
      const settledObservation = await Promise.race([
        observation.then(() => true, () => true),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, hardEnd - performance.now()));
        }),
      ]);
      clearTimeout(timer);
      if (!settledObservation) cleanupFailed = true;
    }
    try { child.stdin?.end(); } catch { cleanupFailed = true; }
    try { child.stdin?.destroy(); } catch { cleanupFailed = true; }
    try { child.stdout?.destroy(); } catch { cleanupFailed = true; }

    if (cleanupFailed) {
      failure = 'cleanup-unconfirmed';
      // Never let a child that outlived the budget keep this process alive:
      // drop the handles after the single line is the only remaining output.
      try { child.unref(); } catch { /* already gone */ }
      observationCommand.release();
    }
    if (failure !== undefined) {
      emit(`NG: ${failure}`);
      return;
    }
    if (verdict === null) {
      emit('NG: child-error');
      return;
    }
    if (verdict.verdict === 'ready') {
      emit(`ok: ready pid=${verdict.owner.pid} start=${escapeText(verdict.owner.startTime)} entry=${escapeText(verdict.owner.cliPath)}`);
    } else if (verdict.verdict === 'absent' || verdict.verdict === 'stale') {
      emit(`ok: ${verdict.verdict}`);
    } else {
      emit(`NG: ${verdict.verdict}`);
    }
  }

  function fail(reason) {
    if (settled || failure !== undefined) return;
    failure = reason;
    void finish();
  }

  function handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      fail('invalid-output');
      return;
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      fail('invalid-output');
      return;
    }
    if (message.type === 'observe') {
      if (verdict !== null || observing) {
        fail('invalid-output');
        return;
      }
      if (!Number.isSafeInteger(message.pid) || message.pid <= 0
        || typeof message.startTime !== 'string' || message.startTime === '') {
        fail('invalid-output');
        return;
      }
      observing = true;
      const remaining = inspectionEnd - performance.now();
      // When the helper would overlap the outer deadline, let the outer abort
      // stop it first. The extra window only orders the two timers; the parent
      // still ends inspection at the same 4.75 s and cleans up by 5 s.
      const timeoutMs = remaining <= OBSERVATION_TIMEOUT_MS
        ? Math.max(1, remaining + 50)
        : OBSERVATION_TIMEOUT_MS;
      observation = observe(message.pid, message.startTime, root, abort.signal, timeoutMs, observationCommand)
        .then((kind) => {
          observing = false;
          if (settled) return;
          if (child.stdin?.writable) {
            child.stdin.end(`${JSON.stringify({ type: 'observation', kind })}\n`);
          }
        }, () => {
          observing = false;
          if (settled) return;
          if (child.stdin?.writable) {
            child.stdin.end(`${JSON.stringify({ type: 'observation', kind: 'unknown' })}\n`);
          }
        });
      return;
    }
    if (message.type === 'result') {
      if (verdict !== null || typeof message.verdict !== 'string' || !CHILD_VERDICTS.has(message.verdict)) {
        fail('invalid-output');
        return;
      }
      if (message.verdict === 'ready') {
        const owner = message.owner;
        if (owner === null || typeof owner !== 'object'
          || !Number.isSafeInteger(owner.pid) || owner.pid <= 0
          || typeof owner.startTime !== 'string' || owner.startTime === ''
          || typeof owner.cliPath !== 'string' || owner.cliPath === '') {
          fail('invalid-output');
          return;
        }
        verdict = { verdict: 'ready', owner: { pid: owner.pid, startTime: owner.startTime, cliPath: owner.cliPath } };
      } else {
        verdict = { verdict: message.verdict };
      }
      return;
    }
    fail('invalid-output');
  }

  // A child that exits while a response is being written must not surface as an
  // unhandled stream error; the verdict and exit checks below own the result.
  child.stdin.on('error', () => {});
  child.stdout.on('error', () => {});
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (settled) return;
    lastDataAt = performance.now();
    outputBytes += Buffer.byteLength(chunk, 'utf8');
    if (outputBytes > MAX_OUTPUT_BYTES) {
      fail('invalid-output');
      return;
    }
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      handleLine(line);
      if (settled) return;
    }
  });
  child.stdout.on('end', () => {
    eof = true;
    maybeComplete();
  });
  child.on('error', () => {
    if (settled) return;
    exitState = { code: null, signal: null };
    fail(verdict === null && outputBytes === 0 ? 'initialization-failed' : 'child-error');
  });
  child.on('exit', (code, signal) => {
    exitState = { code, signal };
    lastDataAt = performance.now();
    maybeComplete();
  });

  function maybeComplete() {
    if (settled || failure !== undefined) return;
    if (exitState === null || !eof) return;
    if (performance.now() >= inspectionEnd) {
      fail('deadline');
      return;
    }
    if (buffer.length > 0) {
      fail('invalid-output');
      return;
    }
    if (exitState.code !== 0) {
      fail('child-error');
      return;
    }
    if (verdict === null) {
      fail('child-error');
      return;
    }
    void finish();
  }

  const timer = setInterval(() => {
    if (settled) return;
    const now = performance.now();
    if (now >= inspectionEnd) {
      fail('deadline');
      return;
    }
    if (exitState !== null && !eof && now - lastDataAt >= QUIET_AFTER_EXIT_MS) {
      fail('output-held');
    }
  }, TIMER_INTERVAL_MS);
}

function id(stat) {
  return [stat.dev, stat.ino];
}

function canReadRoot() {
  try {
    lstatSync(sep);
    return true;
  } catch {
    return false;
  }
}

function snapshot(requested, startupDirectory) {
  // Keep the requested components for the kernel: `relative` would collapse a
  // `..` before the symlink is followed, which is the case this check exists for.
  // Start at / so every existing component is recorded. A read-restricted caller
  // (for example Node's permission model) falls back to the startup cwd when the
  // requested path is under it; other outside paths are unverifiable.
  const prefix = startupDirectory.endsWith(sep) ? startupDirectory : startupDirectory + sep;
  const insideStartup = requested === startupDirectory || requested.startsWith(prefix);
  let base;
  let components;
  if (requested === startupDirectory) {
    base = startupDirectory;
    components = [];
  } else if (canReadRoot()) {
    base = sep;
    components = requested.split(sep).filter((component) => component !== '' && component !== '.');
  } else if (insideStartup) {
    base = startupDirectory;
    components = requested.slice(prefix.length).split(sep);
  } else {
    throw new Error('Cannot resolve a path outside the readable startup directory');
  }

  let canonical = base;
  const missing = [];
  const chain = [];
  for (const component of components) {
    if (!component || component === '.') continue;
    if (component === '..') {
      if (missing.length > 0) throw new Error('Cannot traverse a missing component');
      canonical = realpathSync.native(join(canonical, '..'));
      continue;
    }
    if (missing.length > 0) {
      missing.push(component);
      continue;
    }
    const candidate = join(canonical, component);
    let entry;
    try {
      entry = lstatSync(candidate, { bigint: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      chain.push([candidate, null]);
      missing.push(component);
      continue;
    }
    canonical = realpathSync.native(candidate);
    const target = statSync(canonical, { bigint: true });
    if (!target.isDirectory()) throw new Error('Path component is not a directory');
    chain.push([candidate, id(entry), canonical, id(target)]);
  }
  return { canonical, id: id(statSync(canonical, { bigint: true })), chain, missing: missing.length > 0 };
}

function askObservation(pid, startTime) {
  writeSync(1, `${JSON.stringify({ type: 'observe', pid, startTime })}\n`);
  let raw;
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    return 'unknown';
  }
  for (const line of raw.split('\n')) {
    if (line === '') continue;
    try {
      const message = JSON.parse(line);
      if (message?.type === 'observation' && (message.kind === 'alive' || message.kind === 'dead' || message.kind === 'unknown')) {
        return message.kind;
      }
    } catch {
      return 'unknown';
    }
    return 'unknown';
  }
  return 'unknown';
}

async function inspect(root, requested) {
  const build = realpathSync(root);
  const startupDirectory = process.cwd();
  const first = snapshot(requested, startupDirectory);
  let owner;
  let entry;

  if (!first.missing) {
    entry = realpathSync(join(build, 'dist/app/daemon/index.js'));
    const rel = relative(build, entry);
    if (!statSync(entry).isFile() || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
      return { verdict: 'invalid-entry' };
    }
    const { readDaemonOwner } = await import(pathToFileURL(join(build, 'dist/infra/daemon/owner.js')).href);
    const { isConversationIpcReady } = await import(pathToFileURL(join(build, 'dist/features/daemon/conversationReadiness.js')).href);
    const descriptor = openSync(first.canonical, 'r');
    try {
      if (!same(id(fstatSync(descriptor, { bigint: true })), first.id)) return { verdict: 'changed' };
      process.chdir(first.canonical);
      if (!same(id(statSync('.', { bigint: true })), first.id)) return { verdict: 'changed' };
      owner = await readDaemonOwner('.');
    } finally {
      closeSync(descriptor);
    }

    let result = 'absent';
    if (owner !== undefined) {
      try {
        const observation = askObservation(owner.pid, owner.identity.startTime);
        if (observation === 'dead') result = 'stale';
        else if (observation !== 'alive') result = 'unknown';
        else if (owner.cliPath !== entry) result = 'wrong-installation';
        else result = await isConversationIpcReady(first.canonical, owner, '.') ? 'ready' : 'ipc-unconfirmed';
      } catch {
        result = 'unknown';
      }
    }

    try {
      if (!same(owner, await readDaemonOwner('.'))) result = 'changed';
    } catch {
      result = 'reread-error';
    }
    try {
      if (!same(first, snapshot(requested, startupDirectory))) return { verdict: 'changed' };
    } catch {
      return { verdict: 'changed' };
    }
    if (result === 'ready') {
      return { verdict: 'ready', owner: { pid: owner.pid, startTime: owner.identity.startTime, cliPath: owner.cliPath } };
    }
    return { verdict: result };
  }

  try {
    if (!same(first, snapshot(requested, startupDirectory))) return { verdict: 'changed' };
  } catch {
    return { verdict: 'changed' };
  }
  return { verdict: 'absent' };
}

async function inspectMain(root, requested) {
  let result;
  try {
    result = await inspect(root, requested);
  } catch {
    result = { verdict: 'unverifiable' };
  }
  try {
    writeSync(1, `${JSON.stringify({ type: 'result', ...result })}\n`);
  } catch {
    // The supervisor already stopped reading; its deadline or held-output
    // result is the one that gets reported.
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === '--inspect') {
  await inspectMain(rest[0], rest[1]);
} else if (mode === '--root') {
  await supervise(rest[0]);
} else {
  process.stderr.write('usage: check-takt-runtime-daemon.mjs --root DIR\n');
  process.exitCode = 2;
}
