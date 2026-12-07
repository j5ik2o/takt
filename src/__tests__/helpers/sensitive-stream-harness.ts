/**
 * The seam of the stream properties (docs/design/redaction-rewrite.md 9): a stream under test is
 * plugged in as a `StreamSubject`, so the same checks run against the current stream, a mutant of
 * it, and the rewritten stream. Each check returns the first violation, or undefined.
 */
import { responseBoundaryRanges } from '../../infra/deepseek-harness/client.js';
import { setExecutionSecrets } from '../../shared/utils/execution-secrets.js';
import { SensitiveTextStreamBuffer, type SensitiveTextCommit } from '../../shared/utils/sensitive-stream.js';
import { maskSensitiveRanges, type SensitiveRange } from '../../shared/utils/sensitive-text.js';
import { createBoundedSensitiveValues, type BoundedSensitiveValues } from '../../shared/utils/sensitive-value.js';
import * as e626Stream from './e626-sensitive-stream.js';
import * as e626Value from './e626-sensitive-value.js';
import * as legacyStream from './legacy-sensitive-stream.js';
import * as legacyValue from './legacy-sensitive-value.js';
import { MARKER_REGEX } from './sensitive-text-arbitraries.js';

/** A source as the callers pass it; `bounded` is another stream's tracked values (OpenCode, DeepSeek). */
export type SourceSpec =
  | { readonly kind: 'none' }
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'bounded'; readonly texts: readonly string[] };

export interface WriteStep {
  readonly text: string;
  readonly source: SourceSpec;
  readonly substrings: readonly string[];
  /** Replaces the execution secrets before this write; absent leaves them as they are. */
  readonly executionSecrets?: readonly string[];
}

export interface Scenario {
  readonly writes: readonly WriteStep[];
  readonly flushSource: SourceSpec;
  readonly flushSubstrings: readonly string[];
}

export const NO_SOURCE: SourceSpec = { kind: 'none' };

export function plainScenario(writes: readonly string[]): Scenario {
  return {
    writes: writes.map((text) => ({ text, source: NO_SOURCE, substrings: [] })),
    flushSource: NO_SOURCE,
    flushSubstrings: [],
  };
}

export interface StreamLike<Values> {
  readonly sensitiveValues: Values;
  write(text: string, source: unknown, substringValues?: readonly string[]): SensitiveTextCommit;
  flush(source: unknown, substringValues?: readonly string[]): SensitiveTextCommit;
  preview(source: unknown): string;
}

export interface StreamSubject<Values = BoundedSensitiveValues> {
  create(): StreamLike<Values>;
  source(spec: SourceSpec): unknown;
}

function sourceOf(spec: SourceSpec, bounded: () => { collect(source: unknown): void }): unknown {
  if (spec.kind === 'none') return undefined;
  if (spec.kind === 'value') return spec.value;
  const values = bounded();
  for (const text of spec.texts) values.collect(text);
  return values;
}

export const currentSubject: StreamSubject = {
  create: () => new SensitiveTextStreamBuffer(),
  source: (spec) => sourceOf(spec, createBoundedSensitiveValues),
};

/** The stream of 337062193, the "before" of P10. */
export const legacySubject: StreamSubject<legacyValue.BoundedSensitiveValues> = {
  create: () => new legacyStream.SensitiveTextStreamBuffer(),
  source: (spec) => sourceOf(spec, legacyValue.createBoundedSensitiveValues),
};

/** The stream of e626fcce3. 337062193 has no `newBound`, so that half of P10 compares with this one. */
export const e626Subject: StreamSubject<e626Value.BoundedSensitiveValues> = {
  create: () => new e626Stream.SensitiveTextStreamBuffer(),
  source: (spec) => sourceOf(spec, e626Value.createBoundedSensitiveValues),
};

export const masked = (commit: SensitiveTextCommit): string => maskSensitiveRanges(commit.text, commit.ranges);

export function markerCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [marker] of text.matchAll(MARKER_REGEX)) counts.set(marker, (counts.get(marker) ?? 0) + 1);
  return counts;
}

