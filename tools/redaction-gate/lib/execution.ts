// Dimension 14 (design 8.1, 5.10): with the declared secrets set as execution secrets, no exit shows any position of
// any of their three spellings (as is, inside a JSON string, URI-encoded). Not compared with base; the gate is 0.
import type { Impl, Range } from './impl.js';
import { count, hiddenMask, maskWithPositions, windows } from './leak.js';
import { MAX_SCREEN_WRITES, modesFor } from './modes.js';
import { trace, type Input } from './dims.js';

export function spellings(secret: string): string[] {
  return [...new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)])];
}

/** Every input position inside an occurrence of any spelling of any secret. */
export function secretPositions(text: string, secrets: readonly string[]): number[] {
  const at = new Set<number>();
  for (const s of secrets) {
    for (const sp of spellings(s)) {
      for (let i = text.indexOf(sp); i >= 0; i = text.indexOf(sp, i + 1)) for (let k = 0; k < sp.length; k++) at.add(i + k);
    }
  }
  return [...at];
}

const shownBy = (text: string, ranges: readonly Range[], positions: readonly number[]) => {
  const hidden = hiddenMask(ranges, text.length);
  return positions.some((p) => !hidden[p]);
};

/** A string exit: some window of a spelling shows more often than it occurs outside the secret occurrences. */
function stringShows(input: string, out: string, secrets: readonly string[]): boolean {
  const outside = [...input];
  for (const p of secretPositions(input, secrets)) outside[p] = '\u0000';
  const rest = outside.join('');
  for (const s of secrets) for (const sp of spellings(s)) for (const w of windows(sp)) if (count(out, w) > count(rest, w)) return true;
  return false;
}

/** The exits of design 8.1's dimension 14 that show an execution secret, except standard output (gate.ts adds 12'). */
export function executionDims(cand: Impl, c: Input): string[] {
  const text = c.writes.join('');
  const positions = secretPositions(text, c.secrets);
  if (positions.length === 0) return [];
  const secretSet = new Set(positions);
  if (!cand.setExecutionSecrets(c.secrets)) return ['14.unsupported'];
  const out = new Set<string>();
  try {
    if (stringShows(text, cand.display(text), c.secrets)) out.add('14.display');
    if (shownBy(text, cand.known(text, { command: text }).ranges, positions)) out.add('14.known');
    if (shownBy(text, cand.known(text, {}).ranges, positions)) out.add('14.knownEmpty');
    if (shownBy(text, cand.ranges(text, new Set()), positions)) out.add('14.ranges');
    for (const [mode, writes] of modesFor(c.writes)) {
      for (const [name, make] of [['stream', cand.stream], ['textStream', cand.textStream]] as const) {
        const t = trace(cand, make, writes, name === 'stream' && writes.length <= MAX_SCREEN_WRITES);
        const committed = t.commits.map((x) => x.text).join('');
        const ranges: Range[] = [];
        let offset = 0;
        for (const x of t.commits) {
          for (const r of x.ranges) ranges.push({ start: offset + r.start, end: offset + r.end });
          offset += x.text.length;
        }
        if (shownBy(committed, ranges, positions)) out.add(`14.${name}.${mode}`);
        let at = 0;
        for (let i = 0; i < t.previews.length; i++) {
          at += t.commits[i]!.text.length;
          const p = t.previews[i]!;
          const { out: masked, from } = maskWithPositions(p.text, p.ranges);
          for (let j = masked.length - p.out.length; j < masked.length; j++) {
            if (from[j]! >= 0 && secretSet.has(at + from[j]!)) {
              out.add(`14.preview.${mode}`);
              break;
            }
          }
        }
      }
    }
  } finally {
    cand.setExecutionSecrets([]);
  }
  return [...out];
}
