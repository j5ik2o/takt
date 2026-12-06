// Dimension 12' (design 8.1): what ToolActivityDisplay writes to standard output, counted by input position.
//
// Every character of a secret occurrence gets a tag character that names its position in the normalized input.
// The implementation under test always reads the real text; only what it returns to the display is tagged, from the
// ranges of each commit, preview and known-value masking. After the run the tags are mapped back to the real
// characters and the lines must equal an untagged run of the same display, line for line. A tag that cannot be
// placed, a known-value masking whose text cannot be located, or a divergence stops the gate as a rig error.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setDisplayContext, type DisplayRedactor } from './display-hooks.js';
import { RigError, printCommit, type Commit, type GateStream, type Impl, type Range } from './impl.js';
import { count, maskWithPositions, occurrences, positionWindows, windows } from './leak.js';
import { WORK } from './work.js';

type DisplayEvent = { type: string; data: Record<string, unknown> };
interface ToolActivityDisplay {
  handle(event: DisplayEvent): unknown;
  flush(): void;
}
export interface DisplayModules {
  Display: new (mode: 'compact' | 'expanded', quiet: boolean, writeLine: (line: string) => void, showStarts: boolean) => ToolActivityDisplay;
  setLimits(on: boolean): void;
  normalize(text: string): string;
  boundedValues(): unknown;
}

export async function loadDisplay(): Promise<DisplayModules> {
  const shared = join(WORK, 'display/src/shared');
  const load = (file: string) => import(pathToFileURL(join(shared, file)).href);
  const ui = await load('ui/ToolActivityDisplay.ts');
  const presentation = await load('tool-activity/presentation.ts');
  const sanitize = await load('tool-activity/sanitize.ts');
  const facade = await load('utils/sensitiveText.orig.ts');
  return {
    Display: ui.ToolActivityDisplay,
    setLimits: presentation.setGateDisplayLimits,
    normalize: sanitize.normalizeToolResultText,
    boundedValues: facade.createBoundedSensitiveValues,
  };
}

export type FlushPattern = 'NF' | 'FEnr' | 'AB';
export type DisplayRun = { readonly mode: 'compact' | 'expanded'; readonly flush: FlushPattern; readonly upto: number };
export type Origin = 'commit' | 'preview' | 'known';

// Characters the display writes on its own: a tag must never be one of them.
const DECORATION =
  '[tool] Bash Ran run [running @0123456789] ✓✗│ (ms) [success] [failure] Tool output: [output truncated; more available] ' +
  'Unknown error ... [input truncated] [name truncated] [REDACTED] [structured output omitted] Bash output: [running]';

/** Tag characters per pass. Every pass tags at most one alphabet's worth of positions; the others stay real text. */
function tagPasses(full: string, positions: number[]): Map<number, string>[] {
  const used = new Set(full + DECORATION);
  const alphabet: string[] = [];
  for (let c = 33; c <= 126; c++) {
    const ch = String.fromCharCode(c);
    if (!used.has(ch)) alphabet.push(ch);
  }
  for (const p of positions) {
    if (full.charCodeAt(p) > 126) throw new RigError('a secret character is not ASCII: a 1-byte tag would change the byte limits');
  }
  // A line end or a space steers the display (line splitting, trimming); those positions stay untagged and unseen.
  positions = positions.filter((p) => full.charCodeAt(p) > 32);
  if (positions.length > 0 && alphabet.length === 0) throw new RigError('no tag character is free in this input');
  const passes: Map<number, string>[] = [];
  for (let i = 0; i < positions.length; i += alphabet.length) {
    passes.push(new Map(positions.slice(i, i + alphabet.length).map((p, k) => [p, alphabet[k]!])));
  }
  return passes;
}

class Tagging {
  readonly back = new Map<string, number>();
  readonly origins = new Map<number, Set<Origin>>();
  constructor(readonly full: string, readonly tagAt: ReadonlyMap<number, string>, readonly secrets: readonly string[]) {
    for (const [p, ch] of tagAt) this.back.set(ch, p);
  }

