import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { writeNewPrivateFileWithMode, writePrivateFile, writePrivateFileWithMode } from '../shared/utils/private-file.js';

import {
  PrivateFileLockAcquisitionError, runPrivateFileExclusive,
} from '../shared/utils/private-file-lock.js';

import { claimTasksWithGoalCompletions, TaskClaimLockUnavailableError } from '../features/tasks/execute/claimTasks.js';
import { TaskRunner } from '../infra/task/runner.js';

type Failure = { operation: 'parentSync' | 'fileSync' | 'rename' | 'link' | 'parentClose' | 'parentOpen'; code: string; beforeThrow?: () => void };
const injection = vi.hoisted(() => ({ failure: undefined as Failure | undefined, hits: 0, lockPath: '', links: 0, unlinks: 0 }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const fail = (operation: Failure['operation']) => {
    if (injection.failure?.operation !== operation) return;
    injection.hits += 1;
    injection.failure.beforeThrow?.();
    throw Object.assign(new Error('synthetic filesystem failure'), { code: injection.failure.code });
  };
  return {
    ...fs,
    openSync(...args: Parameters<typeof fs.openSync>) {
      if (args[0] === directory && args[1] === 'r') fail('parentOpen');
      return fs.openSync(...args);
    },
    fsyncSync(fd: number) {
      fail(fs.fstatSync(fd).isDirectory() ? 'parentSync' : 'fileSync');
      return fs.fsyncSync(fd);
    },
    renameSync(...args: Parameters<typeof fs.renameSync>) {
      fail('rename');
      return fs.renameSync(...args);
    },
    linkSync(...args: Parameters<typeof fs.linkSync>) {
      if (args[1] === injection.lockPath) injection.links += 1;
      fail('link');
      return fs.linkSync(...args);
    },
    unlinkSync(path: Parameters<typeof fs.unlinkSync>[0]) {
      if (path === injection.lockPath) injection.unlinks += 1;
      return fs.unlinkSync(path);
    },
    closeSync(fd: number) {
      const isDirectory = fs.fstatSync(fd).isDirectory();
      fs.closeSync(fd);
      if (isDirectory) fail('parentClose');
    },
  };
});