/** A marker that `candidate` shows more often than `baseline`. */
export function shownMore(candidate: string, baseline: string): string | undefined {
  const allowed = markerCounts(baseline);
  for (const [marker, count] of markerCounts(candidate)) {
    if (count > (allowed.get(marker) ?? 0)) return marker;
  }
  return undefined;
}

export function missingFrom(wanted: Iterable<string>, held: ReadonlySet<string>): string | undefined {
  for (const value of wanted) if (!held.has(value)) return value;
  return undefined;
}

/** Preview after every write of a short run, and after about 16 writes of a long one. */
function previewsAfter(index: number, total: number): boolean {
  return total <= 24 || index % Math.ceil(total / 16) === 0 || index >= total - 2;
}

/**
 * P10 (design "P10 の形" (1) and (2)): the final commits and every screen (commits so far and the
 * preview) show no marker more often than the stream of 337062193; `legacyBound` stays what that
 * stream tracked; `newBound` and `values` hold at least what the previous stream held.
 */
export function checkStreamSuperset(subject: StreamSubject, scenario: Scenario): string | undefined {
  const current = subject.create();
  const legacy = legacySubject.create();
  const e626 = e626Subject.create();
  let shownByCurrent = '';
  let shownByLegacy = '';

  const tracking = (at: string): string | undefined => {
    const values = current.sensitiveValues;
    const previous = legacy.sensitiveValues;
    const same = missingFrom(previous.values, values.legacyValues) ?? missingFrom(values.legacyValues, previous.values);
    if (same !== undefined) return `${at}: legacyValues differ on ${JSON.stringify(same)}`;
    const counters = [
      ['legacyExhausted', values.legacyExhausted, previous.exhausted],
      ['storedValueBytes', values.legacyBound.storedValueBytes, previous.storedValueBytes],
      ['skippedValueCount', values.legacyBound.skippedValueCount, previous.skippedValueCount],
      ['skippedValueBytes', values.legacyBound.skippedValueBytes, previous.skippedValueBytes],
      ['truncatedSourceCount', values.legacyBound.truncatedSourceCount, previous.truncatedSourceCount],
      ['hasUntrackedValues', values.legacyBound.hasUntrackedValues, previous.hasUntrackedValues],
    ] as const;
    for (const [name, mine, theirs] of counters) {
      if (mine !== theirs) return `${at}: legacyBound ${name} is ${mine}, previously ${theirs}`;
    }
    const newBound = missingFrom(e626.sensitiveValues.newBound.values, values.newBound.values);
    if (newBound !== undefined) return `${at}: newBound lost ${JSON.stringify(newBound)}`;
    const all = missingFrom(previous.values, values.values) ?? missingFrom(e626.sensitiveValues.values, values.values);
    if (all !== undefined) return `${at}: values lost ${JSON.stringify(all)}`;
    return undefined;
  };

  const { writes } = scenario;
  for (const [index, step] of writes.entries()) {
    shownByCurrent += masked(current.write(step.text, subject.source(step.source), step.substrings));
    shownByLegacy += masked(legacy.write(step.text, legacySubject.source(step.source), step.substrings));
    e626.write(step.text, e626Subject.source(step.source), step.substrings);
    if (previewsAfter(index, writes.length)) {
      const screen = shownByCurrent + current.preview(subject.source(step.source));
      const before = shownByLegacy + legacy.preview(legacySubject.source(step.source));
      e626.preview(e626Subject.source(step.source));
      const more = shownMore(screen, before);
      if (more !== undefined) return `screen after write ${index} shows ${more}`;
    }
    const lost = tracking(`write ${index}`);
    if (lost !== undefined) return lost;
  }
  shownByCurrent += masked(current.flush(subject.source(scenario.flushSource), scenario.flushSubstrings));
  shownByLegacy += masked(legacy.flush(legacySubject.source(scenario.flushSource), scenario.flushSubstrings));
  e626.flush(e626Subject.source(scenario.flushSource), scenario.flushSubstrings);
  const more = shownMore(shownByCurrent, shownByLegacy);
  if (more !== undefined) return `committed output shows ${more}`;
  return tracking('flush');
}

export type BoundaryRanges = typeof responseBoundaryRanges;