  /** The masking of `text` (which sits at `offset` in the full input), with the shown secret characters tagged. */
  mask(impl: Impl, text: string, offset: number, ranges: readonly Range[], origin: Origin): string {
    const { out, from } = maskWithPositions(text, ranges);
    if (out !== impl.mask(text, ranges)) throw new RigError("the rig's masking differs from the implementation's");
    let tagged = '';
    for (let i = 0; i < out.length; i++) {
      const p = from[i]! < 0 ? -1 : offset + from[i]!;
      const tag = p < 0 ? undefined : this.tagAt.get(p);
      if (tag === undefined) {
        tagged += out[i];
        continue;
      }
      if (this.full[p] !== out[i]) throw new RigError('a commit is not where the rig placed it in the input');
      tagged += tag;
      let set = this.origins.get(p);
      if (set === undefined) this.origins.set(p, (set = new Set()));
      set.add(origin);
    }
    return tagged;
  }

  /** Where `text` sits in the full input, or undefined when it holds no tagged position. */
  locate(text: string): number | undefined {
    if (text === this.full) return 0;
    const at = this.full.indexOf(text);
    const overlapsTag = (start: number) => [...this.tagAt.keys()].some((p) => p >= start && p < start + text.length);
    if (at >= 0) {
      if (this.full.indexOf(text, at + 1) < 0) return at;
      for (let a = at; a >= 0; a = this.full.indexOf(text, a + 1)) {
        if (overlapsTag(a)) throw new RigError('a masked text occurs twice in the input over a tagged position');
      }
      return undefined;
    }
    for (const secret of this.secrets) {
      for (const w of windows(secret)) if (text.includes(w)) throw new RigError('a masked text holds a secret the rig cannot place');
    }
    return undefined;
  }

  untag(line: string): string {
    let out = '';
    for (const ch of line) {
      const p = this.back.get(ch);
      out += p === undefined ? ch : this.full[p]!;
    }
    return out;
  }
}

function redactor(impl: Impl, d: DisplayModules, tagging: Tagging | undefined): DisplayRedactor {
  const stream: GateStream = impl.stream();
  let written = '';
  let committed = 0;
  const commit = (c: Commit): string => {
    const offset = committed;
    committed += c.text.length;
    const real = printCommit(impl, c);
    if (tagging === undefined) return real;
    const tagged = tagging.mask(impl, c.text, offset, c.ranges, 'commit');
    return c.joinsPrevious ? tagged.slice('[REDACTED]'.length) : tagged;
  };
  return {
    sensitiveValues: d.boundedValues(),
    write: (text, source, sub) => {
      written += text;
      if (tagging !== undefined && !tagging.full.startsWith(written)) throw new RigError('the display wrote text that is not a prefix of the input');
      return commit(stream.write(text, source, sub));
    },
    flush: (source, sub) => commit(stream.flush(source, sub)),
    preview: (source) => {
      const p = stream.preview(source);
      if (tagging === undefined || p.out === '') return p.out;
      if (p.text !== written.slice(committed)) throw new RigError('the preview text is not the pending tail');
      const tagged = tagging.mask(impl, p.text, committed, p.ranges, 'preview');
      const tail = tagged.slice(tagged.length - p.out.length);
      if (tagging.untag(tail) !== p.out) throw new RigError('the preview output is not the tail of its masking');
      return tail;
    },
  };
}

function drive(d: DisplayModules, writes: readonly string[], run: DisplayRun): string[] {
  const lines: string[] = [];
  const display = new d.Display(run.mode, false, (line) => lines.push(line), true);
  display.handle({ type: 'tool_use', data: { id: 't1', tool: 'Bash', input: { command: 'run' } } });
  for (let i = 0; i <= run.upto; i++) {
    display.handle({ type: 'tool_output', data: { id: 't1', tool: 'Bash', output: writes[i]! } });
    if (run.flush === 'FEnr' || (run.flush === 'AB' && i === run.upto)) display.flush();
  }
  if (run.flush === 'NF') display.handle({ type: 'tool_result', data: { id: 't1', content: writes.join(''), isError: false } });
  return lines;
}

function inContext<T>(impl: Impl, d: DisplayModules, tagging: Tagging | undefined, limits: boolean, f: () => T): T {
  d.setLimits(limits);
  setDisplayContext({
    display: (text) => {
      const out = impl.display(text);
      if (tagging !== undefined) tagging.locate(out);
      return out;
    },
    known: (text, source) => {
      const r = impl.known(text, source);
      if (tagging === undefined) return r.out;
      const offset = tagging.locate(text);
      return offset === undefined ? r.out : tagging.mask(impl, text, offset, r.ranges, 'known');
    },
    redactor: () => redactor(impl, d, tagging),
  });
  try {
    return f();
  } finally {
    setDisplayContext(undefined);
    d.setLimits(true);
  }
}

