// The public mouths of the display, the known values and the ranges (docs/design/redaction-rewrite.md
// 2.1 and 4): the new scanner (sensitive-scan.ts) united with the frozen reading of e626
// (sensitive-text-e626.ts), so every position e626 hid stays hidden (D1), plus the execution
// secrets (5.10).
import { getExecutionSecrets, redactExecutionSecrets } from './execution-secrets.js';
import { knownValueRanges, scanSensitiveText } from './sensitive-scan.js';
import * as e626 from './sensitive-text-e626.js';
import { legacySequentialRanges, legacyStageSteps, type LegacyStage } from './sensitive-text-legacy-trace.js';

export type { LegacyStage } from './sensitive-text-legacy-trace.js';
export type { SensitiveRange, TrackedSensitiveValues } from './sensitive-text-e626.js';
export {
  REDACTED_VALUE,
  addSensitiveValue,
  isSensitiveKeyName,
  maskSensitiveRanges,
  previousDisplayRanges,
  previousSensitiveTextRanges,
  substringSensitiveRanges,
} from './sensitive-text-e626.js';

type SensitiveRange = e626.SensitiveRange;

/** What the display hides: the scanner and the frozen e626 display. */
function displayRanges(text: string): SensitiveRange[] {
  return [...scanSensitiveText(text).ranges, ...e626.displayRanges(text, legacySequentialRanges(text, []).ranges)];
}

let cachedSecrets: readonly string[] | undefined;
let cachedSpellings: readonly string[] = [];

/** The three spellings of an execution secret, as `redactExecutionSecrets` writes them (5.10). */
export function executionSecretSpellings(secrets: readonly string[]): readonly string[] {
  if (secrets.length === 0) return [];
  if (cachedSecrets !== undefined && cachedSecrets.length === secrets.length
    && cachedSecrets.every((s, i) => s === secrets[i])) return cachedSpellings;
  const nextSecrets = [...secrets];
  const nextSpellings = [...new Set(secrets.flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]))]
    .filter((spelling) => spelling.length > 0);
  cachedSecrets = nextSecrets;
  cachedSpellings = nextSpellings;
  return cachedSpellings;
}

function isInsideMarker(markers: readonly SensitiveRange[], start: number, end: number): boolean {
  let lo = 0;
  let hi = markers.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const marker = markers[mid]!;
    if (start < marker.start) {
      hi = mid - 1;
    } else if (start >= marker.end) {
      lo = mid + 1;
    } else {
      return end <= marker.end;
    }
  }
  return false;
}

/** Every occurrence of every spelling of the execution secrets, of any length (5.10), excluding matches wholly inside an existing `[REDACTED]` marker. */
export function executionSecretRanges(text: string, secrets: readonly string[]): SensitiveRange[] {
  if (secrets.length === 0) return [];
  const spellings = executionSecretSpellings(secrets);
  if (spellings.length === 0) return [];
  if (!text.includes(e626.REDACTED_VALUE)) return e626.substringSensitiveRanges(text, spellings);
  const markers: SensitiveRange[] = [];
  const markerLen = e626.REDACTED_VALUE.length;
  for (let at = text.indexOf(e626.REDACTED_VALUE); at >= 0; at = text.indexOf(e626.REDACTED_VALUE, at + markerLen)) {
    markers.push({ start: at, end: at + markerLen });
  }
  const ranges: SensitiveRange[] = [];
  for (const spelling of spellings) {
    const m = spelling.length;
    const lps = new Int32Array(m);
    for (let i = 1, len = 0; i < m; i++) {
      while (len > 0 && spelling.charCodeAt(i) !== spelling.charCodeAt(len)) len = lps[len - 1]!;
      if (spelling.charCodeAt(i) === spelling.charCodeAt(len)) len += 1;
      lps[i] = len;
    }
    for (let i = 0, q = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      while (q > 0 && spelling.charCodeAt(q) !== ch) q = lps[q - 1]!;
      if (spelling.charCodeAt(q) === ch) q += 1;
      if (q === m) {
        const start = i - m + 1;
        const end = i + 1;
        if (!isInsideMarker(markers, start, end)) ranges.push({ start, end });
        q = lps[q - 1]!;
      }
    }
  }
  return ranges;
}

export function sanitizeSensitiveText(text: string, executionSecrets: readonly string[] = getExecutionSecrets()): string {
  if (!text) return text;
  // The secrets are hidden by range together with the display, so a display range that hides part
  // of a secret first cannot keep the replacement below from finding the rest (READ-2 中3).
  const masked = e626.maskSensitiveRanges(text, [...displayRanges(text), ...executionSecretRanges(text, executionSecrets)]);
  return redactExecutionSecrets(masked, executionSecrets);
}

/** Values hidden from later output: the previous collection and the new one (`all`). */
export function collectEmbeddedSensitiveValues(text: string, values: Set<string>): void {
  for (const value of getExecutionSecrets()) values.add(value);
  e626.collectEmbeddedSensitiveValues(text, values);
}

/**
 * Like collectEmbeddedSensitiveValues, but keeps apart what the previous implementation already
 * found (the start of the previous composition, see sanitizeTextWithValues), `all` gets both.
 */
export function collectTrackedEmbeddedSensitiveValues(text: string, into: { legacy: Set<string>; all: Set<string> }): void {
  // Execution secrets are known values of the current implementation, as in
  // collectEmbeddedSensitiveValues: they go to `all`, not to `legacy` (the previous
  // collection did not know them, and the previous composition must start from
  // `legacy` only). Without them, a short secret split across fragments is never
  // tracked, so the fragment masking in the phase 1 log cannot hide it at all.
  for (const value of getExecutionSecrets()) into.all.add(value);
  e626.collectTrackedEmbeddedSensitiveValues(text, into);
}

const DISPLAYED_TWICE = legacyStageSteps(['display', 'display']);

/**
 * Hides what `sanitizeSensitiveText` hides and every known value, with the composition (d) of e626:
 * the previous implementation replaced the known values first and then ran its patterns, which can
 * chain a pattern across a replaced value. That composition starts from `legacy` only.
 * `previous` names a longer chain of previous redactions.
 */
export function sanitizeTextWithValues(text: string, values: e626.TrackedSensitiveValues, previous?: readonly LegacyStage[]): string {
  if (!text) return text;
  const occurrences = e626.knownValueOccurrences(text, values.all);
  let composed: SensitiveRange[];
  if (previous === undefined) {
    const legacyKnown = occurrences.filter((occurrence) => values.legacy.has(occurrence.value)).flatMap((occurrence) => occurrence.ranges);
    composed = legacySequentialRanges(text, legacyKnown, DISPLAYED_TWICE).ranges;
  } else {
    composed = legacySequentialRanges(text, [], legacyStageSteps(previous)).ranges;
  }
  return e626.maskSensitiveRanges(text, [
    ...displayRanges(text),
    ...occurrences.flatMap((occurrence) => occurrence.ranges),
    ...composed,
    ...executionSecretRanges(text, getExecutionSecrets()),
  ]);
}

/** What `sanitizeSensitiveText` hides and every occurrence of a known value, on the original text. */
export function sensitiveTextRanges(text: string, values: ReadonlySet<string>): SensitiveRange[] {
  return [...displayRanges(text), ...knownValueRanges(text, values), ...executionSecretRanges(text, getExecutionSecrets())];
}
