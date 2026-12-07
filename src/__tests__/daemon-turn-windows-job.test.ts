import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectWindowsTurnJob, stopWindowsTurn, type WindowsTurnJob } from '../features/daemonTurn/windowsTurnJob.js';
import { deferred } from './helpers/daemon-turn.js';

type Supervisor = Parameters<typeof connectWindowsTurnJob>[0];
const timeouts = { startMs: 1_000, drainMs: 500 };

function fakeSupervisor() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const emitter = Object.assign(new EventEmitter(), { stdin, stdout, stderr: null, kill: vi.fn(), unref: vi.fn() });
  const received: string[] = [];
  stdin.on('data', (chunk: Buffer) => { received.push(...chunk.toString().split('\n').filter(Boolean)); });
  return {
    supervisor: emitter as unknown as Supervisor,
    kill: emitter.kill,
    received,
    say: (line: string) => { stdout.write(`${line}\n`); },
    exit: () => { emitter.emit('exit', 1, null); },
  };
}

describe('the Windows turn job supervisor protocol', () => {
  it('assigns the turn by PID and drains on request', async () => {
    const fake = fakeSupervisor();
    const starting = connectWindowsTurnJob(fake.supervisor, { pid: 4242, report: () => {}, timeouts });
    await vi.waitFor(() => { expect(fake.received).toEqual(['4242']); });
    fake.say('ready');
    const job = await starting;
    const draining = job.drain();
    await vi.waitFor(() => { expect(fake.received).toEqual(['4242', 'drain']); });
    fake.say('drained');
    await expect(draining).resolves.toBeUndefined();
    expect(fake.kill).not.toHaveBeenCalled();
  });

  it('reports the supervisor diagnostics while it waits for the drain', async () => {
    const fake = fakeSupervisor();
    const reports: string[] = [];
    const starting = connectWindowsTurnJob(fake.supervisor, { pid: 1, report: (message) => { reports.push(message); }, timeouts });
    fake.say('ready');
    const draining = (await starting).drain();
    fake.say('log Turn job members at drain: 1,2,3');
    fake.say('drained');
    await draining;
    expect(reports).toEqual(['Turn job members at drain: 1,2,3']);
  });

  it('fails the start with the API and Windows error the supervisor reports', async () => {
    const fake = fakeSupervisor();
    const starting = connectWindowsTurnJob(fake.supervisor, { pid: 1, report: () => {}, timeouts });
    fake.say('failed AssignProcessToJobObject 5');
    await expect(starting).rejects.toThrow('AssignProcessToJobObject failed (5)');
  });

  it('fails the start when the supervisor exits first', async () => {
    const fake = fakeSupervisor();
    const starting = connectWindowsTurnJob(fake.supervisor, { pid: 1, report: () => {}, timeouts });
    fake.exit();
    await expect(starting).rejects.toThrow('Windows turn job supervisor exited (1)');
  });

  // 応答の直前に割り当てを終えていると、監視を止めた時点でジョブが閉じ、ターンも止まる。
  it('gives up on a supervisor that does not answer the start in time without stopping it', async () => {
    const fake = fakeSupervisor();
    await expect(connectWindowsTurnJob(fake.supervisor, { pid: 1, report: () => {}, timeouts: { startMs: 20, drainMs: 20 } })).rejects.toThrow('timed out');
    expect(fake.kill).not.toHaveBeenCalled();
  });

  // ジョブに入った後で監視を止めると、KILL_ON_JOB_CLOSE でターンも止まり、終了コードを選べない。
  it('leaves a supervisor that does not answer the drain in time to the job close', async () => {
    const fake = fakeSupervisor();
    const starting = connectWindowsTurnJob(fake.supervisor, { pid: 1, report: () => {}, timeouts: { startMs: 1_000, drainMs: 20 } });
    fake.say('ready');
    await expect((await starting).drain()).rejects.toThrow('timed out');
    expect(fake.kill).not.toHaveBeenCalled();
  });
});

describe('stopping a Windows turn after IPC loss', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function run(options: { job: Promise<WindowsTurnJob | undefined>; cleanup: Promise<void> }) {
    const reports: string[] = [];
    const exit = vi.fn<(code: number) => void>();
    stopWindowsTurn({ ...options, graceMs: 5_000, report: (message) => { reports.push(message); }, exit });
    return { reports, exit };
  }

  it('drains as soon as cleanup finishes and exits with failure without waiting for the grace', async () => {
    const drain = vi.fn(async () => {});
    const { reports, exit } = run({ job: Promise.resolve({ drain }), cleanup: Promise.resolve() });
    await vi.advanceTimersByTimeAsync(0);
    expect(drain).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(reports).toEqual([]);
  });

  it('drains after the grace when cleanup does not finish', async () => {
    const drain = vi.fn(async () => {});
    const { reports, exit } = run({ job: Promise.resolve({ drain }), cleanup: new Promise<void>(() => {}) });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(drain).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reports).toEqual(['Turn process cleanup timed out']);
    expect(drain).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('still exits with failure when the drain cannot be confirmed', async () => {
    const { reports, exit } = run({ job: Promise.resolve({ drain: () => Promise.reject(new Error('timed out')) }), cleanup: Promise.resolve() });
    await vi.advanceTimersByTimeAsync(0);
    expect(reports).toEqual(['Turn process could not confirm child tree cleanup']);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('exits with failure without a drain when the job is unavailable', async () => {
    const { exit } = run({ job: Promise.resolve(undefined), cleanup: Promise.resolve() });
    await vi.advanceTimersByTimeAsync(0);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('waits for a job that is still starting before draining', async () => {
    const job = deferred<WindowsTurnJob | undefined>();
    const drain = vi.fn(async () => {});
    const { exit } = run({ job: job.promise, cleanup: Promise.resolve() });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exit).not.toHaveBeenCalled();
    job.resolve({ drain });
    await vi.advanceTimersByTimeAsync(0);
    expect(drain).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
