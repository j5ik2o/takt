import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import { responseBoundaryRanges } from '../infra/deepseek-harness/client.js';
import type { SensitiveTextCommit } from '../shared/utils/sensitive-stream.js';
import { createBoundedSensitiveValues } from '../shared/utils/sensitive-value.js';
import { legacyResponseBoundaryRanges } from './helpers/legacy-deepseek-boundary.js';
import * as legacyValue from './helpers/legacy-sensitive-value.js';
import { SKIP_SHAPES, skipScenario, STREAM_SHAPES, streamScenario, type NamedScenario, type ShapeName, type SkipShapeName } from './helpers/sensitive-stream-arbitraries.js';
import {
  checkBoundarySuperset,
  checkPreviewCoversFlush,
  checkSameAsReference,
  checkStreamSuperset,
  currentSubject,
  mutantSubject,
  type BoundaryRanges,
  type StreamSubject,
} from './helpers/sensitive-stream-harness.js';
import { leakText, markersIn } from './helpers/sensitive-text-arbitraries.js';

// P10 as "⊇" (docs/design/redaction-rewrite.md 9, "P10 の形"). The rewrite stops being the previous
// stream on purpose (#194): it commits at other places and hides more, so equality cannot hold. What
// must stay is S-leak: no output shows a secret the previous stream hid, and no tracked value is lost.
// sensitive-stream-equality.pbt.test.ts keeps the stronger equality until the rewrite changes it.

