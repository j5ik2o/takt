import { describe, expect, it } from 'vitest';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import {
  currentSubject,
  e626Subject,
  legacySubject,
  markerCounts,
  masked,
  missingFrom,
} from './helpers/sensitive-stream-harness.js';
import { derivedSource, valueColumn, valueColumns, type ValueColumn } from './helpers/sensitive-value-columns.js';

// P10-cap and P10-cap' (docs/design/redaction-rewrite.md 9): sequences long enough to fill the
// bounds of tracked values. P10-cap: the current stream is full only when the previous one is, so
// the values downstream callers read are not fewer. P10-cap': once full, its commits still show no
// more markers. Set TAKT_P10CAP_TABLE=1 to print one row per sequence.

// Read at load time: the shared setup clears TAKT_* before each test.
const PRINT_TABLE = process.env.TAKT_P10CAP_TABLE === '1';

const total = (text: string): number => [...markerCounts(text).values()].reduce((sum, count) => sum + count, 0);

function runColumn(column: ValueColumn) {
  const current = currentSubject.create();
  const legacy = legacySubject.create();
  let shownByCurrent = '';
  let shownByLegacy = '';
  let capViolation: number | undefined;
  let leakViolation: number | undefined;
  const check = (at: number): void => {
    const full = current.sensitiveValues.legacyExhausted;
    if (full && !legacy.sensitiveValues.exhausted) capViolation ??= at;
    if (full && total(shownByCurrent) > total(shownByLegacy)) leakViolation ??= at;
  };
  for (const [index, text] of column.writes.entries()) {
    shownByCurrent += masked(current.write(text, undefined));
    shownByLegacy += masked(legacy.write(text, undefined));
    check(index);
  }
  shownByCurrent += masked(current.flush(undefined));
  shownByLegacy += masked(legacy.flush(undefined));
  check(column.writes.length);
  return {
    capViolation,
    leakViolation,
    row: {
      column: column.name,
      full: current.sensitiveValues.legacyExhausted,
      previousFull: legacy.sensitiveValues.exhausted,
      held: current.sensitiveValues.legacyValues.size,
      previousHeld: legacy.sensitiveValues.values.size,
      onlyPrevious: [...legacy.sensitiveValues.values].filter((value) => !current.sensitiveValues.values.has(value)).length,
      markers: total(shownByCurrent),
      previousMarkers: total(shownByLegacy),
    },
  };
}

describe('P10-cap and P10-cap\' on sequences that fill the bounds', () => {
  it('holds for the seven line forms and the repeated-value columns', () => {
    const results = valueColumns().map(runColumn);
    if (PRINT_TABLE) {
      for (const { row, capViolation, leakViolation } of results) {
        console.log(JSON.stringify({ ...row, cap: capViolation ?? 'ok', capPrime: leakViolation ?? 'ok' }));
      }
    }
    expect(results.filter((result) => result.capViolation !== undefined).map(({ row }) => row.column)).toEqual([]);
    expect(results.filter((result) => result.leakViolation !== undefined).map(({ row }) => row.column)).toEqual([]);
    // The sequences must reach the limit, or the two properties say nothing.
    expect(results.filter(({ row }) => row.full).length).toBeGreaterThan(0);
  }, scaledMs(600_000));
});

// P10 on `newBound` and `values`: after the columns filled the stream's bounds, values that only the
// current reading derives from `source` are still held.
describe('P10: newBound and values keep every value of the previous stream', () => {
  it.each((['json', 'bearer', 'kv'] as const).flatMap((form) => [1_100, 2_100].flatMap(
    (count) => [40, 1_100].map((sources) => [form, count, sources] as const),
  )))('%s %i lines, then %i derived sources', (form, count, sources) => {
    const current = currentSubject.create();
    const previous = e626Subject.create();
    for (const text of valueColumn(form, count, 'lines', false).writes) {
      current.write(text, undefined);
      previous.write(text, undefined);
    }
    const lost: string[] = [];
    for (let id = 0; id < sources; id += 1) {
      current.write('', derivedSource(id));
      previous.write('', derivedSource(id));
      const missing = missingFrom(previous.sensitiveValues.newBound.values, current.sensitiveValues.newBound.values)
        ?? missingFrom(previous.sensitiveValues.values, current.sensitiveValues.values);
      if (missing !== undefined) lost.push(`source ${id}: ${missing}`);
    }
    expect(lost.slice(0, 3)).toEqual([]);
    expect(current.sensitiveValues.newBound.values.size).toBeGreaterThanOrEqual(Math.min(sources, 1_024));
  }, scaledMs(600_000));
});
