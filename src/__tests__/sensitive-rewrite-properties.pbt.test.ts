import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import { setExecutionSecrets } from '../shared/utils/execution-secrets.js';
import { scanSensitiveText } from '../shared/utils/sensitive-scan.js';
import { createSensitiveTextStreamRedactor, type SensitiveTextCommit } from '../shared/utils/sensitive-stream.js';
import { executionSecretRanges, executionSecretSpellings, maskSensitiveRanges, sanitizeSensitiveText, sensitiveTextRanges } from '../shared/utils/sensitive-text.js';
import {
  MAX_TRACKED_SENSITIVE_SINGLE_VALUE_BYTES,
  MAX_TRACKED_SENSITIVE_VALUE_BYTES,
  sanitizeSensitiveTextWithKnownValues,
  type BoundedSensitiveValues,
  type SensitiveValueBoundView,
} from '../shared/utils/sensitive-value.js';
import * as e626Text from './helpers/e626-sensitive-text.js';
import { streamScenario } from './helpers/sensitive-stream-arbitraries.js';
import { checkSameAsReference, currentSubject, masked, missingFrom, shownMore } from './helpers/sensitive-stream-harness.js';
import { referenceSubject } from './helpers/sensitive-stream-reference.js';
import { LONG_VALUE_COLUMNS, valueColumn } from './helpers/sensitive-value-columns.js';

// P4, S-window of P6, P9 and P11 (docs/design/redaction-rewrite.md 9). They fail before the rewrite.

const NUM_RUNS = (() => {
  const parsed = Number.parseInt(process.env.TAKT_PBT_NUM_RUNS ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 400;
})();
const SEED = Number.parseInt(process.env.TAKT_PBT_SEED ?? '', 10);
const runs = { numRuns: NUM_RUNS, seed: Number.isInteger(SEED) ? SEED : 283 };
const TIMEOUT = scaledMs(Math.max(300_000, NUM_RUNS * 500));
const NL = '\n';
const MAX_PENDING = 10_000;

const marker = fc.integer({ min: 0, max: 899 }).map((id) => ['Zq', String(id), 'Zq'].join(''));

const streamed = (writes: readonly string[]): string => {
  const redactor = createSensitiveTextStreamRedactor();
  return writes.map((text) => redactor.write(text, undefined)).join('') + redactor.flush(undefined);
};

describe('P4: a value of 4 or more characters is hidden wherever it appears again', () => {
  const echoed = fc.tuple(fc.constantFrom('password=', 'token: ', '--password ', 'api_key='), marker, fc.constantFrom(' echo ', `${NL}echo `, '; use '))
    .map(([key, value, between]) => ({ value, text: `${key}${value}${between}${value}${NL}` }));

  it('display', () => {
    fc.assert(fc.property(echoed, ({ value, text }) => {
      expect(sanitizeSensitiveText(text)).not.toContain(value);
    }), runs);
  }, TIMEOUT);

  it('stream', () => {
    fc.assert(fc.property(echoed, ({ value, text }) => {
      expect(streamed([text])).not.toContain(value);
    }), runs);
  }, TIMEOUT);
});

// Below the forced cut, so no commit carries text over to the next window.
const shortScenario = streamScenario.filter((scenario) => scenario.writes.reduce((sum, step) => sum + step.text.length, 0) < MAX_PENDING);

// A commit that leaves nothing pending: its window is the committed text itself.
describe('P6: S-window', () => {
  it('a commit that empties the window hides what the display of that window hides', () => {
    fc.assert(fc.property(shortScenario, (scenario) => {
      const stream = currentSubject.create();
      let pending = 0;
      const check = (commit: SensitiveTextCommit): void => {
        pending -= commit.text.length;
        if (pending === 0) expect(shownMore(masked(commit), sanitizeSensitiveText(commit.text))).toBeUndefined();
      };
      for (const step of scenario.writes) {
        pending += step.text.length;
        check(stream.write(step.text, currentSubject.source(step.source), step.substrings));
      }
      check(stream.flush(currentSubject.source(scenario.flushSource), scenario.flushSubstrings));
    }), runs);
  }, TIMEOUT);
});

type WithStreamBound = BoundedSensitiveValues & { readonly streamBound?: SensitiveValueBoundView };

/** The third bound of design 5.7. It does not exist before the rewrite. */
function streamBoundOf(values: BoundedSensitiveValues): SensitiveValueBoundView {
  const bound = (values as WithStreamBound).streamBound;
  expect(bound, 'sensitiveValues.streamBound (design 5.7)').toBeDefined();
  return bound!;
}

describe('P9: S-values', () => {
  it('values found in a committed segment are in sensitiveValues', () => {
    fc.assert(fc.property(shortScenario, (scenario) => {
      const stream = currentSubject.create();
      for (const step of scenario.writes) {
        const commit = stream.write(step.text, currentSubject.source(step.source), step.substrings);
        const found = new Set<string>();
        e626Text.collectEmbeddedSensitiveValues(commit.text, found);
        if ((stream.sensitiveValues as WithStreamBound).streamBound?.hasUntrackedValues === true) return;
        expect(missingFrom(found, stream.sensitiveValues.values)).toBeUndefined();
      }
    }), runs);
  }, TIMEOUT);

  const columns = [
    valueColumn('json', 2_100, 'lines', false),
    valueColumn('bearer', 2_100, 'lines', false),
    valueColumn('mix', 2_100, '4k', false),
    ...LONG_VALUE_COLUMNS,
  ];

  // The values of the new scanner are not visible from here, so the two directions are stated apart:
  // a value that was not held sets the flag, and the flag stays false far below every limit.
  it.each(columns)('streamBound.hasUntrackedValues says whether a value was left out: $name', ({ writes }) => {
    const stream = currentSubject.create();
    const found = new Set<string>();
    for (const text of writes) {
      e626Text.collectEmbeddedSensitiveValues(stream.write(text, undefined).text, found);
      const untracked = streamBoundOf(stream.sensitiveValues).hasUntrackedValues;
      if (missingFrom(found, stream.sensitiveValues.values) !== undefined) expect(untracked).toBe(true);
      const sizes = [...found].map((value) => Buffer.byteLength(value));
      const farBelow = found.size <= 500
        && sizes.reduce((sum, size) => sum + size, 0) <= MAX_TRACKED_SENSITIVE_VALUE_BYTES / 4
        && sizes.every((size) => size <= MAX_TRACKED_SENSITIVE_SINGLE_VALUE_BYTES);
      if (farBelow) expect(untracked).toBe(false);
      if (untracked) break;
    }
  }, TIMEOUT);
});

/** The three spellings of design 5.10. */
const spellings = (value: string): string[] => [...new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)])];

