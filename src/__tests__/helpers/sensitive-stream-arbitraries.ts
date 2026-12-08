/**
 * The stream generator of P10 (docs/design/redaction-rewrite.md 9, "生成器"): the existing leak
 * generator, plus the shapes it almost never draws. `names` records which shapes a scenario holds,
 * so a test can count that each is drawn often enough. Secrets are made-up `Zq<n>Zq` markers.
 */
import fc from 'fast-check';
import { NO_SOURCE, type Scenario, type SourceSpec } from './sensitive-stream-harness.js';
import { chunksOf, leakText, markersIn } from './sensitive-text-arbitraries.js';

const NL = '\n';
const LS = ' ';

const secret = fc.integer({ min: 0, max: 899 }).map((id) => ['Zq', String(id), 'Zq'].join(''));
const lines = (text: string): string[] => text.split(/(?<=\n)/).filter((line) => line !== '');
const every = (text: string, size: number): string[] => {
  const out: string[] = [];
  for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size));
  return out;
};

const m1 = fc.tuple(secret, fc.constantFrom(NL, '\r\n', LS)).chain(([s, end]) => {
  const text = `password='a\\${end}--password=''a'${end}${s}'${NL}`;
  return fc.constantFrom([text], lines(text), [`echo 'password: '${NL}`, `${s}'${NL}`]);
});

const f7 = secret.chain((s) => {
  const text = `{"cmd":"x --token "${s}""}${NL}later ${s}${NL}`;
  return fc.constantFrom([text], lines(text));
});

const j6 = secret.chain((s) => {
  const text = `{"cmd":"x password=\\"a\\""}${NL}${s}${NL}`;
  return fc.constantFrom([text], lines(text));
});

/** D-9 of #194: `echo "token='a'…\"` and the lines after it. */
const d9 = fc.tuple(secret, fc.constantFrom("\\'", '\\"', '\\\\"', '\\'), fc.constantFrom(` ${'S'} end'`, ` ${'S'} end"`, `${'S'}"`))
  .map(([s, mid, tail]) => [`echo "token='a'vvvv${mid}${NL}`, `${tail.replace('S', s)}${NL}`, `after${NL}`]);

/** Design 3.5: a value holding `\`, with and without a line end, and a marker in the next word. */
const nextWord = fc.tuple(
  secret,
  fc.constantFrom("--password=''", 'password="', 'password=\\"', 'token="a"', "--password='a'"),
  fc.constantFrom("v\\'", '\\\\"', "\\'\\'v", '\\'),
  fc.constantFrom('', NL),
).map(([s, head, mid, end]) => [`${head}vvvv${mid}${end}`, ` ${s} end'${NL}`]);

/** A write past the forced cut at 10,000 characters. */
const longWrite = fc.tuple(secret, fc.constantFrom('password=', 'Authorization: Bearer ', 'token: ', 'echo '))
  .map(([s, head]) => [`${'x '.repeat(5_100)}${head}${s} tail${NL}`]);

const openThenLong = fc.tuple(secret, fc.constantFrom('password="', "--password='", 'Authorization: Bearer ', '{"token":"'))
  .chain(([s, head]) => fc.constantFrom(
    [head, `${'v'.repeat(10_500)}`, `${s}${NL}`],
    [`password="a${'b'.repeat(7_990)}\\${NL}`, `" ok echo 'token: '${NL}line2${NL}${'v'.repeat(2_500)}`, `${'q'.repeat(17_000)}${s}'${NL}`],
  ));

const PEM_BEGIN = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
const PEM_END = ['-----END', 'PRIVATE KEY-----'].join(' ');

