import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { TurnBusiness } from '../../features/daemonTurn/processRuntime.js';

const SLEEPER = 'setInterval(() => {}, 1000)';
const REPORT_AND_SLEEP = `console.log(process.pid); ${SLEEPER}`;

/**
 * 直接の子のコマンド。孫を起こす場合、子は孫の PID を標準出力の1行目で知らせる。
 * Node の子が Node の孫を普通に起こすと、孫は子の libuv のジョブ（KILL_ON_JOB_CLOSE）に入り、子と一緒に終わる。
 * shell と detached は、そのジョブの外に出る孫（シェル経由のツール、切り離されたサーバー）の代わり。
 */
function childCommand(grandchild: string | undefined, childExitFile: string | undefined): { file: string; args: string[]; verbatim?: boolean } {
  const lifetime = childExitFile === undefined
    ? SLEEPER
    : `setInterval(() => { if (require('node:fs').existsSync(${JSON.stringify(childExitFile)})) process.exit(0); }, 10)`;
  if (grandchild === undefined) return { file: process.execPath, args: ['-e', lifetime] };
  if (grandchild === 'shell') {
    if (process.platform === 'win32') {
      return { file: process.env.ComSpec ?? 'cmd.exe', verbatim: true,
        args: ['/d', '/s', '/c', `""${process.execPath}" -e "${REPORT_AND_SLEEP}""`] };
    }
    return { file: '/bin/sh', args: ['-c', '"$0" -e "$1"; true', process.execPath, REPORT_AND_SLEEP] };
  }
  const options = grandchild === 'detached' ? "{ stdio: 'ignore', detached: true }" : "{ stdio: 'ignore' }";
  return { file: process.execPath, args: ['-e',
    `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(SLEEPER)}], ${options});
     console.log(child.pid);
     ${lifetime}`] };
}

/**
 * プロバイダーの SDK が `spawnManagedProcess` を通らずに起こした子（`detached` なし）の代わり。
 * 子孫の PID は `descendants:<pid>,...` の進捗で知らせる。
 *
 * - TAKT_TEST_TURN_ABORT=ignore（既定）: execute は決して終わらない。子のハンドルがイベントループを生かし続ける。
 * - TAKT_TEST_TURN_ABORT=honor: 中断で `interrupted` を返すが、子は残す。
 * - TAKT_TEST_TURN_GRANDCHILD=node|shell|detached: 子が孫を起こす。値は孫の起こし方。
 * - TAKT_TEST_TURN_CHILD_EXIT_FILE=<path>: そのファイルができたら子が自分で終わる（node と detached のみ）。
 * - TAKT_TEST_TURN_DROPS_SIGTERM_LISTENERS=1: SDK が SIGTERM のリスナーを外した状況を作る。
 * - TAKT_TEST_TURN_DELAYED_CHILD_SHUTDOWN=1: 直接の子が SIGTERM を受け取ってから時間をおいて終了する。
 */
export function createTurnBusiness(): TurnBusiness {
  return {
    execute: async (_input, io) => {
      const grandchild = process.env.TAKT_TEST_TURN_GRANDCHILD || undefined;
      const delayedChildShutdown = process.env.TAKT_TEST_TURN_DELAYED_CHILD_SHUTDOWN === '1';
      const command = delayedChildShutdown
        ? { file: process.execPath, args: ['-e', `process.on('SIGTERM', () => setTimeout(() => process.exit(), 100)); console.log('ready'); ${SLEEPER}`] }
        : childCommand(grandchild, process.env.TAKT_TEST_TURN_CHILD_EXIT_FILE || undefined);
      const reports = grandchild !== undefined || delayedChildShutdown;
      const descendant = spawn(command.file, command.args, {
        stdio: ['ignore', reports ? 'pipe' : 'ignore', 'ignore'], windowsVerbatimArguments: command.verbatim,
      });
      const pids = [descendant.pid];
      if (descendant.stdout !== null) {
        const lines = createInterface({ input: descendant.stdout });
        try {
          const [line] = await once(lines, 'line');
          if (grandchild !== undefined) pids.push(Number(line));
        } finally { lines.close(); }
      }
      if (process.env.TAKT_TEST_TURN_DROPS_SIGTERM_LISTENERS === '1') process.removeAllListeners('SIGTERM');
      await io.progress(`descendants:${pids.join(',')}`);
      if (process.env.TAKT_TEST_TURN_ABORT !== 'honor') return new Promise<never>(() => {});
      await new Promise<void>((resolve) => {
        if (io.signal.aborted) resolve();
        else io.signal.addEventListener('abort', () => { resolve(); }, { once: true });
      });
      return { kind: 'interrupted' };
    },
    close: async () => {},
  };
}
