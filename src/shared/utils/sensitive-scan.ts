// The new reading of docs/design/redaction-rewrite.md 3: one scan that reads credentials.
//
// The text is read once from the left. Each reader starts at its own trigger (a key-character run,
// `://`, `?`/`&`, `Bearer`, a known token prefix, a PEM header) and reads its value with a small
// grammar. Every reader adds findings to one union: no reader skips, clips or reorders another, so
// reading more can only hide more. The ranges and the values both come from the findings (S2), and
// every occurrence of a value of 4 characters or more is hidden as well (S3, #214).
import { knownValueOccurrences } from './sensitive-text-e626.js';

export interface SensitiveRange {
  readonly start: number;
  readonly end: number;
}

/** One value a reader found. The range and the values come from the same thing (3.2 S2). */
export interface Finding {
  /** From the start of the construct (the key, the scheme, `Bearer`) to the end of what it hid, `next` included. */
  readonly span: SensitiveRange;
  readonly hidden: SensitiveRange;
  /** `text.slice(hidden.start, hidden.end)`. */
  readonly raw: string;
  /** 3.5: hidden from `hidden.end` to the end of the next word, but never a value. */
  readonly next?: SensitiveRange;
}

/**
 * The state of the scanner at one position of a text. It reads the rest as if the text before that
 * position came first; nothing of it is visible outside the scanner.
 */
export type ResumeState = { readonly __brand: 'ResumeState' };

export type CloserKind =
  | { readonly kind: 'quote'; readonly quote: '"' | "'" | '\\"' }
  | { readonly kind: 'laterQuote'; readonly quote: string }
  | { readonly kind: 'any' };

/** The earliest construct that reached the end of the text still wanting more (for the stream). */
export interface OpenConstruct {
  readonly start: number;
  /** Where the current part of its value starts (the end of the text when no value came yet). */
  readonly valueStart: number;
  /** The state at `valueStart`. */
  readonly resume: ResumeState;
  readonly closer: CloserKind;
}

export interface ScanResult {
  readonly findings: readonly Finding[];
  /** The hidden and next ranges of the findings, and every occurrence of a value of 4 characters or more. */
  readonly ranges: readonly SensitiveRange[];
  readonly values: ReadonlySet<string>;
  /** In prefix mode, the earliest open construct. */
  readonly open: OpenConstruct | undefined;
  /** The state at the end of the text. */
  readonly end: ResumeState;
}

export interface ScanOptions {
  /**
   * The text is a prefix of a longer text (a stream window). A construct that reaches the end
   * hides what it has so far, even when it is not complete yet, and is reported as `open`.
   */
  readonly prefix?: boolean;
  /** Read as if the text that produced this state came first. */
  readonly from?: ResumeState;
}

/** A glued word of a key's value that is inside a quote: where that quote opens, and the quotes the key's line leaves open before the key. */
export interface OpenQuote {
  readonly at: number;
  readonly outer: string;
}

interface State {
  /** The text read before the position of the state. */
  readonly context: string;
  /** At the start of an open quote of a glued word: that quote (5.4, 3). */
  readonly quote?: () => OpenQuote | undefined;
}

const stateOf = (state: ResumeState): State => state as unknown as State;
const resumeState = (context: string, quote?: () => OpenQuote | undefined): ResumeState =>
  ({ context, ...(quote === undefined ? {} : { quote }) } satisfies State) as unknown as ResumeState;

/** The open quote of a glued word that `open` waits in, on the text that was read; undefined for other constructs. */
export function openQuoteOf(open: OpenConstruct): OpenQuote | undefined {
  return stateOf(open.resume).quote?.();
}

const isGluedStop = (code: number): boolean =>
  code === 34 || code === 39 || code === 91 || code === 123 || code === 44 || code === 125 || code === 93
  || code === 59 || code === 38 || code === 124 || isSpaceCode(code);

/**
 * Reads on the glued word of `quote` over `text` (the same text, grown), as the scanner reads a
 * glued word: the next quote of the same kind closes the part, and a quote that closes a quote of
 * the key's line ends the word when its pair is on a later line or missing. Returns the quote the
 * word is in at the end of `text`, or undefined when the word ended or left its quotes.
 */
export function stillInQuote(text: string, quote: OpenQuote): OpenQuote | undefined {
  const n = text.length;
  let cursor = quote.at;
  for (;;) {
    const q = text[cursor]!;
    const close = text.indexOf(q, cursor + 1);
    if (close < 0) return quote.outer.includes(q) ? undefined : { at: cursor, outer: quote.outer };
    const lineEnd = text.indexOf('\n', cursor);
    if (lineEnd >= 0 && lineEnd < close && quote.outer.includes(q)) return undefined;
    cursor = close + 1;
    while (cursor < n && !isGluedStop(text.charCodeAt(cursor))) cursor += 1;
    if (cursor >= n || (text[cursor] !== '"' && text[cursor] !== "'")) return undefined;
  }
}

