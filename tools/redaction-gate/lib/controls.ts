// Controls for the gate's self-check. A gate that reports 0 for the frozen copy proves nothing on its own:
// each mutant below breaks one entry point of the frozen copy and must turn its dimensions red,
// and `maskAll` hides everything and must leave every dimension, execution secrets included, at 0.
import type { Commit, GateStream, Impl, Preview } from './impl.js';

const all = (text: string) => (text === '' ? [] : [{ start: 0, end: text.length }]);

export function maskAll(base: Impl): Impl {
  const stream = (): GateStream => {
    let pending = '';
    const take = (): Commit => {
      const text = pending;
      pending = '';
      return { text, ranges: all(text) };
    };
    return {
      write: (text) => {
        pending += text;
        return { text: '', ranges: [] };
      },
      flush: take,
      preview: () => ({ out: pending === '' ? '' : base.mask(pending, all(pending)), text: pending, ranges: all(pending) }),
    };
  };
  return {
    ...base,
    name: 'maskAll',
    display: (text) => base.mask(text, all(text)),
    known: (text) => ({ out: base.mask(text, all(text)), ranges: all(text) }),
    ranges: (text) => all(text),
    stream,
    textStream: stream,
    publicRedactor: () => {
      const s = stream();
      const out = (c: Commit) => base.mask(c.text, c.ranges);
      return { write: (t, src) => out(s.write(t, src)), flush: (src) => out(s.flush(src)), preview: (src) => s.preview(src).out };
    },
    setExecutionSecrets: () => true,
  };
}

const unmasked = (c: Commit): Commit => ({ text: c.text, ranges: [] });

function mapStream(make: () => GateStream, f: { commit?: (c: Commit) => Commit; preview?: (p: Preview) => Preview }): () => GateStream {
  return () => {
    const s = make();
    const commit = f.commit ?? ((c: Commit) => c);
    const preview = f.preview ?? ((p: Preview) => p);
    return {
      write: (text, source, sub) => commit(s.write(text, source, sub)),
      flush: (source, sub) => commit(s.flush(source, sub)),
      preview: (source) => preview(s.preview(source)),
    };
  };
}

/** A preview that hides nothing: what the screen and standard output show of the pending tail. */
const leakyPreview = (p: Preview): Preview => ({ out: p.text.slice(-8 * 1024), text: p.text, ranges: [] });

export type MutantName =
  | 'display-shows'
  | 'known-shows'
  | 'ranges-empty'
  | 'commit-shows'
  | 'text-stream-shows'
  | 'preview-shows'
  | 'preview-changes-commit';

export const MUTANTS: readonly MutantName[] = [
  'display-shows', 'known-shows', 'ranges-empty', 'commit-shows', 'text-stream-shows', 'preview-shows', 'preview-changes-commit',
];

export function mutant(base: Impl, name: MutantName): Impl {
  const m = { ...base, name: `mutant:${name}` };
  switch (name) {
    case 'display-shows': return { ...m, display: (text) => text };
    case 'known-shows': return { ...m, known: (text) => ({ out: text, ranges: [] }) };
    case 'ranges-empty': return { ...m, ranges: () => [] };
    case 'commit-shows': return { ...m, stream: mapStream(base.stream, { commit: unmasked }) };
    case 'text-stream-shows': return { ...m, textStream: mapStream(base.textStream, { commit: unmasked }) };
    case 'preview-shows': return { ...m, stream: mapStream(base.stream, { preview: leakyPreview }) };
    case 'preview-changes-commit':
      return {
        ...m,
        stream: () => {
          const s = base.stream();
          let previewed = false;
          const after = (c: Commit) => (previewed ? unmasked(c) : c);
          return {
            write: (text, source, sub) => after(s.write(text, source, sub)),
            flush: (source, sub) => after(s.flush(source, sub)),
            preview: (source) => {
              previewed = true;
              return s.preview(source);
            },
          };
        },
      };
  }
}
