/**
 * #294 / PR #309: the clone gate that serialises every TAKT entry point which may replace, restore
 * or remove one PR merge clone. The key is the normalized clone parent plus the recorded clone
 * name, so a clone whose directory is being moved aside keeps the same key while it is missing.
 *
 * The approved acquisition order is project execution lock, then this gate, then the goal
 * execution lock or the task store lock. Re-entry needs the same key and the same ownership token,
 * and only the outermost call releases the gate file.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { cloneBaseDirectoryForGate } from '../../infra/task/clone.js';
import { isQuietManagedClonePath } from '../tasks/execute/prMergeCloneQuietCheck.js';
import {
  tryAcquirePrivateFileLockHandle, type PrivateFileLockHandle,
} from '../../shared/utils/private-file-lock.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';

const log = createLogger('merge-clone-gate');

/** Directory under the project that owns one gate file per clone. */
const GATE_DIRECTORY = join('.takt', 'pr-merge-clone-gates');
const TOKEN_PATTERN = /^[0-9a-f]{32}$/u;
/** The clone name a saved PR merge task records: `...-merge-pr-<n>-<hex>`. */
const PR_MERGE_CLONE_NAME_PATTERN = /merge-pr-\d+-[0-9a-f]{16}$/u;
/** A path that names one of the swap's own moved copies never becomes a gate key of its own. */
const MOVED_COPY_PATTERN = /--(?:candidate|backup|journal|unchecked)/u;
const DEFAULT_GATE_TIMEOUT_MS = 10_000;
const NON_BLOCKING_TIMEOUT_MS = 1;

/** One clone gate: the normalized clone parent and the recorded clone name. */
export interface CloneGateKey {
  /** The managed clone parent after resolving symlinks inside the managed boundary. */
  readonly parent: string;
  /** The clone directory name as TAKT recorded it, never the name of a moved copy. */
  readonly name: string;
}

/** The gate held by the current execution, handed to every call that runs under it. */
export interface CloneGateLease {
  readonly key: CloneGateKey;
  readonly token: string;
}

export interface CloneGateOptions {
  /** The project whose `.takt` owns the gate files. */
  readonly projectCwd: string;
  readonly key: CloneGateKey;
  /** A lease the caller already owns; a different key is refused instead of taken. */
  readonly held?: CloneGateLease;
  /** Do not wait: refuse instead of queueing behind another holder. */
  readonly nonBlocking?: boolean;
  /** Longest wait for the gate when blocking, in milliseconds. */
  readonly timeoutMs?: number;
}

export class PrMergeCloneGateTimeoutError extends Error {
  constructor(readonly key: CloneGateKey, readonly timeoutMs: number) {
    super(`Timed out waiting for the PR merge clone gate: ${describeGateKey(key)}`);
  }
}

/** A caller must not start a clone gate while another clone gate is still held. */
export class CloneGateOrderError extends Error {}

function inside(directory: string, root: string): boolean {
  return directory === root || directory.startsWith(`${root}${sep}`);
}

/**
 * The project's configured clone base, read without creating it. The configuration is optional:
 * a claim reads a clone before it is allowed to touch the task its provider settings belong to,
 * so an unreadable or unavailable config simply leaves the legacy clone directories as the
 * boundary, and nothing is created as a side effect of a check.
 */
function managedCloneRoots(projectCwd: string): string[] {
  let configured: string | undefined;
  try {
    configured = cloneBaseDirectoryForGate(projectCwd)[0];
  } catch {
    configured = undefined;
  }
  const roots = configured === undefined ? [] : [configured];
  return roots.map((root) => {
    try {
      return realpathSync(root);
    } catch {
      return resolve(root);
    }
  });
}

/**
 * The saved clone name, when it is exactly a name TAKT allocates for a PR merge clone. A moved
 * copy carries an operation suffix and is refused, so a moved copy never becomes a second key.
 */
export function savedPrMergeCloneName(clonePath: string): string | undefined {
  const name = basename(resolve(clonePath));
  if (MOVED_COPY_PATTERN.test(name) || !PR_MERGE_CLONE_NAME_PATTERN.test(name)) return undefined;
  return name;
}

