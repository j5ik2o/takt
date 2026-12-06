// Speed of design 8.3, through the public redactor (`createSensitiveTextStreamRedactor`) of each tree.
//   tsx speed.ts gate   [--reps 3]          18 rows: 64→256 KiB ratio ≤ 4.32, 256 KiB ≤ 2.0 × base (best of 3)
//   tsx speed.ts edge   [--rounds 3]        rows at the edge: candidate and base alternate, best of 5, three rounds
//   tsx speed.ts recheck --only <shape> --write 4k|lines --preview yes|no   a gate row past 4.32, both sizes alternated
//   tsx speed.ts source [--rounds 3]        "the source of going past 2.0": small writes, PEM inside jsonLog
//   tsx speed.ts pair --pair a,b            5.3-4's seven shapes: two trees that differ only in the optimisation,
//                                           output equal write by write, time ≤ 1.2 ×
// Every number carries the 1-minute load average. The run stops when it reaches 20 before, after or during a measurement
// (checked every 1,024 writes), and drops the row it was measuring; rows already measured stay in
// .work/results/speed-<kind>.ndjson. `--only <shape>` measures one shape, so a long run can go in short pieces. Trees are names under .work/impl (base, candidate, or ones
// prepare.ts --tree added).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { loadImpl, printCommit, type Impl, type PublicRedactor } from './lib/impl.js';
import { fakePem } from './lib/pem.js';
import { WORK } from './lib/work.js';

const NL = '\n';
const q = (n: number) => 'q'.repeat(n);
const S = ['Zq', '24', 'Zq'].join('');
const SOURCE = {};

export const SHAPES: readonly (readonly [string, string, string])[] = [
  ['plainLog', '', `step ok: compiled 12 files in 5ms ${q(40)}${NL}`],
  ['jsonLog', '', `{"level":30,"msg":"token refreshed","token_count":3,"url":"https://u:p@host/x"}${NL}`],
  ['gHeadJson', `--password=''v\\'${NL}`, `{"x":"it\\'s"} ${q(84)}${NL}`],
  ['daemonEsc', `request body {"cmd":"login token=\\"a${NL}`, `it\\'s \\"q\\" ${q(87)}${NL}`],
];
/** #233: an open `"` with short lines after it. */
const OPEN_233: readonly [string, string, string] = ['open233', `password="`, `short line ${q(20)}${NL}`];

const build = (head: string, line: string, bytes: number) => head + line.repeat(Math.ceil((bytes - head.length) / line.length));
const chunks = (text: string, n: number) => Array.from({ length: Math.ceil(text.length / n) }, (_, i) => text.slice(i * n, (i + 1) * n));
const writesOf = (text: string, mode: string) => (mode === 'lines' ? text.split(/(?<=\n)/) : chunks(text, mode === '4k' ? 4096 : Number(mode)));

/** Measuring stops at load average 20 (design 8.3 measures below 20): the row in progress is thrown away. */
export const MAX_LOAD = 20;
function load(): number {
  const l = loadavg()[0]!;
  if (l >= MAX_LOAD) throw new Error(`load average ${l.toFixed(1)} >= ${MAX_LOAD}: stopped, the row in progress is discarded`);
  return l;
}

function timeOnce(impl: Impl, writes: readonly string[], preview: boolean): number {
  note(load());
  const r: PublicRedactor = impl.publicRedactor();
  const t0 = performance.now();
  for (let i = 0; i < writes.length; i++) {
    r.write(writes[i]!, SOURCE);
    if (preview) r.preview(SOURCE);
    if ((i & 1023) === 1023) load();
  }
  r.flush(SOURCE);
  const ms = performance.now() - t0;
  note(load());
  return ms;
}

const best = (impl: Impl, writes: readonly string[], preview: boolean, reps: number) => {
  let m = Infinity;
  for (let i = 0; i < reps; i++) m = Math.min(m, timeOnce(impl, writes, preview));
  return m;
};

type Row = Record<string, string | number | boolean>;
const rows: Row[] = [];
const loads: number[] = [];
const kind = process.argv[2] ?? 'gate';
mkdirSync(join(WORK, 'results'), { recursive: true });
const progress = join(WORK, 'results', `speed-${kind}.ndjson`);
/** Keeps every row as soon as it is measured: a long run that stops early still leaves what it measured. */
const record = (row: Row) => {
  rows.push(row);
  appendFileSync(progress, `${JSON.stringify({ ...row, at: new Date().toISOString() })}\n`);
};
const note = (l: number) => (loads.push(l), l);
const onlyAt = process.argv.indexOf('--only');
/** `--only <prefix>`: measure the shapes whose name starts with it (spaces and commas in names written as `_`). */
const wanted = (name: string) => onlyAt < 0 || name.replace(/[ ,]/g, '_').startsWith(process.argv[onlyAt + 1]!);

