// The stream of docs/design/redaction-rewrite.md 5: a window (carry + pending) committed at the line
// ends where the new scanner, the frozen e626 reading and the stream of 337062193 all agree (5.3),
// or cut by force past MAX_PENDING (5.5). What it commits hides the union of the scanner, the frozen
// e626 display, the known values, the substring values and the execution secrets (5.2, 5.10).
import { getExecutionSecrets } from './execution-secrets.js';
import { scanSensitiveText, type ResumeState, type ScanResult } from './sensitive-scan.js';
import * as e626 from './sensitive-text-e626.js';
import * as legacy from './sensitive-text-legacy.js';
import { executionSecretSpellings } from './sensitive-text.js';
import { createBoundedSensitiveValues, type BoundedSensitiveValues } from './sensitive-value.js';
import { sliceUtf8 } from './utf8.js';

type SensitiveRange = e626.SensitiveRange;

const MAX_PENDING = 10_000;
const PREVIEW_BYTES = 8 * 1024;
/** A pending text up to this long is read again by every preview (5.6). */
const ALWAYS_PREVIEWED = 1_024;
const PEM_BEGIN = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/u;
const LINE_END_IN_VALUE = /[\r\n\u2028\u2029]/u;

export interface SensitiveTextStreamRedactor {
  /** 渡された秘密値と、出力の中で見つかった秘密値。 */
  readonly sensitiveValues: BoundedSensitiveValues;
  write(text: string, source: unknown, substringValues?: readonly string[]): string;
  flush(source: unknown, substringValues?: readonly string[]): string;
  /** まだ確定していない末尾を、マスクして返す。 */
  preview(source: unknown): string;
}

export interface SensitiveTextCommit {
  readonly text: string;
  readonly ranges: readonly SensitiveRange[];
}

const NO_COMMIT: SensitiveTextCommit = { text: '', ranges: [] };

function occurrences(text: string, value: string): SensitiveRange[] {
  const found: SensitiveRange[] = [];
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) found.push({ start: at, end: at + value.length });
  return found;
}

/** Every length of a proper prefix of `value` that `text` ends with, longest first. */
function prefixLengthsAtEnd(text: string, value: string): number[] {
  const lengths: number[] = [];
  for (let length = Math.min(value.length - 1, text.length); length > 0; length -= 1) {
    if (text.endsWith(value.slice(0, length))) lengths.push(length);
  }
  return lengths;
}

/**
 * The longest proper prefix of each value that ends `text`. `complete`: the text ends there (a
 * flush), so a prefix under 4 characters counts only when it holds a letter or a digit; a trailing
 * `@` of a finished URL is not the start of a value.
 */
function longestPrefixRanges(text: string, values: Iterable<string>, complete = false): SensitiveRange[] {
  const ranges: SensitiveRange[] = [];
  for (const value of values) {
    const length = complete
      ? prefixLengthsAtEnd(text, value).find((size) => size >= 4 || /[\p{L}\p{N}]/u.test(value.slice(0, size)))
      : prefixLengthsAtEnd(text, value)[0];
    if (length !== undefined) ranges.push({ start: text.length - length, end: text.length });
  }
  return ranges;
}

const shifted = (ranges: readonly SensitiveRange[], by: number): SensitiveRange[] =>
  ranges.map((range) => ({ start: range.start + by, end: range.end + by }));

const clipped = (ranges: readonly SensitiveRange[], from: number, to: number): SensitiveRange[] => ranges
  .map((range) => ({ start: Math.max(range.start, from) - from, end: Math.min(range.end, to) - from }))
  .filter((range) => range.end > range.start);

/** The hold-back guard of 337062193: the line would still be part of a value with one more character. */
function heldRanges(text: string): SensitiveRange[] {
  return ['', '"', "'", '\\"', '@'].flatMap((quote) => legacy.sensitiveTextRanges(`${text}x${quote}`, new Set())
    .filter((range) => range.end > text.length)
    .map((range) => ({ start: range.start, end: text.length })));
}

/** A value whose start the stream committed by force: `matched` characters of it are behind (5.10). */
interface Continuation { readonly value: string; readonly matched: number }

/**
 * The stream (5.1). Commits come as `{text, ranges}` on the original text; `createSensitiveTextStreamRedactor`
 * replaces the ranges. Values found in what it commits are tracked in `sensitiveValues` (5.7).
 */
