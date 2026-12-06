// The rig's self-check, separate from what it measures about an implementation.
//   1. Generators (design 8.2): distinct counts of each random generator, at least 95% of what it builds, and the same
//      list twice from the same seed. The input total after deduplication per group (117,817).
//   2. Controls (design 8.1): on the control inputs (12' on the first 60 of them), base against itself is 0 on every
//      gated dimension; `maskAll` is 0 everywhere, execution secrets included; every mutant turns the dimensions of the
//      entry point it breaks red.
//   tsx selfcheck.ts [--controls-only | --generators-only]
import { familyLottery, randomCases } from './inputs/cases-rw.js';
import { families as familiesV3 } from './inputs/cases-v3.js';
import { GROUPS, dedupe, group } from './inputs/index.js';
import { executionCases } from './inputs/execution.js';
import { MUTANTS, maskAll, mutant, type MutantName } from './lib/controls.js';
import { oneShotDims, streamDims } from './lib/dims.js';
import { executionDims } from './lib/execution.js';
import { loadImpl, type Impl } from './lib/impl.js';
import { AB_MAX_WRITES, MAX_SCREEN_WRITES, modesFor } from './lib/modes.js';
import { compareRun, displayRuns, loadDisplay } from './lib/stdout.js';

type Row = { check: string; expected: string; got: string; ok: boolean };
const rows: Row[] = [];
const row = (check: string, expected: string, got: string, ok: boolean) => rows.push({ check, expected, got, ok });

function generators(): void {
  const distinct = (texts: string[]) => new Set(texts).size;
  const gens: [string, () => string[], number][] = [
    ['randomCases (20,000)', () => randomCases(20_000).map((c) => c.writes.join('')), 20_000],
    ['familyLottery (30,000)', () => familyLottery(30_000).map((c) => c.text), 29_976],
    ...(['random-20261128', 'random-20261129'] as const).map((fam, i): [string, () => string[], number] => [
      `v3 ${fam} (20,000)`,
      () => (familiesV3().get(fam) ?? []).map((c) => c.writes.join('')),
      i === 0 ? 19_853 : 19_896,
    ]),
  ];
  for (const [name, gen, design] of gens) {
    const a = gen();
    const n = distinct(a);
    row(`distinct: ${name}`, `>= 95% of ${a.length}; design ${design}`, String(n), n >= 0.95 * a.length);
    row(`distinct vs design: ${name}`, String(design), String(n), n === design);
    const b = gen();
    row(`same seed, same list: ${name}`, 'identical', a.length === b.length && a.every((t, i) => t === b[i]) ? 'identical' : 'differs', a.every((t, i) => t === b[i]));
  }
  const total = GROUPS.reduce((sum, g) => sum + dedupe(group(g)).cases.length, 0);
  row('inputs after per-group dedupe', '117817', String(total), total === 117_817);
}

const GATED = /^(1|2|3|4|5|6|7|8|9|10|12|12p|13)\./;
const STDOUT_CONTROL_INPUTS = 60;

async function controls(): Promise<void> {
  const base = await loadImpl('base');
  const d = await loadDisplay();
  const inputs = [...dedupe(group('fixed')).cases, ...dedupe(group('issues')).cases, ...dedupe(group('extra')).cases];
  const exec = executionCases();
  // 12' runs the display several times per variant: the controls run it on the first inputs only.
  const stdoutInputs = new Set(inputs.slice(0, STDOUT_CONTROL_INPUTS));
  const run = (cand: Impl, withStdout: boolean): Map<string, number> => {
    const hits = new Map<string, number>();
    const add = (k: string) => hits.set(k, (hits.get(k) ?? 0) + 1);
    for (const c of inputs) {
      const keys = new Set<string>([...oneShotDims(base, cand, c), ...streamDims(base, cand, c).gates]);
      if (withStdout && stdoutInputs.has(c)) {
        for (const [mode, writes] of modesFor(c.writes)) {
          if (writes.length > MAX_SCREEN_WRITES) continue;
          for (const r of displayRuns(writes.length, AB_MAX_WRITES)) if (compareRun(d, base, cand, writes, c.secrets, r).extra.length > 0) keys.add(`12p.${mode}`);
        }
      }
      for (const k of keys) add(k);
    }
    for (const c of exec) for (const k of executionDims(cand, c)) add(k);
    return hits;
  };
  const gatedTotal = (h: Map<string, number>) => [...h].filter(([k]) => GATED.test(k)).reduce((s, [, n]) => s + n, 0);
  const show = (h: Map<string, number>) => [...h].map(([k, n]) => `${k}=${n}`).sort().join(' ') || 'none';

  const self = run(base, true);
  row(`base vs base, gated dimensions (${inputs.length} inputs; 12' on the first ${STDOUT_CONTROL_INPUTS})`, '0', String(gatedTotal(self)), gatedTotal(self) === 0);
  const execBase = [...self].filter(([k]) => k.startsWith('14.')).reduce((s, [, n]) => s + n, 0);
  row(`base, dimension 14 (${exec.length} inputs): e626 has no execution secrets`, '> 0', show(new Map([...self].filter(([k]) => k.startsWith('14.')))), execBase > 0);
  const all = run(maskAll(base), true);
  row('maskAll, every dimension', '0', show(all), all.size === 0);
  const expect: Record<MutantName, RegExp> = {
    'display-shows': /^1\./,
    'known-shows': /^(2|3)\./,
    'ranges-empty': /^(4|5)\./,
    'commit-shows': /^(6|7|8|9|10)\.\w+$|^12p\./,
    'text-stream-shows': /\.textStream$/,
    'preview-shows': /^(12|12p|13)\./,
    'preview-changes-commit': /^13\./,
  };
  for (const name of MUTANTS) {
    const h = run(mutant(base, name), name === 'commit-shows' || name === 'preview-shows');
    const hit = [...h.keys()].filter((k) => expect[name].test(k));
    row(`mutant ${name}`, `red on ${expect[name].source}`, show(h), hit.length > 0);
  }
}

const only = process.argv[2];
if (only !== '--controls-only') generators();
if (only !== '--generators-only') await controls();
console.log('| check | expected | got | ok |\n|---|---|---|---|');
for (const r of rows) console.log(`| ${r.check} | ${r.expected} | ${r.got} | ${r.ok ? 'yes' : '**no**'} |`);
process.exitCode = rows.every((r) => r.ok) ? 0 : 1;