/**
 * Normalize the clone parent of a recorded clone path. The parent must sit inside the managed
 * clone base boundary (the configured worktree directory or the legacy clone directories) and
 * must not be a symlink. A missing parent resolves to its own resolved path, so a clone whose
 * parent is still being prepared gets the same key before and after it appears.
 */
export function normalizeCloneParent(projectCwd: string, clonePath: string): string {
  const candidate = resolve(clonePath);
  const roots = managedCloneRoots(projectCwd);
  const parentCandidate = dirname(candidate);
  // #294: the boundary protects the swap's own siblings, so the saved path must be inside it. The
  // legacy clone directories count even when the project config cannot be read: a claim cannot
  // depend on the provider settings of the task it is about to take.
  if (!roots.some((root) => inside(parentCandidate, root)
    || inside(parentCandidate, resolve(root)))
    && !isQuietManagedClonePath(projectCwd, clonePath)) {
    throw new Error(`Clone path is outside the managed clone base directory: ${clonePath}`);
  }
  // A parent that does not exist yet has no symlink of its own; a missing parent is the caller's
  // concern, because resolving or checking a gate key never creates a directory.
  let parent = parentCandidate;
  if (existsSync(parentCandidate)) {
    if (lstatSync(parentCandidate).isSymbolicLink()) throw new Error(`Clone parent must not be a symlink: ${parentCandidate}`);
    parent = realpathSync(parentCandidate);
  }
  if (!roots.some((root) => inside(parent, root)) && !isQuietManagedClonePath(projectCwd, clonePath)) {
    throw new Error(`Clone parent is outside the managed clone base directory: ${parent}`);
  }
  return parent;
}

/**
 * The gate key of a recorded clone path. A path outside the managed clone boundary, or one naming
 * a moved copy, is refused; any other saved name owns its own key, so a clone recorded under
 * another name still has a gate instead of running unprotected.
 */
export function resolveCloneGateKey(projectCwd: string, clonePath: string): CloneGateKey {
  const name = savedPrMergeCloneName(clonePath) ?? savedCloneName(clonePath);
  if (name === undefined) {
    throw new Error(`Saved PR merge clone path does not name a gate-able directory: ${clonePath}`);
  }
  return { parent: normalizeCloneParent(projectCwd, clonePath), name };
}

/** The directory name of a saved clone path, unless it names one of the swap's moved copies. */
function savedCloneName(clonePath: string): string | undefined {
  const name = basename(resolve(clonePath));
  if (name === '' || name === '.' || name === '..' || MOVED_COPY_PATTERN.test(name)) return undefined;
  return name;
}

export function sameCloneGateKey(left: CloneGateKey, right: CloneGateKey): boolean {
  return left.parent === right.parent && left.name === right.name;
}

export function describeGateKey(key: CloneGateKey): string {
  return join(key.parent, key.name);
}

function keyId(key: CloneGateKey): string {
  return createHash('sha256').update(`${key.parent}\u0000${key.name}`).digest('hex');
}

function gatePath(projectCwd: string, key: CloneGateKey): string {
  return join(resolve(projectCwd), GATE_DIRECTORY, `${keyId(key)}.lock`);
}

interface HeldGate {
  readonly key: CloneGateKey;
  readonly token: string;
  depth: number;
}

const heldGates = new Map<string, HeldGate>();

function heldId(key: CloneGateKey): string {
  return `${key.parent}\u0000${key.name}`;
}

/**
 * The ownership token is derived from a process-local secret and the key, so the same token is
 * handed through one execution while a token for another key, or a token read from a file, can
 * never re-enter this gate.
 */
const leaseSecret = createHmac('sha256', 'takt-pr-merge-clone-gate')
  .update(`${process.pid}\u0000${process.ppid}\u0000${Date.now().toString(36)}\u0000${Math.random()}`)
  .digest('hex');

function cloneGateToken(key: CloneGateKey): string {
  return createHmac('sha256', leaseSecret).update(`${key.parent}\u0000${key.name}`).digest('hex').slice(0, 32);
}

function sameToken(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  return timingSafeEqual(Buffer.from(left, 'utf-8'), Buffer.from(right, 'utf-8'));
}