export class SensitiveTextStream {
  readonly sensitiveValues = createBoundedSensitiveValues();
  /** Values found in this stream; they hide even when no bound could hold them (5.7). */
  private readonly found = new Set<string>();
  /** Values this stream put in `streamBound` alone: they do not hide, `found` does. */
  private readonly ownStreamValues = new Set<string>();
  private written = '';
  /** Absolute positions: the window is [head, end), pending is [committed, end). */
  private head = 0;
  private committed = 0;
  /** After a forced cut, the state of the scanner at the head of pending (5.5). */
  private start: ResumeState | undefined;
  /** `F` of 5.5: a second frozen reading starts here while this window lasts. */
  private second: number | undefined;
  /** Where the stream of 337062193 would hold from, the cuts it made, and the PEM block it is in (5.3). */
  private shadowStart = 0;
  private readonly cuts = new Set<number>();
  private pemLabel: string | undefined;
  private continuations: Continuation[] = [];
  /** The pending length the last preview read the frozen readings at (5.6). */
  private previewRead: number | undefined;

  private get window(): string { return this.written.slice(this.head); }
  private get pending(): string { return this.written.slice(this.committed); }

  private get known(): Set<string> {
    const values = this.sensitiveValues;
    const known = new Set(this.found);
    for (const value of values.values) {
      if (!this.ownStreamValues.has(value) || values.legacyValues.has(value) || values.newBound.values.has(value)) known.add(value);
    }
    return known;
  }

  private read(prefix: boolean, text = this.pending): ScanResult {
    return scanSensitiveText(text, { ...(prefix ? { prefix } : {}), ...(this.start === undefined ? {} : { from: this.start }) });
  }

  /** The units 337062193 would have committed (5.3, condition 3), with the values it tracked (5.7). */
  private advanceShadow(flush: boolean): void {
    const unit = (length: number): void => {
      const values = new Set<string>();
      legacy.collectEmbeddedSensitiveValues(this.written.slice(this.shadowStart, this.shadowStart + length), values);
      this.sensitiveValues.collect({ token: [...values] });
      this.shadowStart += length;
      this.cuts.add(this.shadowStart);
      this.pemLabel = undefined;
    };
    while (this.shadowStart < this.written.length) {
      const text = this.written.slice(this.shadowStart);
      if (this.pemLabel !== undefined) {
        const closing = `-----END ${this.pemLabel}-----`;
        const end = text.indexOf(closing);
        if (end < 0) break;
        unit(end + closing.length);
        continue;
      }
      let newline = text.indexOf('\n');
      while (newline >= 0 && heldRanges(text.slice(0, newline + 1)).length > 0) newline = text.indexOf('\n', newline + 1);
      const begin = PEM_BEGIN.exec(newline < 0 ? text : text.slice(0, newline + 1));
      if (begin !== null) {
        this.pemLabel = begin[1]!;
        continue;
      }
      if (newline >= 0) { unit(newline + 1); continue; }
      if (text.length > MAX_PENDING) unit(text.length);
      break;
    }
    if (flush && this.shadowStart < this.written.length) unit(this.written.length - this.shadowStart);
  }

  /** The ranges of 5.2 on the window; `atEnd` adds the cut prefixes of a forced cut and of a flush. */
  private windowRanges(substrings: readonly string[], atEnd: boolean, complete = false): SensitiveRange[] {
    const window = this.window;
    const carry = this.committed - this.head;
    const known = this.known;
    const read = this.read(false);
    for (const value of read.values) known.add(value);
    const secrets = executionSecretSpellings(getExecutionSecrets());
    const pending = this.pending;
    return [
      ...shifted(read.ranges, carry),
      ...e626.sensitiveTextRanges(window, known),
      ...(this.second === undefined ? [] : shifted(
        e626.sensitiveTextRanges(this.written.slice(this.second), new Set()), this.second - this.head)),
      ...e626.substringSensitiveRanges(window, substrings),
      ...e626.substringSensitiveRanges(window, secrets),
      ...(atEnd ? [...longestPrefixRanges(window, known, complete), ...longestPrefixRanges(window, secrets)] : []),
      ...this.continuations.map(({ value, matched }) => {
        const rest = value.slice(matched);
        let length = 0;
        while (length < rest.length && length < pending.length && pending[length] === rest[length]) length += 1;
        return { start: carry, end: carry + length };
      }),
    ];
  }

