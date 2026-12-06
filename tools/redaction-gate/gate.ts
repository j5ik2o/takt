// The leak gate of design 8.1: base (e626fcce3) against a candidate, input by input, on every dimension.
//   tsx gate.ts --candidate candidate|base|maskAll|mutant:<name>|module:<path> [--set gate|execution] [--group <g>] [--shard i/n]
//               [--dims oneshot,stream,stdout,exec] [--sample step:offset] [--limit n] [--tag name]
// Writes .work/results/<candidate>-<set>-<group>-<shard>.json. A rig error (an adapter that does not compose the public
// output, a tag that cannot be placed, a divergent display) stops the run.
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GROUPS, dedupe, group, type GroupName, type UCase } from './inputs/index.js';
import { executionCases } from './inputs/execution.js';
import { MUTANTS, maskAll, mutant, type MutantName } from './lib/controls.js';
import { adapterFaithful, oneShotDims, streamDims } from './lib/dims.js';
import { executionDims, secretPositions } from './lib/execution.js';
import { loadImpl, type Impl } from './lib/impl.js';
import { AB_MAX_WRITES, MAX_SCREEN_WRITES, modesFor } from './lib/modes.js';
import { compareRun, displayRuns, loadDisplay, writtenPositions, type DisplayModules } from './lib/stdout.js';
import { dimensionOf } from './lib/keys.js';
import { WORK } from './lib/work.js';

const MAX_LOAD = 20;
const arg = (name: string, fallback?: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
};

export async function candidateImpl(name: string, base: Impl): Promise<Impl> {
  if (name === 'base') return base;
  if (name === 'candidate') return loadImpl('candidate');
  if (name === 'maskAll') return maskAll(base);
  if (name.startsWith('mutant:') && MUTANTS.includes(name.slice(7) as MutantName)) return mutant(base, name.slice(7) as MutantName);
  // An implementation outside the repository: a module whose default export builds an Impl (see README).
  if (name.startsWith('module:')) return ((await import(pathToFileURL(resolve(name.slice(7))).href)) as { default: (base: Impl) => Promise<Impl> }).default(base);
  throw new Error(`unknown candidate ${name}`);
}

export function casesOf(set: string, only?: string): UCase[] {
  if (set === 'execution') return executionCases();
  const groups = only === undefined ? GROUPS : GROUPS.filter((g) => g === only);
  if (groups.length === 0) throw new Error(`unknown group ${only}`);
  return groups.flatMap((g: GroupName) => dedupe(group(g)).cases);
}

/** Dimension 12' for one input: the window keys and variants where the candidate wrote more than base. */
function stdoutDims(d: DisplayModules, base: Impl, cand: Impl, c: UCase): { gates: string[]; records: string[]; origins: string[] } {
  const gates = new Set<string>(), records = new Set<string>(), origins = new Set<string>();
  for (const [mode, writes] of modesFor(c.writes)) {
    if (writes.length > MAX_SCREEN_WRITES) continue;
    for (const run of displayRuns(writes.length, AB_MAX_WRITES)) {
      const v = compareRun(d, base, cand, writes, c.secrets, run);
      const variant = `${run.flush}.${run.mode}.${mode}`;
      if (v.extra.length > 0) {
        gates.add(`12p.${variant}`);
        for (const o of v.origins) origins.add(`12p.from.${o}`);
      }
      if (v.countOne) records.add(`12p(1).${variant}`);
      if (v.pushedOut > 0) records.add(`12p.pushedOut.${variant}`);
    }
  }
  return { gates: [...gates], records: [...records], origins: [...origins] };
}

/** Dimension 14 on standard output: positions of an execution secret the display wrote (limits on and off). */
function executionStdout(d: DisplayModules, cand: Impl, c: UCase): string[] {
  if (!cand.setExecutionSecrets(c.secrets)) return [];
  const out = new Set<string>();
  try {
    for (const [mode, writes] of modesFor(c.writes)) {
      if (writes.length > MAX_SCREEN_WRITES) continue;
      const full = d.normalize(writes.join(''));
      const positions = secretPositions(full, c.secrets);
      if (positions.length === 0) continue;
      const spelled = [...new Set(c.secrets.flatMap((s) => [s, JSON.stringify(s).slice(1, -1), encodeURIComponent(s)]))];
      for (const run of displayRuns(writes.length, AB_MAX_WRITES)) {
        for (const limits of [true, false]) {
          const w = writtenPositions(d, cand, writes, spelled, run, limits);
          if (positions.some((p) => w.positions.has(p))) out.add(`14.stdout.${run.flush}.${run.mode}.${mode}`);
        }
      }
    }
  } finally {
    cand.setExecutionSecrets([]);
  }
  return [...out];
}

