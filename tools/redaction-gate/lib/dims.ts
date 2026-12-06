// The dimensions of design 8.1 for one input. Each returns the dimension keys on which the candidate shows more of a
// declared secret than base (gates), or the keys it records (dimension 11).
import { RigError, type Commit, type GateStream, type Impl, type Preview } from './impl.js';
import { hiddenMask, maskWithPositions, occurrences, secretPositionsShown, showsMore } from './leak.js';
import { MAX_SCREEN_WRITES, modesFor, type Mode } from './modes.js';

const EMPTY: ReadonlySet<string> = new Set();
const SOURCE = {};

export type Input = { readonly writes: readonly string[]; readonly secrets: readonly string[] };

/** Dimensions 1–5. */
export function oneShotDims(base: Impl, cand: Impl, c: Input): string[] {
  const text = c.writes.join('');
  const out: string[] = [];
  if (showsMore(c.secrets, base.display(text), cand.display(text))) out.push('1.display');
  if (showsMore(c.secrets, base.known(text, { command: text }).out, cand.known(text, { command: text }).out)) out.push('2.known');
  if (showsMore(c.secrets, base.known(text, {}).out, cand.known(text, {}).out)) out.push('3.knownEmpty');
  const ranges = (impl: Impl, values: ReadonlySet<string>) => hiddenMask(impl.ranges(text, values), text.length);
  if (secretPositionsShown(text, c.secrets, ranges(base, EMPTY), ranges(cand, EMPTY)) > 0) out.push('4.ranges');
  const declared = new Set(c.secrets);
  if (secretPositionsShown(text, c.secrets, ranges(base, declared), ranges(cand, declared)) > 0) out.push('5.rangesDeclared');
  return out;
}

export type Trace = { commits: Commit[]; previews: Preview[]; out: string; screens: string[] };

/** Feeds `writes` to a fresh stream; with `preview`, calls preview after every write. */
export function trace(impl: Impl, make: () => GateStream, writes: readonly string[], preview: boolean): Trace {
  const s = make();
  const commits: Commit[] = [];
  const previews: Preview[] = [];
  const screens: string[] = [];
  let out = '';
  for (const w of writes) {
    const c = s.write(w, SOURCE);
    commits.push(c);
    out += impl.mask(c.text, c.ranges);
    if (preview) {
      const p = s.preview(SOURCE);
      previews.push(p);
      screens.push(out + p.out);
    }
  }
  const f = s.flush(SOURCE);
  commits.push(f);
  out += impl.mask(f.text, f.ranges);
  return { commits, previews, out, screens };
}

const MODE_DIM: Record<Mode, string> = { given: '6.given', one: '7.one', lines: '8.lines', chars: '9.chars', '4k': '10.4k' };

/** Dimensions 6–10 on the redactor and on `SensitiveTextStream`, 11 (record), 12 and 13. */
export function streamDims(base: Impl, cand: Impl, c: Input): { gates: string[]; records: string[] } {
  const gates = new Set<string>();
  const records = new Set<string>();
  for (const [mode, writes] of modesFor(c.writes)) {
    const b0 = trace(base, base.stream, writes, false);
    const k0 = trace(cand, cand.stream, writes, false);
    if (showsMore(c.secrets, b0.out, k0.out)) gates.add(MODE_DIM[mode]);
    const bt = trace(base, base.textStream, writes, false);
    const kt = trace(cand, cand.textStream, writes, false);
    if (showsMore(c.secrets, bt.out, kt.out)) gates.add(`${MODE_DIM[mode]}.textStream`);
    if (writes.length > MAX_SCREEN_WRITES) continue;
    const b = trace(base, base.stream, writes, true);
    const k = trace(cand, cand.stream, writes, true);
    if (b.previews.some((p, i) => showsMore(c.secrets, p.out, k.previews[i]!.out))) records.add(`11.preview.${mode}`);
    if (b.screens.some((s, i) => showsMore(c.secrets, s, k.screens[i]!))) gates.add(`12.screen.${mode}`);
    const sameCommits = k0.commits.length === k.commits.length &&
      k0.commits.every((x, i) => x.text === k.commits[i]!.text && cand.mask(x.text, x.ranges) === cand.mask(k.commits[i]!.text, k.commits[i]!.ranges));
    if (!sameCommits) gates.add(`13.previewChangesCommit.${mode}`);
    if (!previewCoversFlush(cand, writes, k.previews)) gates.add(`13.previewCoversFlush.${mode}`);
  }
  return { gates: [...gates], records: [...records] };
}

/**
 * S-preview: after every write, what the preview hides ⊇ what flushing right then would hide, over the pending text.
 * A position the preview does not show at all (before its 8 KiB tail) counts as hidden.
 */
export function previewCoversFlush(impl: Impl, writes: readonly string[], previews: readonly Preview[]): boolean {
  for (let k = 0; k < writes.length; k++) {
    const p = previews[k]!;
    if (p.text === '') continue;
    const s = impl.stream();
    for (let i = 0; i <= k; i++) s.write(writes[i]!, SOURCE);
    const f = s.flush(SOURCE);
    if (f.text !== p.text) throw new RigError('flush took other text than the preview showed as pending');
    const { out, from } = maskWithPositions(p.text, p.ranges);
    const shown = new Uint8Array(p.text.length);
    const tailStart = out.length - p.out.length;
    if (tailStart < 0 || out.slice(tailStart) !== p.out) throw new RigError('the preview output is not the tail of its masking');
    for (let i = tailStart; i < out.length; i++) if (from[i]! >= 0) shown[from[i]!] = 1;
    const flushHidden = hiddenMask(f.ranges, f.text.length);
    for (let i = 0; i < p.text.length; i++) if (flushHidden[i] && shown[i]) return false;
  }
  return true;
}

/** The public redactor prints exactly the masked commits the rig reads (base and candidate only, `given` writes). */
export function adapterFaithful(impl: Impl, c: Input): boolean {
  const r = impl.publicRedactor();
  const t = trace(impl, impl.stream, c.writes, true);
  let out = '';
  for (let i = 0; i < c.writes.length; i++) {
    out += r.write(c.writes[i]!, SOURCE);
    if (r.preview(SOURCE) !== t.previews[i]!.out) return false;
  }
  out += r.flush(SOURCE);
  return out === t.out;
}

export { occurrences };