  /** The latest line end of the window where 5.3 cuts, as a length of pending. */
  private cutLength(substrings: readonly string[]): number | undefined {
    const window = this.window;
    const carry = this.committed - this.head;
    const pending = this.pending;
    const read = this.read(true);
    const held = [...this.known, ...read.values, ...substrings, ...executionSecretSpellings(getExecutionSecrets())]
      .filter((value) => LINE_END_IN_VALUE.test(value));
    for (let at = pending.lastIndexOf('\n'); at >= 0; at = at === 0 ? -1 : pending.lastIndexOf('\n', at - 1)) {
      const length = at + 1;
      const cut = carry + length;
      if (read.open !== undefined && length > read.open.start) continue;
      if (read.findings.some(({ span }) => span.start < length && length < span.end)) continue;
      if (!this.cuts.has(this.head + cut)) continue;
      if (held.some((value) => prefixLengthsAtEnd(window, value).some((size) => window.length - size < cut)
        || occurrences(window, value).some((range) => range.start < cut && cut < range.end))) continue;
      return length;
    }
    return undefined;
  }

  /** 5.5, then the value boundaries of 5.10. */
  private forcedLength(substrings: readonly string[]): number {
    const pending = this.pending;
    const open = this.read(true).open;
    let length = pending.length;
    if (open !== undefined) {
      if (open.start >= pending.length / 2) length = open.start;
    } else {
      const lastWord = /\S*$/u.exec(pending)!.index;
      if (pending.length - lastWord <= MAX_PENDING) length = lastWord;
    }
    const values = [...this.known, ...substrings, ...executionSecretSpellings(getExecutionSecrets())];
    const carry = this.committed - this.head;
    const window = this.window;
    const kept = [
      ...values.flatMap((value) => occurrences(window, value)),
      ...longestPrefixRanges(window, values).map((range) => ({ start: range.start, end: range.end + 1 })),
    ];
    for (let moved = true; moved;) {
      moved = false;
      for (const range of kept) {
        if (range.start < carry + length && carry + length < range.end) {
          length = Math.max(0, range.start - carry);
          moved = length > 0;
        }
      }
    }
    return length <= 0 || pending.length - length > MAX_PENDING ? pending.length : length;
  }

  private commit(length: number, substrings: readonly string[], forced: boolean, complete = false): SensitiveTextCommit {
    const carry = this.committed - this.head;
    const text = this.pending.slice(0, length);
    const inText = new Set<string>();
    e626.collectEmbeddedSensitiveValues(text, inText);
    for (const value of inText) this.found.add(value);
    for (const value of this.read(false).values) this.found.add(value);
    this.trackFound(text, inText);
    const all = length === this.pending.length;
    const ranges = clipped(this.windowRanges(substrings, forced, complete), carry, carry + length);

    this.continuations = this.continuations.filter(({ value, matched }) =>
      value.slice(matched).startsWith(text) && matched + length < value.length)
      .map(({ value, matched }) => ({ value, matched: matched + length }));
    if (forced && all) {
      for (const value of [...this.known, ...executionSecretSpellings(getExecutionSecrets())]) {
        for (const matched of prefixLengthsAtEnd(text, value)) this.continuations.push({ value, matched });
      }
    }

    const end = this.committed + length;
    this.previewRead = undefined;
    if (forced) {
      const state = this.read(true, text).end;
      this.start = state;
      this.second = this.shadowStart > end ? this.shadowStart : undefined;
      this.head = Math.max(this.head, ...[...this.cuts].filter((cut) => cut <= end));
    } else {
      this.start = undefined;
      this.second = undefined;
      this.head = end;
    }
    this.committed = end;
    return { text, ranges };
  }

  /**
   * The third bound takes what the scanner and the frozen e626 read in the committed text (5.7, P9);
   * the values the other two bounds hold are not counted there.
   */
  private trackFound(text: string, inText: ReadonlySet<string>): void {
    const values = new Set([...scanSensitiveText(text).values, ...inText]);
    const before = new Set(this.sensitiveValues.values);
    this.sensitiveValues.collectStreamOnly(values);
    for (const value of this.sensitiveValues.streamBound.values) if (!before.has(value)) this.ownStreamValues.add(value);
  }

