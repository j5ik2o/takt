import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import { requireScanner, requireStreamSubject } from './helpers/sensitive-rewrite-mouths.js';
import { skipScenario, streamScenario } from './helpers/sensitive-stream-arbitraries.js';
import { checkPreviewCoversFlush, checkSameAsReference, checkStreamSuperset } from './helpers/sensitive-stream-harness.js';
import { referenceSubject } from './helpers/sensitive-stream-reference.js';

// The properties tools/redaction-mutants/run.mjs runs on each mutated copy (design 9, "落ちるべき変異").
// The titles are the columns of its table. A normal test run skips this file.

const NUM_RUNS = Number.parseInt(process.env.TAKT_PBT_NUM_RUNS ?? '400', 10);
const runs = { numRuns: NUM_RUNS, seed: 283, endOnFailure: true };
const TIMEOUT = scaledMs(Math.max(300_000, NUM_RUNS * 1_000));

describe.runIf(process.env.TAKT_MUTANT_PROBE === '1')('mutant probe', () => {
  it('P10', () => {
    const subject = requireStreamSubject();
    fc.assert(fc.property(streamScenario, (scenario) => {
      expect(checkStreamSuperset(subject, scenario)).toBeUndefined();
    }), runs);
  }, TIMEOUT);

  it('P7', () => {
    const subject = requireStreamSubject();
    fc.assert(fc.property(streamScenario, (scenario) => {
      expect(checkPreviewCoversFlush(subject, scenario)).toBeUndefined();
    }), runs);
  }, TIMEOUT);

  it('P8', async () => {
    const subject = requireStreamSubject();
    const reference = referenceSubject(await requireScanner());
    fc.assert(fc.property(fc.oneof(skipScenario, streamScenario), (scenario) => {
      expect(checkSameAsReference(subject, reference, scenario)).toBeUndefined();
    }), runs);
  }, TIMEOUT);
});