const pem = secret.chain((s) => {
  const short = [
    `${PEM_BEGIN}${NL}token=${s}${NL}${PEM_END}${NL}echo ${s}${NL}`,
    `${PEM_BEGIN} password=${s} ${PEM_END}${NL}echo ${s}${NL}`,
    `${PEM_END}${NL}${PEM_BEGIN}${NL}password=${s}${NL}echo ${s}${NL}`,
    `${PEM_BEGIN}${NL}password=${s}${NL}echo ${s}${NL}`,
  ];
  const huge = `${PEM_BEGIN}${NL}password=${s}${NL}${`${'q'.repeat(99)}${NL}`.repeat(110)}${PEM_END}${NL}echo ${s}${NL}`;
  return fc.oneof(
    { weight: 8, arbitrary: fc.tuple(fc.constantFrom(...short), fc.constantFrom(0, 1, 7)).map(([text, size]) => (size === 0 ? lines(text) : every(text, size))) },
    { weight: 1, arbitrary: fc.constantFrom(lines(huge), every(huge, 4_096)) },
  );
});

/** Design 5.5: an open construct near the end of a long write without a line end. */
const shadowAheadOpen = secret.chain((s) => fc.constantFrom(
  [`${'x '.repeat(4_000)}password="${'v'.repeat(3_000)}`, `${s}"${NL}`],
  [`${'x '.repeat(4_000)}password=${'v'.repeat(3_000)}`, `-u u:${'q'.repeat(17_000)}${s}${NL}`],
));

/** Design 5.5: a line end the previous reading closes, after an open construct. */
const shadowAheadClosed = secret.map((s) => [`${'x '.repeat(5_100)}password='a'"${NL}${'y '.repeat(10)}`, `${s}"${NL}`]);

/** A write that leaves more than 1,024 characters pending, so a preview does not read again (P7). */
const midWrite = fc.tuple(secret, fc.integer({ min: 2_000, max: 6_000 }), fc.constantFrom('password="', 'token=', 'Authorization: Bearer '))
  .map(([s, length, head]) => [`${head}${'v'.repeat(length)}`, `${s}${NL}`]);

export const STREAM_SHAPES = {
  midWrite,
  m1, f7, j6, d9, nextWord, longWrite, openThenLong, pem, shadowAheadOpen, shadowAheadClosed,
} as const;

export type ShapeName = keyof typeof STREAM_SHAPES;

export interface NamedScenario extends Scenario {
  readonly names: readonly ShapeName[];
}

const sourceSpec: fc.Arbitrary<SourceSpec> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<SourceSpec>(NO_SOURCE) },
  { weight: 2, arbitrary: leakText.chain((text) => fc.constantFrom<SourceSpec>(
    { kind: 'value', value: text },
    { kind: 'value', value: { password: text } },
    { kind: 'value', value: { headers: { cookie: text } } },
  )) },
  { weight: 1, arbitrary: fc.array(leakText, { minLength: 1, maxLength: 2 }).map((texts): SourceSpec => ({ kind: 'bounded', texts })) },
);

const substrings: fc.Arbitrary<string[]> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<string[]>([]) },
  { weight: 1, arbitrary: leakText.map((text) => markersIn(text).map((marker) => `${marker}x`)) },
);

const shapeName = fc.constantFrom(...(Object.keys(STREAM_SHAPES) as ShapeName[]));
const shapePart = shapeName.chain((name) => STREAM_SHAPES[name].map((writes) => ({ name: name as ShapeName | undefined, writes: writes as readonly string[] })));
const leakPart = leakText.chain((text) => chunksOf(text)).map((writes) => ({ name: undefined as ShapeName | undefined, writes: writes as readonly string[] }));

export const streamScenario: fc.Arbitrary<NamedScenario> = fc
  .tuple(
    fc.array(fc.oneof({ weight: 3, arbitrary: shapePart }, { weight: 2, arbitrary: leakPart }), { minLength: 1, maxLength: 3 }),
    fc.array(fc.tuple(sourceSpec, substrings), { minLength: 4, maxLength: 4 }),
    sourceSpec,
    substrings,
  )
  .map(([parts, extras, flushSource, flushSubstrings]) => ({
    names: [...new Set(parts.flatMap((part) => (part.name === undefined ? [] : [part.name])))],
    writes: parts.flatMap((part) => part.writes).map((text, index) => {
      const [source, values] = extras[index % extras.length]!;
      return { text, source, substrings: values };
    }),
    flushSource,
    flushSubstrings,
  }));

