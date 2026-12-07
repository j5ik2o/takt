import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import { requireScanner, requireStreamSubject, type ResumeState, type Scan } from './helpers/sensitive-rewrite-mouths.js';
import { skipScenario, streamScenario } from './helpers/sensitive-stream-arbitraries.js';
import { checkPreviewCoversFlush, checkSameAsReference, checkStreamSuperset, legacySubject, masked, plainScenario, type Scenario } from './helpers/sensitive-stream-harness.js';
import { referenceSubject } from './helpers/sensitive-stream-reference.js';
import { everyPiece, valueColumn } from './helpers/sensitive-value-columns.js';

// P8 (docs/design/redaction-rewrite.md 9, S7 and S-skip): a stream that skips reading (5.4) gives the
// commits and previews of a reference that reads the whole window on every write. It fails before the
// rewrite: there is no stream of 5.1 and no scanner.

const NUM_RUNS = (() => {
  const parsed = Number.parseInt(process.env.TAKT_PBT_NUM_RUNS ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 400;
})();
const SEED = Number.parseInt(process.env.TAKT_PBT_SEED ?? '', 10);
const runs = { numRuns: NUM_RUNS, seed: Number.isInteger(SEED) ? SEED : 283 };
const TIMEOUT = scaledMs(Math.max(300_000, NUM_RUNS * 500));
const NL = '\n';

const mouths = async () => {
  const candidate = requireStreamSubject();
  return { candidate, reference: referenceSubject(await requireScanner()) };
};

/** The gHeadJson head of 5.4: an open value that every following line could seem to close. */
const gHeadJson = fc.integer({ min: 2, max: 40 }).map((lines) => plainScenario([
  `--password=''v\\'${NL}`,
  ...Array.from({ length: lines }, () => `{"x":"it\\'s"} qqqq${NL}`),
]));

describe('P8: the stream is the reference that reads everything', () => {
  it.each<[string, fc.Arbitrary<Scenario>]>([
    ['the shapes of the P8 row', skipScenario],
    ['the shapes of P10', streamScenario],
    ['the gHeadJson head', gHeadJson],
  ])('on %s', async (_name, scenarios) => {
    const { candidate, reference } = await mouths();
    fc.assert(fc.property(scenarios, (scenario) => {
      expect(checkSameAsReference(candidate, reference, scenario)).toBeUndefined();
    }), runs);
  }, TIMEOUT);
});

// The reference runs before the rewrite with a scanner that finds nothing. Then only the frozen
// readings are left, and what 5.2 and 5.5 promise about the window must still hold.
const blind: Scan = () => ({ findings: [], ranges: [], values: new Set(), open: undefined, end: {} as ResumeState });

describe('the reference of P8 with a scanner that finds nothing', () => {
  const reference = referenceSubject(blind);

  it('commits the written text once, in order, and bounds what it holds', () => {
    fc.assert(fc.property(streamScenario, (scenario) => {
      const stream = reference.create();
      let written = '';
      let committed = '';
      for (const step of scenario.writes) {
        written += step.text;
        committed += stream.write(step.text, reference.source(step.source), step.substrings).text;
        stream.preview(reference.source(step.source));
        expect(written.startsWith(committed)).toBe(true);
        expect(written.length - committed.length).toBeLessThanOrEqual(10_000 + step.text.length);
      }
      committed += stream.flush(reference.source(scenario.flushSource), scenario.flushSubstrings).text;
      expect(committed).toBe(written);
    }), { ...runs, numRuns: 100 });
  }, TIMEOUT);

  it('commits per line what the stream of 337062193 commits', () => {
    const writes = [...valueColumn('mix', 40, 'lines', true).writes, `password="open${NL}`, `next"${NL}`, `tail${NL}`];
    const mine = reference.create();
    const theirs = legacySubject.create();
    for (const text of writes) {
      expect(mine.write(text, undefined).text).toBe(theirs.write(text, undefined).text);
    }
  });

  it('shows no more than the stream of 337062193 on a long run in small pieces', () => {
    const writes = everyPiece(valueColumn('kv', 300, 'lines', true).writes.join(''), 700);
    const mine = reference.create();
    const theirs = legacySubject.create();
    const shown = (stream: typeof mine | typeof theirs) =>
      writes.map((text) => masked(stream.write(text, undefined))).join('') + masked(stream.flush(undefined));
    const markers = (text: string) => text.match(/Zq\d+Zq/gu)?.length ?? 0;
    expect(markers(shown(mine))).toBeLessThanOrEqual(markers(shown(theirs)));
  });

  it.each([
    ['P10', checkStreamSuperset],
    ['P7', checkPreviewCoversFlush],
  ])('holds %s', (_name, check) => {
    fc.assert(fc.property(streamScenario, (scenario) => {
      expect(check(reference, scenario)).toBeUndefined();
    }), runs);
  }, TIMEOUT);

  it('is equal to itself, with execution secrets that change between writes', () => {
    fc.assert(fc.property(skipScenario, (scenario) => {
      expect(checkSameAsReference(reference, reference, scenario)).toBeUndefined();
    }), { ...runs, numRuns: 50 });
  }, TIMEOUT);
});