/** A window of 4 characters of any spelling that `output` shows. */
function shownPiece(secret: string, output: string): string | undefined {
  const pieces = new Set(spellings(secret).flatMap((spelling) =>
    Array.from({ length: Math.max(0, spelling.length - 3) }, (_, at) => spelling.slice(at, at + 4))));
  return [...pieces].find((piece) => output.includes(piece));
}

function splitAt(text: string, cuts: readonly number[]): string[] {
  const points = [...new Set(cuts.map((at) => Math.min(at, text.length)))].sort((a, b) => a - b);
  return [0, ...points].map((from, index) => text.slice(from, points[index] ?? text.length));
}

const executionSecret = fc.constantFrom(
  ['abc9Qx', 'def7Wy'].join(''),
  ['abc9Qx', 'def7Wy'].join(NL),
  ['abc9Qx', 'def7Wy'].join(' '),
  'abc9Qx"def7Wy/mn',
  'lq7mk2'.repeat(1_000),
  'lq7mk2'.repeat(1_700),
);

const around = fc.constantFrom<readonly [string, string]>(
  ['pre ', ` post${NL}`],
  [`head${NL}`, ` password="open${NL}next${NL}`],
  ['password=', `${NL}`],
  ['token: ', ` end${NL}`],
  ['x'.repeat(9_995), ` tail${NL}`],
  ['x'.repeat(5_000), ` tail${NL}`],
);

const executionCase = fc.tuple(executionSecret, around, fc.nat(2)).chain(([secret, [head, tail], spelling]) => {
  const written = spellings(secret)[spelling % spellings(secret).length]!;
  const text = head + written + tail;
  const near = fc.integer({ min: Math.max(0, head.length - 4), max: Math.min(text.length, head.length + written.length + 8) });
  return fc.array(near, { maxLength: 3 }).map((cuts) => ({ secret, text, writes: splitAt(text, cuts) }));
});

