/**
 * The reference stream of P8 (docs/design/redaction-rewrite.md 9): sections 5.2, 5.3, 5.5, 5.6 and
 * 5.10 written straightforwardly. It reads the whole window on every write, so it has none of the
 * skipping of 5.4, and a stream that skips must give the same commits and previews. The scanner is a
 * parameter; the frozen readings come from the test copies of e626 and of 337062193.
 */
import { getExecutionSecrets } from '../../shared/utils/execution-secrets.js';
import type { SensitiveTextCommit } from '../../shared/utils/sensitive-stream.js';
import { executionSecretRanges, maskSensitiveRanges, type SensitiveRange } from '../../shared/utils/sensitive-text.js';
import { collectSensitiveStringValues, createBoundedSensitiveValues, type BoundedSensitiveValues } from '../../shared/utils/sensitive-value.js';
import { sliceUtf8 } from '../../shared/utils/utf8.js';
import * as e626 from './e626-sensitive-text.js';
import * as legacy from './legacy-sensitive-text.js';
import type { ResumeState, Scan, ScanResult } from './sensitive-rewrite-mouths.js';
import type { StreamLike, StreamSubject } from './sensitive-stream-harness.js';

const MAX_PENDING = 10_000;
const PREVIEW_BYTES = 8 * 1024;
const ALWAYS_PREVIEWED = 1_024;
const PEM_BEGIN = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/u;

/** The three spellings of 5.10. */
const spellings = (secrets: readonly string[]): string[] => [...new Set(secrets.flatMap((secret) =>
  [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]))].filter((value) => value !== '');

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

/** The hold-back guard of 337062193. */
function heldRanges(text: string): SensitiveRange[] {
  return ['', '"', "'", '\\"', '@'].flatMap((quote) => legacy.sensitiveTextRanges(`${text}x${quote}`, new Set())
    .filter((range) => range.end > text.length)
    .map((range) => ({ start: range.start, end: text.length })));
}

interface Continuation { readonly value: string; readonly matched: number }

class ReferenceStream implements StreamLike<BoundedSensitiveValues> {
  readonly sensitiveValues = createBoundedSensitiveValues();
  /** Values found in this stream; they mask even when a bound could not hold them (5.7). */
  private readonly found = new Set<string>();
  private written = '';
  /** Absolute positions: the window is [head, end), pending is [committed, end). */
  private head = 0;
  private committed = 0;
  private start: ResumeState | undefined;
  /** `F` of 5.5: the second frozen reading starts here while this window lasts. */
  private second: number | undefined;
  private shadowStart = 0;
  private cuts = new Set<number>();
  private pemLabel: string | undefined;
  private continuations: Continuation[] = [];
  private previewRead: number | undefined;

  constructor(private readonly scan: Scan) {}

  private get window(): string { return this.written.slice(this.head); }
  private get pending(): string { return this.written.slice(this.committed); }

  private get known(): Set<string> {
    return new Set([...this.sensitiveValues.values, ...this.found]);
  }

  private read(prefix: boolean, text = this.pending): ScanResult {
    return this.scan(text, { ...(prefix ? { prefix } : {}), ...(this.start === undefined ? {} : { from: this.start }) });
  }


