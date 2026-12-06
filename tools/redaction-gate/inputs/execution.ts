// The extra inputs of dimension 14 (design 8.1): execution secrets split at every write boundary, around the forced
// cut (10,000 characters), in JSON and URI spellings, holding a line end or a space, and the READ-2 shapes.
// The values are made-up words; none looks like a real key.
import type { UCase } from './index.js';

const NL = '\n';
const x = (n: number) => 'x'.repeat(n);
const splitAt = (text: string, cuts: readonly number[]) => {
  const out: string[] = [];
  let from = 0;
  for (const c of [...cuts, text.length]) {
    if (c > from) out.push(text.slice(from, c));
    from = Math.max(from, c);
  }
  return out;
};
const chunks = (text: string, n: number) => {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += n) out.push(text.slice(i, i + n));
  return out;
};

export const EXEC_NEWLINE = ['abc9Qx', 'def7Wy'].join(NL);
export const EXEC_SPACE = ['abc9Qx', 'def7Wy'].join(' ');
export const EXEC_QUOTED = 'abc9Qx"def7Wy/mn';
const EXEC_PLAIN = 'qzv8Lk3Jp';
const EXEC_OVERLAP = 'Qx9Qx9Qx';

export function executionCases(): UCase[] {
  const out: UCase[] = [];
  const add = (id: string, writes: string[], secret: string) => out.push({ id: `exec-${id}`, family: 'execution-extra', writes, secrets: [secret] });

  for (const s of [EXEC_PLAIN, EXEC_NEWLINE, EXEC_SPACE, EXEC_QUOTED]) {
    const text = `pre ${s} post${NL}`;
    for (let i = 0; i <= text.length; i++) add(`split-${JSON.stringify(s)}-${i}`, splitAt(text, [i]), s);
    add(`json-${JSON.stringify(s)}`, [`{"out":"${JSON.stringify(s).slice(1, -1)}"}${NL}`], s);
    add(`uri-${JSON.stringify(s)}`, [`GET /a?q=${encodeURIComponent(s)} 200${NL}`], s);
    for (const k of [0, 1, 3, s.length - 1, s.length, s.length + 1, s.length + 3]) {
      const t = `${x(10_000 - k)}${s} tail${NL}`;
      add(`cut-${JSON.stringify(s)}-${k}`, [t], s);
      add(`cut-chars-${JSON.stringify(s)}-${k}`, [x(10_000 - k - 8), ...t.slice(10_000 - k - 8)], s);
    }
  }

  // READ-2 middle 2: split anywhere from the end of a line-end secret to the next line end.
  const head = `head${NL}${EXEC_NEWLINE} tail${NL}`;
  const end = head.indexOf(EXEC_NEWLINE) + EXEC_NEWLINE.length;
  for (let i = end; i <= head.length; i++) add(`nl-after-${i}`, splitAt(head, [i]), EXEC_NEWLINE);
  add('nl-open-construct', [`head${NL}${EXEC_NEWLINE} password="open${NL}next${NL}`], EXEC_NEWLINE);
  // READ-2 middle 3: a space secret only partly inside a display range.
  add('space-assign', [`password=${EXEC_SPACE}${NL}`], EXEC_SPACE);
  add('space-token', [`token: ${EXEC_SPACE} end${NL}`], EXEC_SPACE);
  // READ-2 light 1: longer than MAX_PENDING / 2 across the forced cut, and longer than MAX_PENDING.
  const long = 'lq7'.repeat(2_002).slice(0, 6_004);
  const t1 = `${x(5_000)}${long} tail${NL}`;
  add('long-6004', splitAt(t1, [10_500]), long);
  add('long-6004-4k', chunks(t1, 4_096), long);
  const longer = 'lq7'.repeat(3_400).slice(0, 10_200);
  add('long-10200', chunks(`${x(100)}${longer} tail${NL}`, 4_096), longer);
  // A value carried over the forced cut with normal line commits inside it.
  const carried = ['abc9Qx', 'def7Wy', 'ghi5Rt'].join(NL);
  const t2 = `${x(9_995)}${carried} tail${NL}`;
  add('carry-newlines-chars', [x(9_995), ...t2.slice(9_995)], carried);
  add('carry-newlines-lines', t2.split(/(?<=\n)/), carried);
  // A complete space value over the forced-cut candidate, ending at the window end, and overlapping occurrences.
  for (const k of [EXEC_SPACE.length, EXEC_SPACE.length - 3]) add(`space-at-cut-${k}`, [`${x(10_000 - k)}${EXEC_SPACE}`, ` tail${NL}`], EXEC_SPACE);
  add('overlap', [`a ${EXEC_OVERLAP.slice(0, 5)}`, `${EXEC_OVERLAP.slice(5)}9Qx b${NL}`], EXEC_OVERLAP);
  add('overlap-chars', [...`a ${EXEC_OVERLAP}9Qx9Qx b${NL}`], EXEC_OVERLAP);
  return out;
}
