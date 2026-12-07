import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import { sanitizeSensitiveText } from '../shared/utils/sensitive-text.js';
import { sanitizeSensitiveTextWithKnownValues } from '../shared/utils/sensitive-value.js';
import * as e626Text from './helpers/e626-sensitive-text.js';
import * as e626Value from './helpers/e626-sensitive-value.js';
import { streamScenario } from './helpers/sensitive-stream-arbitraries.js';
import { currentSubject, shownMore } from './helpers/sensitive-stream-harness.js';
import { leakText } from './helpers/sensitive-text-arbitraries.js';

// P1, P2 and S-cons / S-bound of P6 (docs/design/redaction-rewrite.md 9): what the current code
// already satisfies and the rewrite must keep.

const NUM_RUNS = (() => {
  const parsed = Number.parseInt(process.env.TAKT_PBT_NUM_RUNS ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 400;
})();
const SEED = Number.parseInt(process.env.TAKT_PBT_SEED ?? '', 10);
const runs = { numRuns: NUM_RUNS, ...(Number.isInteger(SEED) ? { seed: SEED } : {}) };
const TIMEOUT = scaledMs(Math.max(300_000, NUM_RUNS * 500));
const MAX_PENDING = 10_000;

const document = fc.array(fc.oneof(leakText, streamScenario.map((scenario) => scenario.writes.map((step) => step.text).join(''))), { minLength: 1, maxLength: 2 })
  .map((parts) => parts.join('\n'));

describe('P1 and P2: display and known values hide at least what e626fcce3 hid', () => {
  it('display', () => {
    fc.assert(fc.property(document, (text) => {
      expect(shownMore(sanitizeSensitiveText(text), e626Text.sanitizeSensitiveText(text))).toBeUndefined();
    }), runs);
  }, TIMEOUT);

  it('known values from the text itself and from an empty source', () => {
    fc.assert(fc.property(document, (text) => {
      for (const source of [{ command: text }, {}]) {
        expect(shownMore(sanitizeSensitiveTextWithKnownValues(text, source), e626Value.sanitizeSensitiveTextWithKnownValues(text, source))).toBeUndefined();
      }
    }), runs);
  }, TIMEOUT);
});

describe('P6: S-cons and S-bound', () => {
  it('keeps every character once and holds a bounded tail', () => {
    fc.assert(fc.property(streamScenario, (scenario) => {
      const stream = currentSubject.create();
      let written = '';
      let committed = '';
      for (const step of scenario.writes) {
        written += step.text;
        committed += stream.write(step.text, currentSubject.source(step.source), step.substrings).text;
        expect(written.startsWith(committed)).toBe(true);
        // An open PEM block is held without a limit since before the rewrite (#290).
        if (!written.slice(committed.length).includes('-----BEGIN')) {
          expect(written.length - committed.length).toBeLessThanOrEqual(MAX_PENDING + step.text.length);
        }
      }
      committed += stream.flush(currentSubject.source(scenario.flushSource), scenario.flushSubstrings).text;
      expect(committed).toBe(written);
    }), runs);
  }, TIMEOUT);

  it('a word without separators written in small pieces is not held for ever', () => {
    const stream = currentSubject.create();
    let held = 0;
    for (let index = 0; index < 600; index += 1) {
      held += 97;
      held -= stream.write('w'.repeat(97), undefined).text.length;
      expect(held).toBeLessThanOrEqual(MAX_PENDING + 97);
    }
  }, TIMEOUT);
});
