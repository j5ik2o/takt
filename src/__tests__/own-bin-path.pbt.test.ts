/**
 * Item 410 (a), row U2 of docs/design/daemon-child-path.md section 4.
 */

import fc from 'fast-check';
import { expect, it } from 'vitest';
import { loadOwnBinPath } from './helpers/own-bin-path-module.js';

interface PrependInput {
  platform: NodeJS.Platform;
  segments: string[];
  entries: string[];
}

const delimiterOf = (platform: NodeJS.Platform): string => platform === 'win32' ? ';' : ':';

// A small shared pool makes entries collide with segments and with each other.
function segment(delimiter: string): fc.Arbitrary<string> {
  const shared = ['a', 'b', '.', '/own', '/own/', '/OWN', '/opt/x', 'sp ace', '取り込み', 'C:\\own', 'a;b']
    .filter((value) => !value.includes(delimiter));
  return fc.oneof(
    { weight: 4, arbitrary: fc.constantFrom('', ...shared) },
    { weight: 1, arbitrary: fc.string({ unit: 'grapheme', maxLength: 8 }).filter((value) => !value.includes(delimiter)) },
  );
}

const input: fc.Arbitrary<PrependInput> = fc.constantFrom<NodeJS.Platform>('linux', 'darwin', 'win32')
  .chain((platform) => {
    const delimiter = delimiterOf(platform);
    return fc.record({
      platform: fc.constant(platform),
      segments: fc.array(segment(delimiter), { maxLength: 12 }),
      entries: fc.array(segment(delimiter).filter((value) => value !== ''), { maxLength: 4 }),
    });
  });

it('prependPathEntries keeps the head, the rest and idempotence', async () => {
  const { prependPathEntries } = await loadOwnBinPath();

  fc.assert(fc.property(input, ({ platform, segments, entries }) => {
    const delimiter = delimiterOf(platform);
    const pathValue = segments.join(delimiter);
    const result = prependPathEntries(pathValue, entries, platform);
    const head = [...new Set(entries)];

    expect(prependPathEntries(result, entries, platform)).toBe(result);
    if (head.length === 0) {
      expect(result).toBe(pathValue);
      return;
    }
    const parts = result.split(delimiter);
    expect(parts.slice(0, head.length)).toEqual(head);
    for (const entry of head) expect(parts.filter((part) => part === entry)).toHaveLength(1);
    // Only the empty string has no segments; `:` has two empty ones.
    const original = pathValue === '' ? [] : pathValue.split(delimiter);
    expect(parts.slice(head.length)).toEqual(original.filter((part) => !head.includes(part)));
  }), {
    numRuns: 1000,
    examples: [
      [{ platform: 'linux', segments: [], entries: ['/own'] }],
      [{ platform: 'linux', segments: ['', ''], entries: ['/own'] }],
      [{ platform: 'linux', segments: ['a', '/own', '', '/own'], entries: ['/own', '/own'] }],
      [{ platform: 'win32', segments: ['a', '', 'C:\\own'], entries: ['C:\\own'] }],
      [{ platform: 'linux', segments: ['a', '', 'a'], entries: [] }],
    ],
  });
});
