import { describe, expect, it } from 'vitest';
import { familyLottery, randomCases } from '../../tools/redaction-gate/inputs/cases-rw.js';
import { families as familiesV3 } from '../../tools/redaction-gate/inputs/cases-v3.js';
import { gateCases } from '../../tools/redaction-gate/inputs/index.js';
import { maskAll, mutant, MUTANTS } from '../../tools/redaction-gate/lib/controls.js';
import { oneShotDims, previewCoversFlush, streamDims, trace } from '../../tools/redaction-gate/lib/dims.js';
import { executionDims } from '../../tools/redaction-gate/lib/execution.js';
import { previewTail, type Commit, type GateStream, type Impl } from '../../tools/redaction-gate/lib/impl.js';
import { maskWithPositions, positionWindows } from '../../tools/redaction-gate/lib/leak.js';
import { maskSensitiveRanges, sanitizeSensitiveText, sensitiveTextRanges } from '../shared/utils/sensitive-text.js';

const S = ['Zq', '24', 'Zq'].join('');

/** A line-committing stream over the current display ranges: enough to drive the gate's comparisons. */
function lineImpl(): Impl {
  const ranges = (text: string) => sensitiveTextRanges(text, new Set());
  const stream = (): GateStream => {
    let pending = '';
    const take = (end: number): Commit => {
      const text = pending.slice(0, end);
      pending = pending.slice(end);
      return { text, ranges: ranges(text) };
    };
    return {
      write: (text) => {
        pending += text;
        return take(pending.lastIndexOf('\n') + 1);
      },
      flush: () => take(pending.length),
      preview: () => {
        const r = ranges(pending);
        return { out: pending === '' ? '' : previewTail(maskSensitiveRanges(pending, r)), text: pending, ranges: r };
      },
    };
  };
  return {
    name: 'lines',
    display: (text) => sanitizeSensitiveText(text, []),
    known: (text) => ({ out: maskSensitiveRanges(text, ranges(text)), ranges: ranges(text) }),
    ranges: (text) => ranges(text),
    mask: maskSensitiveRanges,
    stream,
    textStream: stream,
    publicRedactor: () => {
      throw new Error('not used');
    },
    setExecutionSecrets: () => true,
  };
}

const inputs = [
  { writes: [`password=${S}\nok ${S}\n`], secrets: [S] },
  { writes: [`token: ${S}`, ' end\nnext'], secrets: [S] },
  { writes: [`--password='a\n`, `${S}\n`], secrets: [S] },
];

describe('redaction gate rig', () => {
  it('builds the inputs and distinct counts of design 2.3 and 8.2 from fixed seeds', () => {
    expect(gateCases()).toHaveLength(117_817);
    expect(new Set(randomCases(20_000).map((c) => c.writes.join(''))).size).toBe(20_000);
    expect(new Set(familyLottery(30_000).map((c) => c.text)).size).toBe(29_976);
    const v3 = familiesV3();
    expect(new Set(v3.get('random-20261128')!.map((c) => c.writes.join(''))).size).toBe(19_853);
    expect(new Set(v3.get('random-20261129')!.map((c) => c.writes.join(''))).size).toBe(19_896);
    expect(randomCases(50)).toEqual(randomCases(50));
  });

  it('masks with positions exactly as the product masks', () => {
    for (const { writes } of inputs) {
      const text = writes.join('');
      const r = sensitiveTextRanges(text, new Set());
      const { out, from } = maskWithPositions(text, r);
      expect(out).toBe(maskSensitiveRanges(text, r));
      for (let i = 0; i < out.length; i++) if (from[i]! >= 0) expect(out[i]).toBe(text[from[i]!]);
    }
    expect(positionWindows(`a ${S} ${S}`, [S])).toHaveLength(6);
  });

  it('finds no leak between an implementation and itself, and none in maskAll', () => {
    const impl = lineImpl();
    for (const c of inputs) {
      expect(oneShotDims(impl, impl, c)).toEqual([]);
      expect(streamDims(impl, impl, c).gates).toEqual([]);
      expect(oneShotDims(impl, maskAll(impl), c)).toEqual([]);
      expect(streamDims(impl, maskAll(impl), c).gates).toEqual([]);
      expect(executionDims(maskAll(impl), c)).toEqual([]);
    }
  });

  it('turns each mutant red on the dimensions of the entry point it breaks', () => {
    const impl = lineImpl();
    const red = (name: (typeof MUTANTS)[number]) => {
      const m = mutant(impl, name);
      return new Set(inputs.flatMap((c) => [...oneShotDims(impl, m, c), ...streamDims(impl, m, c).gates]));
    };
    expect([...red('display-shows')]).toContain('1.display');
    expect([...red('known-shows')]).toEqual(expect.arrayContaining(['2.known', '3.knownEmpty']));
    expect([...red('ranges-empty')]).toContain('4.ranges');
    expect([...red('commit-shows')]).toContain('6.given');
    expect([...red('text-stream-shows')]).toContain('6.given.textStream');
    expect([...red('preview-shows')].some((k) => k.startsWith('12.screen') || k.startsWith('13.previewCoversFlush'))).toBe(true);
    expect([...red('preview-changes-commit')].some((k) => k.startsWith('13.previewChangesCommit'))).toBe(true);
  });

  it('sees S-preview break when a preview hides less than flushing would', () => {
    const m = mutant(lineImpl(), 'preview-shows');
    const writes = [`token: ${S}`];
    expect(previewCoversFlush(m, writes, trace(m, m.stream, writes, true).previews)).toBe(false);
  });

  it('counts an execution secret the implementation does not hide', () => {
    expect(executionDims(lineImpl(), { writes: ['run qzv8Lk3Jp now\n'], secrets: ['qzv8Lk3Jp'] })).toContain('14.display');
  });
});
