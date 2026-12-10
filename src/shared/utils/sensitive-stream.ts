// The stream of docs/design/redaction-rewrite.md 5: a window (carry + pending) committed at the line
// ends where the new scanner, the frozen e626 reading and the stream of 337062193 all agree (5.3),
// or cut by force past MAX_PENDING (5.5). What it commits hides the union of the scanner, the frozen
// e626 display, the known values, the substring values and the execution secrets (5.2, 5.10).
import { getExecutionSecrets } from './execution-secrets.js';
import { openQuoteOf, scanSensitiveText, stillInQuote, type OpenConstruct, type OpenQuote, type ResumeState, type ScanResult } from './sensitive-scan.js';
import * as e626 from './sensitive-text-e626.js';
import * as legacy from './sensitive-text-legacy.js';
import { executionSecretRanges, executionSecretSpellings } from './sensitive-text.js';
import { collectSensitiveStringValues, createBoundedSensitiveValues, type BoundedSensitiveValues } from './sensitive-value.js';
import { sliceUtf8 } from './utf8.js';

type SensitiveRange = e626.SensitiveRange;

const MAX_PENDING = 10_000;
const SENSITIVE_PREVIEW_BYTES = 8 * 1024;
const { maskSensitiveRanges } = e626;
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
  if (value.length === 0) return [];
  const found: SensitiveRange[] = [];
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) found.push({ start: at, end: at + value.length });
  return found;
}

const failureCache = new Map<string, Int32Array>();

function buildFailure(value: string): Int32Array {
  const cached = failureCache.get(value);
  if (cached !== undefined) return cached;
  const failure = new Int32Array(value.length);
  for (let i = 1, k = 0; i < value.length; i++) {
    while (k > 0 && value.charCodeAt(i) !== value.charCodeAt(k)) k = failure[k - 1]!;
    if (value.charCodeAt(i) === value.charCodeAt(k)) k++;
    failure[i] = k;
  }
  if (failureCache.size >= 256) failureCache.clear();
  failureCache.set(value, failure);
  return failure;
}

/** Every length of a proper prefix of `value` that `text` ends with, longest first (KMP over the end of `text`). */
function prefixLengthsAtEnd(text: string, value: string): number[] {
  const limit = Math.min(value.length - 1, text.length);
  if (limit <= 0) return [];
  const failure = buildFailure(value);
  let matched = 0;
  for (let i = text.length - limit; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    while (matched > 0 && (matched === limit || ch !== value.charCodeAt(matched))) matched = failure[matched - 1]!;
    if (ch === value.charCodeAt(matched)) matched++;
  }
  const lengths: number[] = [];
  for (let length = matched; length > 0; length = failure[length - 1]!) lengths.push(length);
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

/** Incremental KMP state for 5.3-4 (READ-6 addendum): tracks whether every line end in pending is held. */
interface KmpMatcher {
  readonly value: string;
  readonly failure: Int32Array;
  matched: number;
}

interface PrefixMatch {
  readonly matchers: KmpMatcher[];
  readonly cuts: number[];
  cutHead: number;
  scanned: number;
}

function feedPrefixMatch(pm: PrefixMatch, text: string, from: number): void {
  for (let i = from; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) pm.cuts.push(i + 1);
  }
  for (const m of pm.matchers) {
    const value = m.value;
    const len = value.length;
    let matched = m.matched;
    for (let i = from; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      while (matched > 0 && value.charCodeAt(matched) !== ch) matched = m.failure[matched - 1]!;
      if (value.charCodeAt(matched) === ch) matched++;
      if (matched === len) {
        const e = i + 1;
        const s = e - len;
        while (pm.cutHead < pm.cuts.length && pm.cuts[pm.cutHead]! > s && pm.cuts[pm.cutHead]! < e) pm.cutHead++;
        matched = m.failure[matched - 1]!;
      }
    }
    m.matched = matched;
  }
  pm.scanned = text.length;
}

function allCutsHeldByPrefix(pm: PrefixMatch, pendingLength: number): boolean {
  if (pm.cutHead >= pm.cuts.length) return true;
  const firstCut = pm.cuts[pm.cutHead]!;
  for (const m of pm.matchers) {
    if (m.matched > 0 && pendingLength - m.matched < firstCut) return true;
  }
  return false;
}

