/**
 * One warning for a saved task whose manager notification and task finish hook were both lost
 * (`docs/design/same-save-dual-warning.md`, #188/#200).
 *
 * The save side keeps the failed manager notification as a `PendingSetupFailure` until the hook
 * side of the same saved state claims it. A local claim and the worker pool share this module so
 * the line has one shape, one retry-mark sentence, and one UTF-8 size limit.
 */

import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import { sanitizeTerminalText } from '../../../shared/utils/text.js';
import { truncateUtf8 } from '../../../shared/utils/utf8.js';

/**
 * Fixed text for a hook the runner reports as not started; the executable, arguments and error
 * text are kept out of the new warning.
 */
export const HOOK_COULD_NOT_START = 'could not start';

/** Fixed text for an aggregated save whose hook side could not read the project configuration. */
export const HOOK_COULD_NOT_READ_CONFIG = 'could not read project configuration';

/** The daemon log accepts a `message` up to this many UTF-8 bytes (`DaemonLogger`). */
export const MAX_DUAL_WARNING_BYTES = 16 * 1024;

/** A setup failure whose manager notification failed. It belongs to the hook side of one save. */
export interface PendingSetupFailure {
  readonly taskName: string;
  /** The run slug the save wrote (`setup-<uuid>`); a state of another attempt does not match. */
  readonly runSlug?: string;
  /** The reason from the manager warning, sanitized with `sanitizeSensitiveText`. */
  readonly reason: string;
  /** The usual manager warning, shown when no hook side of the same save speaks for the failure. */
  readonly managerWarning: string;
}

/** A failure handed back by `takeAnswered`/`releaseAll`, with whether the hook side answered it. */
export interface ReleasedSetupFailure extends PendingSetupFailure {
  readonly claimed: boolean;
}

const SAVED_PREFIX = 'Saved task ';
const MANAGER_MIDDLE = '. Initial manager notification failed (';
const RETRY_SENTENCE = '). A notification retry mark was recorded at save time.';
const HOOK_MIDDLE = 'Task finish hook was not run (';
const HOOK_TRAILER = '). The hook will not be retried.';

/** Room left under the limit when a retry has to reduce the parts again. */
const OVERFLOW_MARGIN_BYTES = 8;

/** The fixed sentences the reduced task name and reason must not cut away. */
function fixedBytes(hookReason: string): number {
  return Buffer.byteLength(
    SAVED_PREFIX + MANAGER_MIDDLE + RETRY_SENTENCE + HOOK_MIDDLE + hookReason + HOOK_TRAILER, 'utf8',
  );
}

/**
 * Hides secrets first, then escapes controls for a single terminal line. The order matters: escaping
 * first can split a value the redaction matches, and the escaped bytes are what the size limit must
 * measure because a newline becomes `\n` (two bytes) and another control becomes `\xNN` (four bytes).
 */
function displayText(value: string): string {
  return sanitizeTerminalText(sanitizeSensitiveText(value));
}

/**
 * Shortens `name` and `reason` from the end so the whole line stays within `limitBytes` UTF-8 bytes.
 * Both are already escaped by `displayText`, so the measured size is the shown size. The fixed
 * sentences stay intact. The reason keeps at least half of the budget unless the name is short.
 */
function truncateParts(
  name: string, reason: string, limitBytes: number, hookReason: string,
): { name: string; reason: string } {
  const budget = limitBytes - fixedBytes(hookReason) - 2;
  const nameBytes = Buffer.byteLength(name, 'utf8');
  if (nameBytes + Buffer.byteLength(reason, 'utf8') <= budget) return { name, reason };
  const shownName = truncateUtf8(name, Math.min(nameBytes, Math.floor(budget / 2))).value;
  const shownReason = truncateUtf8(reason, budget - Buffer.byteLength(shownName, 'utf8')).value;
  return { name: shownName, reason: shownReason };
}

/** The line for the given parts, before the size limit is applied. */
function assemble(name: string, reason: string, hookReason: string): string {
  return SAVED_PREFIX + `"${name}"` + MANAGER_MIDDLE + reason + RETRY_SENTENCE
    + HOOK_MIDDLE + hookReason + HOOK_TRAILER;
}

