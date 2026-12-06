// "Shapes that remain" (design 8.1): leaks the frozen e626 already had, which this rewrite does not fix. Each is a
// record with an expectation, so that a change in how they are handled is never silent until their issue fixes them.
//   #266  C7's eight shapes: the candidate shows them as base does
//   #267  roots R1', R2, R3, R4 of READ-1's list: as base on the unlimited display, both known, the stream (one, lines)
//   40    the 40 inputs the candidate fixes on the display: the stream as base; display and known hidden by the candidate
//   #290  an unclosed PEM block followed by lines: the stream hides as base does (memory is not a gate)
// A row where the candidate shows more is a leak (it also fails dimensions 1–12'). A row where it hides more means the
// issue's fix landed: update the expectation.
//   tsx residual.ts [--candidate candidate]
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { candidateImpl } from './gate.js';
import { GROUPS, dedupe, group } from './inputs/index.js';
import { trace } from './lib/dims.js';
import { loadImpl, type Impl } from './lib/impl.js';
import { count, showsMore, windows } from './lib/leak.js';
import { fakePem } from './lib/pem.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const P = ['Zq', '24', 'Zq'].join('');
const Z = (n: number) => P.repeat(40).slice(0, n);

/** C7's eight shapes (READ-1-files/rd/c7.ts, design 8.1 #266). Made-up values; prefixes are assembled at run time. */
export const C7: readonly { name: string; secret: string; text: string }[] = [
  { name: 'AWS secret in prose (slashes)', secret: Z(14), text: `signature mismatch for ${Z(14)}/${Z(14)}/${Z(10)}` },
  { name: '"password is X"', secret: Z(20), text: `login failed, password is ${Z(20)}` },
  { name: '"invalid api key: X"', secret: Z(20), text: `invalid api key: ${Z(20)}` },
  { name: '"Incorrect API key provided: X"', secret: Z(24), text: `Incorrect API key provided: ${Z(24)}.` },
  { name: 'URL userinfo, token only', secret: Z(20), text: `fetch https://${Z(20)}@example.invalid/repo failed` },
  { name: 'Basic without a header name', secret: Z(24), text: `rejected Basic ${Z(24)}` },
  { name: 'double-escaped JSON api_key', secret: Z(20), text: `body {\\\\\\"api_key\\\\\\":\\\\\\"${Z(20)}\\\\\\"}` },
  { name: 'unprefixed 31 characters', secret: Z(31), text: `bad credential ${Z(31)}` },
];

type Verdict = 'same' | 'MORE' | 'hides more';
/** Compares by marker windows: more shown is a leak, fewer is a fix. */
function verdict(secrets: readonly string[], base: string, cand: string): Verdict {
  if (showsMore(secrets, base, cand)) return 'MORE';
  return showsMore(secrets, cand, base) ? 'hides more' : 'same';
}

const shows = (secrets: readonly string[], out: string) => secrets.some((s) => windows(s).some((w) => count(out, w) > 0));

type Exit = [string, (impl: Impl, writes: readonly string[]) => string];
const EXITS: Exit[] = [
  ['display', (i, w) => i.display(w.join(''))],
  ['known{command}', (i, w) => i.known(w.join(''), { command: w.join('') }).out],
  ['known{}', (i, w) => i.known(w.join(''), {}).out],
  ['stream one', (i, w) => trace(i, i.stream, [w.join('')], false).out],
  ['stream lines', (i, w) => trace(i, i.stream, w.join('').split(/(?<=\n)/), false).out],
];

const base = await loadImpl('base');
const cand = await candidateImpl(process.argv.includes('--candidate') ? process.argv[process.argv.indexOf('--candidate') + 1]! : 'candidate', base);
const table: string[] = ['| record | inputs | exit | same | candidate shows more | candidate hides more | expectation met |', '|---|---:|---|---:|---:|---:|---|'];
const tally = (name: string, cases: readonly { writes: string[]; secrets: string[] }[], exits: Exit[], expect: (exit: string) => Verdict) => {
  for (const [exit, f] of exits) {
    const n: Record<Verdict, number> = { same: 0, MORE: 0, 'hides more': 0 };
    for (const c of cases) n[verdict(c.secrets, f(base, c.writes), f(cand, c.writes))]++;
    const want = expect(exit);
    table.push(`| ${name} | ${cases.length} | ${exit} | ${n.same} | ${n.MORE} | ${n['hides more']} | ${n[want] === cases.length ? 'yes' : `no (want all ${want})`} |`);
  }
};

const c7 = C7.map((c) => ({ writes: c.text.split(/(?<=\n)/), secrets: [c.secret] }));
for (const c of c7) if (!shows(c.secrets, base.display(c.writes.join('')))) throw new Error('a C7 shape is hidden by base: the record is wrong');
tally('#266 C7', c7, [...EXITS, ['stream chars', (i, w) => trace(i, i.stream, [...w.join('')], false).out]], () => 'same');

const roots = JSON.parse(readFileSync(join(HERE, 'inputs/residual-roots.json'), 'utf8')) as Record<string, string[]>;
const byKey = new Map(GROUPS.flatMap((g) => dedupe(group(g)).cases).map((c) => [`${c.family}|${c.id}`, c]));
for (const [root, keys] of Object.entries(roots)) {
  const cases = keys.map((k) => {
    const c = byKey.get(k);
    if (c === undefined) throw new Error(`residual input ${k} is not in the inputs any more`);
    return c;
  });
  if (root === 'fixed-on-display-40') tally(root, cases, EXITS, (exit) => (exit.startsWith('stream') ? 'same' : 'hides more'));
  else tally(`#267 ${root}`, cases, EXITS, () => 'same');
}

const pemHead = fakePem(200).split('\n')[0]!;
const line = `{"level":30,"msg":"step","n":1}\n`;
const pem290 = [`${pemHead}\nfake\n`, ...Array.from({ length: 2_000 }, () => line), `after ${P}\n`];
tally('#290 unclosed PEM + 2,000 lines', [{ writes: pem290, secrets: [P] }], [['stream lines', (i, w) => trace(i, i.stream, w, false).out]], () => 'same');

console.log(table.join('\n'));