export async function main(): Promise<void> {
  const candidateName = arg('candidate', 'candidate')!;
  const set = arg('set', 'gate')!;
  const only = arg('group');
  const [si, sn] = (arg('shard', '0/1')!).split('/').map(Number) as [number, number];
  const dims = new Set((arg('dims', set === 'execution' ? 'exec,stdout' : 'oneshot,stream,stdout,exec')!).split(','));
  const limit = Number(arg('limit', String(Number.MAX_SAFE_INTEGER)));

  const base = await loadImpl('base');
  const cand = await candidateImpl(candidateName, base);
  const display = dims.has('stdout') ? await loadDisplay() : undefined;
  // `--sample step:offset` keeps the inputs whose index in the full list (group order, as casesOf builds it) is offset
  // modulo step. No random draw: the rule alone picks the same inputs again, and the rest of the list is what remains.
  const [step, offset] = (arg('sample', '1:0')!).split(':').map(Number) as [number, number];
  const sampled = casesOf(set, only).filter((_, i) => i % step === offset);
  const cases = sampled.filter((_, i) => i % sn === si).slice(0, limit);

  const t0 = Date.now();
  const loadStart = loadavg()[0]!;
  const perDim: Record<string, number> = {};
  const perFamily: Record<string, Record<string, number>> = {};
  const ids: Record<string, string[]> = {};
  let unfaithful = 0;
  const bump = (c: UCase, key: string) => {
    perDim[key] = (perDim[key] ?? 0) + 1;
    const f = (perFamily[c.family] ??= {});
    f[key] = (f[key] ?? 0) + 1;
    const l = (ids[key] ??= []);
    if (l.length < 20) l.push(c.id);
  };
  for (const c of cases) {
    // Shared machine: at load average 20 the shard stops and keeps nothing; rerun it later.
    if (loadavg()[0]! >= MAX_LOAD) throw new Error(`load average ${loadavg()[0]!.toFixed(1)} >= ${MAX_LOAD}: shard ${si}/${sn} stopped`);
    const keys = new Set<string>(['inputs']);
    if (set === 'gate') {
      if (candidateName === 'base' || candidateName === 'candidate') {
        if (!adapterFaithful(base, c) || !adapterFaithful(cand, c)) unfaithful++;
      }
      if (dims.has('oneshot')) for (const k of oneShotDims(base, cand, c)) keys.add(k);
      if (dims.has('stream')) {
        const s = streamDims(base, cand, c);
        for (const k of [...s.gates, ...s.records]) keys.add(k);
      }
      if (dims.has('stdout') && display !== undefined) {
        const s = stdoutDims(display, base, cand, c);
        for (const k of [...s.gates, ...s.records, ...s.origins]) keys.add(k);
      }
    }
    if (dims.has('exec')) for (const k of executionDims(cand, c)) keys.add(k);
    if (dims.has('stdout') && display !== undefined && (set === 'execution' || dims.has('exec'))) {
      for (const k of executionStdout(display, cand, c)) keys.add(k);
    }
    // Each key once per input, and each dimension once per input (`#<dimension>`): distinct inputs per dimension.
    for (const k of keys) bump(c, k);
    for (const d of new Set([...keys].filter((k) => k !== 'inputs').map(dimensionOf))) bump(c, `#${d}`);
  }
  if (unfaithful > 0) throw new Error(`rig error: the commit adapter does not compose the public redactor on ${unfaithful} inputs`);
  const result = {
    candidate: candidateName, set, group: only ?? 'all', shard: `${si}/${sn}`, processed: cases.length, dims: [...dims],
    sample: { step, offset, rule: 'index in casesOf(set, group) modulo step equals offset; then index modulo shards' },
    ms: Date.now() - t0, load: { start: loadStart, end: loadavg()[0]! }, perDim, perFamily, ids,
  };
  const dir = join(WORK, 'results');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${(arg('tag') ?? candidateName).replace(/[^\w.-]+/g, '-')}-${set}-${only ?? 'all'}-${si}of${sn}.json`);
  writeFileSync(file, JSON.stringify(result, null, 1));
  console.log(JSON.stringify({ file, processed: result.processed, ms: result.ms, load: result.load }));
}

if (process.argv[1]?.endsWith('gate.ts')) await main();
