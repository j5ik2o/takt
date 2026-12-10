import fc from 'fast-check';
import { describe, it } from 'vitest';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import { requireScanner, requireStreamSubject } from './helpers/sensitive-rewrite-mouths.js';
import { skipScenario, streamScenario } from './helpers/sensitive-stream-arbitraries.js';
import { checkPreviewCoversFlush, checkSameAsReference, checkStreamSuperset, type Scenario } from './helpers/sensitive-stream-harness.js';
import { referenceSubject } from './helpers/sensitive-stream-reference.js';

// The properties tools/redaction-mutants/run.mjs runs on each mutated copy (design 9, "落ちるべき変異").
// The titles are the columns of its table. A normal test run skips this file.

const NUM_RUNS = Number.parseInt(process.env.TAKT_PBT_NUM_RUNS ?? '400', 10);
const runs = { numRuns: NUM_RUNS, seed: 283, endOnFailure: true };
const TIMEOUT = scaledMs(Math.max(300_000, NUM_RUNS * 1_000));

/**
 * Fails with PROBE_VIOLATION when the property has a counterexample, and with PROBE_CRASH when the
 * mutated code threw: a mutant that only crashes proves nothing about the property.
 */
function probe(scenarios: fc.Arbitrary<Scenario>, check: (scenario: Scenario) => string | undefined): void {
  let crash: unknown;
  const result = fc.check(fc.property(scenarios, (scenario) => {
    try {
      return check(scenario) === undefined;
    } catch (error) {
      crash ??= error;
      return false;
    }
  }), runs);
  if (crash !== undefined) throw new Error(`PROBE_CRASH ${String(crash)}`);
  if (result.failed) throw new Error(`PROBE_VIOLATION ${JSON.stringify(result.counterexample).slice(0, 2_000)}`);
}

describe.runIf(process.env.TAKT_MUTANT_PROBE === '1')('mutant probe', () => {
  it('P10', () => {
    const subject = requireStreamSubject();
    probe(streamScenario, (scenario) => checkStreamSuperset(subject, scenario));
  }, TIMEOUT);

  it('P7', () => {
    const subject = requireStreamSubject();
    probe(streamScenario, (scenario) => checkPreviewCoversFlush(subject, scenario));
  }, TIMEOUT);

  it('P8', async () => {
    const subject = requireStreamSubject();
    const reference = referenceSubject(await requireScanner());
    probe(fc.oneof(skipScenario, streamScenario), (scenario) => checkSameAsReference(subject, reference, scenario));
  }, TIMEOUT);
});
