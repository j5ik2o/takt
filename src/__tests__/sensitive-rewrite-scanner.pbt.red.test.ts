import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import { checkValuesMatchFindings, type DerivationCase } from './helpers/sensitive-rewrite-checks.js';
import { requireScanner, type Finding, type ResumeState, type Scan } from './helpers/sensitive-rewrite-mouths.js';

// P3 (docs/design/redaction-rewrite.md 9, S2 of 3.2). It fails before the rewrite: there is no scanner.

const NUM_RUNS = (() => {
  const parsed = Number.parseInt(process.env.TAKT_PBT_NUM_RUNS ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 400;
})();
const SEED = Number.parseInt(process.env.TAKT_PBT_SEED ?? '', 10);
const runs = { numRuns: NUM_RUNS, seed: Number.isInteger(SEED) ? SEED : 283 };
const TIMEOUT = scaledMs(Math.max(300_000, NUM_RUNS * 500));
const NL = '\n';

const marker = (id: number): string => ['Zq', String(id), 'Zq'].join('');

type Fragment = (first: string, second: string) => DerivationCase;
const fragment = (text: string, derived: string[], hiddenOnly: string[] = []): DerivationCase => ({ text, derived, hiddenOnly });

/** One closed line per derivation of 3.3, and the position-only word of 3.5. */
const FRAGMENTS: Record<string, Fragment> = {
  assignment: (a) => fragment(`password=${a}`, [a]),
  quoted: (a) => fragment(`token="${a}"`, [a]),
  bearer: (a) => fragment(`Authorization: Bearer ${a}`, [a]),
  quotedBearer: (a) => fragment(`token="Bearer ${a}"`, [a]),
  afterColon: (a) => fragment(`curl -u name:${a} http://example.test`, [a]),
  cookies: (a, b) => fragment(`Cookie: sid=${a}; theme=${b}`, [a, b]),
  lines: (a, b) => fragment(`password="${a}${NL}${b}"`, [a, b]),
  gluedWord: (a) => fragment(`{"cmd":"x --token "${a}""}`, [a]),
  nextWord: (a, b) => fragment(`--password=vv\\ ${b} ${a}`, [], [b]),
};

const derivationCase = fc
  .array(fc.constantFrom(...Object.keys(FRAGMENTS)), { minLength: 1, maxLength: 4 })
  .map((names) => {
    const parts = names.map((name, index) => FRAGMENTS[name]!(marker(index * 2), marker(index * 2 + 1)));
    return {
      text: parts.map((part) => `${part.text}${NL}`).join(''),
      derived: parts.flatMap((part) => part.derived),
      hiddenOnly: parts.flatMap((part) => part.hiddenOnly),
    };
  });

describe('P3: the values and the findings of the scanner correspond', () => {
  it('for every derivation of 3.3', async () => {
    const scan = await requireScanner();
    fc.assert(fc.property(derivationCase, (input) => {
      expect(checkValuesMatchFindings(scan, input)).toBeUndefined();
    }), runs);
  }, TIMEOUT);
});

describe('the P3 check can fail', () => {
  const secret = marker(1);
  const input = fragment(`password=${secret}`, [secret]);
  const finding: Finding = { span: { start: 0, end: input.text.length }, hidden: { start: 9, end: input.text.length }, raw: secret };
  const fake = (findings: Finding[], values: string[]): Scan => () => ({
    findings, values: new Set(values), ranges: [], open: undefined, end: {} as ResumeState,
  });

  it('accepts a scanner whose values come from its findings', () => {
    expect(checkValuesMatchFindings(fake([finding], [secret]), input)).toBeUndefined();
  });

  it.each([
    ['a value without a finding', fake([finding], [secret, 'elsewhere'])],
    ['a derived value that is not collected', fake([finding], [])],
    ['a secret without a finding', fake([], [])],
    ['a raw that is not the hidden text', fake([{ ...finding, raw: 'other' }], [secret])],
  ] satisfies Array<[string, Scan]>)('rejects %s', (_name, scan) => {
    expect(checkValuesMatchFindings(scan, input)).toBeDefined();
  });
});