  write(text: string, source: unknown, substringValues: readonly string[] = []): SensitiveTextCommit {
    this.sensitiveValues.collect(source);
    this.written += text;
    this.advanceShadow(false);
    const length = this.cutLength(substringValues);
    if (length !== undefined) {
      const commit = this.commit(length, substringValues, false);
      if (this.pending.length <= MAX_PENDING) return commit;
      const rest = this.commit(this.forcedLength(substringValues), substringValues, true);
      return { text: commit.text + rest.text, ranges: [...commit.ranges, ...shifted(rest.ranges, commit.text.length)] };
    }
    if (this.pending.length <= MAX_PENDING) return NO_COMMIT;
    return this.commit(this.forcedLength(substringValues), substringValues, true);
  }

  flush(source: unknown, substringValues: readonly string[] = []): SensitiveTextCommit {
    this.sensitiveValues.collect(source);
    this.advanceShadow(true);
    const commit = this.commit(this.pending.length, substringValues, true, true);
    this.start = undefined;
    this.second = undefined;
    this.head = this.committed;
    this.continuations = [];
    return commit;
  }

  preview(source: unknown): string {
    const pending = this.pending;
    if (pending === '') return '';
    this.sensitiveValues.collect(source);
    if (pending.length > ALWAYS_PREVIEWED && this.previewRead !== undefined && pending.length < 2 * this.previewRead) {
      return e626.REDACTED_VALUE;
    }
    this.previewRead = pending.length;
    const carry = this.committed - this.head;
    const open = this.read(true).open;
    const shadow = this.written.slice(this.shadowStart);
    const before = new Set(this.known);
    legacy.collectEmbeddedSensitiveValues(shadow, before);
    const previous = [
      ...legacy.sensitiveTextRanges(shadow, before),
      ...heldRanges(shadow),
      ...longestPrefixRanges(shadow, before),
    ];
    const from = this.shadowStart - this.committed;
    const ranges = [
      ...clipped(this.windowRanges([], true), carry, this.window.length),
      ...(open === undefined ? [] : [{ start: open.valueStart, end: pending.length }]),
      ...longestPrefixRanges(pending, this.known),
      ...clipped(shifted(previous, from), 0, pending.length),
    ];
    return sliceUtf8(e626.maskSensitiveRanges(pending, ranges), 0, PREVIEW_BYTES, true).content;
  }
}

/** The previous name of the stream; DeepSeek and OpenCode now use SensitiveTextStream. */
export const SensitiveTextStreamBuffer = SensitiveTextStream;
export type SensitiveTextStreamBuffer = SensitiveTextStream;

/** Preserve text/thinking ownership without moving text across provider channels. */
export function maskSensitiveTextChunks<T extends { text: string }>(commit: SensitiveTextCommit, chunks: T[]): {
  committed: T[]; pending: T[];
} {
  if (commit.text === '') return { committed: [], pending: chunks };
  const sensitive = new Uint8Array(commit.text.length);
  for (const range of commit.ranges) sensitive.fill(1, range.start, range.end);
  const committed: T[] = [];
  const pending: T[] = [];
  let offset = 0;
  for (const chunk of chunks) {
    const consumed = Math.min(chunk.text.length, Math.max(0, commit.text.length - offset));
    const ranges: SensitiveRange[] = [];
    for (let index = 0; index < consumed;) {
      if (sensitive[offset + index] !== 1) { index++; continue; }
      const start = index++;
      while (index < consumed && sensitive[offset + index] === 1) index++;
      ranges.push({ start, end: index });
    }
    if (consumed > 0) {
      const masked = e626.maskSensitiveRanges(chunk.text.slice(0, consumed), ranges);
      const continues = sensitive[offset] === 1 && offset > 0 && sensitive[offset - 1] === 1;
      committed.push({ ...chunk, text: continues ? masked.slice(e626.REDACTED_VALUE.length) : masked });
    }
    if (consumed < chunk.text.length) pending.push({ ...chunk, text: chunk.text.slice(consumed) });
    offset += chunk.text.length;
  }
  return { committed, pending };
}

export function createSensitiveTextStreamRedactor(): SensitiveTextStreamRedactor {
  const buffer = new SensitiveTextStream();
  const mask = (commit: SensitiveTextCommit): string => e626.maskSensitiveRanges(commit.text, commit.ranges);
  return {
    sensitiveValues: buffer.sensitiveValues,
    write: (text, source, substringValues) => mask(buffer.write(text, source, substringValues)),
    flush: (source, substringValues) => mask(buffer.flush(source, substringValues)),
    preview: (source) => buffer.preview(source),
  };
}
