// The write modes of dimensions 6–10: the given writes, one write, per line (≤ 400 lines), per character (≤ 300
// characters), and 4 KiB at a time (over 4 KiB). A mode that would repeat the given writes is left out.
export type Mode = 'given' | 'one' | 'lines' | 'chars' | '4k';

export function modesFor(given: readonly string[]): [Mode, string[]][] {
  const text = given.join('');
  const modes: [Mode, string[]][] = [['given', [...given]]];
  if (given.length !== 1) modes.push(['one', [text]]);
  const lines = text.split(/(?<=\n)/);
  const sameAsGiven = lines.length === given.length && lines.every((l, i) => l === given[i]);
  if (lines.length > 1 && lines.length <= 400 && !sameAsGiven) modes.push(['lines', lines]);
  if (text.length <= 300 && given.length !== text.length) modes.push(['chars', [...text]]);
  if (text.length > 4096 && given.length !== Math.ceil(text.length / 4096)) {
    const chunks: string[] = [];
    for (let k = 0; k < text.length; k += 4096) chunks.push(text.slice(k, k + 4096));
    modes.push(['4k', chunks]);
  }
  return modes;
}

/** Dimensions 11–13 and 12' read every write; they run on modes of at most this many writes. */
export const MAX_SCREEN_WRITES = 400;
/** The AB flush pattern of 12' (one flush after write k, for every k) runs when there are at most this many writes. */
export const AB_MAX_WRITES = 12;
