import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, realpath, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getGlobalConfigDir } from '../../infra/config/paths.js';
import { isDaemonOwnerRunning, readDaemonOwner, removeDaemonOwner, type DaemonOwner } from '../../infra/daemon/owner.js';
import { packageVersion } from '../../shared/package-info.js';
import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
import { createLogger } from '../../shared/utils/debug.js';
import { ensurePrivateDirectory } from '../../infra/daemon/privateFile.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { connectConversationIpc } from './conversationReadiness.js';
import { isMissing, listWatchEntries } from './watchers/files.js';
import type { Socket } from 'node:net';

const PROCESS_WAIT_MS = 5_000;
// 子の終了猶予（5秒）に加え、強制終了・保存・watcher/IPC の後片付けを待つ。
const STOP_WAIT_MS = 30_000;
const PROCESS_POLL_MS = 50;
// The daemon caps each startup log at 1 MiB, so keeping 20 bounds the directory at about 20 MiB (#220).
const STARTUP_LOG_FILES = 20;
const STARTUP_LOG_NAME = /^daemon-start-.+\.log$/;
const log = createLogger('daemon');
const io = () => ({ signal: new AbortController().signal, timeoutMs: PROCESS_WAIT_MS });
export const daemonEntryPath = (): string => fileURLToPath(new URL('../../app/daemon/index.js', import.meta.url));

/**
 * daemon が起動時に記録した実パスと、呼出し側のパスが今指している実体を比べる。
 * 記録側は解決し直さない。起動後にその場所が別の配置へのリンクに置き換わると、古い daemon を新しい配置と取り違えるため。
 */
async function isCurrentInstallation(owner: DaemonOwner, cliPath: string): Promise<boolean> {
  if (owner.version !== packageVersion) return false;
  return owner.cliPath === cliPath || owner.cliPath === await realpath(cliPath);
}

/** Deletes the oldest startup logs so that at most `keep` remain. A concurrent starter may delete a file first. */
async function removeOldStartupLogs(directory: string, keep: number): Promise<void> {
  const names = (await listWatchEntries(directory)).map((entry) => entry.name).filter((name) => STARTUP_LOG_NAME.test(name));
  if (names.length <= keep) return;
  const entries = await Promise.all(names.map(async (name) => {
    const path = join(directory, name);
    const modified = await stat(path).then((stats) => stats.mtimeMs, (error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    return { path, modified };
  }));
  const present = entries.filter((entry): entry is { path: string; modified: number } => entry.modified !== undefined);
  present.sort((left, right) => right.modified - left.modified);
  await Promise.all(present.slice(keep).map((entry) => rm(entry.path, { force: true })));
}

export async function stopDaemon(): Promise<void> {
  const directory = resolve(getGlobalConfigDir());
  const owner = await readDaemonOwner(directory);
  if (owner === undefined) return;
  if (await isDaemonOwnerRunning(owner, io())) {
    try { process.kill(owner.pid, 'SIGTERM'); }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
    }
    const deadline = Date.now() + STOP_WAIT_MS;
    while (await isDaemonOwnerRunning(owner, io())) {
      if (Date.now() >= deadline) throw new Error(`Daemon did not stop (PID ${owner.pid})`);
      await delay(PROCESS_POLL_MS);
    }
  }
  await removeDaemonOwner(directory, owner, io());
  log.info('Daemon exit confirmed', { pid: owner.pid });
}

export function ensureDaemon(options: { retainConnection: true }): Promise<Socket>;
export function ensureDaemon(): Promise<void>;
export async function ensureDaemon(options?: { retainConnection: true }): Promise<Socket | void> {
  const handoff = (socket: Socket): Socket | void => {
    if (options?.retainConnection) return socket;
    socket.destroy();
  };
  const directory = await resolveDaemonConfigDirectory(getGlobalConfigDir());
  const cliPath = daemonEntryPath();
  // The daemon caps the startup log its fd 1 and fd 2 point at (#220).
  const args = [cliPath, '--startup-log'];
  const owner = await readDaemonOwner(directory);
  if (owner !== undefined && await isDaemonOwnerRunning(owner, io())) {
    if (await isCurrentInstallation(owner, cliPath)) {
      const deadline = Date.now() + PROCESS_WAIT_MS;
      while (Date.now() < deadline) {
        if (!await isDaemonOwnerRunning(owner, io())) {
          await removeDaemonOwner(directory, owner, io());
          break;
        }
        const socket = await connectConversationIpc(directory, owner);
        if (socket !== undefined) return handoff(socket);
        await delay(PROCESS_POLL_MS);
      }
      if (await isDaemonOwnerRunning(owner, io())) throw new Error('Daemon IPC readiness was not confirmed');
    } else {
      if (owner.resident === true) {
        throw new Error(`Resident daemon version/CLI path mismatch (daemon: ${owner.version} at ${owner.cliPath}; manager: ${packageVersion} at ${cliPath}). Run "takt daemon stop", then restart it with the new version using "takt daemon --resident".`);
      }
      await stopDaemon();
    }
  }
  const logs = join(directory, 'logs');
  await ensurePrivateDirectory(logs);
  await removeOldStartupLogs(logs, STARTUP_LOG_FILES - 1);
  const descriptor = await open(join(logs, `daemon-start-${randomUUID()}.log`), 'wx', 0o600);
  let child: ReturnType<typeof spawn>;
  try {
    const env = buildChildProcessEnv();
    env.TAKT_CONFIG_DIR = directory;
    child = spawn(process.execPath, args, {
      cwd: directory, detached: true, shell: false, stdio: ['ignore', descriptor.fd, descriptor.fd], env,
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  } finally {
    await descriptor.close();
  }
  const deadline = Date.now() + PROCESS_WAIT_MS;
  while (Date.now() < deadline) {
    const started = await readDaemonOwner(directory);
    // A concurrent caller may have started the same daemon first; the child then exits as the loser.
    if (started !== undefined && await isDaemonOwnerRunning(started, io())
      && (started.pid === child.pid || await isCurrentInstallation(started, cliPath))) {
      const socket = await connectConversationIpc(directory, started);
      if (socket !== undefined) {
        log.info('Daemon startup confirmed', { pid: started.pid });
        return handoff(socket);
      }
    } else if (child.exitCode !== null || child.signalCode !== null) {
      break;
    }
    await delay(PROCESS_POLL_MS);
  }
  throw new Error('Daemon startup was not confirmed; see the global logs directory');
}

/** 手動起動も daemon 専用入口に入り、端末・シグナル・終了状態を引き継ぐ。 */
export async function runDaemonForeground(resident: boolean): Promise<void> {
  const child = spawn(process.execPath, [daemonEntryPath(), ...(resident ? ['--resident'] : [])], { stdio: 'inherit', shell: false, env: buildChildProcessEnv() });
  const forward = (signal: NodeJS.Signals): void => { child.kill(signal); };
  const interrupt = (): void => forward('SIGINT');
  const terminate = (): void => forward('SIGTERM');
  process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)));
    });
    process.exitCode = code;
  } finally { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate); }
}
