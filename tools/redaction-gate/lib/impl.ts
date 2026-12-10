// One shape for every implementation the gate compares: the frozen "before" (e626fcce3), the candidate, and the
// controls built from the frozen copy. Each entry point returns what it hid as ranges, not only the masked string,
// so the gate can count by position (design 8.1).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WORK } from './work.js';

export type Range = { readonly start: number; readonly end: number };
/**
 * What one write or flush committed: the text it took off the pending tail, and what it hid there.
 * `joinsPrevious`: the previous commit ended hidden and this one starts hidden, so the stream prints one marker for
 * both and drops the leading one here (the prototype's stream does; the current stream never does).
 */
export type Commit = { readonly text: string; readonly ranges: readonly Range[]; readonly joinsPrevious?: boolean };
/** A preview: the pending text, what the preview hid in it, and the string it returned (the tail of the masking). */
export type Preview = { readonly out: string; readonly text: string; readonly ranges: readonly Range[] };

export interface GateStream {
  write(text: string, source: unknown, substringValues?: readonly string[]): Commit;
  flush(source: unknown, substringValues?: readonly string[]): Commit;
  preview(source: unknown): Preview;
}

/** The public redactor, unchanged: the gate checks that the commits it reads compose what this one prints. */
export interface PublicRedactor {
  write(text: string, source: unknown, substringValues?: readonly string[]): string;
  flush(source: unknown, substringValues?: readonly string[]): string;
  preview(source: unknown): string;
}

export interface Impl {
  readonly name: string;
  /** `sanitizeSensitiveText` (no execution secrets unless set). */
  display(text: string): string;
  /** `sanitizeSensitiveTextWithKnownValues`, with the ranges it masked. */
  known(text: string, source: unknown): { readonly out: string; readonly ranges: readonly Range[] };
  /** `sensitiveTextRanges`. */
  ranges(text: string, values: ReadonlySet<string>): readonly Range[];
  /** `maskSensitiveRanges` of the same implementation. */
  mask(text: string, ranges: readonly Range[]): string;
  /** The stream behind `createSensitiveTextStreamRedactor`, commit by commit. */
  stream(): GateStream;
  /** `SensitiveTextStream` (the DeepSeek and OpenCode entry point), commit by commit. */
  textStream(): GateStream;
  publicRedactor(): PublicRedactor;
  /** Sets the execution secrets; false when the implementation has none (e626fcce3). */
  setExecutionSecrets(values: readonly string[]): boolean;
}

type Emitted = { kind: 'preview' | 'known'; text: string; ranges: Range[] };
const G = globalThis as { __REDACTION_GATE_EMIT?: Emitted[] };

/** Runs `run` and returns the last range record the instrumented tree pushed while it ran. */
function capture<T>(kind: Emitted['kind'], run: () => T): { value: T; emitted: Emitted | undefined } {
  const outer = G.__REDACTION_GATE_EMIT;
  const records: Emitted[] = [];
  G.__REDACTION_GATE_EMIT = records;
  try {
    const value = run();
    return { value, emitted: records.filter((record) => record.kind === kind).at(-1) };
  } finally {
    G.__REDACTION_GATE_EMIT = outer;
  }
}

export class RigError extends Error {}

/** The string a stream prints for `c`. */
export function printCommit(impl: Pick<Impl, 'mask'>, c: Commit): string {
  const out = impl.mask(c.text, c.ranges);
  if (!c.joinsPrevious) return out;
  if (!out.startsWith('[REDACTED]')) throw new RigError('a joined commit does not start with a marker');
  return out.slice('[REDACTED]'.length);
}

