/**
 * #294: the clone gate of a saved PR merge task, taken before a claim, a setup failure save, a
 * retry, an interrupted-task recovery or a task deletion reads or writes the clone.
 *
 * The gate is keyed by the normalized clone parent and the recorded clone name, so a clone whose
 * directory is being moved aside keeps the same key while it is missing. The read-only checks read
 * files only: they never resolve the project's provider or Git settings, so a claim can decide
 * what to do before it takes any gate.
 */
import { existsSync } from 'node:fs';
import type { TaskState } from '../../../infra/task/index.js';
import type { TaskRecord } from '../../../infra/task/schema.js';
import {
  acquireCloneGateForPath, acquireCloneGateIfGated, logGateHeld,
  type CloneGateKey, type CloneGateLease,
} from '../../merge/clone-swap-gate.js';
import { getErrorMessage } from '../../../shared/utils/index.js';
import { readOpenSwapJournal } from './prMergeCloneQuietCheck.js';

/** The saved clone of a task record, when the record is a PR merge task with a clone path. */
export function savedPrMergeClonePathOf(
  record: Pick<TaskRecord, 'merge_task' | 'worktree_path'>,
): string | undefined {
  if (record.merge_task !== true) return undefined;
  const clonePath = record.worktree_path;
  return clonePath === undefined || clonePath === '' ? undefined : clonePath;
}

/**
 * The reason a saved PR merge clone must be left alone before the task state is read or saved,
 * or undefined when the caller may go on. Reads only; no gate is needed for this check.
 */
export function prMergeCloneHoldReason(projectCwd: string, clonePath: string): string | undefined {
  void projectCwd;
  const open = readOpenSwapJournal(clonePath);
  if (open.outcome === 'unfinished') {
    return `An unfinished clone swap keeps this clone at ${open.stage}`;
  }
  if (open.outcome === 'unknown') return open.reason ?? 'Clone swap journal cannot be read';
  return undefined;
}

/** A prepared flag saved without `true`, or with another operation, is not this caller's swap. */
export function isSavedSwapRecordConsistent(record: Pick<TaskRecord,
  'merge_clone_prepared' | 'merge_clone_prepared_operation_id'>): boolean {
  return record.merge_clone_prepared === true || record.merge_clone_prepared_operation_id === undefined;
}

export interface PrMergeCloneGateHold {
  readonly outcome: 'held';
  readonly reason: string;
  readonly key?: CloneGateKey;
}

export interface PrMergeCloneGateAcquired {
  readonly outcome: 'acquired';
  /** Undefined when the task has no saved clone path inside the managed boundary. */
  readonly lease: CloneGateLease | undefined;
  readonly key: CloneGateKey | undefined;
  readonly release: () => Promise<void>;
}

export type PrMergeCloneGateResult = PrMergeCloneGateAcquired | PrMergeCloneGateHold;

/**
 * The read-only gate check for a task record, before any state is changed or any clone is read:
 * the swap record must agree with itself and the clone must not carry an unfinished swap.
 */
export function savedClonePrecheck(
  projectCwd: string, record: Pick<TaskRecord, 'merge_task' | 'worktree_path' | 'merge_clone_prepared'
  | 'merge_clone_prepared_operation_id'>,
): { readonly key?: CloneGateKey } | { readonly reason: string } {
  if (!isSavedSwapRecordConsistent(record)) {
    return { reason: 'The saved clone swap operation ID disagrees with its prepared flag' };
  }
  const clonePath = savedPrMergeClonePathOf(record);
  if (clonePath === undefined) return {};
  const held = prMergeCloneHoldReason(projectCwd, clonePath);
  return held === undefined ? {} : { reason: held };
}

/**
 * Take the gate of one saved PR merge clone without waiting, then check the same two conditions
 * again under it. A task without a saved clone path, or with a path outside the managed boundary,
 * needs no gate and is reported acquired; the existing worktree checks cover that path. A gate
 * file or directory that cannot be created keeps the caller out: the retry, claim or deletion
 * never runs without the gate this clone's swap needs.
 */
export async function acquireSavedPrMergeCloneGate(
  projectCwd: string, record: { readonly merge_task?: boolean; readonly worktree_path?: string;
    readonly merge_clone_prepared?: boolean; readonly merge_clone_prepared_operation_id?: string },
): Promise<PrMergeCloneGateResult> {
  const precheck = savedClonePrecheck(projectCwd, record);
  if ('reason' in precheck) {
    logGateHeld(precheck.reason);
    return { outcome: 'held', reason: precheck.reason };
  }
  const clonePath = savedPrMergeClonePathOf(record);
  if (clonePath === undefined) {
    return { outcome: 'acquired', lease: undefined, key: undefined, release: async () => undefined };
  }
  let acquired: Awaited<ReturnType<typeof acquireCloneGateIfGated>>;
  try {
    acquired = await acquireCloneGateIfGated(projectCwd, clonePath, { nonBlocking: true });
  } catch (error) {
    // A place that cannot hold a gate file keeps the caller out; it never runs without the gate.
    const reason = `Clone gate cannot be taken: ${getErrorMessage(error)}`;
    logGateHeld(reason);
    return { outcome: 'held', reason };
  }
  if (acquired.outcome === 'not-gated') {
    // A clone TAKT placed under a boundary the project config does not name still owns a gate in
    // this project's area; only a path no managed boundary covers stays without one.
    return acquireUnnamedManagedCloneGate(projectCwd, clonePath);
  }
  if (acquired.outcome !== 'acquired') {
    const reason = acquired.outcome === 'unavailable'
      ? acquired.reason : `Clone gate is not available: ${acquired.reason}`;
    logGateHeld(reason);
    return { outcome: 'held', reason };
  }
  const held = prMergeCloneHoldReason(projectCwd, clonePath);
  if (held !== undefined) {
    await acquired.release();
    logGateHeld(held);
    return { outcome: 'held', reason: held };
  }
  return { outcome: 'acquired', lease: acquired.lease, key: acquired.lease.key, release: acquired.release };
}

/**
 * #294: the gate of a clone TAKT placed under a boundary this project's config does not name. It
 * is only taken when the clone is a real directory inside such a boundary; a path that points at
 * no clone keeps the existing worktree checks and no gate.
 */
async function acquireUnnamedManagedCloneGate(
  projectCwd: string, clonePath: string,
): Promise<PrMergeCloneGateResult> {
  if (!existsSync(clonePath)) {
    return { outcome: 'acquired', lease: undefined, key: undefined, release: async () => undefined };
  }
  const acquired = await acquireCloneGateForPath(projectCwd, clonePath, { nonBlocking: true });
  if (acquired.outcome !== 'acquired') {
    const reason = acquired.outcome === 'unavailable' ? acquired.reason : `Clone gate is not available: ${acquired.reason}`;
    logGateHeld(reason);
    return { outcome: 'held', reason };
  }
  const held = prMergeCloneHoldReason(projectCwd, clonePath);
  if (held !== undefined) {
    await acquired.release();
    logGateHeld(held);
    return { outcome: 'held', reason: held };
  }
  return { outcome: 'acquired', lease: acquired.lease, key: acquired.lease.key, release: acquired.release };
}

/** Whether a task state is a saved PR merge task whose clone the gate covers. */
export function isSavedPrMergeTaskState(task: TaskState): boolean {
  return task.mergeTask === true && task.worktreePath !== undefined && task.worktreePath !== '';
}
