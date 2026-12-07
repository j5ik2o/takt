import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { resolveWindowsPowerShellExecutablePathAsync } from '../../shared/utils/executable-path-async.js';

export interface WindowsTurnJob {
  /** ターン以外のジョブの全プロセスを止める。止めきれなければ監視がジョブごと止め、ターンも終わる。 */
  drain(): Promise<void>;
}

export interface WindowsTurnJobTimeouts { startMs: number; drainMs: number }
const DEFAULT_TIMEOUTS: WindowsTurnJobTimeouts = { startMs: 20_000, drainMs: 9_000 };

// 監視はジョブの外で起動し、ジョブのハンドルを一人で持つ。監視が終わると KILL_ON_JOB_CLOSE でジョブの全プロセスが止まる。
// 監視はターンの libuv のジョブに入るので、ターンが終わると監視も終わる。
const bootstrap = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class TaktTurnJob {
  const uint EXIT_FAILURE = 1;
  const uint PROCESS_ACCESS = 0x00100000 | 0x1000 | 1;
  const int PASS_MS = 3500;

  [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
    public long ProcessTime, JobTime;
    public uint Flags;
    public UIntPtr MinWorkingSet, MaxWorkingSet;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters {
    public ulong Reads, Writes, Others, ReadBytes, WrittenBytes, OtherBytes;
  }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
    public BasicLimits Basic;
    public IoCounters Io;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  class ApiFailure : Exception {
    public readonly string Api; public readonly int Code;
    public ApiFailure(string api, int code) { Api = api; Code = code; }
  }

  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr buffer, int size, IntPtr length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint id);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool belongs);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  static void Check(bool success, string api) {
    if (!success) throw new ApiFailure(api, Marshal.GetLastWin32Error());
  }

  static uint[] Members(IntPtr job) {
    // A list larger than the buffer takes the whole-job path instead of a partial drain.
    int size = 8 + 4096 * IntPtr.Size;
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      Check(QueryInformationJobObject(job, 3, buffer, size, IntPtr.Zero), "QueryInformationJobObject");
      int count = Marshal.ReadInt32(buffer, 4);
      if (count != Marshal.ReadInt32(buffer)) throw new InvalidOperationException();
      uint[] ids = new uint[count];
      for (int i = 0; i < count; i++) ids[i] = (uint)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64();
      return ids;
    } finally { Marshal.FreeHGlobal(buffer); }
  }

  // Checks the exit of the same process object, so a natural exit before the request counts and a reused PID does not.
  static bool Stop(IntPtr job, uint pid, Stopwatch clock, long deadline) {
    IntPtr handle = OpenProcess(PROCESS_ACCESS, false, pid);
    if (handle == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87;
    try {
      bool belongs;
      Check(IsProcessInJob(handle, job, out belongs), "IsProcessInJob");
      if (!belongs || WaitForSingleObject(handle, 0) == 0) return true;
      if (!TerminateProcess(handle, EXIT_FAILURE)) return WaitForSingleObject(handle, 0) == 0;
      return WaitForSingleObject(handle, (uint)Math.Max(0, deadline - clock.ElapsedMilliseconds)) == 0;
    } finally { CloseHandle(handle); }
  }

  static bool Drain(IntPtr job, uint root, Stopwatch clock, long deadline) {
    foreach (uint pid in Members(job)) {
      if (clock.ElapsedMilliseconds >= deadline) return false;
      if (pid != root && !Stop(job, pid, clock, deadline)) return false;
    }
    foreach (uint pid in Members(job)) if (pid != root) return false;
    return true;
  }

  public static int Run(uint root) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    try {
      Check(job != IntPtr.Zero, "CreateJobObjectW");
      ExtendedLimits limits = new ExtendedLimits();
      limits.Basic.Flags = 0x2000; // KILL_ON_JOB_CLOSE
      Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))), "SetInformationJobObject");
      IntPtr process = OpenProcess(0x100 | 1, false, root); // SET_QUOTA | TERMINATE
      Check(process != IntPtr.Zero, "OpenProcess");
      try { Check(AssignProcessToJobObject(job, process), "AssignProcessToJobObject"); } finally { CloseHandle(process); }
    } catch (ApiFailure failure) {
      Console.WriteLine("failed " + failure.Api + " " + failure.Code);
      if (job != IntPtr.Zero) CloseHandle(job);
      return 1;
    }
    try {
      Console.WriteLine("ready");
      if (Console.ReadLine() != "drain") return 0;
      Stopwatch clock = Stopwatch.StartNew();
      try { Console.WriteLine("log Turn job members at drain: " + string.Join(",", Members(job))); } catch (Exception) { }
      for (int pass = 0; pass < 2; pass++) {
        try {
          if (Drain(job, root, clock, (pass + 1) * PASS_MS)) {
            Console.WriteLine("drained");
            Console.ReadLine();
            return 0;
          }
        } catch (ApiFailure failure) {
          Console.WriteLine("log Turn job drain failed in " + failure.Api + " (" + failure.Code + ")");
        } catch (InvalidOperationException) {
          Console.WriteLine("log Turn job drain could not list every member");
        }
      }
      Console.WriteLine("log Turn process child tree required whole-job termination");
      Check(TerminateJobObject(job, EXIT_FAILURE), "TerminateJobObject");
      return 1;
    } finally { CloseHandle(job); }
  }
}
'@
exit [TaktTurnJob]::Run([uint32][Console]::ReadLine())
`;

type Supervisor = ChildProcessByStdio<Writable, Readable, null>;

/**
 * 監視との行のやり取り。`failed <API> <Windows のエラー値>` を受けたら、その値を理由にして失敗する。
 * `log ` で始まる行は診断として report に渡す。監視の標準エラーは PowerShell の CLIXML が混ざるので使わない。
 */
export function connectWindowsTurnJob(supervisor: Supervisor, options: { pid: number; report(message: string): void; timeouts?: WindowsTurnJobTimeouts }): Promise<WindowsTurnJob> {
  const timeouts = options.timeouts ?? DEFAULT_TIMEOUTS;
  const lines = createInterface({ input: supervisor.stdout });
  lines.on('line', (line) => { if (line.startsWith('log ')) options.report(line.slice('log '.length)); });
  supervisor.on('error', () => { supervisor.stdin.destroy(); });
  supervisor.stdin.on('error', () => {});
  const exchange = (input: string, expected: string, timeoutMs: number, onTimeout: () => void): Promise<void> => new Promise<void>((resolve, reject) => {
    const complete = (error?: Error): void => {
      clearTimeout(timer);
      lines.off('line', onLine);
      supervisor.off('error', failed);
      supervisor.off('exit', exited);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onLine = (line: string): void => {
      if (line === expected) { complete(); return; }
      const failure = /^failed (\w+) (-?\d+)$/.exec(line);
      if (failure !== null) complete(new Error(`${failure[1]} failed (${failure[2]})`));
    };
    const failed = (): void => { complete(new Error('Windows turn job supervisor could not start')); };
    const exited = (code: number | null): void => { complete(new Error(`Windows turn job supervisor exited (${code ?? 'signal'})`)); };
    const timer = setTimeout(() => { complete(new Error('Windows turn job supervisor timed out')); onTimeout(); }, timeoutMs);
    lines.on('line', onLine);
    supervisor.once('error', failed);
    supervisor.once('exit', exited);
    supervisor.stdin.write(`${input}\n`);
  });
  // 起動の応答がなければ監視を止め、ターンはジョブなしで動く。
  // 起動後の監視はターンのイベントループを生かし続ける。ターンが自然に終わると、終わる途中で監視がジョブを閉じ、ターンが終了コード 0 で止められるため。
  return exchange(String(options.pid), 'ready', timeouts.startMs, () => { supervisor.kill(); }).then(() => ({
    // 止める応答がなくても監視は止めない。止めるとジョブが閉じ、ターンが終了コード 0 で止められる。
    // ターンが exit(1) すると監視もターンの libuv のジョブで止まり、最後のハンドルが閉じてジョブ全体が止まる。
    drain: () => exchange('drain', 'drained', timeouts.drainMs, () => {}),
  }));
}

export async function startWindowsTurnJob(): Promise<WindowsTurnJob> {
  const supervisor = spawn(await resolveWindowsPowerShellExecutablePathAsync(), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(bootstrap, 'utf16le').toString('base64'),
  ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  return connectWindowsTurnJob(supervisor, { pid: process.pid, report: (message) => { process.stderr.write(`${message}\n`); } });
}

/**
 * IPC が切れた後の Windows の終わり方。ホストがツリーを止めるとは限らないので、自分で子孫を止めてから失敗として終わる。
 * 後片付けは猶予まで待つ。ジョブがなければ子孫を止めずに終わり、Node のジョブとホストの停止に任せる。
 */
export function stopWindowsTurn(input: {
  job: Promise<WindowsTurnJob | undefined>;
  cleanup: Promise<void>;
  graceMs: number;
  report(message: string): void;
  exit(code: number): void;
}): void {
  let cleaned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<void>((resolve) => { timer = setTimeout(resolve, input.graceMs); timer.unref(); });
  void Promise.race([input.cleanup.then(() => { cleaned = true; }), grace]).then(async () => {
    clearTimeout(timer);
    if (!cleaned) input.report('Turn process cleanup timed out');
    const job = await input.job;
    if (job !== undefined) {
      try { await job.drain(); }
      catch { input.report('Turn process could not confirm child tree cleanup'); }
    }
    input.exit(1);
  });
}