async function gate(base: Impl, cand: Impl, reps: number): Promise<void> {
  for (const [name, head, line] of [...SHAPES, OPEN_233]) {
    if (!wanted(name)) continue;
    const modes = name === 'open233' ? ['lines'] : ['4k', 'lines'];
    for (const mode of modes) {
      for (const preview of [false, true]) {
        const t: Record<string, Record<number, number>> = { base: {}, cand: {} };
        let l = 0;
        for (const kib of [64, 256]) {
          const writes = writesOf(build(head, line, kib * 1024), mode);
          // base is quadratic on #233: one run is enough for the denominator (design 8.3).
          l = Math.max(l, note(load()));
          t.base![kib] = best(base, writes, preview, name === 'open233' && !preview ? 1 : reps);
          l = Math.max(l, note(load()));
          t.cand![kib] = best(cand, writes, preview, reps);
        }
        const ratio = t.cand![256]! / t.cand![64]!;
        const vsBase = t.cand![256]! / t.base![256]!;
        record({
          shape: name, write: mode, preview, base64: t.base![64]!, base256: t.base![256]!, cand64: t.cand![64]!, cand256: t.cand![256]!,
          ratio, baseRatio: t.base![256]! / t.base![64]!, vsBase, ratioOk: ratio <= 4.32, vsBaseOk: vsBase <= 2.0, load: l,
        });
      }
    }
  }
}

/** Alternating best-of-5, three rounds: the protocol of design 8.3 for rows at the edge. */
function alternate(a: Impl, b: Impl, writesA: readonly string[], writesB: readonly string[], preview: boolean, rounds: number, single = false): { a: number[]; b: number[]; load: number } {
  const ra: number[] = [], rb: number[] = [];
  let l = 0;
  for (let r = 0; r < rounds; r++) {
    let ma = Infinity, mb = Infinity;
    for (let i = 0; i < (single ? 1 : 5); i++) {
      l = Math.max(l, note(load()));
      mb = Math.min(mb, timeOnce(b, writesB, preview));
      ma = Math.min(ma, timeOnce(a, writesA, preview));
    }
    ra.push(ma);
    rb.push(mb);
  }
  return { a: ra, b: rb, load: l };
}

/** A gate row past 4.32: base and candidate alternate at 64 and at 256 KiB, best of 5, three rounds (design 8.3). */
function recheck(base: Impl, cand: Impl, rounds: number): void {
  const write = arg('write', 'lines');
  const preview = arg('preview', 'no') === 'yes';
  for (const [name, head, line] of [...SHAPES, OPEN_233]) {
    if (!wanted(name)) continue;
    const w64 = writesOf(build(head, line, 64 * 1024), write);
    const w256 = writesOf(build(head, line, 256 * 1024), write);
    const m64 = alternate(cand, base, w64, w64, preview, rounds);
    const m256 = alternate(cand, base, w256, w256, preview, rounds);
    const ratio = Math.min(...m256.a) / Math.min(...m64.a);
    record({
      shape: name, write, preview, ratio, baseRatio: Math.min(...m256.b) / Math.min(...m64.b),
      perRound: m256.a.map((x, i) => `${(x / m64.a[i]!).toFixed(2)}/${(m256.b[i]! / m64.b[i]!).toFixed(2)}`).join(' '),
      vsBase: Math.min(...m256.a) / Math.min(...m256.b), ratioOk: ratio <= 4.32, load: Math.max(m64.load, m256.load),
    });
  }
}

function edge(base: Impl, cand: Impl, rounds: number): void {
  const cases: [string, boolean][] = [['gHeadJson', true], ['plainLog', false], ['plainLog', true], ['jsonLog', false], ['jsonLog', true], ['daemonEsc', false], ['daemonEsc', true]];
  for (const [name, preview] of cases) {
    if (!wanted(name)) continue;
    const [, head, line] = SHAPES.find(([n]) => n === name)!;
    const writes = writesOf(build(head, line, 256 * 1024), 'lines');
    const m = alternate(cand, base, writes, writes, preview, rounds);
    const ratios = m.a.map((x, i) => x / m.b[i]!);
    record({
      shape: name, write: 'lines', preview, base256: Math.min(...m.b), cand256: Math.min(...m.a),
      vsBase: Math.min(...m.a) / Math.min(...m.b), perRound: ratios.map((r) => r.toFixed(3)).join('/'),
      vsBaseOk: Math.min(...m.a) / Math.min(...m.b) <= 2.0, load: m.load,
      productForm: name === 'daemonEsc' && preview ? 'needs the product form (ResumeState); this is the tree as it is' : '',
    });
  }
}

function jsonLogWith(inner: string): string {
  const [, , line] = SHAPES[1]!;
  const text = build('', line, 256 * 1024);
  const mid = text.indexOf(NL, text.length >> 1) + 1;
  return text.slice(0, mid) + inner + NL + text.slice(mid);
}

