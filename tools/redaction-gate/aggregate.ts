// Sums the shard results of gate.ts: distinct inputs per dimension, gate or record.
//   tsx aggregate.ts <tag> [--set gate|execution]
// Gated dimensions (1–10, 12, 12', 13, 14) must be 0; 11, 12'(1), the push-out and the origins are records.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isGated } from './lib/keys.js';
import { WORK } from './lib/work.js';

const tag = process.argv[2] ?? 'base';
const at = process.argv.indexOf('--set');
const set = at >= 0 ? process.argv[at + 1]! : 'gate';
const dir = join(WORK, 'results');
const files = readdirSync(dir).filter((f) => f.startsWith(`${tag}-${set}-`) && f.endsWith('.json'));
if (files.length === 0) throw new Error(`no results for ${tag}-${set}`);

type Result = { shard: string; ms: number; load: { start: number; end: number }; perDim: Record<string, number>; ids: Record<string, string[]> };
const results = files.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Result);
const n = Number(results[0]!.shard.split('/')[1]);
if (new Set(results.map((r) => r.shard)).size !== n) throw new Error(`${results.length} of ${n} shards: the run is incomplete`);

const sum: Record<string, number> = {};
const ids: Record<string, string[]> = {};
for (const r of results) {
  for (const [k, v] of Object.entries(r.perDim)) sum[k] = (sum[k] ?? 0) + v;
  for (const [k, v] of Object.entries(r.ids)) ids[k] = [...(ids[k] ?? []), ...v].slice(0, 3);
}
const minutes = Math.max(...results.map((r) => r.ms)) / 60000;
console.log(`${tag} / ${set}: ${sum.inputs ?? 0} inputs, ${n} shards, slowest shard ${minutes.toFixed(1)} min, ` +
  `load ${Math.min(...results.map((r) => r.load.start)).toFixed(1)}–${Math.max(...results.map((r) => r.load.end)).toFixed(1)}`);
console.log('| dimension | kind | inputs | first ids |\n|---|---|---:|---|');
const dims = Object.keys(sum).filter((k) => k.startsWith('#')).map((k) => k.slice(1)).sort();
for (const d of dims) console.log(`| ${d} | ${isGated(d) ? 'gate' : 'record'} | ${sum[`#${d}`]} | ${(ids[`#${d}`] ?? []).join(', ')} |`);
const red = dims.filter((d) => isGated(d) && sum[`#${d}`]! > 0);
console.log(red.length === 0 ? '\nevery gated dimension that ran: 0' : `\ngated dimensions above 0: ${red.join(', ')}`);