type ReadWrite = { readonly text: string; readonly substrings?: readonly string[]; readonly executionSecrets?: readonly string[] };
const texts = (writes: readonly string[]): ReadWrite[] => writes.map((text) => ({ text }));
const LONG_PEM = `${PEM_BEGIN}${NL}${`${'k'.repeat(64)}${NL}`.repeat(50)}${PEM_END}`;

/** The shapes of the P8 row of design 9: where a stream that skips reading could drift. */
export const SKIP_SHAPES = {
  openQuoteLines: secret.chain((s) => fc.constantFrom('password="', "token='", 'password=\\"', 'request body {"cmd":"login token=\\"a')
    .map((head) => texts([`${head}${NL}`, `it's \\ x${NL}`, `"}${NL}`, '"', `${s}${NL}`]))),
  backslashRuns: secret.map((s) => texts([`{"body":"{\\"password\\":\\"a`, '\\', '\\', '\\', `"${NL}`, `${s}${NL}`])),
  /** `abc⏎sec` holds a cut back; `X` breaks the prefix without a line end. */
  heldPrefix: fc.constantFrom('X', 'Xyz').map((broken) => [
    { text: `abc${NL}sec`, executionSecrets: [`abc${NL}secret`] }, { text: broken },
  ] as ReadWrite[]),
  selfOverlap: fc.constantFrom([`a${NL}a${NL}b`, `a${NL}`, 40], [`${`xy${NL}`.repeat(60)}z`, `xy${NL}`, 80])
    .map(([value, unit, count]) => (unit as string).repeat(count as number).split('')
      .map((text, index): ReadWrite => (index === 0 ? { text, executionSecrets: [value as string] } : { text }))),
  longPemPieces: fc.constantFrom(4, 16, 64).map((size) => every(`out ${LONG_PEM} end${NL}`, size)
    .map((text, index): ReadWrite => (index === 0 ? { text, executionSecrets: [LONG_PEM] } : { text }))),
  /** The values a write masks change from write to write: fewer, then others. */
  changingValues: secret.map((s) => [
    { text: `${s}${NL}ta`, substrings: [`${s}${NL}tail`], executionSecrets: [`${s}${NL}tail`] },
    { text: 'i', substrings: [], executionSecrets: [] },
    { text: `more ${s}`, substrings: [s], executionSecrets: ['other-value'] },
    { text: `${NL}tail${NL}`, substrings: [], executionSecrets: [] },
  ] as ReadWrite[]),
  oddBackslashCut: secret.map((s) => texts([`password="${'v'.repeat(10_050)}\\`, '\\', `"${NL}`, `${s}${NL}`])),
  escapedQuoteCut: fc.tuple(secret, fc.constantFrom(1, 2, 3), fc.constantFrom('\\"', '\\\\"', '\\\\\\"'))
    .map(([s, before, after]) => texts([`{"cmd":"password=\\"${'v'.repeat(10_050)}${'\\'.repeat(before)}`, 'a', `${after} ok${NL}`, `${s}\\""}${NL}`])),
  laterQuote: secret.map((s) => texts([`{"cmd":"x password=\\"a\\""}${NL}${s}${NL}`, `more${NL}`, '"', `${NL}`])),
} as const;

export type SkipShapeName = keyof typeof SKIP_SHAPES;

export const skipScenario: fc.Arbitrary<Scenario & { readonly names: readonly SkipShapeName[] }> = fc
  .array(
    fc.constantFrom(...(Object.keys(SKIP_SHAPES) as SkipShapeName[]))
      .chain((name) => (SKIP_SHAPES[name] as fc.Arbitrary<ReadWrite[]>).map((writes) => ({ name, writes }))),
    { minLength: 1, maxLength: 2 },
  )
  .map((parts) => ({
    names: [...new Set(parts.map((part) => part.name))],
    writes: parts.flatMap((part) => part.writes).map((write) => ({ ...write, source: NO_SOURCE, substrings: write.substrings ?? [] })),
    flushSource: NO_SOURCE,
    flushSubstrings: [],
  }));
