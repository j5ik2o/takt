/**
 * The checks of P3 and of the transition of P9 (docs/design/redaction-rewrite.md 9), apart from the
 * tests so that they run against hand-made fakes before the rewrite exists. Each returns the first
 * violation, or undefined.
 */
import * as e626 from './e626-sensitive-text.js';
import type { KnownValueRanges, Scan } from './sensitive-rewrite-mouths.js';
import type { SensitiveRange } from '../../shared/utils/sensitive-text.js';
import type { StreamLike } from './sensitive-stream-harness.js';
import { createBoundedSensitiveValues, type BoundedSensitiveValues, type SensitiveValueBoundView } from '../../shared/utils/sensitive-value.js';

export interface DerivationCase {
  readonly text: string;
  /** Values 3.3 derives from the secrets of `text`. */
  readonly derived: readonly string[];
  /** Words 3.5 hides by position only. */
  readonly hiddenOnly: readonly string[];
}

/**
 * Independent derivation oracle for 3.3: every value the scanner may legally derive from one
 * `finding.raw`. Rejects arbitrary substrings (e.g. `q1Zq` from `Zq1Zq`).
 */
function allowedDerivedValues(raw: string): Set<string> {
  const allowed = new Set<string>();
  const addForm = (candidate: string): void => {
    const trimmed = candidate.trim();
    if (trimmed.length === 0) return;
    allowed.add(trimmed);
    const unquoted = (
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
      || (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) && trimmed.length >= 2
      ? trimmed.slice(1, -1).trim()
      : trimmed;
    if (unquoted.length > 0) allowed.add(unquoted);
  };
  const addWithSubforms = (candidate: string): void => {
    addForm(candidate);
    const trimmed = candidate.trim();
    const scheme = /^(?:Bearer|Basic|Digest|Token|ApiKey)\s+(.+)$/iu.exec(trimmed);
    if (scheme !== null) addForm(scheme[1]!);
    for (const match of trimmed.matchAll(/"([^"\\]*)"|'([^']*)'/gu)) {
      const inner = match[1] ?? match[2] ?? '';
      if (inner.length > 0) addForm(inner);
    }
    const colon = trimmed.indexOf(':');
    if (colon >= 0 && colon + 1 < trimmed.length) addForm(trimmed.slice(colon + 1));
    if (trimmed.includes(';')) {
      for (const part of trimmed.split(';')) {
        const piece = part.trim();
        if (piece.length === 0) continue;
        addForm(piece);
        const eq = piece.indexOf('=');
        if (eq >= 0 && eq + 1 < piece.length) addForm(piece.slice(eq + 1));
      }
    } else {
      const eq = trimmed.indexOf('=');
      if (eq >= 0 && eq + 1 < trimmed.length) addForm(trimmed.slice(eq + 1));
    }
  };
  addWithSubforms(raw);
  if (raw.includes('\n') || raw.includes('\r')) {
    for (const line of raw.split(/\r?\n/u)) addWithSubforms(line);
  }
  return allowed;
}

/** P3 (S2): the values and the findings of the scanner are the same thing. */
export function checkValuesMatchFindings(scan: Scan, { text, derived, hiddenOnly }: DerivationCase): string | undefined {
  const { findings, values } = scan(text);
  const allowed = new Set<string>();
  for (const finding of findings) {
    if (finding.raw !== text.slice(finding.hidden.start, finding.hidden.end)) {
      return `raw ${JSON.stringify(finding.raw)} is not the text of hidden`;
    }
    for (const candidate of allowedDerivedValues(finding.raw)) allowed.add(candidate);
  }
  for (const value of values) {
    if (!allowed.has(value)) return `value ${JSON.stringify(value)} is not a 3.3 derivation of any finding`;
  }
  for (const value of derived) {
    if (!allowed.has(value)) return `no finding derives ${JSON.stringify(value)}`;
    if (!values.has(value)) return `values lack ${JSON.stringify(value)}`;
  }
  for (const word of hiddenOnly) {
    const collected = [...values].find((value) => value.includes(word));
    if (collected !== undefined) return `the next word of 3.5 became a value: ${JSON.stringify(collected)}`;
  }
  return undefined;
}

const positions = (ranges: readonly SensitiveRange[]): string => [...new Set(ranges.flatMap(
  ({ start, end }) => Array.from({ length: end - start }, (_, at) => start + at)))].sort((a, b) => a - b).join(',');

/** P5: the known-value ranges hide the positions the frozen e626 occurrences hide, and no others. */
export function checkKnownValueRanges(ranges: KnownValueRanges, text: string, values: ReadonlySet<string>): string | undefined {
  const mine = positions(ranges(text, values));
  const theirs = positions(e626.knownValueOccurrences(text, values).flatMap((occurrence) => occurrence.ranges));
  return mine === theirs ? undefined : `positions [${mine}] are not the frozen [${theirs}]`;
}

type WithStreamBound = BoundedSensitiveValues & { readonly streamBound?: SensitiveValueBoundView };

/** A bound stores a value as `collect` normalizes it (quotes and spaces stripped, split by line). */
function holds(held: ReadonlySet<string>, value: string): boolean {
  if (held.has(value)) return true;
  const stored = createBoundedSensitiveValues();
  stored.collect({ token: [value] });
  return stored.values.size > 0 && [...stored.values].every((form) => held.has(form));
}

export interface UntrackedResult {
  readonly violation: string | undefined;
  /** The first write after which a found value was not held. */
  readonly firstLeftOut: number | undefined;
}

/**
 * P9: `streamBound.hasUntrackedValues` is false after every write before the first one that could not
 * hold a found value, and true (with the overall flag) from that write on. A found value is one the
 * frozen e626 or the scanner reads in a committed segment (5.7).
 */
export function checkUntrackedTransition(
  stream: StreamLike<BoundedSensitiveValues>,
  scan: Scan,
  writes: readonly string[],
): UntrackedResult {
  let firstLeftOut: number | undefined;
  const seen = new Set<string>();
  for (const [index, text] of writes.entries()) {
    const commit = stream.write(text, undefined);
    const found = new Set<string>(scan(commit.text).values);
    e626.collectEmbeddedSensitiveValues(commit.text, found);
    const values = stream.sensitiveValues as WithStreamBound;
    const bound = values.streamBound;
    if (bound === undefined) return { violation: 'sensitiveValues.streamBound is missing (design 5.7)', firstLeftOut };
    const held = values.values;
    for (const value of found) {
      if (seen.has(value)) continue;
      seen.add(value);
      if (!holds(held, value)) firstLeftOut ??= index;
    }
    if (firstLeftOut === undefined) {
      if (bound.hasUntrackedValues) return { violation: `the flag is true after write ${index}, with every found value held`, firstLeftOut };
    } else if (!bound.hasUntrackedValues || !values.hasUntrackedValues) {
      return { violation: `the flag is false after write ${index}, but write ${firstLeftOut} left a value out`, firstLeftOut };
    }
  }
  return { violation: undefined, firstLeftOut };
}