/** The finished line, sanitized and bounded to `limitBytes` UTF-8 bytes. */
export function formatDualWarning(
  taskName: string,
  reason: string,
  hookReason: string = HOOK_COULD_NOT_START,
  limitBytes = MAX_DUAL_WARNING_BYTES,
): string {
  const name = displayText(taskName);
  // The manager's reason is hidden and escaped before it is measured, so the escapes the terminal
  // pass adds cannot push the line over the bound. The final pass over the whole line is a no-op on
  // already escaped parts; it stays as the single place the notice is sanitized.
  const shownReason = displayText(reason);
  let limit = limitBytes;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const shown = truncateParts(name, shownReason, limit, hookReason);
    const line = displayText(assemble(shown.name, shown.reason, hookReason));
    const over = Buffer.byteLength(line, 'utf8') - limitBytes;
    if (over <= 0) return line;
    // Only a limit smaller than the fixed sentences needs this reduction; it is bounded so a fixed
    // sentence that alone exceeds the limit cannot loop.
    limit -= over + OVERFLOW_MARGIN_BYTES;
    if (limit <= 0) break;
  }
  // The fixed sentences alone exceed `limitBytes`: keep the bound and the single-line shape.
  return truncateUtf8(
    displayText(assemble(name, shownReason, hookReason)), limitBytes,
  ).value;
}

/**
 * Holds the failed manager notifications of one save batch for the hook side of the same saved
 * state. The batch is passed to the hook side as an argument, so copying the saved states changes
 * nothing. The hook side takes the saves it answers with `takeAnswered`; every failure that remains
 * is reported exactly once by its owner through `releaseAll`.
 */
export class PendingSetupFailures {
  private readonly entries = new Map<string, PendingSetupFailure>();
  private readonly claimed = new Set<string>();

  add(pending: PendingSetupFailure): void {
    // A repeated save of the same name in one batch keeps the first failure; a newer save has a new run slug.
    if (this.entries.has(pending.taskName)) return;
    this.entries.set(pending.taskName, pending);
  }

  /** Whether the batch still holds the failed notification of `taskName`. */
  has(taskName: string): boolean {
    return this.entries.has(taskName);
  }

  /**
   * Whether the hook side answers the save `state`. The hook side answers with the aggregated line
   * only when the hook did not run; `markAnswered` records that, so the save side states every other
   * outcome with its usual manager warning.
   */
  claim(state: { name: string; runSlug?: string }): PendingSetupFailure | undefined {
    const pending = this.entries.get(state.name);
    if (pending === undefined) return undefined;
    // A save without a run slug never matches an attempt; every save carries the slug it was written with.
    if (pending.runSlug === undefined || pending.runSlug !== state.runSlug) return undefined;
    return pending;
  }

  /** Marks the failure of `taskName` as answered by the aggregated line of its hook side. */
  markAnswered(taskName: string): void {
    this.claimed.add(taskName);
  }

  /**
   * Takes and forgets the failure the hook side answered with the aggregated line. The saves it did
   * not answer stay, so their owner still states the usual manager warning exactly once.
   */
  takeAnswered(): ReleasedSetupFailure[] {
    const answered: ReleasedSetupFailure[] = [];
    for (const [taskName, pending] of this.entries) {
      if (!this.claimed.has(taskName)) continue;
      answered.push({ ...pending, claimed: true });
      this.entries.delete(taskName);
      this.claimed.delete(taskName);
    }
    return answered;
  }

  /**
   * Removes and returns every failure left, in insertion order. A failure the hook side answered is
   * marked claimed and shown by that side; the rest is unclaimed and shown by this caller.
   */
  releaseAll(): ReleasedSetupFailure[] {
    const released = [...this.entries.values()].map((pending) => ({
      ...pending, claimed: this.claimed.has(pending.taskName),
    }));
    this.entries.clear();
    this.claimed.clear();
    return released;
  }
}