const stable = (line: string) => line.replace(/@\d+/g, '@T').replace(/\(\d+ ms\)/g, '(T ms)');

/** Input positions the display wrote unhidden in one run, with where each came from. */
export function writtenPositions(
  d: DisplayModules, impl: Impl, writes: readonly string[], secrets: readonly string[], run: DisplayRun, limits: boolean,
): { positions: Set<number>; origins: Map<number, Set<Origin>>; lines: string[] } {
  const full = d.normalize(writes.join(''));
  const positions = new Set<number>();
  const origins = new Map<number, Set<Origin>>();
  const all = [...new Set(occurrences(full, secrets).flatMap(({ at, secret }) => [...Array(secret.length).keys()].map((k) => at + k)))];
  const real = inContext(impl, d, undefined, limits, () => drive(d, writes, run));
  for (const tagAt of tagPasses(full, all.sort((a, b) => a - b))) {
    const tagging = new Tagging(full, tagAt, secrets);
    const lines = inContext(impl, d, tagging, limits, () => drive(d, writes, run));
    if (lines.length !== real.length || lines.some((line, i) => stable(tagging.untag(line)) !== stable(real[i]!))) {
      throw new RigError(`the tagged display diverged from the real one (${run.mode} ${run.flush}@${run.upto})`);
    }
    for (const line of lines) for (const ch of line) {
      const p = tagging.back.get(ch);
      if (p !== undefined) positions.add(p);
    }
    for (const [p, set] of tagging.origins) if (positions.has(p)) origins.set(p, set);
  }
  return { positions, origins, lines: real };
}

export function displayRuns(writeCount: number, abMax: number): DisplayRun[] {
  const runs: DisplayRun[] = [];
  for (const mode of ['compact', 'expanded'] as const) {
    runs.push({ mode, flush: 'NF', upto: writeCount - 1 }, { mode, flush: 'FEnr', upto: writeCount - 1 });
    if (writeCount <= abMax) for (let k = 0; k < writeCount; k++) runs.push({ mode, flush: 'AB', upto: k });
  }
  return runs;
}

const payload = (lines: readonly string[]) => lines.map((l) => (l.startsWith('  │ ') ? l.slice(4) : l)).join('');

/** READ-1's count (1): production limits on both sides, marker windows in the concatenated output (a record only). */
export function countOneMore(secrets: readonly string[], input: string, base: readonly string[], candidate: readonly string[]): boolean {
  const b = payload(base), c = payload(candidate);
  for (const secret of secrets) {
    for (const w of windows(secret)) {
      const occ = count(input, w);
      if (Math.min(count(c, w), occ) > Math.min(count(b, w), occ)) return true;
    }
  }
  return false;
}

export type StdoutVerdict = {
  /** Window keys the candidate wrote (with or without limits) that base (without limits) did not. */
  readonly extra: string[];
  readonly origins: Set<Origin>;
  /** The (1) record: production limits on both sides. */
  readonly countOne: boolean;
  /** Windows base wrote with limits off but not with them on: the push-out of READ-1's (a). */
  readonly pushedOut: number;
};

export function compareRun(
  d: DisplayModules, base: Impl, candidate: Impl, writes: readonly string[], secrets: readonly string[], run: DisplayRun,
): StdoutVerdict {
  const full = d.normalize(writes.join(''));
  const wins = positionWindows(full, secrets);
  const b = writtenPositions(d, base, writes, secrets, run, false);
  const bLimited = writtenPositions(d, base, writes, secrets, run, true);
  const cl = writtenPositions(d, candidate, writes, secrets, run, true);
  const cu = writtenPositions(d, candidate, writes, secrets, run, false);
  const written = (s: Set<number>) => new Set(wins.filter((w) => w.every((p) => s.has(p))).map((w) => w.join(',')));
  const bw = written(b.positions);
  const extra = [...new Set([...written(cl.positions), ...written(cu.positions)])].filter((w) => !bw.has(w));
  const origins = new Set<Origin>();
  for (const key of extra) for (const p of key.split(',').map(Number)) {
    for (const o of cl.origins.get(p) ?? cu.origins.get(p) ?? []) origins.add(o);
  }
  const blw = written(bLimited.positions);
  return {
    extra,
    origins,
    countOne: countOneMore(secrets, full, bLimited.lines, cl.lines),
    pushedOut: [...bw].filter((w) => !blw.has(w)).length,
  };
}