describe('P11: execution secrets are hidden on every path (5.10)', () => {
  afterEach(() => setExecutionSecrets([]));

  const property = (output: (input: { secret: string; text: string; writes: string[] }) => string): void => {
    fc.assert(fc.property(executionCase, (input) => {
      setExecutionSecrets([input.secret]);
      expect(shownPiece(input.secret, output(input))).toBeUndefined();
    }), runs);
  };

  it('display', () => property(({ text }) => sanitizeSensitiveText(text)), TIMEOUT);
  it('known values', () => property(({ text }) => sanitizeSensitiveTextWithKnownValues(text, {})), TIMEOUT);
  it('ranges', () => property(({ text }) => maskSensitiveRanges(text, sensitiveTextRanges(text, new Set()))), TIMEOUT);
  it('stream commits and flush', () => property(({ writes }) => streamed(writes)), TIMEOUT);
  it('SensitiveTextStream commits', () => property(({ writes }) => {
    const stream = currentSubject.create();
    return writes.map((text) => masked(stream.write(text, undefined))).join('') + masked(stream.flush(undefined));
  }), TIMEOUT);
  it('preview after every write', () => property(({ writes }) => {
    const redactor = createSensitiveTextStreamRedactor();
    return writes.map((text) => {
      redactor.write(text, undefined);
      return redactor.preview(undefined);
    }).join('\u0000');
  }), TIMEOUT);

  const overlapping = fc.tuple(fc.constantFrom('Qx9', 'xy\n', 'Kv7m'), fc.integer({ min: 2, max: 4 }), fc.integer({ min: 1, max: 4 }))
    .chain(([unit, size, extra]) => {
      const text = `a ${unit.repeat(size + extra)} b${NL}`;
      return fc.array(fc.nat(text.length), { maxLength: 6 }).map((cuts) => ({
        secret: unit.repeat(size), unit, writes: splitAt(text, cuts),
      }));
    });

  it('a secret that overlaps itself', () => {
    fc.assert(fc.property(overlapping, ({ secret, unit, writes }) => {
      setExecutionSecrets([secret]);
      expect(streamed(writes)).not.toContain(unit);
    }), runs);
  }, TIMEOUT);
});

describe('S-preview (#13.previewCoversFlush and #13.previewChangesCommit)', () => {
  const headerAndKeyFragments = fc.array(
    fc.constantFrom(
      'Authorization: Bearer ',
      'Proxy-Authorization: Basic ',
      'Cookie: ',
      'token: ',
      '--password=',
      '--password ""',
      '{"password":"',
      'Zq1Zq ',
      'Zq2Zq ',
      'B',
      '"',
      "'",
      '\\',
      NL,
    ),
    { minLength: 2, maxLength: 8 },
  ).map((parts) => parts.join(''));

  it('preview hides every character an immediate flush hides at every char boundary', () => {
    const checkPrefix = (text: string): number => {
      let checked = 0;
      const live = createSensitiveTextStreamRedactor();
      const chars = [...text];
      for (let i = 0; i < chars.length; i++) {
        live.write(chars[i]!, undefined);
        const preview = live.preview(undefined);
        const copy = createSensitiveTextStreamRedactor();
        for (let j = 0; j <= i; j++) copy.write(chars[j]!, undefined);
        const flushed = copy.flush(undefined);
        // After the same prefix of writes, preview must not reveal any marker flush hides.
        if (preview !== '') {
          if (flushed.includes('[REDACTED]') && /Zq\d+Zq/.test(text.slice(0, i + 1))) {
            checked += 1;
          }
          expect(shownMore(preview, flushed)).toBeUndefined();
        }
      }
      return checked;
    };

    fc.assert(fc.property(headerAndKeyFragments, (text) => {
      checkPrefix(text);
    }), { numRuns: Math.min(NUM_RUNS, 120), seed: runs.seed });
    // Non-emptiness check on a fixed marker-bearing input (independent of TAKT_PBT_NUM_RUNS).
    expect(checkPrefix('Authorization: Bearer Zq1Zq ')).toBeGreaterThan(0);
  }, TIMEOUT);

  it('S-preview negative control: rejects a preview that leaks a marker flush hides', () => {
    const leakedPreview = 'Authorization: Bearer Zq1Zq ';
    const flushed = 'Authorization: Bearer [REDACTED]';
    expect(shownMore(leakedPreview, flushed)).toBeDefined();
  });

  it('calling preview after every write does not change commits or final flush', () => {
    fc.assert(fc.property(shortScenario, (scenario) => {
      const withPreview = currentSubject.create();
      const withoutPreview = currentSubject.create();
      for (const step of scenario.writes) {
        const srcA = currentSubject.source(step.source);
        const srcB = currentSubject.source(step.source);
        const cA = withPreview.write(step.text, srcA, step.substrings);
        withPreview.preview(srcA);
        const cB = withoutPreview.write(step.text, srcB, step.substrings);
        expect(masked(cA)).toBe(masked(cB));
        expect(cA.text).toBe(cB.text);
      }
      const fA = withPreview.flush(currentSubject.source(scenario.flushSource), scenario.flushSubstrings);
      const fB = withoutPreview.flush(currentSubject.source(scenario.flushSource), scenario.flushSubstrings);
      expect(masked(fA)).toBe(masked(fB));
      expect(fA.text).toBe(fB.text);
    }), runs);
  }, TIMEOUT);

  it('P8 reference agrees with production preview on rnd-9298 shadow scanner values', () => {
    const marker = ['Zq', '51', 'Zq'].join('');
    const scenario = {
      names: ['rnd-9298'],
      writes: [{ text: `--password ?token=-p--password -----END PRIVATE KEY-----@@https://redis://${marker}faghp_`, source: { kind: 'none' as const }, substrings: [] }],
      flushSource: { kind: 'none' as const },
      flushSubstrings: [],
    };
    expect(checkSameAsReference(currentSubject, referenceSubject(scanSensitiveText), scenario)).toBeUndefined();
  });

  it('P8 reference agrees with production on [REDACTED] marker protection under short execution secrets', () => {
    setExecutionSecrets(['D']);
    try {
      const scenario = {
        names: ['exec-marker'],
        writes: [{ text: '[REDACTED] D\n', source: { kind: 'none' as const }, substrings: [] }],
        flushSource: { kind: 'none' as const },
        flushSubstrings: [],
      };
      expect(checkSameAsReference(currentSubject, referenceSubject(scanSensitiveText), scenario)).toBeUndefined();
    } finally {
      setExecutionSecrets([]);
    }
  });
});