interface TreeModules {
  text: {
    sanitizeSensitiveText(text: string): string;
    sensitiveTextRanges(text: string, values: ReadonlySet<string>): Range[];
    maskSensitiveRanges(text: string, ranges: readonly Range[]): string;
  };
  value: { sanitizeSensitiveTextWithKnownValues(text: string, source: unknown): string };
  stream: {
    SensitiveTextStream?: new () => {
      write(text: string, source: unknown, substringValues?: readonly string[]): Commit;
      flush(source: unknown, substringValues?: readonly string[]): Commit;
      preview(source: unknown): string;
    };
    SensitiveTextStreamBuffer?: new () => {
      write(text: string, source: unknown, substringValues?: readonly string[]): Commit;
      flush(source: unknown, substringValues?: readonly string[]): Commit;
      preview(source: unknown): string;
    };
    createSensitiveTextStreamRedactor(): PublicRedactor;
  };
  secrets: { setExecutionSecrets(values: readonly string[]): void } | undefined;
}

async function loadTree(tree: string): Promise<TreeModules> {
  const utils = join(tree, 'src/shared/utils');
  if (!existsSync(utils)) throw new RigError(`${utils} is missing: run prepare.ts first`);
  const load = (file: string) => import(pathToFileURL(join(utils, file)).href);
  return {
    text: await load('sensitive-text.ts'),
    value: await load('sensitive-value.ts'),
    stream: await load('sensitive-stream.ts'),
    secrets: existsSync(join(utils, 'execution-secrets.ts')) ? await load('execution-secrets.ts') : undefined,
  };
}

const PREVIEW_BYTES = 8 * 1024;
/** The tail of `masked` that fits in `PREVIEW_BYTES` UTF-8 bytes (`sliceUtf8(…, true)`). */
export function previewTail(masked: string): string {
  const bytes = Buffer.from(masked);
  let start = Math.max(0, bytes.length - PREVIEW_BYTES);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString('utf8');
}

/** `SensitiveTextStream` commits and previews (`allowLegacyBuffer` enables frozen `SensitiveTextStreamBuffer` fallback for e626/legacy trees only). */
function bufferStream(m: TreeModules, allowLegacyBuffer: boolean): GateStream {
  const Stream = m.stream.SensitiveTextStream ?? (allowLegacyBuffer ? m.stream.SensitiveTextStreamBuffer : undefined);
  if (Stream === undefined) {
    throw new RigError(
      allowLegacyBuffer
        ? 'sensitive-stream.ts exports neither SensitiveTextStream nor SensitiveTextStreamBuffer'
        : 'sensitive-stream.ts must export SensitiveTextStream (legacy SensitiveTextStreamBuffer fallback is disabled for candidate)',
    );
  }
  const buffer = new Stream();
  let pending = '';
  const commit = (c: Commit): Commit => {
    if (!pending.startsWith(c.text)) throw new RigError('a commit is not the head of the pending text');
    pending = pending.slice(c.text.length);
    return { text: c.text, ranges: [...c.ranges] };
  };
  return {
    write: (text, source, substringValues) => {
      pending += text;
      return commit(buffer.write(text, source, substringValues));
    },
    flush: (source, substringValues) => commit(buffer.flush(source, substringValues)),
    preview: (source) => {
      const { value: out, emitted } = capture('preview', () => buffer.preview(source));
      if (emitted === undefined) {
        // An empty pending text, or a held PEM block past the limit that previews as one marker.
        if (out === '') return { out, text: pending, ranges: [] };
        if (pending !== '') return { out, text: pending, ranges: [{ start: 0, end: pending.length }] };
        throw new RigError('a preview without pending text returned output');
      }
      if (emitted.text !== pending) throw new RigError('the preview read other text than the pending tail');
      if (previewTail(m.text.maskSensitiveRanges(emitted.text, emitted.ranges)) !== out) {
        throw new RigError('the preview output is not the tail of its masking');
      }
      return { out, text: emitted.text, ranges: emitted.ranges };
    },
  };
}

type Emit = { kind: 'emit'; text: string; ranges: Range[]; strip: boolean };

/**
 * A stream that prints each piece it commits itself (the prototype's `emit`), instrumented to push
 * `{ kind: 'emit', text, ranges, strip }` per piece and `{ kind: 'preview', text, ranges }` per preview.
 * The pieces of one write become one commit; the printed string must equal what the stream returned.
 */