let directory: string | undefined;
afterEach(() => {
  vi.unstubAllGlobals();
  injection.failure = undefined;
  injection.hits = 0;
  injection.lockPath = '';
  injection.links = 0;
  injection.unlinks = 0;
  if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

it.each([
  ['rename', 'win32', 'parentSync', 'EPERM', true, 'FAKE_NEW'],
  ['link', 'win32', 'parentSync', 'EPERM', true, 'FAKE_NEW'],
  ['rename', 'win32', 'parentSync', 'EIO', false, 'FAKE_NEW'],
  ['rename', 'linux', 'parentSync', 'EPERM', false, 'FAKE_NEW'],
  ['rename', 'win32', 'fileSync', 'EPERM', false, 'FAKE_OLD'],
  ['rename', 'win32', 'rename', 'EPERM', false, 'FAKE_OLD'],
  ['link', 'win32', 'link', 'EPERM', false, undefined],
  ['rename', 'win32', 'parentOpen', 'EPERM', false, 'FAKE_NEW'],
  ['rename', 'win32', 'parentClose', 'EPERM', false, 'FAKE_NEW'],
] as const)('%s on %s handles only parent fsync EPERM (%s %s)', (publication, os, operation, code, tolerated, contents) => {
  directory = mkdtempSync(join(tmpdir(), 'takt-parent-sync-'));
  const target = join(directory, 'value');
  if (publication === 'rename') writePrivateFile(target, 'FAKE_OLD');
  vi.stubGlobal('process', Object.create(process, { platform: { value: os } }));
  injection.failure = { operation, code };
  const publish = () => publication === 'rename'
    ? writePrivateFile(target, 'FAKE_NEW')
    : writeNewPrivateFileWithMode(target, 'FAKE_NEW', 0o600);

  if (tolerated) {
    expect.soft(publish).not.toThrow();
  } else {
    let failure: unknown;
    try { publish(); } catch (error) { failure = error; }
    const cause = failure instanceof Error && failure.cause !== undefined ? failure.cause : failure;
    expect.soft(cause).toMatchObject({ code });
  }
  expect(injection.hits).toBe(1);
  expect(readdirSync(directory)).toEqual(contents === undefined ? [] : ['value']);
  if (contents !== undefined) expect(readFileSync(target, 'utf8')).toBe(contents);
});


function thrownBy(action: () => unknown): unknown {
  try { action(); } catch (error) { return error; }
  return undefined;
}

it.each([
  ['rename', 'EPERM', 'FAKE_OLD', 0o400],
  ['parentSync', 'EIO', 'FAKE_NEW', 0o600],
] as const)('retains the correct contents and mode after %s fails (%s)', (operation, code, content, mode) => {
  directory = mkdtempSync(join(tmpdir(), 'takt-parent-sync-'));
  const target = join(directory, 'value');
  writeFileSync(target, 'FAKE_OLD', { mode: 0o400 });
  const realPlatform = process.platform;
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  injection.failure = { operation, code };

  expect.soft(thrownBy(() => writePrivateFileWithMode(target, 'FAKE_NEW', 0o600))).toMatchObject({ code });
  expect.soft(injection.hits).toBe(1);
  expect.soft(readFileSync(target, 'utf8')).toBe(content);
  if (realPlatform === 'win32') {
    expect.soft(statSync(target).mode & 0o200).toBe(mode & 0o200);
  } else {
    expect.soft(statSync(target).mode & 0o777).toBe(mode);
  }
  expect(readdirSync(directory)).toEqual(['value']);
});

it('reports ENOSPC before publication as a retryable unacquired lock', () => {
  directory = mkdtempSync(join(tmpdir(), 'takt-parent-sync-'));
  const target = join(directory, 'lock');
  injection.failure = { operation: 'fileSync', code: 'ENOSPC' };
  const action = vi.fn();
  const error = thrownBy(() => runPrivateFileExclusive(target, action));
  expect(action).not.toHaveBeenCalled();
  expect(error).toBeInstanceOf(PrivateFileLockAcquisitionError);
  expect(error).toMatchObject({ code: 'ENOSPC' });
  expect(injection.hits).toBe(1);
  expect(readdirSync(directory)).toEqual([]);
  injection.failure = undefined;
  runPrivateFileExclusive(target, action);
  expect(action).toHaveBeenCalledOnce();
  expect(readdirSync(directory)).toEqual([]);
});

function snapshot(path: string) {
  const { dev, ino, mode } = statSync(path);
  const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
  return { dev, ino, mode, digest };
}

it.each([
  'unchanged', 'new inode and contents', 'new inode with same contents',
  'same inode with modified contents', 'unknown ownership',
] as const)('propagates published ENOSPC and retains the lock without retry (%s)', async (change) => {
  directory = mkdtempSync(join(tmpdir(), 'takt-parent-sync-'));
  const target = join(directory, 'lock');
  const replacement = join(directory, 'replacement');
  const runner = new TaskRunner(directory);
  const pending = runner.addTask('FAKE_PENDING');
  injection.lockPath = target;

  const action = vi.fn(() => []);
  const claim = vi.spyOn(runner, 'claimNextTasks').mockImplementation(() => runPrivateFileExclusive(target, action));
  const otherOwner = JSON.stringify({ pid: process.pid, token: 'FAKE_OTHER_OWNER' });
  let linked: ReturnType<typeof snapshot> | undefined;
  let retained: ReturnType<typeof snapshot> | undefined;
  injection.failure = {
    operation: 'parentSync', code: 'ENOSPC',
    beforeThrow: () => {
      linked = snapshot(target);
      if (change === 'new inode and contents' || change === 'new inode with same contents') {
        const contents = change === 'new inode with same contents' ? readFileSync(target) : otherOwner;
        writeFileSync(replacement, contents, { mode: 0o600 });
        renameSync(replacement, target);
      }
      if (change === 'same inode with modified contents') writeFileSync(target, otherOwner);
      if (change === 'unknown ownership') writeFileSync(target, 'FAKE_UNREADABLE_OWNER_RECORD');
      retained = snapshot(target);
    },
  };
  let error: unknown;
  try {
    await claimTasksWithGoalCompletions(runner, 1, directory, new AbortController().signal);
  } catch (failure) {
    error = failure;
  } finally {
    injection.failure = undefined;
  }
  const claimCalls = claim.mock.calls.length;
  claim.mockRestore();

  expect.soft(claimCalls).toBe(1);
  expect.soft(injection.hits).toBe(1);
  expect.soft(injection.links).toBe(1);
  expect.soft(injection.unlinks).toBe(0);
  expect.soft(action).not.toHaveBeenCalled();
  expect.soft(error).not.toBeInstanceOf(PrivateFileLockAcquisitionError);
  expect.soft(error).not.toBeInstanceOf(TaskClaimLockUnavailableError);
  expect.soft(error).toMatchObject({ code: 'ENOSPC', publication: 'published' });
  expect.soft(runner.listTaskStateItems()).toEqual([
    expect.objectContaining({ name: pending.name, status: 'pending' }),
  ]);
  expect.soft(readdirSync(directory).sort()).toEqual(['.takt', 'lock']);
  if (linked === undefined || retained === undefined) return;
  if (change.startsWith('new inode')) expect(retained.ino).not.toBe(linked.ino);
  else expect(retained.ino).toBe(linked.ino);
  if (change === 'unchanged' || change === 'new inode with same contents') {
    expect(retained.digest).toBe(linked.digest);
  } else {
    expect(retained.digest).not.toBe(linked.digest);
  }
  expect(snapshot(target)).toEqual(retained);
});