function source(base: Impl, cand: Impl, rounds: number): void {
  const plain = build('', SHAPES[1]![2], 256 * 1024);
  const shapes: [string, string][] = [['jsonLog, no secret', plain], ['jsonLog + PEM 1,678', jsonLogWith(fakePem(1_678))], ['jsonLog + PEM 3,303', jsonLogWith(fakePem(3_303))]];
  for (const [name, text] of shapes) {
    if (!wanted(name)) continue;
    for (const n of [4, 16]) {
      const writes = chunks(text, n);
      const m = alternate(cand, base, writes, writes, false, rounds);
      record({ shape: name, write: `${n} chars`, base256: Math.min(...m.b), cand256: Math.min(...m.a), vsBase: Math.min(...m.a) / Math.min(...m.b), vsBaseOk: Math.min(...m.a) / Math.min(...m.b) <= 2.0, load: m.load });
    }
  }
}

/** The seven shapes of 5.3-4 (READ-4 middle 1, READ-5 heavy 1): each is an execution secret and the writes. */
export function pairShapes(): { name: string; secret: string; writes: string[] }[] {
  const xy = 'xy\n'.repeat(4_001).slice(0, 12_001);
  const a = 'FAKEa';
  const aaa = [a, a, a].join(NL);
  const selfAfter = [`${a}${NL}`, ...Array.from({ length: 799 }, () => [a, NL]).flat()];
  const pem = (n: number) => fakePem(n);
  return [
    { name: 'self-overlap xy⏎ 12,001 / 10,002 chars by 1', secret: xy, writes: [...xy.slice(0, 10_002)] },
    { name: 'self-overlap a⏎a⏎b, a⏎ ×2,000 by 1', secret: 'a\na\nb', writes: [...'a\n'.repeat(2_000)] },
    { name: 'completions overlap A⏎A⏎A ×800', secret: aaa, writes: selfAfter },
    ...[3_303, 1_678].flatMap((n) => [4, 16].map((w) => ({ name: `PEM ${n.toLocaleString('en')} in jsonLog by ${w}`, secret: pem(n), writes: chunks(jsonLogWith(pem(n)), w) }))),
  ];
}

/** Commit by commit, pending, preview in the same call order, and the flush: equal on both trees. */
function sameTrace(a: Impl, b: Impl, writes: readonly string[]): string | undefined {
  const sa = a.stream(), sb = b.stream();
  for (let i = 0; i < writes.length; i++) {
    const ca = sa.write(writes[i]!, SOURCE), cb = sb.write(writes[i]!, SOURCE);
    if (printCommit(a, ca) !== printCommit(b, cb) || ca.text !== cb.text) return `commit ${i}`;
    const pa = sa.preview(SOURCE), pb = sb.preview(SOURCE);
    if (pa.text !== pb.text) return `pending ${i}`;
    if (pa.out !== pb.out) return `preview ${i}`;
  }
  const fa = sa.flush(SOURCE), fb = sb.flush(SOURCE);
  return printCommit(a, fa) === printCommit(b, fb) ? undefined : 'flush';
}

function pair(a: Impl, b: Impl, rounds: number): void {
  for (const s of pairShapes()) {
    if (!wanted(s.name)) continue;
    const supported = a.setExecutionSecrets([s.secret]) && b.setExecutionSecrets([s.secret]);
    try {
      const diverged = sameTrace(a, b, s.writes);
      const m = alternate(a, b, s.writes, s.writes, true, rounds);
      const ratio = Math.min(...m.a) / Math.min(...m.b);
      record({ shape: s.name, executionSecrets: supported, a: Math.min(...m.a), b: Math.min(...m.b), ratio, ratioOk: ratio <= 1.2, sameOutput: diverged ?? 'same', load: m.load });
    } finally {
      a.setExecutionSecrets([]);
      b.setExecutionSecrets([]);
    }
  }
}

const arg = (name: string, fallback: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1]! : fallback;
};

const rounds = Number(arg('rounds', '3'));
if (kind === 'pair') {
  const [na, nb] = arg('pair', 'candidate,base').split(',') as [string, string];
  pair(await loadImpl(na), await loadImpl(nb), rounds);
} else {
  const base = await loadImpl('base');
  const cand = await loadImpl(arg('candidate', 'candidate'));
  if (kind === 'gate') await gate(base, cand, Number(arg('reps', '3')));
  else if (kind === 'edge') edge(base, cand, rounds);
  else if (kind === 'recheck') recheck(base, cand, rounds);
  else if (kind === 'source') source(base, cand, rounds);
  else throw new Error(`unknown kind ${kind}`);
}
if (onlyAt >= 0 && rows.length === 0) throw new Error(`--only ${process.argv[onlyAt + 1]} matched no ${kind} shape`);
const fmt = (v: string | number | boolean) => (typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(v < 10 ? 3 : 1)) : String(v));
const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
console.log(`| ${cols.join(' | ')} |\n|${cols.map(() => '---').join('|')}|`);
for (const r of rows) console.log(`| ${cols.map((c) => (r[c] === undefined ? '' : fmt(r[c]!))).join(' | ')} |`);
console.log(`load average over the run: ${Math.min(...loads).toFixed(1)}–${Math.max(...loads).toFixed(1)}`);
writeFileSync(join(WORK, 'results', `speed-${kind}.json`), JSON.stringify({ kind, rows, load: { min: Math.min(...loads), max: Math.max(...loads) } }, null, 1));