/** What the last read of the whole window decided, so the next writes can skip reading (5.4). */
interface LastRead {
  /** The length of pending then. */
  readonly scanned: number;
  readonly open: OpenConstruct | undefined;
  /** A line end was kept only because the window ended with the start of a value that holds a line end (5.3, 4). */
  readonly heldByPrefix: boolean;
  /** A line end was kept because an `any`-closer open construct started before it (non-newline writes can resolve it). */
  readonly heldByAnyOpen: boolean;
  /** The substring values and the execution secrets of that read (`holdValues`). */
  readonly holdKey: string;
  /** The open quote of the glued word the open construct waits in. */
  readonly quote: OpenQuote | undefined;
  /** Incremental KMP state when `heldByPrefix` is true and carry is empty (5.3, 4). */
  readonly prefixMatch: PrefixMatch | undefined;
}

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
  /** The written text from `base` on: what lies before the window and the shadow is dropped. */
  private written = '';
  private base = 0;
  /** Absolute positions: the window is [head, end), pending is [committed, end). */
  private head = 0;
  private committed = 0;
  /** After a forced cut, the state of the scanner at the head of pending (5.5). */
  private start: ResumeState | undefined;
  /** `F` of 5.5: a second frozen reading starts here while this window lasts. */
  private second: number | undefined;
  /** Where the stream of 337062193 would hold from, the cuts it made, and the PEM block it is in (5.3). */
  private shadowStart = 0;
  private cuts = new Set<number>();
  private pemLabel: string | undefined;
  /** The line ends of the shadow before this position are held: that depends on the text before them only. */
  private shadowHeld = 0;
  /** Where the shadow has looked for a PEM header or footer up to. */
  private pemSearched = 0;
  /** Cuts the shadow made since the last read of the whole window. */
  private cutsSinceRead: number[] = [];
  /** Values collected for the most recent shadow unit, reused by commit when the span matches (5.7). */
  private lastShadowUnit: { readonly start: number; readonly end: number; readonly values: ReadonlySet<string> } | undefined;
  private continuations: Continuation[] = [];
  /** The pending length the last preview read the frozen readings at (5.6). */
  private previewRead: number | undefined;
  private last: LastRead | undefined;
  /** Reads of the current pending, dropped whenever pending or the scanner state changes. */
  private reads: { prefix?: ScanResult; whole?: ScanResult } = {};

  private get end(): number { return this.base + this.written.length; }
  private slice(from: number, to = this.end): string { return this.written.slice(from - this.base, to - this.base); }
  private get window(): string { return this.slice(this.head); }
  private get pending(): string { return this.slice(this.committed); }

  private get known(): Set<string> {
    const values = this.sensitiveValues;
    const known = new Set(this.found);
    for (const value of values.values) {
      if (!this.ownStreamValues.has(value) || values.legacyValues.has(value) || values.newBound.values.has(value)) known.add(value);
    }
    return known;
  }

  private read(prefix: boolean): ScanResult {
    const key = prefix ? 'prefix' : 'whole';
    this.reads[key] ??= scanSensitiveText(this.pending, { ...(prefix ? { prefix } : {}), ...(this.start === undefined ? {} : { from: this.start }) });
    return this.reads[key];
  }

  /** The units 337062193 would have committed (5.3, condition 3), with the values it tracked (5.7). */
  private advanceShadow(flush: boolean, added = ''): void {
    const end = this.end;
    if (!flush && this.pemLabel === undefined && end - this.shadowStart <= MAX_PENDING
      && !added.includes('\n') && !added.includes('-')) return;
    const unit = (length: number): void => {
      const start = this.shadowStart;
      const values = new Set<string>();
      legacy.collectEmbeddedSensitiveValues(this.slice(start, start + length), values);
      this.sensitiveValues.collect({ token: [...values] });
      this.lastShadowUnit = { start, end: start + length, values };
      this.shadowStart += length;
      this.cuts.add(this.shadowStart);
      this.cutsSinceRead.push(this.shadowStart);
      this.pemLabel = undefined;
      this.shadowHeld = this.shadowStart;
      this.pemSearched = this.shadowStart;
    };
    while (this.shadowStart < end) {
      if (this.pemLabel !== undefined) {
        const closing = `-----END ${this.pemLabel}-----`;
        const from = Math.max(this.shadowStart, this.pemSearched - closing.length);
        const at = this.written.indexOf(closing, from - this.base);
        this.pemSearched = end;
        if (at < 0) break;
        unit(at + this.base + closing.length - this.shadowStart);
        continue;
      }
      let newline = this.written.indexOf('\n', this.shadowHeld - this.base);
      while (newline >= 0 && heldRanges(this.slice(this.shadowStart, newline + this.base + 1)).length > 0) {
        this.shadowHeld = newline + this.base + 1;
        newline = this.written.indexOf('\n', newline + 1);
      }
      const unitEnd = newline < 0 ? end : newline + this.base + 1;
      const beginFrom = Math.max(this.shadowStart, this.pemSearched - 256);
      const begin = PEM_BEGIN.exec(this.slice(beginFrom, unitEnd));
      if (begin !== null) {
        this.pemLabel = begin[1]!;
        this.pemSearched = this.shadowStart;
        continue;
      }
      this.pemSearched = unitEnd;
      if (newline >= 0) { unit(unitEnd - this.shadowStart); continue; }
      if (end - this.shadowStart > MAX_PENDING) unit(end - this.shadowStart);
      break;
    }
    if (flush && this.shadowStart < end) unit(end - this.shadowStart);
  }

  /**
   * Non-mutating superset of the `known` set that `flush()` would build before `windowRanges()`
   * (5.2, 5.6): `this.known`, `e626.collectEmbeddedSensitiveValues(text)`, and the derived values
   * that `advanceShadow(true)`'s `sensitiveValues.collect({ token: [...legacyValues] })` would add.
   */
  private previewKnown(text: string, shadow: string): { known: Set<string>; shadowLegacy: Set<string> } {
    const known = this.known;
    const inText = new Set<string>();
    e626.collectEmbeddedSensitiveValues(text, inText);
    for (const value of inText) known.add(value);
    const shadowLegacy = this.shadowStart === this.committed ? inText : new Set<string>();
    if (shadow.length > 0) {
      if (this.shadowStart !== this.committed) legacy.collectEmbeddedSensitiveValues(shadow, shadowLegacy);
      if (shadowLegacy.size > 0) {
        // Mirror advanceShadow(true)'s sensitiveValues.collect({ token: [...values] }), including scanner-derived values (#19).
        for (const value of collectSensitiveStringValues({ token: [...shadowLegacy] }, Number.POSITIVE_INFINITY, { scanStrings: true }).values) {
          known.add(value);
        }
      }
    }
    return { known, shadowLegacy };
  }

  /** The ranges of 5.2 on the window; `atEnd` adds the cut prefixes of a forced cut and of a flush. */
  private windowRanges(substrings: readonly string[], atEnd: boolean, complete = false, knownOverride?: Set<string>): SensitiveRange[] {
    const window = this.window;
    const carry = this.committed - this.head;
    const known = knownOverride ?? this.known;
    const read = this.read(false);
    for (const value of read.values) known.add(value);
    const execSecrets = getExecutionSecrets();
    const secrets = executionSecretSpellings(execSecrets);
    const pending = this.pending;
    return [
      ...shifted(read.ranges, carry),
      ...e626.sensitiveTextRanges(window, known),
      ...(this.second === undefined ? [] : shifted(
        e626.sensitiveTextRanges(this.slice(this.second), new Set()), this.second - this.head)),
      ...e626.substringSensitiveRanges(window, substrings),
      ...executionSecretRanges(window, execSecrets),
      ...(atEnd ? [...longestPrefixRanges(window, known, complete), ...longestPrefixRanges(window, secrets)] : []),
      ...this.continuations.map(({ value, matched }) => {
        const rest = value.slice(matched);
        let length = 0;
        while (length < rest.length && length < pending.length && pending[length] === rest[length]) length += 1;
        return { start: carry, end: carry + length };
      }),
    ];
  }

  /** The latest line end of the window where 5.3 cuts, as a length of pending; remembers what it decided. */
  private cutLength(substrings: readonly string[], holdKey: string): number | undefined {
    const window = this.window;
    const carry = this.committed - this.head;
    const pending = this.pending;
    const read = this.read(true);
    let heldByPrefix = false;
    let heldByAnyOpen = false;
    let found: number | undefined;
    let uniqueHeld: string[] | undefined;
    let heldOccurrences: SensitiveRange[] | undefined;
    let minPrefixStart = Number.POSITIVE_INFINITY;
    const initHeld = (): void => {
      if (uniqueHeld !== undefined) return;
      const seen = new Set<string>();
      const push = (values: Iterable<string>): void => {
        for (const value of values) if (LINE_END_IN_VALUE.test(value)) seen.add(value);
      };
      push(this.known);
      push(read.values);
      push(substrings);
      push(executionSecretSpellings(getExecutionSecrets()));
      uniqueHeld = [...seen];
      heldOccurrences = [];
      for (const value of uniqueHeld) {
        for (const range of occurrences(window, value)) heldOccurrences.push(range);
        const longest = prefixLengthsAtEnd(window, value)[0];
        if (longest !== undefined) minPrefixStart = Math.min(minPrefixStart, window.length - longest);
      }
    };
    for (let at = pending.lastIndexOf('\n'); at >= 0; at = at === 0 ? -1 : pending.lastIndexOf('\n', at - 1)) {
      const length = at + 1;
      const cut = carry + length;
      if (read.open !== undefined && length > read.open.start) {
        if (read.open.closer.kind === 'any') heldByAnyOpen = true;
        continue;
      }
      if (read.findings.some(({ span }) => span.start < length && length < span.end)) continue;
      if (!this.cuts.has(this.head + cut)) continue;
      initHeld();
      if (heldOccurrences!.some((range) => range.start < cut && cut < range.end)) continue;
      if (minPrefixStart < cut) {
        heldByPrefix = true;
        continue;
      }
      found = length;
      break;
    }
    const quote = read.open === undefined ? undefined : openQuoteOf(read.open);
    let prefixMatch: PrefixMatch | undefined;
    if (heldByPrefix && found === undefined && carry === 0 && uniqueHeld !== undefined && uniqueHeld.length > 0) {
      prefixMatch = {
        matchers: uniqueHeld.map((value) => ({ value, failure: buildFailure(value), matched: 0 })),
        cuts: [],
        cutHead: 0,
        scanned: 0,
      };
      feedPrefixMatch(prefixMatch, pending, 0);
    }
    this.last = { scanned: pending.length, open: read.open, heldByPrefix, heldByAnyOpen, holdKey, quote, prefixMatch };
    this.cutsSinceRead = [];
    return found;
  }

  /**
   * 5.4: whether reading the window again could find a cut. Without a line end since the last read
   * (1), or with an open quote whose quote character has not come (2), it cannot; neither can a new
   * line end while the glued word of the open construct is still inside its quotes (3), since every
   * new line end comes after the start of that construct. When held by a multiline prefix (5.3, 4),
   * incremental KMP skips the full read while every line-end candidate remains covered.
   */
  private mustRead(holdKey: string): boolean {
    const last = this.last;
    if (last === undefined || last.holdKey !== holdKey) return true;
    const fresh = this.slice(this.committed + last.scanned);
    const open = last.open;
    if (open?.closer.kind === 'laterQuote' && fresh.includes(open.closer.quote)) return true;
    if (last.heldByAnyOpen) return true;
    if (last.heldByPrefix) {
      const pm = last.prefixMatch;
      if (pm === undefined) return true;
      const pending = this.pending;
      feedPrefixMatch(pm, pending, pm.scanned);
      if (allCutsHeldByPrefix(pm, pending.length)) {
        this.last = { ...last, scanned: pending.length };
        return false;
      }
      return true;
    }
    if (!fresh.includes('\n')) return false;
    if (open === undefined) return true;
    if (this.cutsSinceRead.some((cut) => cut - this.committed <= open.start)) return true;
    if (open.closer.kind !== 'quote') return true;
    if (!fresh.includes(open.closer.quote === '\\"' ? '"' : open.closer.quote)) return false;
    const quote = last.quote === undefined ? undefined : stillInQuote(this.pending, last.quote);
    if (quote === undefined) return true;
    const pending = this.end - this.committed;
    const closer = { kind: 'quote', quote: this.slice(this.committed + quote.at, this.committed + quote.at + 1) as '"' | "'" } as const;
    this.last = { ...last, scanned: pending, quote, open: { ...open, valueStart: quote.at + 1, closer } };
    return false;
  }

  /** 5.5, then the value boundaries of 5.10. */
  private forcedLength(substrings: readonly string[]): number {
    const pending = this.pending;
    const open = this.read(true).open;
    let length = pending.length;
    if (open !== undefined) {
      if (open.start >= pending.length / 2) length = open.start;
    } else {
      let lastWord = pending.length;
      while (lastWord > 0 && !/\s/u.test(pending[lastWord - 1]!)) lastWord -= 1;
      if (pending.length - lastWord <= MAX_PENDING) length = lastWord;
    }
    const values = [...this.known, ...substrings, ...executionSecretSpellings(getExecutionSecrets())];
    const carry = this.committed - this.head;
    const window = this.window;
    const rawKept = [
      ...values.flatMap((value) => occurrences(window, value)),
      ...longestPrefixRanges(window, values).map((range) => ({ start: range.start, end: range.end + 1 })),
    ];
    if (rawKept.length > 0) {
      rawKept.sort((a, b) => a.start - b.start || a.end - b.end);
      const merged: SensitiveRange[] = [rawKept[0]!];
      for (let i = 1; i < rawKept.length; i++) {
        const next = rawKept[i]!;
        const top = merged[merged.length - 1]!;
        // Strictly overlapping ranges merge; touching ranges (next.start === top.end) stay separate (§5.10).
        if (next.start < top.end) {
          if (next.end > top.end) merged[merged.length - 1] = { start: top.start, end: next.end };
        } else {
          merged.push(next);
        }
      }
      for (let i = merged.length - 1; i >= 0 && length > 0; i--) {
        const range = merged[i]!;
        const cut = carry + length;
        if (range.start < cut && cut < range.end) {
          length = Math.max(0, range.start - carry);
        }
      }
    }
    return length <= 0 || pending.length - length > MAX_PENDING ? pending.length : length;
  }

  private commit(length: number, substrings: readonly string[], forced: boolean, complete = false): SensitiveTextCommit {
    const carry = this.committed - this.head;
    const pending = this.pending;
    const text = pending.slice(0, length);
    const inText = new Set<string>();
    const shadow = this.lastShadowUnit;
    if (shadow !== undefined && shadow.start === this.committed && shadow.end === this.committed + length) {
      for (const value of shadow.values) inText.add(value);
      e626.collectNewEmbeddedValues(text, inText);
    } else {
      e626.collectEmbeddedSensitiveValues(text, inText);
    }
    for (const value of inText) this.found.add(value);
    const whole = this.read(false);
    for (const value of whole.values) this.found.add(value);
    this.trackFound(text, inText, length === pending.length && this.start === undefined ? whole : undefined);
    const all = length === pending.length;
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
    if (forced && !complete) {
      const state = (all ? this.read(true) : scanSensitiveText(text, { prefix: true, ...(this.start === undefined ? {} : { from: this.start }) })).end;
      this.start = state;
      this.second = this.shadowStart > end ? this.shadowStart : undefined;
      let head = this.head;
      for (const cut of this.cuts) if (cut <= end && cut > head) head = cut;
      this.head = head;
    } else {
      this.start = undefined;
      this.second = undefined;
      this.head = end;
    }
    this.committed = end;
    this.moved();
    return { text, ranges };
  }

  /** Pending changed: forget the reads, and the text and cuts no one reads any more. */
  private moved(): void {
    this.reads = {};
    this.last = undefined;
    for (const cut of this.cuts) if (cut < this.head) this.cuts.delete(cut);
    const keep = Math.min(this.head, this.shadowStart, this.second ?? Number.POSITIVE_INFINITY);
    if (keep - this.base > this.written.length / 2) {
      this.written = this.written.slice(keep - this.base);
      this.base = keep;
    }
  }

  /**
   * The third bound takes what the scanner and the frozen e626 read in the committed text (5.7, P9);
   * the values the other two bounds hold are not counted there.
   */
  private trackFound(text: string, inText: ReadonlySet<string>, scanned: ScanResult | undefined): void {
    const values = new Set([...(scanned ?? scanSensitiveText(text)).values, ...inText]);
    const fresh = [...values].filter((value) => !this.sensitiveValues.values.has(value));
    this.sensitiveValues.collectStreamOnly(values);
    for (const value of fresh) if (this.sensitiveValues.streamBound.values.has(value)) this.ownStreamValues.add(value);
  }

  write(text: string, source: unknown, substringValues: readonly string[] = []): SensitiveTextCommit {
    this.sensitiveValues.collect(source);
    this.written += text;
    this.reads = {};
    this.advanceShadow(false, text);
    const execSecrets = getExecutionSecrets();
    const holdKey = substringValues.length === 0 && execSecrets.length === 0
      ? ''
      : [...substringValues, '\u0000', ...execSecrets].join('\u0001');
    if (this.end - this.committed <= MAX_PENDING && !this.mustRead(holdKey)) return NO_COMMIT;
    const length = this.cutLength(substringValues, holdKey);
    if (length !== undefined) {
      const commit = this.commit(length, substringValues, false);
      if (this.end - this.committed <= MAX_PENDING) return commit;
      const rest = this.commit(this.forcedLength(substringValues), substringValues, true);
      return { text: commit.text + rest.text, ranges: [...commit.ranges, ...shifted(rest.ranges, commit.text.length)] };
    }
    if (this.end - this.committed <= MAX_PENDING) return NO_COMMIT;
    return this.commit(this.forcedLength(substringValues), substringValues, true);
  }

  flush(source: unknown, substringValues: readonly string[] = []): SensitiveTextCommit {
    this.sensitiveValues.collect(source);
    this.reads = {};
    this.advanceShadow(true);
    const commit = this.commit(this.end - this.committed, substringValues, true, true);
    this.start = undefined;
    this.second = undefined;
    this.head = this.committed;
    this.continuations = [];
    this.moved();
    return commit;
  }

  preview(source: unknown): string {
    if (this.end === this.committed) return '';
    const text = this.pending;
    this.sensitiveValues.collect(source);
    if (text.length > ALWAYS_PREVIEWED && this.previewRead !== undefined && text.length < 2 * this.previewRead) {
      return e626.REDACTED_VALUE;
    }
    this.previewRead = text.length;
    const open = this.last !== undefined && this.last.scanned === text.length && !this.last.heldByPrefix
      ? this.last.open
      : this.read(true).open;
    let ranges: SensitiveRange[];
    if (open !== undefined && open.valueStart <= 0) {
      ranges = [{ start: 0, end: text.length }];
    } else {
      const carry = this.committed - this.head;
      const shadow = this.slice(this.shadowStart);
      const { known, shadowLegacy } = this.previewKnown(text, shadow);
      let previous: SensitiveRange[] = [];
      if (shadow.length > 0) {
        const before = this.shadowStart === this.committed ? known : new Set([...known, ...shadowLegacy]);
        previous = [
          ...legacy.sensitiveTextRanges(shadow, before),
          ...heldRanges(shadow),
          ...longestPrefixRanges(shadow, before),
        ];
      }
      const from = this.shadowStart - this.committed;
      ranges = [
        ...clipped(this.windowRanges([], true, false, known), carry, carry + text.length),
        ...(open === undefined ? [] : [{ start: open.valueStart, end: text.length }]),
        ...(carry > 0 ? longestPrefixRanges(text, known) : []),
        ...clipped(shifted(previous, from), 0, text.length),
      ];
    }
    return sliceUtf8(maskSensitiveRanges(text, ranges), 0, SENSITIVE_PREVIEW_BYTES, true).content;
  }
}

/** The previous name of the stream; DeepSeek and OpenCode now use SensitiveTextStream. */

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
