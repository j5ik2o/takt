import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const repo = fileURLToPath(new URL('../../../', import.meta.url));
const script = join(repo, 'scripts/check-takt-runtime.sh');
const isolatedHome = fileURLToPath(new URL('./isolated-home.cjs', import.meta.url));
const deployment = 'abc1234def5678abc1234def5678abc1234def56';

export function writeRecord(path, record) {
  writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
}

export function signalZero(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

// A descendant whose parent is gone can stay visible as a zombie after it
// exits; that counts as released, so accept it alongside a vanished PID.
export function retired(pid) {
  if (!signalZero(pid)) return true;
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return state.status === 0 && typeof state.stdout === 'string' && state.stdout.trim().startsWith('Z');
}

export function fixture(t, { traceReader = false, holdOutput = false } = {}) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'takt-runtime-259-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const root = join(work, 'install');
  const home = join(work, 'home');
  const config = join(home, '.takt');
  const entry = join(root, 'dist/app/daemon/index.js');
  const trace = join(work, 'reader-pids');
  const ipcRead = join(work, 'ipc-read');
  const holder = join(work, 'holder-pid');
  const release = join(work, 'release-holder');
  mkdirSync(config, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, 'bin'), { recursive: true });
  cpSync(join(repo, 'dist'), join(root, 'dist'), { recursive: true, mode: constants.COPYFILE_FICLONE });
  cpSync(join(repo, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, 'bin/takt'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  writeFileSync(join(root, 'DEPLOYED_FROM_COMMIT'), deployment + '\n');

  if (traceReader || holdOutput) {
    // Adapt only the copied install. Pass reads through to the product reader.
    const original = join(root, 'dist/infra/daemon/owner.js');
    renameSync(original, join(dirname(original), 'fixture-original-owner.js'));
    writeFileSync(original, `
      import { appendFileSync, existsSync } from 'node:fs';
      import { spawn } from 'node:child_process';
      import { setTimeout as delay } from 'node:timers/promises';
      import { readDaemonOwner as read } from './fixture-original-owner.js';
      export * from './fixture-original-owner.js';
      let started = false;
      export async function readDaemonOwner(directory) {
        appendFileSync(${JSON.stringify(trace)}, process.pid + '\\n');
        if (${holdOutput} && !started) {
          started = true;
          const holder = spawn(process.execPath, ['-e', ${JSON.stringify(`
            const fs = require('node:fs');
            fs.writeFileSync(${JSON.stringify(holder)}, String(process.pid));
            const watch = setInterval(() => {
              if (fs.existsSync(${JSON.stringify(release)})) process.exit(0);
            }, 20);
            setTimeout(() => { clearInterval(watch); process.exit(0); }, 7000);
          `)}], { stdio: ['ignore', 1, 'ignore'] });
          holder.unref();
          const until = performance.now() + 1000;
          while (!existsSync(${JSON.stringify(holder)}) && performance.now() < until) {
            await delay(10);
          }
        }
        return read(directory);
      }
    `);
    const ipcModule = join(root, 'dist/infra/daemon/ipcEndpoint.js');
    renameSync(ipcModule, join(dirname(ipcModule), 'fixture-original-ipcEndpoint.js'));
    writeFileSync(ipcModule, `
      import { writeFileSync } from 'node:fs';
      import { readDaemonIpcState as read } from './fixture-original-ipcEndpoint.js';
      export * from './fixture-original-ipcEndpoint.js';
      export function readDaemonIpcState(directory) {
        writeFileSync(${JSON.stringify(ipcRead)}, '');
        return read(directory);
      }
    `);
  }

  const env = {
    HOME: home,
    PATH: [join(root, 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    TMPDIR: work,
    LANG: 'C',
    LC_ALL: 'C',
    TZ: 'UTC0',
  };
  const readerPids = () => existsSync(trace)
    ? [...new Set(readFileSync(trace, 'utf8').trim().split('\n').map(Number))] : [];

  async function run(overrides = {}, args = [], unsetHome = false) {
    const childEnv = { ...env, ...overrides };
    if (unsetHome) delete childEnv.HOME;
    return new Promise((resolve, reject) => {
      const start = performance.now();
      const child = spawn('/bin/sh', [script, '--root', root, ...args], {
        cwd: work, env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let watchdog = false;
      const timer = setTimeout(() => {
        watchdog = true;
        try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
          if (error.code !== 'ESRCH') reject(error);
        }
        child.stdout.destroy();
        child.stderr.destroy();
      }, 8500);
      child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
      child.once('error', () => {
        clearTimeout(timer);
        reject(new Error('public script could not be started'));
      });
      child.once('close', (status, signal) => {
        clearTimeout(timer);
        resolve({ status, signal, stdout, stderr, watchdog, elapsed: performance.now() - start });
      });
    });
  }

  function nodeHomeOptions() {
    // Node may never read the machine HOME or /.takt even if selection regresses.
    const quote = (value) => JSON.stringify(value);
    return [
      '--require=' + quote(isolatedHome), '--permission', '--allow-child-process', '--no-warnings',
      ...[work, repo, isolatedHome, ...(process.platform === 'linux' ? ['/proc'] : [])]
        .map((path) => '--allow-fs-read=' + quote(path)),
    ].join(' ');
  }

  function fifo(path) {
    const result = spawnSync('/usr/bin/mkfifo', ['-m', '600', path], { env, stdio: 'ignore' });
    assert.equal(result.status, 0, 'fixture FIFO created');
  }

  return { work, root, home, config, entry, env, run, readerPids, ipcRead, holder, release, nodeHomeOptions, fifo };
}

export async function ownerFor(install) {
  const { readProcessOwner } = await import(join(repo, 'dist/infra/daemon/process.js'));
  const observed = await readProcessOwner(process.pid, { signal: AbortSignal.timeout(2000), timeoutMs: 1500 });
  assert.ok(observed, 'fixture process start identity available');
  return {
    pid: process.pid, identity: { startTime: observed.startTime }, version: '0.78.0',
    cliPath: realpathSync(install.entry), resident: true,
  };
}

export async function listen(t, config, owner, { reply = true, onHello = () => {} } = {}) {
  const { conversationIpcEndpoint } = await import(join(repo, 'dist/infra/daemon/ipcEndpoint.js'));
  const { ConversationFrameDecoder, encodeConversationFrame } =
    await import(join(repo, 'dist/features/daemon/conversationFrames.js'));
  const endpoint = conversationIpcEndpoint(realpathSync(config), process.platform, process.getuid());
  const capability = randomBytes(32).toString('hex');
  const ipcDir = dirname(endpoint);
  mkdirSync(ipcDir, { mode: 0o700 });
  const sockets = new Set();
  let helloCount = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    const decoder = new ConversationFrameDecoder();
    socket.on('data', (data) => {
      for (const frame of decoder.decode(data)) {
        if (frame.method !== 'hello' || frame.params?.capability !== capability) {
          socket.destroy();
          return;
        }
        helloCount += 1;
        onHello();
        if (reply) socket.write(encodeConversationFrame({
          protocolVersion: 1, type: 'response', requestId: frame.requestId, result: { owner },
        }));
      }
    });
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    rmSync(ipcDir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, resolve);
  });
  writeRecord(join(config, 'daemon.json'), owner);
  writeRecord(join(config, 'daemon-ipc.json'), { protocolVersion: 1, endpoint, capability, owner });
  return { count: () => helloCount, leakedCapability: (output) => output.includes(capability) };
}
