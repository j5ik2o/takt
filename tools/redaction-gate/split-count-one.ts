// Splits READ-1's list for dimension 12' (count (1): production limits on both sides, marker windows in the output)
// by position, as design 8.1 asks once the positional rig exists:
//   (a) push-out:     every window the candidate wrote beyond base (both limited) is one base writes with limits off
//   (b) second write: the candidate wrote no position beyond base; the count only saw the same position written again
//   (c) the rest:     a window base does not write even with limits off (the gate fails on it)
// It first re-runs count (1) and reports whether each listed input and variant reproduces.
//   tsx split-count-one.ts --list <dim12prime.tsv> --candidate module:<path to the list's candidate>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { candidateImpl } from './gate.js';
import { GROUPS, dedupe, group } from './inputs/index.js';
import { loadImpl } from './lib/impl.js';
import { positionWindows } from './lib/leak.js';
import { AB_MAX_WRITES, MAX_SCREEN_WRITES, modesFor } from './lib/modes.js';
import { countOneMore, displayRuns, loadDisplay, writtenPositions } from './lib/stdout.js';
import { WORK } from './lib/work.js';

const arg = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0) throw new Error(`--${name} is required`);
  return process.argv[at + 1]!;
};
const [si, sn] = (process.argv.includes('--shard') ? arg('shard') : '0/1').split('/').map(Number) as [number, number];

const rows = readFileSync(arg('list'), 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t'));
const wanted = new Map(rows.map(([family, id, , variants]) => [`${family}|${id}`, new Set(variants!.split(','))]));
const cases = GROUPS.flatMap((g) => dedupe(group(g)).cases).filter((c) => wanted.has(`${c.family}|${c.id}`)).filter((_, i) => i % sn === si);

const base = await loadImpl('base');
const cand = await candidateImpl(arg('candidate'), base);
const d = await loadDisplay();
const rank = { b: 0, a: 1, c: 2 } as const;
const perInput: Record<string, number> = { a: 0, b: 0, c: 0 };
const perFamily: Record<string, Record<string, number>> = {};
let reproduced = 0, extraVariants = 0, missingVariants = 0;
const misses: string[] = [];

for (const c of cases) {
  const expected = wanted.get(`${c.family}|${c.id}`)!;
  const seen = new Set<string>();
  let worst: keyof typeof rank | undefined;
  for (const [mode, writes] of modesFor(c.writes)) {
    if (writes.length > MAX_SCREEN_WRITES) continue;
    const full = d.normalize(writes.join(''));
    const wins = positionWindows(full, c.secrets);
    for (const run of displayRuns(writes.length, AB_MAX_WRITES)) {
      const variant = `${run.flush}.${run.mode}.${mode}`;
      if (seen.has(variant)) continue;
      const bl = writtenPositions(d, base, writes, c.secrets, run, true);
      const cl = writtenPositions(d, cand, writes, c.secrets, run, true);
      if (!countOneMore(c.secrets, full, bl.lines, cl.lines)) continue;
      seen.add(variant);
      const bu = writtenPositions(d, base, writes, c.secrets, run, false);
      const written = (s: Set<number>) => new Set(wins.filter((w) => w.every((p) => s.has(p))).map((w) => w.join(',')));
      const wbl = written(bl.positions), wbu = written(bu.positions);
      const extra = [...written(cl.positions)].filter((w) => !wbl.has(w));
      const kind = extra.length === 0 ? 'b' : extra.every((w) => wbu.has(w)) ? 'a' : 'c';
      if (worst === undefined || rank[kind] > rank[worst]) worst = kind;
    }
  }
  const same = seen.size === expected.size && [...seen].every((v) => expected.has(v));
  if (same) reproduced++;
  else if (misses.length < 20) misses.push(`${c.family} ${c.id}: got ${[...seen].join(',') || '-'} want ${[...expected].join(',')}`);
  extraVariants += [...seen].filter((v) => !expected.has(v)).length;
  missingVariants += [...expected].filter((v) => !seen.has(v)).length;
  const k = worst ?? 'none';
  perInput[k] = (perInput[k] ?? 0) + 1;
  (perFamily[c.family] ??= {})[k] = ((perFamily[c.family] ??= {})[k] ?? 0) + 1;
}
const out = { listed: rows.length, run: cases.length, reproduced, extraVariants, missingVariants, misses, perInput, perFamily };
mkdirSync(join(WORK, 'results'), { recursive: true });
writeFileSync(join(WORK, 'results', `split-count-one-${si}of${sn}.json`), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ run: out.run, reproduced, extraVariants, missingVariants, perInput }));