export function emittingStream(redactor: PublicRedactor, mask: (text: string, ranges: readonly Range[]) => string): GateStream {
  let pending = '';
  const commit = (run: () => string): Commit => {
    const outer = G.__REDACTION_GATE_EMIT;
    const records: (Emitted | Emit)[] = [];
    G.__REDACTION_GATE_EMIT = records as Emitted[];
    let out: string;
    try {
      out = run();
    } finally {
      G.__REDACTION_GATE_EMIT = outer;
    }
    const emits = records.filter((r): r is Emit => r.kind === 'emit' && r.text !== '');
    let text = '';
    const ranges: Range[] = [];
    for (const e of emits) {
      for (const r of e.ranges) ranges.push({ start: text.length + r.start, end: text.length + r.end });
      text += e.text;
    }
    const c: Commit = { text, ranges, joinsPrevious: emits[0]?.strip ?? false };
    if (!pending.startsWith(text)) throw new RigError('a commit is not the head of the pending text');
    if (printCommit({ mask }, c) !== out) throw new RigError('the emitted pieces do not compose what the stream printed');
    pending = pending.slice(text.length);
    return c;
  };
  return {
    write: (text, source, sub) => {
      pending += text;
      return commit(() => redactor.write(text, source, sub));
    },
    flush: (source, sub) => commit(() => redactor.flush(source, sub)),
    preview: (source) => {
      const { value: out, emitted } = capture('preview', () => redactor.preview(source));
      if (emitted === undefined) {
        if (out === '') return { out, text: pending, ranges: [] };
        if (pending !== '' && out === '[REDACTED]') return { out, text: pending, ranges: [{ start: 0, end: pending.length }] };
        throw new RigError('a preview printed text without a range record');
      }
      if (emitted.text !== pending) throw new RigError('the preview read other text than the pending tail');
      if (previewTail(mask(emitted.text, emitted.ranges)) !== out) throw new RigError('the preview output is not the tail of its masking');
      return { out, text: emitted.text, ranges: emitted.ranges };
    },
  };
}

function treeImpl(name: string, m: TreeModules, allowLegacyBuffer: boolean): Impl {
  return {
    name,
    display: (text) => m.text.sanitizeSensitiveText(text),
    known: (text, source) => {
      const { value: out, emitted } = capture('known', () => m.value.sanitizeSensitiveTextWithKnownValues(text, source));
      if (emitted === undefined) {
        if (out !== text) throw new RigError('the known-value masking changed text without a range record');
        return { out, ranges: [] };
      }
      if (emitted.text !== text || m.text.maskSensitiveRanges(text, emitted.ranges) !== out) {
        throw new RigError('the known-value range record does not compose its output');
      }
      return { out, ranges: emitted.ranges };
    },
    ranges: (text, values) => m.text.sensitiveTextRanges(text, values),
    mask: (text, ranges) => m.text.maskSensitiveRanges(text, ranges),
    stream: () => bufferStream(m, allowLegacyBuffer),
    textStream: () => bufferStream(m, allowLegacyBuffer),
    publicRedactor: () => m.stream.createSensitiveTextStreamRedactor(),
    setExecutionSecrets: (values) => {
      if (m.secrets === undefined) return false;
      m.secrets.setExecutionSecrets(values);
      return true;
    },
  };
}

/** A tree prepare.ts built under .work/impl: base, candidate, or a --tree name. */
export async function loadImpl(name: string, options?: { readonly allowLegacyBuffer?: boolean }): Promise<Impl> {
  const allowLegacyBuffer = options?.allowLegacyBuffer ?? (name !== 'candidate');
  return treeImpl(name, await loadTree(join(WORK, 'impl', name)), allowLegacyBuffer);
}

/** An implementation outside the repository (for example a prototype), laid out like `src/shared` under `tree`. */
export async function loadTreeImpl(name: string, tree: string, options?: { readonly allowLegacyBuffer?: boolean }): Promise<Impl> {
  const allowLegacyBuffer = options?.allowLegacyBuffer ?? (name !== 'candidate');
  return treeImpl(name, await loadTree(tree), allowLegacyBuffer);
}