  /** The units 337062193 would have committed (5.3, condition 3). */
  private advanceShadow(flush: boolean): void {
    const unit = (length: number): void => {
      const values = new Set<string>();
      legacy.collectEmbeddedSensitiveValues(this.written.slice(this.shadowStart, this.shadowStart + length), values);
      // `legacyBound` takes these as 337062193 did; the other found values only mask (5.7).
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
  private windowRanges(substrings: readonly string[], atEnd: boolean, complete = false, knownOverride?: Set<string>): SensitiveRange[] {
    const window = this.window;
    const carry = this.committed - this.head;
    const known = knownOverride ?? this.known;
    const read = this.read(false);
    for (const value of read.values) known.add(value);
    const execSecrets = getExecutionSecrets();
    const secrets = spellings(execSecrets);
    return [
      ...shifted(read.ranges, carry),
      ...e626.sensitiveTextRanges(window, known),
      ...(this.second === undefined ? [] : shifted(
        e626.sensitiveTextRanges(this.written.slice(this.second), new Set()), this.second - this.head)),
      ...e626.substringSensitiveRanges(window, substrings),
      ...executionSecretRanges(window, execSecrets),
      ...(atEnd ? [...longestPrefixRanges(window, known, complete), ...longestPrefixRanges(window, secrets)] : []),
      ...this.continuations.map(({ value, matched }) => {
        const rest = value.slice(matched);
        let length = 0;
        while (length < rest.length && length < this.pending.length && this.pending[length] === rest[length]) length += 1;
        return { start: carry, end: carry + length };
      }),
    ];
  }

  /** The latest line end of the window where 5.3 cuts, as a length of pending. */
  private cutLength(substrings: readonly string[]): number | undefined {
    const window = this.window;
    const carry = this.committed - this.head;
    const read = this.read(true);
    const held = [...this.known, ...read.values, ...substrings, ...spellings(getExecutionSecrets())]
      .filter((value) => /[\r\n\u2028\u2029]/u.test(value));
    for (let at = this.pending.lastIndexOf('\n'); at >= 0; at = at === 0 ? -1 : this.pending.lastIndexOf('\n', at - 1)) {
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
    const values = [...this.known, ...substrings, ...spellings(getExecutionSecrets())];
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
    e626.collectEmbeddedSensitiveValues(text, this.found);
    for (const value of this.read(false).values) this.found.add(value);
    const all = length === this.pending.length;
    const ranges = clipped(this.windowRanges(substrings, forced, complete), carry, carry + length);

    this.continuations = this.continuations.filter(({ value, matched }) =>
      value.slice(matched).startsWith(text) && matched + length < value.length)
      .map(({ value, matched }) => ({ value, matched: matched + length }));
    if (forced && all) {
      for (const value of [...this.known, ...spellings(getExecutionSecrets())]) {
        for (const matched of prefixLengthsAtEnd(text, value)) this.continuations.push({ value, matched });
      }
    }

    const end = this.committed + length;
    this.previewRead = undefined;
    if (forced) {
      const state = this.read(true, text).end;
      const unitHead = Math.max(this.head, ...[...this.cuts].filter((cut) => cut <= end));
      this.start = state;
      this.second = this.shadowStart > end ? this.shadowStart : undefined;
      this.head = unitHead;
    } else {
      this.start = undefined;
      this.second = undefined;
      this.head = end;
    }
    this.committed = end;
    return { text, ranges };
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
    if (this.pending.length <= MAX_PENDING) return { text: '', ranges: [] };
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
    const known = this.known;
    const inPending = new Set<string>();
    e626.collectEmbeddedSensitiveValues(pending, inPending);
    for (const value of inPending) known.add(value);
    const shadowLegacy = this.shadowStart === this.committed ? inPending : new Set<string>();
    if (shadow.length > 0) {
      if (this.shadowStart !== this.committed) legacy.collectEmbeddedSensitiveValues(shadow, shadowLegacy);
      if (shadowLegacy.size > 0) {
        for (const value of collectSensitiveStringValues({ token: [...shadowLegacy] }, Number.POSITIVE_INFINITY, { scanStrings: true }).values) {
          known.add(value);
        }
      }
    }
    const before = this.shadowStart === this.committed ? known : new Set([...known, ...shadowLegacy]);
    const previous = [
      ...legacy.sensitiveTextRanges(shadow, before),
      ...heldRanges(shadow),
      ...longestPrefixRanges(shadow, before),
    ];
    const from = this.shadowStart - this.committed;
    const ranges = [
      ...clipped(this.windowRanges([], true, false, known), carry, this.window.length),
      ...(open === undefined ? [] : [{ start: open.valueStart, end: pending.length }]),
      ...longestPrefixRanges(pending, known),
      ...clipped(shifted(previous, from), 0, pending.length),
    ];
    return sliceUtf8(maskSensitiveRanges(pending, ranges), 0, PREVIEW_BYTES, true).content;
  }
}

export function referenceSubject(scan: Scan): StreamSubject {
  return {
    create: () => new ReferenceStream(scan),
    source: (spec) => {
      if (spec.kind === 'none') return undefined;
      if (spec.kind === 'value') return spec.value;
      const values = createBoundedSensitiveValues();
      for (const text of spec.texts) values.collect(text);
      return values;
    },
  };
}
