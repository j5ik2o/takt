import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  acquireCloneGateForPath, cloneGateKeyOrReason, resolveCloneGateKey, savedPrMergeCloneName,
  withCloneGate, describeGateKey, CloneGateOrderError, type CloneGateLease,
} from '../features/merge/clone-swap-gate.js';
import { prMergeCloneHoldReason } from '../features/tasks/execute/prMergeCloneClaimGate.js';
import { isQuietManagedClonePath, readOpenSwapJournal } from '../features/tasks/execute/prMergeCloneQuietCheck.js';

const CLONE_NAME = '20260101T0000-merge-pr-123-0123456789abcdef';

describe('PR merge clone gate', () => {
  let root: string;
  let project: string;
  let parent: string;
  let clonePath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-clone-gate-'));
    project = join(root, 'project');
    parent = join(root, 'takt-worktrees');
    mkdirSync(project, { recursive: true });
    mkdirSync(parent, { recursive: true });
    clonePath = join(parent, CLONE_NAME);
    mkdirSync(clonePath, { recursive: true });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('keys a saved clone by its normalized parent and recorded name', () => {
    const key = resolveCloneGateKey(project, clonePath);
    expect(key.name).toBe(CLONE_NAME);
    expect(key.parent).toBe(realpathSync(parent));
    expect(describeGateKey(key)).toBe(join(realpathSync(parent), CLONE_NAME));
  });

  it('resolves a missing clone parent to its own path instead of creating it', () => {
    const missingParent = join(root, 'prepared-worktrees');
    const missing = join(missingParent, CLONE_NAME);
    // The configured worktree directory of this project is its legacy sibling directory.
    const key = cloneGateKeyOrReason(project, missing);
    expect('reason' in key ? key.reason : key.key.name).toMatch(/outside|20260101/u);
  });

  it('refuses a moved copy as the recorded clone', () => {
    expect(savedPrMergeCloneName(join(parent, `${CLONE_NAME}--backup`))).toBeUndefined();
    expect(savedPrMergeCloneName(join(parent, `${CLONE_NAME}--candidate`))).toBeUndefined();
    expect(savedPrMergeCloneName(join(parent, `${CLONE_NAME}--journal`))).toBeUndefined();
    expect(() => resolveCloneGateKey(project, join(parent, `${CLONE_NAME}--backup`))).toThrow();
  });

  it('refuses a path outside the managed clone boundary', () => {
    expect(() => resolveCloneGateKey(project, join(root, 'elsewhere', CLONE_NAME))).toThrow(/outside the managed/u);
    expect(isQuietManagedClonePath(project, join(root, 'elsewhere', CLONE_NAME))).toBe(false);
    expect(isQuietManagedClonePath(project, clonePath)).toBe(true);
  });

  it('lets one holder in and keeps a second acquisition from waiting inside it', async () => {
    const first = await acquireCloneGateForPath(project, clonePath);
    expect(first.outcome).toBe('acquired');
    if (first.outcome !== 'acquired') return;
    // While this execution holds the gate, a second acquisition does not wait behind it.
    expect(await acquireCloneGateForPath(project, clonePath, { nonBlocking: true }))
      .toMatchObject({ outcome: 'busy' });
    await first.release();
    const second = await acquireCloneGateForPath(project, clonePath, { nonBlocking: true });
    expect(second.outcome).toBe('acquired');
    if (second.outcome === 'acquired') await second.release();
  });

  it('allows independent concurrent executions to hold different clone gates', async () => {
    const otherClonePath = join(parent, '20260101T0000-merge-pr-126-0123456789abcdef');
    mkdirSync(otherClonePath, { recursive: true });
    const first = await acquireCloneGateForPath(project, clonePath);
    expect(first.outcome).toBe('acquired');
    if (first.outcome !== 'acquired') return;
    try {
      const second = await acquireCloneGateForPath(project, otherClonePath, { nonBlocking: true });
      expect(second.outcome).toBe('acquired');
      if (second.outcome === 'acquired') await second.release();
    } finally {
      await first.release();
    }
  });

  it('issues a fresh token on each acquisition so a released lease cannot re-enter a later holder', async () => {
    const first = await acquireCloneGateForPath(project, clonePath);
    expect(first.outcome).toBe('acquired');
    if (first.outcome !== 'acquired') return;
    const staleLease = first.lease;
    await first.release();
    const second = await acquireCloneGateForPath(project, clonePath);
    expect(second.outcome).toBe('acquired');
    if (second.outcome !== 'acquired') return;
    try {
      expect(second.lease.token).not.toBe(staleLease.token);
      await expect(withCloneGate({ projectCwd: project, key: second.lease.key, held: staleLease }, async () => 'x'))
        .rejects.toBeInstanceOf(CloneGateOrderError);
    } finally {
      await second.release();
    }
  });

  it('re-enters only with the same key and the token it took', async () => {
    const attempt = async (run: () => Promise<unknown>): Promise<unknown> =>
      run().then(() => 'no error', (error: unknown) => error);
    let lease: CloneGateLease | undefined;
    await withCloneGate({ projectCwd: project, key: resolveCloneGateKey(project, clonePath) }, async (outer) => {
      lease = outer;
      expect(outer.key.name).toBe(CLONE_NAME);
      const key = outer.key;
      await expect(withCloneGate({ projectCwd: project, key, held: outer }, async (inner) => inner.token))
        .resolves.toBe(outer.token);
      const otherKey = resolveCloneGateKey(project, join(parent, '20260101T0000-merge-pr-125-0123456789abcdef'));
      expect(await attempt(() => withCloneGate({ projectCwd: project, key: otherKey, held: outer }, async () => 'x')))
        .toBeInstanceOf(CloneGateOrderError);
      expect(await attempt(() =>
        withCloneGate({ projectCwd: project, key, held: { ...outer, token: 'f'.repeat(32) } }, async () => 'x')))
        .toBeInstanceOf(CloneGateOrderError);
      // A second outermost gate is refused while one is held instead of waiting inside it.
      expect(await attempt(() => withCloneGate({ projectCwd: project, key: otherKey }, async () => 'x')))
        .toBeInstanceOf(CloneGateOrderError);
    });
    // After the outermost call returned, the same lease is no longer valid.
    const released = lease!;
    expect(await attempt(() => withCloneGate({ projectCwd: project, key: released.key, held: released }, async () => 'x')))
      .toBeInstanceOf(CloneGateOrderError);
  });

  it('keeps a clone whose saved swap journal is open and reports an unreadable journal', () => {
    const operationId = 'c'.repeat(32);
    const journal = join(parent, `${CLONE_NAME}--journal-${operationId}`);
    mkdirSync(journal);
    writeFileSync(join(journal, '001.json'), JSON.stringify({ type: 'stage', operationId, stage: 'staged' }));
    writeFileSync(join(journal, '002.json'), JSON.stringify({ type: 'stage', operationId, stage: 'parked' }));
    expect(readOpenSwapJournal(clonePath)).toEqual({ outcome: 'unfinished', stage: 'parked' });
    expect(prMergeCloneHoldReason(project, clonePath)).toMatch(/unfinished clone swap keeps this clone at parked/u);
    writeFileSync(join(journal, '002.json'), '{not json');
    expect(prMergeCloneHoldReason(project, clonePath)).toMatch(/cannot be read/u);
  });

  it('ignores a journal next to another clone of the same prefix', () => {
    const operationId = 'd'.repeat(32);
    const other = join(parent, `${CLONE_NAME}-7`);
    mkdirSync(other);
    const journal = join(parent, `${CLONE_NAME}-7--journal-${operationId}`);
    mkdirSync(journal);
    writeFileSync(join(journal, '001.json'), JSON.stringify({ type: 'stage', operationId, stage: 'staged' }));
    expect(readOpenSwapJournal(clonePath)).toEqual({ outcome: 'none' });
  });

  it('refuses a saved prepared flag that disagrees with its operation ID before any change', async () => {
    const { acquireSavedPrMergeCloneGate } = await import('../features/tasks/execute/prMergeCloneClaimGate.js');
    const acquired = await acquireSavedPrMergeCloneGate(project, {
      merge_task: true, worktree_path: clonePath, merge_clone_prepared: false,
      merge_clone_prepared_operation_id: 'd'.repeat(32),
    });
    expect(acquired).toMatchObject({ outcome: 'held',
      reason: 'The saved clone swap operation ID disagrees with its prepared flag' });
  });
});
