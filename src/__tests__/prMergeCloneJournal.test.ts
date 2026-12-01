import { existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createJournalSink, findOpenJournal, type CloneSwapJournalRecord,
} from '../features/merge/pr-merge-clone-swap.js';

const OPERATION = 'e'.repeat(32);
const CLONE_NAME = '20260101T0000-merge-pr-123-0123456789abcdef';

describe('clone swap journal ownership', () => {
  let root: string;
  let project: string;
  let parent: string;
  let recorded: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-clone-journal-'));
    project = join(root, 'project');
    parent = join(root, 'takt-worktrees');
    mkdirSync(project, { recursive: true });
    mkdirSync(parent, { recursive: true });
    recorded = join(parent, CLONE_NAME);
    mkdirSync(recorded);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function journalAt(operationId: string): string {
    return join(parent, `${CLONE_NAME}--journal-${operationId}`);
  }

  function operationFor(operationId: string) {
    return {
      operationId,
      projectDir: project,
      taskName: 'merge-pr-123',
      prNumber: 123,
      headBranch: 'feature/pr',
      headSha: '1'.repeat(40),
      baseRepositoryUrl: 'https://example.invalid/base.git',
      cwd: recorded,
      candidatePath: `${recorded}--candidate-${operationId}`,
      backupPath: `${recorded}--backup-${operationId}`,
      journalDirectory: journalAt(operationId),
      checked: { head: '1'.repeat(40), refs: '', worktree: '', prHead: '1'.repeat(40) },
    };
  }

  it('writes each record as a new file that is synced and renamed into place', () => {
    const operation = operationFor(OPERATION);
    const sink = createJournalSink(operation);
    sink.append({ type: 'stage', operationId: OPERATION, stage: 'staged' });
    sink.append({ type: 'stage', operationId: OPERATION, stage: 'checked' });
    expect(JSON.parse(readFileSync(join(operation.journalDirectory, '001.json'), 'utf-8')))
      .toEqual({ type: 'stage', operationId: OPERATION, stage: 'staged' });
    expect(JSON.parse(readFileSync(join(operation.journalDirectory, '002.json'), 'utf-8')))
      .toEqual({ type: 'stage', operationId: OPERATION, stage: 'checked' });
    expect(existsSync(join(operation.journalDirectory, '001.json.tmp'))).toBe(false);
  });

  it('propagates Windows parent directory fsync EPERM after publishing a journal record', () => {
    const operation = operationFor(OPERATION);
    const sink = createJournalSink(operation);
    const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
    const realBuiltin = process.getBuiltinModule.bind(process);
    const failure = Object.assign(new Error('synthetic journal parent sync failure'), { code: 'EPERM' });
    const sync = vi.fn((descriptor: number) => {
      if (fstatSync(descriptor).isDirectory()) throw failure;
      return fs.fsyncSync(descriptor);
    });
    vi.stubGlobal('process', Object.create(process, {
      platform: { value: 'win32' },
      getBuiltinModule: { value: (name: string) => name === 'node:fs'
        ? { ...fs, fsyncSync: sync } : realBuiltin(name) },
    }));
    const record = { type: 'stage', operationId: OPERATION, stage: 'staged' } as const;
    try {
      expect(() => sink.append(record)).toThrow(failure);
      expect(sync).toHaveBeenCalledTimes(2);
      expect(JSON.parse(readFileSync(join(operation.journalDirectory, '001.json'), 'utf8'))).toEqual(record);
      expect(existsSync(join(operation.journalDirectory, '001.json.tmp'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports no swap for a clone without a journal', () => {
    expect(findOpenJournal(project, parent, recorded)).toEqual({ outcome: 'none' });
  });

  it('reports an unfinished swap and its last recorded stage', () => {
    const operation = operationFor(OPERATION);
    const sink = createJournalSink(operation);
    sink.append({
      type: 'start',
      ...operation,
      candidate: { head: '1'.repeat(40), refs: '', worktree: '', prHead: '1'.repeat(40) },
      git: { headRepositoryUrl: 'https://example.invalid/fork.git', baseRepositoryUrl: 'https://example.invalid/base.git' },
    });
    sink.append({ type: 'stage', operationId: OPERATION, stage: 'parked' });
    const open = findOpenJournal(project, parent, recorded);
    expect(open).toMatchObject({ outcome: 'unfinished', stage: 'parked' });
    if (open.outcome !== 'unfinished') return;
    expect(open.operation.operationId).toBe(OPERATION);
  });

  it('ignores a journal that belongs to another clone of the same path prefix', () => {
    // A retired journal of another clone used to be mistaken for this clone's open swap.
    const other = join(parent, `${CLONE_NAME}-7`);
    mkdirSync(other);
    const journalDirectory = join(parent, `${CLONE_NAME}-7--journal-${OPERATION}`);
    const records: CloneSwapJournalRecord[] = [{ type: 'stage', operationId: OPERATION, stage: 'staged' }];
    mkdirSync(journalDirectory);
    writeFileSync(join(journalDirectory, '001.json'), `${JSON.stringify(records[0])}\n`);
    expect(findOpenJournal(project, parent, recorded)).toEqual({ outcome: 'none' });
  });

  it('keeps both copies of an unreadable journal', () => {
    const journalDirectory = journalAt(OPERATION);
    mkdirSync(journalDirectory);
    writeFileSync(join(journalDirectory, '001.json'), '{not json');
    expect(findOpenJournal(project, parent, recorded)).toEqual({
      outcome: 'unknown', reason: 'Clone swap journal cannot be read',
    });
  });
});
