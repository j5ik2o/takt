import { describe, expect, it } from 'vitest';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import { createBoundedSensitiveValues, type BoundedSensitiveValues } from '../shared/utils/sensitive-value.js';
import { checkUntrackedTransition } from './helpers/sensitive-rewrite-checks.js';
import { requireScanner, requireStreamSubject, type ResumeState, type Scan } from './helpers/sensitive-rewrite-mouths.js';
import type { StreamLike } from './helpers/sensitive-stream-harness.js';
import { LONG_VALUE_COLUMNS, valueColumns } from './helpers/sensitive-value-columns.js';

// The transition of P9 (docs/design/redaction-rewrite.md 9, 5.7): `streamBound.hasUntrackedValues` is
// false before the first write that could not hold a found value, and true from it on. It fails
// before the rewrite: there is no stream of 5.1, no scanner and no third bound.

const TIMEOUT = scaledMs(300_000);

/** The columns that find more than the bound holds, so a transition that never happens is a failure. */
const MUST_LEAVE_OUT = [/^(?:re-)?json 2100 /u, /^(?:12000|20000) chars x /u];
/** The column that fits within the 1 MiB streamBound (and 3 MiB total), so every value stays tracked. */
const MUST_HOLD_ALL = [/^4000 chars x /u];

describe('P9: the flag turns true at the first write that left a value out', () => {
  it.each([...valueColumns(), ...LONG_VALUE_COLUMNS])('$name', async ({ name, writes }) => {
    const subject = requireStreamSubject();
    const scan = await requireScanner();
    const stream = subject.create();
    const result = checkUntrackedTransition(stream, scan, writes);
    expect(result.violation).toBeUndefined();
    if (MUST_LEAVE_OUT.some((pattern) => pattern.test(name))) expect(result.firstLeftOut).toBeDefined();
    if (MUST_HOLD_ALL.some((pattern) => pattern.test(name))) {
      expect(result.firstLeftOut).toBeUndefined();
      expect(stream.sensitiveValues.streamBound.hasUntrackedValues).toBe(false);
    }
  }, TIMEOUT);
});

describe('the transition check can fail', () => {
  const blind: Scan = () => ({ findings: [], ranges: [], values: new Set(), open: undefined, end: {} as ResumeState });
  const writes = ['password=Zq1Zq\n', 'password=Zq2Zq\n', 'password=Zq3Zq\n'];

  /** Holds the first value only; `flag` says what the third bound reports after each write. */
  function fake(flag: (index: number) => boolean): StreamLike<BoundedSensitiveValues> {
    let index = -1;
    const values = createBoundedSensitiveValues();
    values.collect({ password: 'Zq1Zq' });
    const sensitiveValues = {
      values: values.values,
      get hasUntrackedValues() { return flag(index); },
      streamBound: { get hasUntrackedValues() { return flag(index); } },
    } as unknown as BoundedSensitiveValues;
    return {
      sensitiveValues,
      write: (text) => { index += 1; return { text, ranges: [] }; },
      flush: () => ({ text: '', ranges: [] }),
      preview: () => '',
    };
  }

  it('accepts a flag that turns true at the write that left a value out', () => {
    expect(checkUntrackedTransition(fake((index) => index >= 1), blind, writes))
      .toEqual({ violation: undefined, firstLeftOut: 1 });
  });

  it.each([
    ['early', (index: number) => index >= 0],
    ['late', (index: number) => index >= 2],
    ['never', () => false],
  ])('rejects a flag that is %s', (_name, flag) => {
    expect(checkUntrackedTransition(fake(flag), blind, writes).violation).toBeDefined();
  });
});