const NUM_RUNS = (() => {
  const parsed = Number.parseInt(process.env.TAKT_PBT_NUM_RUNS ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 400;
})();
const SEED = Number.parseInt(process.env.TAKT_PBT_SEED ?? '', 10);
const runs = { numRuns: NUM_RUNS, ...(Number.isInteger(SEED) ? { seed: SEED } : {}) };
const TIMEOUT = scaledMs(Math.max(300_000, NUM_RUNS * 500));

const boundaryCase = leakText.chain((text) => fc.tuple(
  fc.constant(text),
  fc.nat(text.length),
  fc.array(leakText, { maxLength: 2 }),
  fc.oneof(fc.constant<Record<string, string>>({}), leakText.map((value) => ({ apiKey: markersIn(value)[0] ?? value }))),
));

function checkBoundary(boundaryRanges: BoundaryRanges, [text, cut, tracked, knownSecrets]: [string, number, string[], Record<string, string>]): string | undefined {
  const current = createBoundedSensitiveValues();
  const previous = legacyValue.createBoundedSensitiveValues();
  for (const source of tracked) {
    current.collect(source);
    previous.collect(source);
  }
  return checkBoundarySuperset(boundaryRanges, text.slice(0, cut), text.slice(cut), current.legacyValues, previous.values, legacyResponseBoundaryRanges, knownSecrets);
}

describe('P10: the stream hides at least what the previous stream hid', () => {
  it('commits, screens and tracked values', () => {
    fc.assert(fc.property(streamScenario, (scenario) => {
      expect(checkStreamSuperset(currentSubject, scenario)).toBeUndefined();
    }), runs);
  }, TIMEOUT);

  it('DeepSeek tool-call boundary ranges', () => {
    fc.assert(fc.property(boundaryCase, (input) => {
      expect(checkBoundary(responseBoundaryRanges, input)).toBeUndefined();
    }), runs);
  }, TIMEOUT);
});

describe('P7: the preview shows no more than a flush would', () => {
  it('after every write', () => {
    fc.assert(fc.property(streamScenario, (scenario) => {
      expect(checkPreviewCoversFlush(currentSubject, scenario)).toBeUndefined();
    }), runs);
  }, TIMEOUT);
});

describe('the generator draws every shape of design 9 often enough', () => {
  it('each shape is in at least 5% of the scenarios', () => {
    const samples = fc.sample(streamScenario, { numRuns: 2_000, seed: 283 });
    const shares = (Object.keys(STREAM_SHAPES) as ShapeName[]).map((name) => ({
      name,
      share: samples.filter((sample) => sample.names.includes(name)).length / samples.length,
    }));
    expect(shares.filter(({ share }) => share < 0.05)).toEqual([]);
  }, TIMEOUT);

  it('each shape of the P8 row is in at least 5% of the scenarios', () => {
    const samples = fc.sample(skipScenario, { numRuns: 2_000, seed: 283 });
    const rare = (Object.keys(SKIP_SHAPES) as SkipShapeName[])
      .filter((name) => samples.filter((sample) => sample.names.includes(name)).length / samples.length < 0.05);
    expect(rare).toEqual([]);
  }, TIMEOUT);
});

// The checks must be able to fail: each mutant takes one piece out of a copy of the current stream,
// and the property finds a counterexample with the same generator.
function withoutFirstHiddenSpan(commit: SensitiveTextCommit): SensitiveTextCommit {
  const first = [...commit.ranges].sort((a, b) => a.start - b.start)[0];
  if (first === undefined) return commit;
  return { text: commit.text, ranges: commit.ranges.filter((range) => range.start >= first.end || range.end <= first.start) };
}

/** The held text, unmasked, as the preview. */
const rawPreview = mutantSubject((inner) => {
  let held = '';
  return {
    write: (text, source, substrings) => {
      held += text;
      const commit = inner.write(text, source, substrings);
      held = held.slice(commit.text.length);
      return commit;
    },
    preview: () => held,
  };
});

const MUTANTS: Array<[string, StreamSubject]> = [
  ['one hidden span of each commit', mutantSubject((inner) => ({
    write: (text, source, substrings) => withoutFirstHiddenSpan(inner.write(text, source, substrings)),
    flush: (source, substrings) => withoutFirstHiddenSpan(inner.flush(source, substrings)),
  }))],
  ['the preview masking', rawPreview],
  ['one tracked value', mutantSubject((inner) => ({
    sensitiveValues: new Proxy(inner.sensitiveValues, {
      get: (target, key) => (key === 'values' ? new Set([...target.values].slice(1)) : Reflect.get(target, key, target)),
    }),
  }))],
];

function findsCounterexample(property: fc.IPropertyWithHooks<[NamedScenario]>): boolean {
  return fc.check(property, { numRuns: NUM_RUNS, seed: 283, endOnFailure: true }).failed;
}

describe('the checks fail when one piece of masking is taken out', () => {
  it.each(MUTANTS)('P10 fails without %s', (_name, mutant) => {
    expect(findsCounterexample(fc.property(streamScenario, (scenario) => checkStreamSuperset(mutant, scenario) === undefined))).toBe(true);
  }, TIMEOUT);

  it('P10 fails without a boundary range', () => {
    const mutant: BoundaryRanges = (boundary, text, values, known) => {
      const result = responseBoundaryRanges(boundary, text, values, known);
      return { ...result, ranges: result.ranges.slice(1) };
    };
    const property = fc.property(boundaryCase, (input) => checkBoundary(mutant, input) === undefined);
    expect(fc.check(property, { numRuns: NUM_RUNS, seed: 283, endOnFailure: true }).failed).toBe(true);
  }, TIMEOUT);

  it('P7 fails when the preview shows the held text', () => {
    expect(findsCounterexample(fc.property(streamScenario, (scenario) => checkPreviewCoversFlush(rawPreview, scenario) === undefined))).toBe(true);
  }, TIMEOUT);

  it.each([
    ['holds every commit back', mutantSubject(() => ({ write: () => ({ text: '', ranges: [] }) }))],
    ['gives an empty preview', mutantSubject(() => ({ preview: () => '' }))],
  ] satisfies Array<[string, StreamSubject]>)('P8 fails when the candidate %s', (_name, mutant) => {
    expect(findsCounterexample(fc.property(streamScenario, (scenario) => checkSameAsReference(mutant, currentSubject, scenario) === undefined))).toBe(true);
  }, TIMEOUT);

  it('P8 holds for a stream compared with itself, on the shapes of its row', () => {
    fc.assert(fc.property(skipScenario, (scenario) => {
      expect(checkSameAsReference(currentSubject, currentSubject, scenario)).toBeUndefined();
    }), { ...runs, numRuns: Math.min(NUM_RUNS, 100) });
  }, TIMEOUT);

  it('P8 holds for a stream compared with itself', () => {
    fc.assert(fc.property(streamScenario, (scenario) => {
      expect(checkSameAsReference(currentSubject, currentSubject, scenario)).toBeUndefined();
    }), runs);
  }, TIMEOUT);
});