describe('executionSecretRanges KMP equivalence and linear time', () => {
  const indexOfReference = (text: string, secrets: readonly string[]) => {
    if (secrets.length === 0) return [];
    const spellings = executionSecretSpellings(secrets);
    if (spellings.length === 0) return [];
    if (!text.includes('[REDACTED]')) return e626Text.substringSensitiveRanges(text, spellings);
    const markers: Array<{ start: number; end: number }> = [];
    for (let at = text.indexOf('[REDACTED]'); at >= 0; at = text.indexOf('[REDACTED]', at + '[REDACTED]'.length)) {
      markers.push({ start: at, end: at + '[REDACTED]'.length });
    }
    const ranges: Array<{ start: number; end: number }> = [];
    for (const spelling of spellings) {
      for (let at = text.indexOf(spelling); at >= 0; at = text.indexOf(spelling, at + 1)) {
        const end = at + spelling.length;
        if (!markers.some((m) => at >= m.start && end <= m.end)) ranges.push({ start: at, end });
      }
    }
    return ranges;
  };

  it('matches the indexOf reference exactly across overlapping, marker-internal, boundary-crossing, and repeated-char inputs', () => {
    const piece = fc.constantFrom('[REDACTED]', 'a', 'aa', 'aaa', '[', ']', 'D', 'D]x', 'x[R', ' ', 'b');
    const secretPiece = fc.constantFrom('a', 'aa', 'aaa', '[', ']', 'D', 'D]x', 'x[R', 'ab');
    const arb = fc.tuple(
      fc.array(piece, { minLength: 1, maxLength: 16 }).map((parts) => parts.join('')),
      fc.array(secretPiece, { minLength: 1, maxLength: 4 }),
    );
    fc.assert(fc.property(arb, ([text, secrets]) => {
      expect(executionSecretRanges(text, secrets)).toEqual(indexOfReference(text, secrets));
    }), runs);
  }, TIMEOUT);

  it('runs in linear time on repeated characters with a trailing [REDACTED] marker', () => {
    const text = `${'a'.repeat(200_000)}[REDACTED]`;
    const secret = 'a'.repeat(100_000);
    const start = performance.now();
    const ranges = executionSecretRanges(text, [secret]);
    const elapsed = performance.now() - start;
    expect(ranges).toHaveLength(100_001);
    expect(elapsed).toBeLessThan(scaledMs(1_000));
  });
});