function covered(ranges: readonly SensitiveRange[], position: number): boolean {
  return ranges.some((range) => range.start <= position && position < range.end);
}

/** P10 (3): the DeepSeek tool-call boundary hides every position it hid with the previous values. */
export function checkBoundarySuperset(
  boundaryRanges: BoundaryRanges,
  boundaryText: string,
  next: string,
  trackedValues: ReadonlySet<string>,
  previousValues: ReadonlySet<string>,
  previousRanges: BoundaryRanges,
  knownSecrets: Record<string, string>,
): string | undefined {
  const mine = boundaryRanges(boundaryText, next, trackedValues, knownSecrets);
  const theirs = previousRanges(boundaryText, next, previousValues, knownSecrets);
  for (const range of theirs.ranges) {
    for (let position = range.start; position < range.end; position += 1) {
      if (!covered(mine.ranges, position)) return `position ${position} is no longer hidden`;
    }
  }
  return undefined;
}

/**
 * P7 (S-preview): after any write, the preview shows no marker more often than flushing right then.
 * "Right then" is a second stream that replays the same operations and flushes.
 */
export function checkPreviewCoversFlush(subject: StreamSubject, scenario: Scenario): string | undefined {
  const { writes } = scenario;
  const live = subject.create();
  for (const [index, step] of writes.entries()) {
    live.write(step.text, subject.source(step.source), step.substrings);
    if (!previewsAfter(index, writes.length)) continue;
    const preview = live.preview(subject.source(step.source));
    const replay = subject.create();
    for (let earlier = 0; earlier <= index; earlier += 1) {
      const past = writes[earlier]!;
      replay.write(past.text, subject.source(past.source), past.substrings);
      if (previewsAfter(earlier, writes.length)) replay.preview(subject.source(past.source));
    }
    const flushed = masked(replay.flush(subject.source(step.source), step.substrings));
    const more = shownMore(preview, flushed);
    if (more !== undefined) return `preview after write ${index} shows ${more}, a flush would not`;
  }
  return undefined;
}

/**
 * P8 (S7 and S-skip): the candidate and a reference that reads the whole window on every write give
 * the same commits and previews. The reference needs the new scanner, so PR 4 supplies it.
 */
function compareStreams(
  candidate: StreamSubject,
  reference: StreamSubject,
  scenario: Scenario,
): string | undefined {
  const left = candidate.create();
  const right = reference.create();
  const { writes } = scenario;
  for (const [index, step] of writes.entries()) {
    if (step.executionSecrets !== undefined) setExecutionSecrets(step.executionSecrets);
    const mine = left.write(step.text, candidate.source(step.source), step.substrings);
    const theirs = right.write(step.text, reference.source(step.source), step.substrings);
    if (mine.text !== theirs.text || masked(mine) !== masked(theirs)) return `commit of write ${index} differs`;
    if (left.preview(candidate.source(step.source)) !== right.preview(reference.source(step.source))) {
      return `preview after write ${index} differs`;
    }
  }
  const mine = left.flush(candidate.source(scenario.flushSource), scenario.flushSubstrings);
  const theirs = right.flush(reference.source(scenario.flushSource), scenario.flushSubstrings);
  return mine.text !== theirs.text || masked(mine) !== masked(theirs) ? 'flush differs' : undefined;
}

export function checkSameAsReference(candidate: StreamSubject, reference: StreamSubject, scenario: Scenario): string | undefined {
  try {
    return compareStreams(candidate, reference, scenario);
  } finally {
    setExecutionSecrets([]);
  }
}

type Override = (inner: StreamLike<BoundedSensitiveValues>) => Partial<StreamLike<BoundedSensitiveValues>>;

/** A copy of the current stream with one piece of masking or tracking taken out. */
export function mutantSubject(override: Override): StreamSubject {
  return {
    ...currentSubject,
    create: () => {
      const inner = currentSubject.create();
      return {
        sensitiveValues: inner.sensitiveValues,
        write: (text, source, substringValues) => inner.write(text, source, substringValues),
        flush: (source, substringValues) => inner.flush(source, substringValues),
        preview: (source) => inner.preview(source),
        ...override(inner),
      };
    },
  };
}
