import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withGoalDriverLease } from '../infra/goals/driver-lease.js';
import { isProcessAlive } from '../infra/task/process.js';
import { goalId } from './helpers/goal-fixtures.js';

const deadPid = 2_147_483_645;
const livePid = 2_147_483_646;
const currentStartTime = 'darwin-start-v2:1795900001';
const recordedStartTime = 'darwin-start-v2:1795900000';

vi.mock('../infra/task/process.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/task/process.js')>(),
  isProcessAlive: vi.fn((pid: number) => pid === livePid || pid === process.pid),
  getProcessIdentity: (pid: number) => pid === livePid || pid === process.pid ? { startTime: currentStartTime } : undefined,
  getSelfProcessIdentity: () => ({ startTime: currentStartTime }),
}));

let releaseFailurePath: string | undefined;
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    unlinkSync(path: Parameters<typeof fs.unlinkSync>[0]) {
      if (path === releaseFailurePath && releaseFailurePath !== undefined) {
        releaseFailurePath = undefined;
        throw Object.assign(new Error('driver lease unlink denied'), { code: 'EACCES' });
      }
      return fs.unlinkSync(path);
    },
  };
});

describe('goal driver lease', () => {
  let cwd: string;
  let leasePath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    cwd = mkdtempSync(join(tmpdir(), 'takt-driver-lease-'));
    leasePath = join(cwd, '.takt', 'goals', goalId, 'driver.json');
    mkdirSync(dirname(leasePath), { recursive: true });
  });

  afterEach(() => {
    releaseFailurePath = undefined;
    rmSync(cwd, { recursive: true, force: true });
  });

  function runWithLease<T>(action: () => T) {
    return withGoalDriverLease(cwd, goalId, 'external', 'pause', new AbortController().signal, action);
  }

  it.each([
    { owner: 'a dead PID', pid: deadPid },
    { owner: 'a live PID with a different start time', pid: livePid },
  ])('reacquires a lease left by $owner', async ({ pid }) => {
    writeFileSync(leasePath, JSON.stringify({
      driver: 'manager', operation: 'resume', pid, processStartTime: recordedStartTime,
      startedAt: '2026-11-28T00:00:00Z', token: 'old-lease',
    }), { mode: 0o600 });
    const action = vi.fn(() => JSON.parse(readFileSync(leasePath, 'utf8')));

    const acquired = await runWithLease(action);

    expect(action).toHaveBeenCalledOnce();
    expect(isProcessAlive).toHaveBeenCalledExactlyOnceWith(pid);
    expect(acquired).toMatchObject({ driver: 'external', operation: 'pause', pid: process.pid });
    expect(acquired.token).toEqual(expect.any(String));
    expect(acquired.token).not.toBe('old-lease');
    expect(existsSync(leasePath)).toBe(false);
  });

  it('rejects a malformed lease and preserves its contents', async () => {
    const malformed = '{"driver":"manager",';
    writeFileSync(leasePath, malformed, { mode: 0o600 });
    const action = vi.fn();

    await expect(runWithLease(action)).rejects.toThrow(`Goal ${goalId} has an unreadable driver lease`);

    expect(action).not.toHaveBeenCalled();
    expect(readFileSync(leasePath, 'utf8')).toBe(malformed);
  });

  it('reclaims its own lease on the next call after failing to release it', async () => {
    const first = await runWithLease(() => {
      releaseFailurePath = leasePath;
      return readFileSync(leasePath, 'utf8');
    });
    expect(releaseFailurePath).toBeUndefined();
    expect(readFileSync(leasePath, 'utf8')).toBe(first);

    const second = await runWithLease(() => readFileSync(leasePath, 'utf8'));

    expect(JSON.parse(second)).toMatchObject({ driver: 'external', operation: 'pause', pid: process.pid });
    expect(JSON.parse(second).token).not.toBe(JSON.parse(first).token);
    expect(existsSync(leasePath)).toBe(false);
  });
});