const KEY_WORD_REGEX = /api[_-]?key|token|password|secret|credentials?|access[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key/i;
const KEY_WORD_GLOBAL_REGEX = new RegExp(KEY_WORD_REGEX.source, 'gi');
const HEADER_KEY_SUFFIX_REGEX = /(?:(?:proxy[_-]?)?authorization|(?:set[_-]?)?cookies?|session[_-]?id)$/i;
const HTTP_HEADER_SUFFIX_REGEX = /(authorization|(?:set-)?cookie)$/i;
const SESSION_ID_SUFFIX_REGEX = /session[_-]?id$/i;
const QUERY_KEY_REGEX = /[?&](?:api[_-]?key|key|token|password|secret|sig|(?:x-amz-)?signature)=/iy;
const KNOWN_TOKEN_REGEX = new RegExp(
  String.raw`(?:${[
    String.raw`sk-[A-Za-z0-9_-]{8,}`,
    String.raw`gh[pousr]_[A-Za-z0-9_]{8,}`,
    String.raw`github_pat_[A-Za-z0-9_]{20,}`,
    String.raw`xox[baprs]-[A-Za-z0-9-]{8,}`,
    String.raw`xapp-[A-Za-z0-9-]{8,}`,
    String.raw`glpat-[A-Za-z0-9_-]{16,}`,
    String.raw`hf_[A-Za-z0-9]{20,}`,
    String.raw`AIza[A-Za-z0-9_-]{30,}`,
    String.raw`A[KS]IA[A-Z0-9]{16}`,
  ].join('|')})\b`,
  'y',
);
const JWT_REGEX = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/y;
// Known token prefixes: a prefix mode window that ends inside one of these hides the partial token.
const KNOWN_TOKEN_PREFIXES = ['sk-', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_', 'xoxb-', 'xoxa-', 'xoxp-', 'xoxr-', 'xoxs-', 'xapp-', 'glpat-', 'hf_', 'AIza', 'AKIA', 'ASIA', 'eyJ'];
const PEM_BEGIN_REGEX = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/y;
const AUTH_SCHEME_REGEX = /([A-Za-z]+)[ \t]+/y;
// `-p` takes a password after any command (#231) but these, where it means something else (3.4).
const P_OTHER_MEANING = /^(?:mkdir|cp|install|(?:docker|podman) (?:run|exec|create)|ssh|kubectl|pytest|npm|npx|pnpm|git|tar|unzip|grep)$/u;
// A port (digits and `:`) or a path.
const P_NOT_A_PASSWORD = /^(?:[\d:]+|(?:\/|\.\/|\.\.\/|~).*|.*\/.*)$/su;

const KEY = 1;
const WORD = 2;
const BEARER = 4;
const SCHEME = 8;
/** Character classes of the ASCII characters. */
const ASCII_CLASSES = (() => {
  const classes = new Uint8Array(128);
  const mark = (chars: string, flag: number): void => {
    for (const c of chars) classes[c.charCodeAt(0)]! |= flag;
  };
  const alnum = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  mark(`${alnum}_.-`, KEY);
  mark(`${alnum}_`, WORD);
  mark(`${alnum}._~+/=-`, BEARER);
  mark(`${alnum}+.-`, SCHEME);
  return classes;
})();

const inClass = (c: string | undefined, flag: number): boolean => {
  if (c === undefined) return false;
  const code = c.charCodeAt(0);
  return code < 128 && (ASCII_CLASSES[code]! & flag) !== 0;
};
/** The characters of `/\s/`. */
const isSpaceCode = (code: number): boolean => code === 32 || (code >= 9 && code <= 13) || (code > 127 && (
  code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029
  || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff));
const isKeyChar = (c: string | undefined): boolean => inClass(c, KEY);
const isWordChar = (c: string | undefined): boolean => inClass(c, WORD);
const isSpace = (c: string | undefined): boolean => c !== undefined && isSpaceCode(c.charCodeAt(0));
const isBearerChar = (c: string | undefined): boolean => inClass(c, BEARER);
const isSchemeChar = (c: string | undefined): boolean => inClass(c, SCHEME);


type Finder = (i: number) => number;

/** Next index ≥ i whose character passes `test`, for every i; the table is built once, lazily. */
function nextFinder(text: string, test: (code: number) => boolean): Finder {
  let table: Int32Array | undefined;
  return (i) => {
    if (i >= text.length) return text.length;
    if (table === undefined) {
      const n = text.length;
      table = new Int32Array(n + 1);
      table[n] = n;
      for (let k = n - 1; k >= 0; k--) table[k] = test(text.charCodeAt(k)) ? k : table[k + 1]!;
    }
    return table[i]!;
  };
}

const charSet = (chars: string, space: boolean) => {
  const set = new Set([...chars].map((c) => c.charCodeAt(0)));
  return (code: number): boolean => set.has(code) || (space && isSpaceCode(code));
};

interface Tables {
  /** Start of the line holding `i`. */
  readonly lineStart: (i: number) => number;
  /** Unescaped `q` characters in [0, i). */
  readonly quotesBefore: (q: string, i: number) => number;
  /** Next `; & |` or line end. */
  readonly statementEnd: Finder;
  readonly lineEnd: Finder;
  readonly whitespace: Finder;
  readonly assignStop: Finder;
  readonly headerAssignStop: Finder;
  readonly queryStop: Finder;
  readonly queryStopOrQuote: Finder;
  readonly gluedStop: Finder;
  readonly shellWordEnd: Finder;
  readonly shellSeparator: Finder;
  readonly urlStop: Finder;
  readonly colon: Finder;
  readonly doubleQuoteRaw: Finder;
  readonly singleQuoteRaw: Finder;
  /** Next `"` / `'` not escaped by an odd run of backslashes. */
  readonly doubleQuote: Finder;
  readonly singleQuote: Finder;
  /** Next `"` closing a JSON-escaped value: preceded by 4n+1 backslashes, or by 4n. */
  readonly jsonClose: Finder;
}

function makeTables(text: string): Tables {
  let runs: Int32Array | undefined;
  /** Backslashes right before `at`, counted once from the left. */
  const run = (at: number): number => {
    if (runs === undefined) {
      runs = new Int32Array(text.length + 1);
      for (let k = 1; k <= text.length; k++) runs[k] = text.charCodeAt(k - 1) === 92 ? runs[k - 1]! + 1 : 0;
    }
    return runs[at]!;
  };
  const doubleRaw = nextFinder(text, (c) => c === 34);
  const singleRaw = nextFinder(text, (c) => c === 39);
  // Whether a quote is escaped depends only on the backslashes right before it, so the next
  // unescaped quote is a table as well.
  const skipping = (raw: Finder, skip: (r: number) => boolean): Finder => {
    let table: Int32Array | undefined;
    return (i) => {
      if (i >= text.length) return text.length;
      if (table === undefined) {
        const n = text.length;
        table = new Int32Array(n + 1);
        table[n] = n;
        for (let k = n - 1; k >= 0; k--) table[k] = raw(k) === k && !skip(run(k)) ? k : table[k + 1]!;
      }
      return table[i]!;
    };
  };
  let lineStarts: Int32Array | undefined;
  const counts = new Map<string, Int32Array>();
  return {
    lineStart: (i) => {
      if (lineStarts === undefined) {
        lineStarts = new Int32Array(text.length + 1);
        for (let k = 1; k <= text.length; k++) lineStarts[k] = text[k - 1] === '\n' ? k : lineStarts[k - 1]!;
      }
      return lineStarts[Math.min(i, text.length)]!;
    },
    quotesBefore: (q, i) => {
      let table = counts.get(q);
      if (table === undefined) {
        table = new Int32Array(text.length + 1);
        for (let k = 0; k < text.length; k++) table[k + 1] = table[k]! + (text[k] === q && run(k) % 2 === 0 ? 1 : 0);
        counts.set(q, table);
      }
      return table[Math.min(i, text.length)]!;
    },
    statementEnd: nextFinder(text, (c) => c === 59 || c === 38 || c === 124 || c === 10),
    lineEnd: nextFinder(text, (c) => c === 10),
    whitespace: nextFinder(text, isSpaceCode),
    assignStop: nextFinder(text, charSet(`"'[{,}]`, true)),
    headerAssignStop: nextFinder(text, charSet(`"';,}]`, true)),
    queryStop: nextFinder(text, charSet('&', true)),
    queryStopOrQuote: nextFinder(text, charSet(`&"'`, true)),
    gluedStop: nextFinder(text, charSet(`"'[{,}];&|`, true)),
    shellWordEnd: nextFinder(text, charSet(';&|', true)),
    shellSeparator: nextFinder(text, charSet(';&|', false)),
    urlStop: nextFinder(text, charSet('/?#@', true)),
    colon: nextFinder(text, (c) => c === 58),
    doubleQuoteRaw: doubleRaw,
    singleQuoteRaw: singleRaw,
    doubleQuote: skipping(doubleRaw, (r) => r % 2 === 1),
    singleQuote: skipping(singleRaw, (r) => r % 2 === 1),
    jsonClose: skipping(doubleRaw, (r) => r % 4 !== 1 && r % 4 !== 0),
  };
}

/**
 * Values collected per reader kind. Keys inside a value (`token=token=x`, `--a=x--b=x`) give
 * values that end at the same place; only the outermost and the innermost of them are collected,
 * and a value is only read out (`collect`) when it is kept, which keeps the work linear.
 */
class ValueSink {
  readonly values = new Set<string>();
  private readonly lastEnd = new Map<string, { end: number; inner: (() => void) | undefined }>();

  add(raw: string): void {
    addSensitiveValue(this.values, raw);
  }

  addNested(kind: string, end: number, collect: () => void): void {
    const previous = this.lastEnd.get(kind);
    if (previous !== undefined && previous.end === end) {
      previous.inner = collect;
      return;
    }
    previous?.inner?.();
    this.lastEnd.set(kind, { end, inner: undefined });
    collect();
  }

  finish(): void {
    for (const previous of this.lastEnd.values()) previous.inner?.();
    this.lastEnd.clear();
  }
}

/**
 * The construct written short (design 3.1, ResumeState): read before more text, it puts the scanner
 * in the same state. It keeps the reader, the quote it is in, the run of `\` that ends the text
 * (modulo 4), whether the value so far holds a `\`, and the 3.5 state; not the value itself.
 */
type Compact = () => string;

interface RawOpen {
  readonly start: number;
  readonly valueStart: number;
  readonly closer: CloserKind;
  readonly compact: Compact;
  /** The open quote of a glued word, when the construct waits in one. */
  readonly quoteAt?: number;
}

/** At most this much of a construct is kept as it was written when it is not written short. */
const EXACT_LIMIT = 256;

const ANY_CLOSER: CloserKind = { kind: 'any' };

interface GluedWord {
  readonly end: number;
  /** A glued quote that opens and never closes. */
  readonly open?: number;
  /** J-6: that quote stands right after the closing quote and no quote of its kind follows. */
  readonly later?: boolean;
}

/**
 * A closed quoted part, then a glued quote that is still open (`''a'` for `''v\\'⏎…`). Right after
 * the closing quote for J-6, one character after it otherwise.
 */
const gluedSkeleton = (open: string, close: string, glued: string, later: boolean | undefined): string =>
  `${open}a${close}${later === true ? '' : 'a'}${glued}`;

const gluedCloser = (quote: string, later: boolean | undefined): CloserKind =>
  later === true ? { kind: 'laterQuote', quote } : quoteCloser(quote);
const quoteCloser = (quote: string): CloserKind =>
  quote === '"' || quote === "'" || quote === '\\"' ? { kind: 'quote', quote } : ANY_CLOSER;

class Scanner {
  readonly findings: Finding[] = [];
  /** Findings of a key's value, whose next word 3.5 may hide. */
  private readonly keyed: Finding[] = [];
  readonly sink = new ValueSink();
  open: RawOpen | undefined;
  private readonly t: Tables;
  private readonly n: number;
  /** URL userinfo start → end, for keys that are the URL's user. */
  private readonly userinfoEnds = new Map<number, number>();
  private pemMissing = new Set<string>();

  constructor(private readonly text: string, private readonly prefix: boolean, private readonly depth: number) {
    this.n = text.length;
    this.t = makeTables(text);
  }

  /** Hides [start, end); the construct that found it spans [from, end). */
  private trailingRun: number | undefined;

  /** Start of the run of token characters that ends the text. */
  private trailingRunStart(): number {
    if (this.trailingRun === undefined) {
      let start = this.n;
      while (start > 0 && isKeyChar(this.text[start - 1])) start--;
      this.trailingRun = start;
    }
    return this.trailingRun;
  }

  /** Hides [start, end); the construct that found it starts at `from`. */
  private hide(start: number, end: number, from = start, keyed = false): void {
    if (end <= start) return;
    const finding = { span: { start: from, end }, hidden: { start, end }, raw: this.text.slice(start, end) };
    this.findings.push(finding);
    if (keyed) this.keyed.push(finding);
  }

  /** `closer` says what can end the construct; `any` when other characters can change its reading too. */
  private markOpen(start: number, valueStart: number, closer: CloserKind = ANY_CLOSER, compact: Compact = this.exactly(start), quoteAt?: number): void {
    if (this.open === undefined || start < this.open.start) {
      this.open = { start, valueStart, closer, compact, ...(quoteAt === undefined ? {} : { quoteAt }) };
    }
  }

  /** A short construct (a key waiting for its value, a URL, a token) as it was written. */
  private exactly(start: number): Compact {
    return () => {
      const written = this.text.slice(start);
      return written.length <= EXACT_LIMIT ? written : written.slice(0, EXACT_LIMIT);
    };
  }

  /** The key up to `v`, then `skeleton` for the parts of the value before the one the text ends in. */
  private value(keyStart: number, v: number, skeleton: string): Compact {
    return () => this.text.slice(keyStart, v) + skeleton + this.valueTail(v);
  }

  /** `a`, `a\\a` when the value so far holds a `\`, and the run of `\` that ends the text, modulo 4. */
  private valueTail(v: number): string {
    let run = 0;
    while (run < this.n - v && this.text.charCodeAt(this.n - 1 - run) === 92) run += 1;
    const body = this.text.slice(v, this.n - run).includes('\\') ? 'a\\\\a' : 'a';
    return body + '\\'.repeat(run === 0 ? 0 : ((run - 1) % 4) + 1);
  }

  /** The quotes left open between the start of the line and `at`, one of each kind. */
  parityBefore(at: number): string {
    const line = this.t.lineStart(at);
    return ['"', "'"].filter((q) => (this.t.quotesBefore(q, at) - this.t.quotesBefore(q, line)) % 2 === 1).join('');
  }

  /** The state at the end of the text, written short. */
  endContext(): string {
    const open = this.open;
    if (open !== undefined) {
      const parity = this.parityBefore(Math.max(0, open.start));
      return `${parity}${parity === '' ? '' : ' '}${open.compact()}`;
    }
    const line = this.t.lineStart(this.n);
    if (this.n - line <= EXACT_LIMIT) return this.text.slice(line);
    // A long line: from a word start near its end, with the quotes left open before it.
    let from = this.n - EXACT_LIMIT;
    while (from < this.n && !isSpace(this.text[from - 1])) from += 1;
    if (from >= this.n) from = this.n - EXACT_LIMIT;
    const parity = this.parityBefore(from);
    return `${parity}${parity === '' ? '' : ' '}${this.text.slice(from)}`;
  }

  /** The findings, with the next word of 3.5 on the keyed ones. */
  allFindings(): Finding[] {
    const nexts = new Map<number, NextWord>();
    for (const finding of this.keyed) {
      const { end } = finding.hidden;
      if (!nexts.has(end)) nexts.set(end, nextWordAfter(this.text, finding.hidden));
    }
    const keyed = new Set(this.keyed);
    return this.findings.map((finding) => {
      if (!keyed.has(finding)) return finding;
      const { next, open, resume } = nexts.get(finding.hidden.end)!;
      if (open && this.prefix) this.markOpen(finding.span.start, finding.hidden.end, ANY_CLOSER, () => `--password=a\\${resume}`);
      return next === undefined ? finding : { ...finding, next, span: { start: finding.span.start, end: Math.max(finding.span.end, next.end) } };
    });
  }

  scan(): void {
    const { text, n } = this;
    let tokenSkipUntil = 0;
    for (let i = 0; i < n; i++) {
      const c = text[i]!;
      const previous = i > 0 ? text[i - 1] : undefined;
      if (c === '-' && text.startsWith('-----BEGIN ', i)) this.readPem(i);
      if (i >= tokenSkipUntil && !isWordChar(previous)) {
        const end = this.readKnownToken(i);
        if (end > i) tokenSkipUntil = end;
      }
      if (c === ':' && text.startsWith('://', i)) this.readUrl(i);
      if ((c === '?' || c === '&')) this.readQuery(i);
      if ((c === 'B' || (c === 'b' && !isWordChar(previous))) && text.startsWith('earer', i + 1)) this.readBearer(i);
      if (isKeyChar(c) && !isKeyChar(previous)) {
        let end = i;
        while (end < n && isKeyChar(text[end])) end++;
        this.readKeyRun(i, end);
      }
    }
    this.sink.finish();
  }

  // ---- PEM blocks and known token shapes ----

  private readPem(i: number): void {
    PEM_BEGIN_REGEX.lastIndex = i;
    const begin = PEM_BEGIN_REGEX.exec(this.text);
    if (begin === null) return;
    const label = begin[1]!;
    const closing = `-----END ${label}-----`;
    const close = this.pemMissing.has(label) ? -1 : this.text.indexOf(closing, i);
    if (close < 0) {
      this.pemMissing.add(label);
      this.hide(i, this.n);
      this.sink.add(this.text.slice(i));
      this.markOpen(i, i, ANY_CLOSER, () => `-----BEGIN ${label}-----`);
      return;
    }
    const end = close + closing.length;
    this.hide(i, end);
    this.sink.add(this.text.slice(i, end));
  }

  private readKnownToken(i: number): number {
    const { text } = this;
    const c = text[i];
    if (c !== 's' && c !== 'g' && c !== 'x' && c !== 'h' && c !== 'A' && c !== 'e') return i;
    let end = i;
    if (c === 'e') {
      // A JSON web token starts only at the start of a run of its own characters (linear).
      if (!/[A-Za-z0-9_-]/.test(text[i - 1] ?? ' ')) {
        JWT_REGEX.lastIndex = i;
        if (JWT_REGEX.exec(text) !== null) end = JWT_REGEX.lastIndex;
      }
    } else {
      KNOWN_TOKEN_REGEX.lastIndex = i;
      if (KNOWN_TOKEN_REGEX.exec(text) !== null) end = KNOWN_TOKEN_REGEX.lastIndex;
    }
    if (end > i) {
      this.hide(i, end);
      this.sink.add(text.slice(i, end));
      if (end === this.n) this.markOpen(i, i);
      return end;
    }
    if (this.prefix && i >= this.trailingRunStart()) {
      // The window ends inside a token prefix or a short token body: hide it, it may grow.
      const rest = this.n - i;
      if (KNOWN_TOKEN_PREFIXES.some((p) => (rest <= p.length ? p.startsWith(text.slice(i)) : text.startsWith(p, i)))) {
        this.hide(i, this.n);
        this.markOpen(i, i);
      }
    }
    return i;
  }

  // ---- URL: RFC 3986 authority, userinfo up to the last `@` ----

  private readUrl(colon: number): void {
    const { text, n } = this;
    let schemeStart = colon;
    while (schemeStart > 0 && isSchemeChar(text[schemeStart - 1])) schemeStart--;
    if (!/[A-Za-z]/.test(text.slice(schemeStart, colon))) return;
    const start = colon + 3;
    // The userinfo ends at the first `@` before `/ ? #` or whitespace, and holds a `:`.
    const firstAt = this.t.urlStop(start);
    if (firstAt >= n || text[firstAt] !== '@') {
      if (this.prefix && firstAt >= n && this.t.colon(start) < n) {
        // `https://alice:Zq2` at the end of a window may still become a userinfo.
        this.hide(start, n, schemeStart);
        this.markOpen(schemeStart, start);
      }
      return;
    }
    const userColon = this.t.colon(start);
    if (userColon >= firstAt) return;
    // A password may start with `@` (`https://u:@@secret@host`): the first `@` that ends the
    // first part of the userinfo is the first one after the first password character.
    let firstEnd = firstAt;
    if (userColon === firstAt - 1) {
      const next = this.t.urlStop(firstAt + 1);
      if (next < n && text[next] === '@') firstEnd = next;
    }
    // A password may hold unencoded `@`s: the userinfo runs to the last `@` of the authority.
    // Past the first `@`, quotes, brackets and whitespace end the authority, and a comma ends it
    // once the part after an `@` held a host character (a list of addresses).
    let end = firstEnd;
    let hostChar = false;
    let passedComma = false;
    let cursor = firstEnd + 1;
    for (; cursor < n;) {
      const cp = text.codePointAt(cursor)!;
      const step = cp > 0xffff ? 2 : 1;
      const ch = text.slice(cursor, cursor + step);
      if (/[/?#\s"'`<>(){}]/.test(ch)) break;
      if (ch === '@') { end = cursor; hostChar = false; passedComma = false; cursor += step; continue; }
      if (ch === ',') {
        if (hostChar && !passedComma) break;
        passedComma = true;
        cursor += step;
        continue;
      }
      if (/[\p{L}\p{N}]/u.test(ch)) hostChar = true;
      cursor += step;
    }
    this.userinfoEnds.set(start, end);
    this.hide(start, end, schemeStart);
    addUserinfoValues(this.sink.values, text.slice(start, end));
    if (this.prefix && cursor >= n) {
      // More `@`s may come: the host so far may still be part of the userinfo.
      this.hide(start, n, schemeStart);
      this.markOpen(schemeStart, start);
    }
  }

  // ---- query parameters ----

  private readQuery(i: number): void {
    QUERY_KEY_REGEX.lastIndex = i;
    if (QUERY_KEY_REGEX.exec(this.text) === null) return;
    const start = QUERY_KEY_REGEX.lastIndex;
    const end = this.queryValueEnd(start);
    if (end === start) return;
    this.hide(start, end, i);
    this.sink.addNested('query', end, () => this.sink.add(this.text.slice(start, end)));
    if (end >= this.n) this.markOpen(i, start, ANY_CLOSER, this.value(i, start, ''));
  }

  private queryFrom = -1;
  private queryTo = -1;

  /**
   * A query value ends at `&` or whitespace outside quotes: a closed quoted part is part of the
   * value (`?token=' ',x` is one value; the previous implementation hid it so, once the quoted
   * space was masked).
   */
  private queryValueEnd(start: number): number {
    const { text, n } = this;
    if (start > this.queryFrom && start < this.queryTo) return this.queryTo;
    let cursor = start;
    for (;;) {
      cursor = this.t.queryStopOrQuote(cursor);
      const q = text[cursor];
      if (q !== '"' && q !== "'") break;
      const close = (q === '"' ? this.t.doubleQuoteRaw : this.t.singleQuoteRaw)(cursor + 1);
      if (close >= n) { cursor = this.t.queryStop(cursor + 1); break; }
      cursor = close + 1;
    }
    this.queryFrom = start;
    this.queryTo = cursor;
    return cursor;
  }

  // ---- bare Bearer credentials ----

  private readBearer(i: number): void {
    const { text, n } = this;
    let v = i + 6;
    if (!isSpace(text[v])) {
      return;
    }
    while (v < n && isSpace(text[v])) v++;
    if (v >= n) {
      if (this.prefix) this.markOpen(i, n);
      return;
    }
    let end = v;
    let digit = false;
    while (end < n && isBearerChar(text[end])) {
      if (/\d/.test(text[end]!)) digit = true;
      end++;
    }
    const length = end - v;
    const complete = length >= 8 && (digit || length >= 20);
    if (end >= n && this.prefix) {
      this.hide(v, end, i);
      this.markOpen(i, v, ANY_CLOSER, this.value(i, v, ''));
      return;
    }
    if (!complete) return;
    this.hide(v, end, i);
    this.sink.add(text.slice(v, end));
  }

  // ---- key-character runs: assignments, options, headers, curl users, `-p` ----

  private readKeyRun(start: number, end: number): void {
    const { text } = this;
    const run = text.slice(start, end);
    const keyword = KEY_WORD_REGEX.test(run);
    const header = HEADER_KEY_SUFFIX_REGEX.exec(run);
    // An option can be glued to the end of a longer run (`@host--password x`).
    if (keyword && run.indexOf('--', 1) > 0) {
      // The run holds a key word after `dash` iff its last key word starts after it.
      let lastWord = -1;
      for (const match of run.matchAll(KEY_WORD_GLOBAL_REGEX)) lastWord = match.index;
      for (let dash = run.indexOf('--', 1); dash > 0 && dash + 2 <= lastWord; dash = run.indexOf('--', dash + 1)) {
        if (run[dash - 1] !== '-') this.readOption(start + dash, end);
      }
    }
    if (run.startsWith('--')) {
      const name = run.slice(2);
      if (keyword) this.readOption(start, end);
      if (/^(?:proxy-)?user$/i.test(name)) this.readCurlUserOption(start, end);
    } else if (run === '-u') {
      if (isSpace(text[end])) this.readCurlUser(start, this.skipSpace(end));
      else if (start === 0 || isSpace(text[start - 1])) this.readCurlUser(start, end);
    } else if (run.startsWith('-u') && (start === 0 || isSpace(text[start - 1]))) {
      this.readCurlUser(start, start + 2);
    }
    if (run === '-p' || run.startsWith('-p')) this.readPasswordP(start, end);
    if (!keyword && header === null) return;
    // A key may be quoted: `"password": …`, `'token'=…`, `\"token\": …`.
    let after = end;
    const before = text[start - 1];
    if ((before === '"' || before === "'") && text[after] === before) after++;
    else if (before === '"' && text[start - 2] === '\\' && text.startsWith('\\"', after)) after += 2;
    let sep = after;
    while (sep < this.n && isSpace(text[sep])) sep++;
    const separator = text[sep];
    if (separator !== ':' && separator !== '=') {
      if (sep >= this.n && this.prefix) this.markOpen(start, this.n);
      return;
    }
    const valueAt = this.skipSpace(sep + 1);
    // A quoted key starts at its opening quote: that quote is not an outer quote of the value.
    const keyAt = after === end ? start : text[start - 2] === '\\' && before === '"' && after === end + 2 ? start - 2 : start - 1;
    // A key that is the user of a URL (`https://token:p@host-uuser:x`) is read like any other
    // key: its value runs past the userinfo, as the previous implementation read it.
    const userinfoEnd = undefined;
    if (header !== null && separator === ':') {
      const http = HTTP_HEADER_SUFFIX_REGEX.exec(run);
      if (http !== null) this.readHttpHeader(start, http[1]!, valueAt);
    }
    const quotedKey = after > end;
    if (keyword) {
      this.readAssignmentValue(keyAt, valueAt, 'assign', userinfoEnd);
    } else if (header !== null && (separator === '=' || quotedKey || SESSION_ID_SUFFIX_REGEX.test(run))) {
      // A quoted header key (`"cookie": "…"`, `'Authorization': '…'`) is an assignment as well.
      this.readAssignmentValue(keyAt, valueAt, 'header', userinfoEnd);
    }
  }

  private skipSpace(at: number): number {
    while (at < this.n && isSpace(this.text[at])) at++;
    return at;
  }

  /**
   * The value of `key=` / `key:` at `v`: a quoted value (closed, glued to more of the shell word,
   * or never closed), a JSON-escaped quoted value, or a bare value up to a stop character.
   */
  private readAssignmentValue(keyStart: number, v: number, kind: 'assign' | 'header', userinfoEnd: number | undefined): void {
    const { text, n } = this;
    if (v >= n) {
      if (this.prefix) this.markOpen(keyStart, n);
      return;
    }
    if (text.startsWith('\\"', v)) {
      this.readJsonEscapedValue(keyStart, v, kind);
      return;
    }
    const first = text[v];
    if (first === '"' || first === "'") {
      this.readQuotedValue(keyStart, v, kind);
      return;
    }
    const stop = kind === 'assign' ? this.t.assignStop : this.t.headerAssignStop;
    let end = stop(v);
    if (userinfoEnd !== undefined) end = Math.min(end, userinfoEnd);
    if (end <= v) return;
    this.hide(v, end, keyStart, true);
    this.sink.addNested(kind, end, () => {
      const value = text.slice(v, end);
      this.sink.add(value);
      if (kind === 'assign') addShellStatementValue(this.sink.values, value);
    });
    this.addStatementPart(v, end);
    if (end >= n && this.prefix) this.markOpen(keyStart, v, ANY_CLOSER, this.value(keyStart, v, ''));
  }

  private readQuotedValue(keyStart: number, v: number, kind: string): void {
    const { text, n } = this;
    const q = text[v]!;
    const close = (q === '"' ? this.t.doubleQuote : this.t.singleQuote)(v + 1);
    if (close >= n) {
      // The quote closes a quote opened before the key (`echo 'password: ' "$PW"`): the value is
      // only what follows it up to a stop character.
      if (this.closesOuterQuote(q, keyStart)) {
        // In a window, the quote may still close later and make a quoted value: hide to the end
        // (without holding the line back).
        if (this.prefix) this.hide(v + 1, n, keyStart, true);
        const end = this.t.assignStop(v + 1);
        if (end > v + 1) {
          this.hide(v + 1, end, keyStart, true);
          this.sink.add(text.slice(v + 1, end));
          if (end >= n && this.prefix) this.markOpen(keyStart, v + 1, ANY_CLOSER, this.value(keyStart, v, q));
        }
        return;
      }
      // Never closes: hide from after the opening quote to the end of the text (#213).
      this.hide(v + 1, n, keyStart, true);
      this.sink.add(text.slice(v + 1));
      this.markOpen(keyStart, v + 1, quoteCloser(q), this.value(keyStart, v, q));
      return;
    }
    const inner = text.slice(v + 1, close);
    const glued = this.gluedWordEnd(close + 1, keyStart);
    if (glued.open !== undefined) {
      // `password='a'"⏎…`: the glued quote opens and never closes.
      this.hide(v + 1, n, keyStart, true);
      this.sink.add(inner);
      this.markOpen(keyStart, glued.open + 1, gluedCloser(text[glued.open]!, glued.later), this.value(keyStart, v, gluedSkeleton(q, q, text[glued.open]!, glued.later)), glued.later === true ? undefined : glued.open);
      return;
    }
    this.hide(v + 1, glued.end > close + 1 ? glued.end : close, keyStart, true);
    const gluedEnd = glued.end;
    this.sink.addNested(`quoted-${kind}`, close, () => this.sink.add(inner));
    if (gluedEnd > close + 1) {
      // Quoted values glued into one long word (`token="a"token="a"…`) end at the same place.
      this.sink.addNested(`glued-${kind}`, gluedEnd, () => {
        const gluedText = text.slice(close + 1, gluedEnd);
        this.sink.add(gluedText);
        addQuotedParts(this.sink.values, gluedText);
      });
    }
    this.collectInner(inner);
    // A value whose word reaches the end of a window may go on, glued to more of the word.
    if (glued.end >= n && this.prefix) this.markOpen(keyStart, v + 1, ANY_CLOSER, this.value(keyStart, v, `${q}a${q}`));
  }

  private readJsonEscapedValue(keyStart: number, v: number, kind: string): void {
    const { text, n } = this;
    const close = this.t.jsonClose(v + 2);
    if (close >= n) {
      this.hide(v + 2, n, keyStart, true);
      this.sink.add(text.slice(v + 2));
      this.markOpen(keyStart, v + 2, quoteCloser('\\"'), this.value(keyStart, v, '\\"'));
      return;
    }
    // A closing `\"` hides up to its backslash; a bare `"` ends the value where it stands.
    const valueEnd = text[close - 1] === '\\' ? close - 1 : close;
    // What is glued to the closing quote belongs to the same shell word (`\"a\""}⏎b"`).
    const glued = this.gluedWordEnd(close + 1, keyStart);
    if (glued.open !== undefined) {
      this.hide(v + 2, n, keyStart, true);
      this.sink.add(text.slice(v + 2, valueEnd));
      this.markOpen(keyStart, glued.open + 1, gluedCloser(text[glued.open]!, glued.later), this.value(keyStart, v, gluedSkeleton('\\"', '\\"', text[glued.open]!, glued.later)), glued.later === true ? undefined : glued.open);
      return;
    }
    const end = glued.end > close + 1 ? glued.end : valueEnd;
    this.hide(v + 2, end, keyStart, true);
    if (glued.end > close + 1) this.sink.addNested(`glued-json-${kind}`, glued.end, () => this.sink.add(text.slice(close + 1, glued.end)));
    const inner = text.slice(v + 2, valueEnd);
    this.sink.addNested(`json-${kind}`, valueEnd, () => this.sink.add(inner));
    this.collectInner(inner);
    if (glued.end >= n && this.prefix) this.markOpen(keyStart, v + 2, ANY_CLOSER, this.value(keyStart, v, '\\"a\\"'));
  }

  /**
   * The shell word that a closed quoted value is glued to (`token=""secret`, `'a'"b"c`).
   * `open` is set when a glued quote opens and never closes, unless it closes an outer quote
   * that was opened before the key (`echo "token='abc'"`).
   */
  private gluedFrom = -1;
  private glued: GluedWord = { end: -1 };

  private gluedWordEnd(from: number, keyStart: number): GluedWord {
    // A later quoted value can close inside a word already read; it belongs to that word.
    const previous = this.glued;
    if (from > this.gluedFrom && from < previous.end && previous.open === undefined) return { end: previous.end };
    if (from > this.gluedFrom && previous.open !== undefined && from <= previous.open) return previous;
    const found = this.readGluedWord(from, keyStart);
    this.gluedFrom = from;
    this.glued = found;
    return found;
  }

  private readGluedWord(from: number, keyStart: number): GluedWord {
    const { text, n } = this;
    let cursor = from;
    for (;;) {
      cursor = this.t.gluedStop(cursor);
      const q = text[cursor];
      if (q !== '"' && q !== "'") break;
      // Inside a glued word, the next quote of the same kind closes the part, escaped or not
      // (`'a'v\" x\"` is one word): the shorter reading would show what e626 hid.
      const close = (q === '"' ? this.t.doubleQuoteRaw : this.t.singleQuoteRaw)(cursor + 1);
      if (close >= n) {
        // J-6 (3.4): a quote right after the closing quote that no quote of its kind follows in the
        // whole text hides to the end even when it could close an outer quote.
        if (cursor === from) return { end: n, open: cursor, later: true };
        if (this.closesOuterQuote(q, keyStart)) break;
        return { end: n, open: cursor };
      }
      // A quote that closes an outer quote of its line, and whose pair lies on a later line, is that
      // outer close (3.4): the reading of a line does not hang on a quote of some later line.
      if (this.t.lineEnd(cursor) < close && this.closesOuterQuote(q, keyStart)) break;
      cursor = close + 1;
    }
    return { end: cursor };
  }

  /** An odd number of `q` between the start of the line and the key: `q` closes that quote. */
  private closesOuterQuote(q: string, keyStart: number): boolean {
    const lineStart = this.t.lineStart(keyStart);
    return (this.t.quotesBefore(q, keyStart) - this.t.quotesBefore(q, lineStart)) % 2 === 1;
  }

  /** Everything inside a quoted value is read for values as well (an embedded URL or header). */
  private collectInner(inner: string): void {
    if (this.depth >= 2 || inner.length === 0) return;
    const nested = new Scanner(inner, false, this.depth + 1);
    nested.scan();
    for (const value of nested.sink.values) this.sink.values.add(value);
  }

  // `--password=x`, `--password x`, `--password 'x y'`, `--password=''secret`.
  private readOption(start: number, end: number): void {
    const { text, n } = this;
    let v: number;
    if (text[end] === '=') v = end + 1;
    else if (isSpace(text[end])) v = this.skipSpace(end);
    else return;
    if (v >= n) {
      if (this.prefix) this.markOpen(start, n);
      return;
    }
    this.readShellWordValue(start, v, 'option');
  }

  /** A shell word value: quoted parts glued to bare parts, up to whitespace or `; & |`. */
  private readShellWordValue(keyStart: number, v: number, kind: string): void {
    const { text, n } = this;
    const first = text[v];
    if (first === '"' || first === "'") {
      const close = (first === '"' ? this.t.doubleQuote : this.t.singleQuote)(v + 1);
      if (close >= n) {
        if (this.closesOuterQuote(first, keyStart)) {
          if (this.prefix) this.hide(v, n, keyStart, true);
          const end = this.t.whitespace(v);
          this.hide(v, end, keyStart, true);
          this.sink.add(text.slice(v + 1, end));
          if (end >= n && this.prefix) this.markOpen(keyStart, v + 1, ANY_CLOSER, this.value(keyStart, v, first));
          return;
        }
        this.hide(v, n, keyStart, true);
        this.sink.add(text.slice(v + 1));
        this.markOpen(keyStart, v + 1, quoteCloser(first), this.value(keyStart, v, first));
        return;
      }
      const glued = this.gluedWordEnd(close + 1, keyStart);
      if (glued.open !== undefined) {
        this.hide(v, n, keyStart, true);
        this.markOpen(keyStart, glued.open + 1, gluedCloser(text[glued.open]!, glued.later), this.value(keyStart, v, gluedSkeleton(first, first, text[glued.open]!, glued.later)), glued.later === true ? undefined : glued.open);
        this.sink.add(text.slice(v + 1, close));
        return;
      }
      const end = Math.max(this.t.shellWordEnd(close + 1), glued.end);
      this.hide(v, end, keyStart, true);
      this.sink.addNested(kind, end, () => this.addShellWord(text.slice(v, end)));
      this.collectInner(text.slice(v + 1, close));
      if (end >= n && this.prefix) this.markOpen(keyStart, v + 1, ANY_CLOSER, this.value(keyStart, v, `${first}a${first}`));
      return;
    }
    const end = this.t.whitespace(v);
    if (end <= v) return;
    this.hide(v, end, keyStart, true);
    this.sink.addNested(kind, end, () => this.addShellWord(text.slice(v, end)));
    this.addStatementPart(v, end);
    if (end >= n && this.prefix) this.markOpen(keyStart, v, ANY_CLOSER, this.value(keyStart, v, ''));
  }

  /**
   * The part of a value up to its first `; & |`, when no key sits inside it: in
   * `token=a;password=b;token=c` each value between two keys is tracked on its own. Parts that
   * hold a key are skipped, so the tracked parts do not overlap (linear in bytes).
   */
  private addStatementPart(v: number, end: number): void {
    const separator = this.t.shellSeparator(v);
    if (separator <= v || separator >= end) return;
    const part = this.text.slice(v, separator);
    if (!/[=:]/.test(part)) this.sink.add(part);
  }

  /** A shell word value, its first statement, and the word a shell makes of its quotes. */
  private addShellWord(value: string): void {
    this.sink.add(value);
    addShellStatementValue(this.sink.values, value);
    addQuotedParts(this.sink.values, value);
  }

  // ---- curl users ----

  private readCurlUserOption(start: number, end: number): void {
    const { text } = this;
    if (text[end] === '=') this.readCurlUser(start, end + 1);
    else if (isSpace(text[end])) this.readCurlUser(start, this.skipSpace(end));
  }

  /** `user:password`, bare, quoted or inside an escaped JSON string; the value needs a `:`. */
  private readCurlUser(keyStart: number, v: number): void {
    const { text, n } = this;
    if (v >= n) {
      if (this.prefix) this.markOpen(keyStart, n);
      return;
    }
    let valueStart = v;
    let closeQuote: string | undefined;
    if (text.startsWith('\\"', v)) { valueStart = v + 2; closeQuote = '\\"'; }
    else if (text[v] === '"' || text[v] === "'") { valueStart = v + 1; closeQuote = text[v]; }
    if (text[valueStart] === '+') return;
    let end: number;
    if (closeQuote === undefined) {
      end = this.t.whitespace(valueStart);
    } else if (closeQuote === '\\"') {
      const close = this.t.jsonClose(valueStart);
      end = close >= n ? n : (text[close - 1] === '\\' ? close - 1 : close);
    } else {
      end = (closeQuote === '"' ? this.t.doubleQuote : this.t.singleQuote)(valueStart);
    }
    const colon = this.t.colon(valueStart);
    // `\"` that does not close round a `user:password`: read the plain quoted value inside it
    // (`-u \"":secret\"`), as the previous implementation did.
    if (closeQuote === '\\"' && colon >= end && (text[valueStart] === '"' || text[valueStart] === "'")) {
      this.readCurlUser(keyStart, valueStart);
      return;
    }
    if (colon >= end) {
      if (end >= n && this.prefix) {
        this.hide(valueStart, n, keyStart);
        this.markOpen(keyStart, valueStart, ANY_CLOSER, this.value(keyStart, valueStart, 'a:'));
      }
      return;
    }
    this.hide(valueStart, end, keyStart);
    const value = text.slice(valueStart, end);
    this.sink.add(value);
    addCredentialComponents(this.sink.values, value);
    if (end >= n && this.prefix) this.markOpen(keyStart, valueStart, ANY_CLOSER, this.value(keyStart, valueStart, 'a:'));
  }

  // ---- `-p` after any command (#231, 3.4) ----

  private readPasswordP(start: number, end: number): void {
    const { text, n } = this;
    if (!(start === 0 || isSpace(text[start - 1]))) return;
    if (P_OTHER_MEANING.test(this.commandBefore(start))) return;
    let v: number;
    if (end > start + 2) {
      // `-pSECRET` (the run ends at a non key character, the value may go on: `-pa:b`).
      v = start + 2;
    } else {
      const after = text[end];
      if (after === "'" || after === '"') {
        v = end;
      } else {
        if (!isSpace(after)) {
          if (end >= n && this.prefix) this.markOpen(start, n);
          return;
        }
        v = this.skipSpace(end);
        if (v >= n) {
          if (this.prefix) this.markOpen(start, n);
          return;
        }
        if (text[v] === '-') return;
      }
    }
    const word = stripMatchingQuotes(text.slice(v, this.t.whitespace(v)));
    // A port or a path is what `-p` means there; at the end of a window the word may still grow.
    if (P_NOT_A_PASSWORD.test(word) && !(this.prefix && this.t.whitespace(v) >= n)) return;
    this.readShellWordValue(start, v, 'p');
  }

  private statementStarts: Int32Array | undefined;
  private statementCommands: Map<number, string> | undefined;

  /** The command word, and for docker and podman the subcommand, of the statement holding `at`. */
  private commandBefore(at: number): string {
    const { text } = this;
    if (this.statementStarts === undefined) {
      const starts = new Int32Array(this.n + 1);
      for (let k = 1; k <= this.n; k++) starts[k] = /[;&|\n(`]/u.test(text[k - 1]!) ? k : starts[k - 1]!;
      this.statementStarts = starts;
      this.statementCommands = new Map();
    }
    const stmtStart = this.statementStarts[at]!;
    const cached = this.statementCommands!.get(stmtStart);
    if (cached !== undefined) return cached;
    let p = stmtStart;
    while (p < at && /\s/u.test(text[p]!)) p++;
    if (p >= at) return '';
    const w1Start = p;
    while (p < at && !/\s/u.test(text[p]!)) p++;
    const command = text.slice(w1Start, p).replace(/^.*\//u, '');
    let result = command;
    if (/^(?:docker|podman)$/u.test(command)) {
      while (p < at && /\s/u.test(text[p]!)) p++;
      if (p >= at) return `${command} `;
      const w2Start = p;
      while (p < at && !/\s/u.test(text[p]!)) p++;
      result = `${command} ${text.slice(w2Start, p)}`;
    }
    this.statementCommands!.set(stmtStart, result);
    return result;
  }

  // ---- HTTP headers: Authorization, Cookie, Set-Cookie ----

  private headerFrom = -1;
  private headerTo = -1;

  private readHttpHeader(keyStart: number, name: string, valueAt: number): void {
    const { text, n } = this;
    const start = valueAt;
    let credentialStart = start;
    if (name.toLowerCase() === 'authorization') {
      AUTH_SCHEME_REGEX.lastIndex = start;
      if (AUTH_SCHEME_REGEX.exec(text) !== null) credentialStart = AUTH_SCHEME_REGEX.lastIndex;
    }
    const enclosing = text[keyStart - 1];
    const shellQuote = enclosing === '"' && text[keyStart - 2] === '\\'
      ? '\\"'
      : enclosing === '"' || enclosing === "'" ? enclosing : undefined;
    // A header inside the value of an earlier one (`https://cookie:a@h Cookie: x`) ends where that
    // one ends; its values are still tracked (the outermost and innermost of one end).
    const nested = credentialStart > this.headerFrom && credentialStart < this.headerTo;
    let end = nested ? this.headerTo : httpHeaderValueEnd(text, credentialStart, shellQuote);
    if (end <= credentialStart && (end >= n || text[end] === '\n' || text[end] === '\r')) {
      // `Authorization: Bearer ⏎<value>`: the credential is the next line (#234).
      let next = end;
      while (next < n && (text[next] === '\n' || text[next] === '\r' || text[next] === ' ' || text[next] === '\t')) next++;
      if (next >= n) {
        if (this.prefix || end >= n) this.markOpen(keyStart, n);
        return;
      }
      credentialStart = next;
      end = httpHeaderValueEnd(text, next, shellQuote);
    }
    if (end <= credentialStart) return;
    // A header name inside this value (`Cookie: a=b; Cookie: c`) ends where this one ends.
    if (!nested) {
      this.headerFrom = credentialStart;
      this.headerTo = end;
    }
    this.hide(credentialStart, end, keyStart);
    const headerEnd = end;
    this.sink.addNested('http', end, () => {
      // The scheme word (`Bearer`, `Basic`) is not a secret, so it is not part of the value (3.4).
      const value = text.slice(credentialStart, headerEnd);
      this.sink.add(value);
      addCredentialComponents(this.sink.values, value);
      if (/cookie/i.test(name)) {
        const firstCookie = value.split(';')[0]!.trim();
        if (firstCookie.length > 0) this.sink.add(firstCookie);
        addCookieValues(this.sink.values, value);
      }
    });
    if (end >= n && this.prefix) this.markOpen(keyStart, credentialStart, ANY_CLOSER, this.value(keyStart, credentialStart, ''));
  }
}

function httpHeaderValueEnd(text: string, start: number, shellQuote: string | undefined): number {
  let valueQuote: string | undefined;
  let previousNonSpace: string | undefined;
  let cursor = start;
  while (cursor < text.length) {
    const char = text[cursor]!;
    if (char === '\r' || char === '\n') break;
    if (shellQuote === '\\"' && char === '\\') {
      let slashEnd = cursor + 1;
      while (text[slashEnd] === '\\') slashEnd += 1;
      if (text[slashEnd] === '"' && (slashEnd - cursor) % 4 === 1) return slashEnd - 1;
      cursor = slashEnd;
      if (text[cursor] === '"') cursor += 1;
      continue;
    }
    if (char === '\\' && shellQuote !== "'" && text[cursor + 1] !== '\r' && text[cursor + 1] !== '\n') {
      cursor = Math.min(cursor + 2, text.length);
      continue;
    }
    if (shellQuote !== undefined) {
      if (char === shellQuote || (shellQuote === '\\"' && char === '"')) break;
    } else if (valueQuote !== undefined) {
      if (char === valueQuote) valueQuote = undefined;
    } else if (char === '"' || char === "'") {
      if (cursor !== start && previousNonSpace !== '=') break;
      valueQuote = char;
    }
    if (char !== ' ' && char !== '\t') previousNonSpace = char;
    cursor += 1;
  }
  return cursor;
}

// ---- derived values (what a credential is printed again as) ----

function stripMatchingQuotes(value: string): string {
  if (value.length >= 4 && value.startsWith('\\"') && value.endsWith('\\"')) return value.slice(2, -2);
  const first = value[0];
  return value.length >= 2 && (first === '"' || first === "'") && value.at(-1) === first ? value.slice(1, -1) : value;
}

export function addSensitiveValue(values: Set<string>, rawValue: string): void {
  const value = stripMatchingQuotes(rawValue.trim());
  if (value.length === 0) return;
  for (const line of value.split(/\r?\n/u)) if (line.length > 0) values.add(line);
  const authorizationValue = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value);
  if (authorizationValue?.[1]) values.add(authorizationValue[1]);
}

function addShellStatementValue(values: Set<string>, value: string): void {
  const separator = value.search(/[;&|]/);
  if (separator > 0) addSensitiveValue(values, value.slice(0, separator));
}

function addCredentialComponents(values: Set<string>, rawValue: string): void {
  const value = stripMatchingQuotes(rawValue.trim());
  const authorizationValue = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value);
  if (authorizationValue?.[1]) values.add(authorizationValue[1]);
  const separator = value.indexOf(':');
  if (separator >= 0 && separator + 1 < value.length) values.add(value.slice(separator + 1));
  addCookieValues(values, value);
}

function addCookieValues(values: Set<string>, value: string): void {
  for (const cookie of value.split(';')) {
    const separator = cookie.indexOf('=');
    const cookieValue = separator >= 0 ? cookie.slice(separator + 1).trim() : '';
    if (cookieValue.length > 0) values.add(cookieValue);
  }
}

function addUserinfoValues(values: Set<string>, userinfo: string): void {
  const separator = userinfo.indexOf(':');
  const firstAt = userinfo.indexOf('@', separator + 2);
  if (firstAt < 0) {
    addSensitiveValue(values, userinfo);
    addCredentialComponents(values, userinfo);
    return;
  }
  addSensitiveValue(values, userinfo.slice(0, firstAt));
  addCredentialComponents(values, userinfo.slice(0, firstAt));
  const password = userinfo.slice(separator + 1);
  if (password.length > 0) values.add(password);
  // Each piece between `@`s of the password may be a host-looking secret (#218).
  for (const piece of password.split('@')) if (piece.length >= 4) values.add(piece);
  addSensitiveValue(values, userinfo);
}

// ---- 3.5: the next word after a value that holds `\` ----

const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\t';
const isLineEnd = (c: string | undefined): boolean => c === '\n' || c === '\r';

/** The end of the shell word at `from`: quoted parts run to their closing quote, or to the end of the text. */
function shellWordEnd(text: string, from: number): number {
  let cursor = from;
  while (cursor < text.length && !/\s/u.test(text[cursor]!)) {
    const c = text[cursor]!;
    if (c === '"' || c === "'") {
      const close = text.indexOf(c, cursor + 1);
      if (close < 0) return text.length;
      cursor = close + 1;
      continue;
    }
    cursor += 1;
  }
  return cursor;
}

interface NextWord {
  readonly next: SensitiveRange | undefined;
  /** The text ends before the next word could end: more text may change it. */
  readonly open: boolean;
  /** When open, what follows the value word, written short: blanks, the line end, the next word so far. */
  readonly resume: string;
}

/** The next word so far, written short: `x`, then the quote it is still inside, if any. */
function wordSoFar(text: string, from: number): string {
  let inside: string | undefined;
  for (let at = from; at < text.length; at += 1) {
    const c = text[at]!;
    if (inside === undefined ? c === '"' || c === "'" : c === inside) inside = inside === undefined ? c : undefined;
  }
  return `x${inside ?? ''}`;
}

/**
 * When the word of a key's value (from `hidden.start` to the first whitespace at or after
 * `hidden.end`) holds `\`, the rest of that word, the blanks and one line end after it, and the
 * next word are hidden as one range. Without a next word, only the rest of the value word.
 */
function nextWordAfter(text: string, hidden: SensitiveRange): NextWord {
  const n = text.length;
  let wordEnd = hidden.end;
  while (wordEnd < n && !isSpace(text[wordEnd])) wordEnd += 1;
  if (!text.slice(hidden.start, wordEnd).includes('\\')) return { next: undefined, open: false, resume: '' };
  const rest = (open: boolean, resume = ''): NextWord => ({
    next: wordEnd > hidden.end ? { start: hidden.end, end: wordEnd } : undefined, open, resume,
  });
  let cursor = wordEnd;
  while (isBlank(text[cursor])) cursor += 1;
  let lineEnd = false;
  if (isLineEnd(text[cursor])) {
    lineEnd = true;
    cursor += text.startsWith('\r\n', cursor) ? 2 : 1;
    while (isBlank(text[cursor])) cursor += 1;
    if (isLineEnd(text[cursor])) return rest(false);
  }
  const between = lineEnd ? '\n' : wordEnd < n ? ' ' : '';
  if (cursor >= n) return rest(true, between);
  const end = shellWordEnd(text, cursor);
  return { next: { start: hidden.end, end }, open: end >= n, resume: end >= n ? `${between}${wordSoFar(text, cursor)}` : '' };
}

/** The content of every quoted part of a word (3.3): `"<a>""}` gives `<a>`, `''a'"b"` gives `a` and `b`. */
function addQuotedParts(values: Set<string>, word: string): void {
  for (const match of word.matchAll(/\\"((?:[^"\\]|\\(?!"))*)\\"|"([^"]*)"|'([^']*)'/gu)) {
    const inner = match[1] ?? match[2] ?? match[3] ?? '';
    if (inner.length > 0) addSensitiveValue(values, inner);
  }
}

// ---- scanning and known values ----

const MIN_REPEATED_VALUE_LENGTH = 4;

/**
 * `from` reads the text as if the text that state was taken from came first: the findings are
 * shifted back onto `text`, what lies wholly before it is left out, and so are the values that do not
 * occur in `text`. `end` writes the state at the end short (the open construct, or the end of the
 * last line), so a stream that reads on from it does not read again what it committed.
 */
export function scanSensitiveText(text: string, options: ScanOptions = {}): ScanResult {
  const prefix = options.prefix === true;
  const context = options.from === undefined ? '' : stateOf(options.from).context;
  const full = context + text;
  const scanner = new Scanner(full, prefix, 0);
  scanner.scan();
  const shift = context.length;
  const findings: Finding[] = [];
  for (const finding of scanner.allFindings()) {
    const end = finding.next?.end ?? finding.hidden.end;
    if (end <= shift) continue;
    findings.push(shifted(finding, shift));
  }
  const values = shift === 0 ? scanner.sink.values : new Set([...scanner.sink.values].filter((value) => text.includes(value)));
  const repeated = [...values].filter((value) => value.length >= MIN_REPEATED_VALUE_LENGTH);
  const ranges: SensitiveRange[] = [];
  for (const finding of findings) {
    if (finding.hidden.end > 0) ranges.push(clip(finding.hidden));
    if (finding.next !== undefined && finding.next.end > 0) ranges.push(clip(finding.next));
  }
  for (const range of knownValueRanges(full, new Set(repeated))) {
    if (range.end > shift) ranges.push({ start: Math.max(0, range.start - shift), end: range.end - shift });
  }
  const raw = prefix ? scanner.open : undefined;
  // A construct opened in the text of `from` has a start before 0: it holds the whole of `text`.
  const open = raw === undefined ? undefined : {
    start: raw.start - shift,
    valueStart: Math.max(0, raw.valueStart - shift),
    resume: resumeState(full.slice(0, Math.max(shift, raw.valueStart)), raw.quoteAt === undefined || raw.quoteAt < shift ? undefined
      : () => ({ at: raw.quoteAt! - shift, outer: scanner.parityBefore(Math.max(0, raw.start)) })),
    closer: raw.closer,
  };
  let end: ResumeState | undefined;
  return {
    findings, ranges, values, open,
    get end(): ResumeState {
      end ??= resumeState(scanner.endContext());
      return end;
    },
  };
}

const clip = (range: SensitiveRange): SensitiveRange => ({ start: Math.max(0, range.start), end: range.end });

function shifted(finding: Finding, by: number): Finding {
  const move = (range: SensitiveRange): SensitiveRange => ({ start: range.start - by, end: range.end - by });
  return {
    span: move(finding.span),
    hidden: move(finding.hidden),
    raw: finding.raw,
    ...(finding.next === undefined ? {} : { next: move(finding.next) }),
  };
}

/** Occurrences of known values: 4 characters or more anywhere, shorter ones as whole words (the rule of e626, P5). */
export function knownValueRanges(text: string, values: ReadonlySet<string>): SensitiveRange[] {
  return knownValueOccurrences(text, values).flatMap((occurrence) => occurrence.ranges);
}