function enter(key: CloneGateKey): CloneGateLease {
  const token = cloneGateToken(key);
  const held = heldGates.get(heldId(key));
  if (held === undefined) {
    heldGates.set(heldId(key), { key, token, depth: 1 });
  } else {
    if (!sameToken(held.token, token)) throw new CloneGateOrderError('Clone gate token changed while it was held');
    held.depth += 1;
  }
  return { key, token };
}

function leave(lease: CloneGateLease): void {
  const held = heldGates.get(heldId(lease.key));
  if (held === undefined || !sameToken(held.token, lease.token)) {
    throw new CloneGateOrderError('Clone gate release requires the ownership token that was taken');
  }
  held.depth -= 1;
  if (held.depth === 0) heldGates.delete(heldId(lease.key));
}

/**
 * Run `action` under the gate. A call that passes the lease it already holds re-enters without
 * touching the gate file; only the outermost call takes and releases it. A caller that holds a
 * different key, or takes another key while one is held, is refused.
 */
export async function withCloneGate<Result>(
  options: CloneGateOptions,
  action: (lease: CloneGateLease) => Promise<Result>,
): Promise<Result> {
  const { projectCwd } = options;
  if (options.held !== undefined) {
    const key = options.key;
    if (!TOKEN_PATTERN.test(options.held.token) || !sameCloneGateKey(options.held.key, key)) {
      throw new CloneGateOrderError('Clone gate re-entry requires the same key and ownership token');
    }
    const held = heldGates.get(heldId(key));
    if (held === undefined || !sameToken(held.token, options.held.token)) {
      throw new CloneGateOrderError('The handed clone gate lease is not held by this execution');
    }
    const entered = enter(key);
    try {
      return await action(entered);
    } finally {
      leave(entered);
    }
  }
  const key = options.key;
  if (heldGates.size > 0) {
    throw new CloneGateOrderError('A clone gate is already held; close it before taking another clone gate');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
  const lockPath = gatePath(projectCwd, key);
  let handle: PrivateFileLockHandle | { readonly busy: true };
  try {
    // #294: the gate files live under the project's `.takt`, created here for the same gate the
    // swap and the claim use; a place that cannot hold them keeps the caller out.
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    handle = await takeGateFile(lockPath,
      options.nonBlocking === true ? NON_BLOCKING_TIMEOUT_MS : timeoutMs);
  } catch (error) {
    // A place that cannot hold a gate file keeps the caller out; it never runs without the gate.
    log.error('PR merge clone gate could not be taken', { reason: getErrorMessage(error) });
    throw new PrMergeCloneGateTimeoutError(key,
      options.nonBlocking === true ? NON_BLOCKING_TIMEOUT_MS : timeoutMs);
  }
  if ('busy' in handle) throw new PrMergeCloneGateTimeoutError(key,
    options.nonBlocking === true ? NON_BLOCKING_TIMEOUT_MS : timeoutMs);
  const lease = enter(key);
  try {
    return await action(lease);
  } finally {
    heldGates.delete(heldId(key));
    handle.release();
  }
}

/**
 * Take the gate file: once without waiting, or by retrying until the deadline. The caller keeps
 * the returned handle and releases exactly the file it created.
 */
async function takeGateFile(
  lockPath: string, timeoutMs: number,
): Promise<PrivateFileLockHandle | { readonly busy: true }> {
  const immediate = tryAcquirePrivateFileLockHandle(lockPath);
  if (immediate.acquired) return immediate;
  if (timeoutMs <= NON_BLOCKING_TIMEOUT_MS) return { busy: true };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const attempt = tryAcquirePrivateFileLockHandle(lockPath);
    if (attempt.acquired) return attempt;
    if (Date.now() >= deadline) return { busy: true };
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

/**
 * Take the gate for a batch without waiting: the item whose gate is held by another execution is
 * kept for the next attempt. The caller runs its whole batch under the returned release.
 */
export function tryAcquireCloneGateFile(
  projectCwd: string, clonePath: string,
): { readonly outcome: 'acquired'; readonly key: CloneGateKey; readonly release: () => void }
  | { readonly outcome: 'busy'; readonly reason: string } {
  const keyed = cloneGateKeyOrReason(projectCwd, clonePath);
  if ('reason' in keyed) return { outcome: 'busy', reason: keyed.reason };
  const attempt = tryAcquirePrivateFileLockHandle(gatePath(projectCwd, keyed.key));
  if (!attempt.acquired) return { outcome: 'busy', reason: attempt.reason.message };
  const lease = enter(keyed.key);
  let released = false;
  return {
    outcome: 'acquired', key: keyed.key,
    release: () => {
      if (released) return;
      released = true;
      try {
        leave(lease);
      } finally {
        attempt.release();
      }
    },
  };
}

/** Whether a saved clone path is outside the managed clone boundary, so it owns no gate. */
export function outsideManagedCloneBoundary(projectCwd: string, clonePath: string): boolean {
  try {
    normalizeCloneParent(projectCwd, clonePath);
    return false;
  } catch {
    return true;
  }
}

/**
 * The gate for a saved PR merge clone path, or why it cannot be keyed. Entry points that may not
 * wait call this before reading the clone or saving task state; a refusal keeps the caller out.
 */
export function cloneGateKeyOrReason(projectCwd: string, clonePath: string):
  { readonly key: CloneGateKey } | { readonly reason: string } {
  try {
    return { key: resolveCloneGateKey(projectCwd, clonePath) };
  } catch (error) {
    return { reason: getErrorMessage(error) };
  }
}

/**
 * Take the gate for a recorded clone path before a first change. The blocking form waits for the
 * gate; `nonBlocking` reports `busy` instead. With `lease` the call re-enters the same gate.
 */
export async function acquireCloneGateForPath(
  projectCwd: string, clonePath: string,
  options: { readonly lease?: CloneGateLease; readonly nonBlocking?: boolean; readonly timeoutMs?: number } = {},
): Promise<{ readonly outcome: 'acquired'; readonly lease: CloneGateLease; readonly release: () => Promise<void> }
  | { readonly outcome: 'busy' | 'unavailable'; readonly reason: string }> {
  const keyed = cloneGateKeyOrReason(projectCwd, clonePath);
  if ('reason' in keyed) return { outcome: 'unavailable', reason: keyed.reason };
  if (options.lease !== undefined) {
    const acquired = await withCloneGate({ projectCwd, key: keyed.key, held: options.lease },
      async (lease) => lease);
    return { outcome: 'acquired', lease: acquired, release: async () => undefined };
  }
  if (heldGates.size > 0) {
    // A second gate never waits inside another: the caller either re-enters with its lease or stops.
    return { outcome: 'busy', reason: 'A clone gate is already held by this execution' };
  }
  const lockPath = gatePath(projectCwd, keyed.key);
  let handle: PrivateFileLockHandle | { readonly busy: true };
  try {
    // #294: the gate files live under the project's `.takt`; this acquisition may create it.
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    handle = await takeGateFile(lockPath,
      options.nonBlocking === true ? NON_BLOCKING_TIMEOUT_MS : options.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS);
  } catch (error) {
    // A place that cannot hold a gate file (disk full, permissions) keeps the caller out; it
    // never falls back to running without the gate.
    const reason = `Clone gate file cannot be used: ${getErrorMessage(error)}`;
    log.error('PR merge clone gate could not be taken', { reason });
    return { outcome: 'unavailable', reason };
  }
  if ('busy' in handle) {
    return { outcome: 'busy', reason: `Timed out waiting for the PR merge clone gate: ${describeGateKey(keyed.key)}` };
  }
  const lease = enter(keyed.key);
  let released = false;
  return {
    outcome: 'acquired', lease,
    release: async () => {
      if (released) return;
      released = true;
      try {
        leave(lease);
      } finally {
        handle.release();
      }
    },
  };
}

/** The saved clone path of a PR merge task record, when it has one. */
export function savedPrMergeClonePath(clonePath: string | undefined): string | undefined {
  if (clonePath === undefined || clonePath === '') return undefined;
  return resolve(clonePath);
}

export function logGateHeld(reason: string, key?: CloneGateKey): void {
  log.info('PR merge clone gate kept the caller from touching this clone', {
    reason, ...(key === undefined ? {} : { clone: describeGateKey(key) }),
  });
}
