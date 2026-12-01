/**
 * Regression for the 16 KiB bound of the aggregated same-save warning (#188/#200), reported in the
 * review of PR #308 (`src/features/tasks/execute/pendingSetupFailures.ts`).
 *
 * `formatDualWarning` measures the task name and reason in raw UTF-8 bytes before the terminal
 * sanitizer turns a newline into `\n` (two bytes) and the other C0/C1 controls into `\xNN`
 * (four bytes). A reason that is mostly control characters therefore grows past `limitBytes`, and
 * the whole line no longer fits the bound `DaemonLogger` accepts.
 *
 * The line must stay within the limit for a reason that mixes a newline or other control bytes
 * with multi-byte text and a secret the existing redaction hides. A reason without control
 * characters already fits and must keep its current output, so that case is the control here.
 */

import { describe, expect, it } from 'vitest';
import {
  formatDualWarning,
  MAX_DUAL_WARNING_BYTES,
} from '../features/tasks/execute/pendingSetupFailures.js';

const SECRET = 'sk-live-abcdef1234567890';

/** The daemon log rejects a message over this many UTF-8 bytes (`DaemonLogger`). */
const LIMIT = MAX_DUAL_WARNING_BYTES;

function bytesOf(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

describe('aggregated same-save warning stays within the UTF-8 limit (#188/#200)', () => {
  it('keeps one line within 16 KiB for a reason of newlines that the sanitizer escapes', () => {
    const line = formatDualWarning('goal-task-name', `ENOSPC ${'\n'.repeat(9000)}`);

    expect(bytesOf(line)).toBeLessThanOrEqual(LIMIT);
    // Escaped on one line: no raw control character survives.
    expect(line).not.toMatch(/[\u0000-\u001f\u007f\u0080-\u009f]/u);
    // The fixed breakdown stays, so the line still says both follow-ups were lost.
    expect(line).toMatch(/initial manager notification failed/i);
    expect(line).toMatch(/task finish hook was not run/i);
  });

  it('keeps one line within 16 KiB for a reason of other C0 control bytes', () => {
    const line = formatDualWarning('goal-task-name', '\u0001'.repeat(6000));

    expect(bytesOf(line)).toBeLessThanOrEqual(LIMIT);
    expect(line).not.toMatch(/[\u0000-\u001f\u007f\u0080-\u009f]/u);
    expect(line).toMatch(/task finish hook was not run/i);
  });

  it('keeps one line within 16 KiB when newlines, multi-byte text, and a secret share the reason', () => {
    const line = formatDualWarning(
      'goal-task-name',
      `api_token=${SECRET} ${'\n'.repeat(9000)}`,
    );

    expect(bytesOf(line)).toBeLessThanOrEqual(LIMIT);
    expect(line).not.toMatch(/[\u0000-\u001f\u007f\u0080-\u009f]/u);
    // The existing redaction still hides the secret next to the escaped controls.
    expect(line).not.toContain(SECRET);
  });

  it('keeps the current output for a reason without control characters', () => {
    // A long multi-byte reason with no control bytes already fits the bound before this fix.
    const line = formatDualWarning('goal-task-name', `ENOSPC ${'界'.repeat(9000)}`);

    expect(bytesOf(line)).toBeLessThanOrEqual(LIMIT);
    // Reduced from the end, but the fixed sentences stay intact.
    expect(line.startsWith('Saved task "goal-task-name". Initial manager notification failed (ENOSPC ')).toBe(true);
    expect(line.endsWith('). The hook will not be retried.')).toBe(true);
  });
});
