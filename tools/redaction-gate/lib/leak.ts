// How the gate decides that an output shows a declared secret.
// By string (dimensions 1–3, 6–12): some 4-character window of a secret shows more often than in the base's output.
// By position (dimensions 4, 5, 12', 13, 14): an input position inside a secret occurrence shows.
import type { Range } from './impl.js';

export const REDACTED = '[REDACTED]';

export function windows(secret: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 4 <= secret.length; i++) out.push(secret.slice(i, i + 4));
  return out.length > 0 ? out : [secret];
}

export function count(hay: string, needle: string): number {
  if (needle.length === 0) return 0;
  let n = 0;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) n++;
  return n;
}

/** True when `candidate` shows some window of a secret more often than `base`. */
export function showsMore(secrets: readonly string[], base: string, candidate: string): boolean {
  for (const secret of secrets) {
    for (const w of windows(secret)) if (count(candidate, w) > count(base, w)) return true;
  }
  return false;
}

export function hiddenMask(ranges: readonly Range[], length: number): Uint8Array {
  const hidden = new Uint8Array(length);
  for (const range of ranges) {
    const start = Math.max(0, Math.min(length, range.start));
    const end = Math.max(0, Math.min(length, range.end));
    if (end > start) hidden.fill(1, start, end);
  }
  return hidden;
}

/** Start positions of every occurrence of each secret (overlapping occurrences included). */
export function occurrences(text: string, secrets: readonly string[]): { at: number; secret: string }[] {
  const out: { at: number; secret: string }[] = [];
  for (const secret of new Set(secrets)) {
    if (secret === '') continue;
    for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1)) out.push({ at, secret });
  }
  return out;
}

/** Positions inside secret occurrences that `base` hides and `candidate` does not. */
export function secretPositionsShown(
  text: string,
  secrets: readonly string[],
  base: Uint8Array,
  candidate: Uint8Array,
): number {
  let shown = 0;
  for (const { at, secret } of occurrences(text, secrets)) {
    for (let p = at; p < at + secret.length; p++) if (base[p] && !candidate[p]) shown++;
  }
  return shown;
}

/** The windows of design 8.1 by position: each occurrence contributes its 4-position windows (or itself when short). */
export function positionWindows(text: string, secrets: readonly string[]): number[][] {
  const out: number[][] = [];
  for (const { at, secret } of occurrences(text, secrets)) {
    if (secret.length < 4) out.push([...Array(secret.length).keys()].map((k) => at + k));
    else for (let i = 0; i + 4 <= secret.length; i++) out.push([at + i, at + i + 1, at + i + 2, at + i + 3]);
  }
  return out;
}

/**
 * `maskSensitiveRanges` with the input position of every output character (-1 inside a marker).
 * Overlapping and touching ranges merge into one marker, as the product does.
 */
export function maskWithPositions(text: string, ranges: readonly Range[]): { out: string; from: Int32Array } {
  const hidden = hiddenMask(ranges, text.length);
  let out = '';
  const from: number[] = [];
  for (let i = 0; i < text.length; ) {
    if (hidden[i]) {
      while (i < text.length && hidden[i]) i++;
      out += REDACTED;
      for (let k = 0; k < REDACTED.length; k++) from.push(-1);
      continue;
    }
    out += text[i];
    from.push(i);
    i++;
  }
  return { out, from: Int32Array.from(from) };
}
