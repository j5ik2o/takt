/**
 * Model-based testing with Quint. Generates traces of a spec with the bundled Quint CLI
 * (`quint run --mbt --out-itf`) and decodes them, so a test can replay each trace against the
 * implementation. Knows nothing about any particular spec: the caller parses each state.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface QuintTraceRequest {
  readonly spec: string;
  readonly seed: string;
  readonly traces: number;
  readonly maxSteps: number;
  readonly main?: string;
  readonly init?: string;
  readonly step?: string;
  /** Checked while generating; a violation fails the generation. */
  readonly invariant?: string;
}

export interface MbtStep<S> {
  /** The action that produced this state; empty for the initial state. */
  readonly action: string;
  /** Values of the `nondet` bindings that action picked. */
  readonly picks: Readonly<Record<string, unknown>>;
  readonly state: S;
}

const ITF_META_KEYS = new Set(['#meta', 'mbt::actionTaken', 'mbt::nondetPicks']);

/** Decodes an ITF value: bigints to numbers, tuples and sets to arrays, maps to `Map`. */
export function decodeItfValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeItfValue);
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  if ('#bigint' in record) {
    const decoded = Number(record['#bigint']);
    if (!Number.isSafeInteger(decoded)) throw new Error(`ITF bigint out of range: ${String(record['#bigint'])}`);
    return decoded;
  }
  if ('#tup' in record) return (record['#tup'] as unknown[]).map(decodeItfValue);
  if ('#set' in record) return (record['#set'] as unknown[]).map(decodeItfValue);
  if ('#map' in record) {
    return new Map((record['#map'] as Array<[unknown, unknown]>).map(([key, entry]) => [
      decodeItfValue(key),
      decodeItfValue(entry),
    ]));
  }
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, decodeItfValue(entry)]));
}

function decodePicks(raw: unknown): Record<string, unknown> {
  const picks: Record<string, unknown> = {};
  for (const [name, option] of Object.entries((raw ?? {}) as Record<string, { tag: string; value: unknown }>)) {
    if (option.tag === 'Some') picks[name] = decodeItfValue(option.value);
  }
  return picks;
}

function quintCli(): string {
  return createRequire(import.meta.url).resolve('@informalsystems/quint/dist/src/cli.js');
}

/**
 * Generates `traces` traces from a fixed seed and returns them in file order. Each state is
 * passed to `parse` as the record of the spec's variables.
 */
export function generateQuintTraces<S>(
  request: QuintTraceRequest,
  parse: (variables: Record<string, unknown>) => S,
): MbtStep<S>[][] {
  const workDir = mkdtempSync(join(tmpdir(), 'takt-quint-mbt-'));
  try {
    const args = [
      quintCli(),
      'run',
      request.spec,
      '--backend=typescript',
      `--seed=${request.seed}`,
      `--max-samples=${request.traces}`,
      `--n-traces=${request.traces}`,
      `--max-steps=${request.maxSteps}`,
      '--mbt',
      `--out-itf=${join(workDir, 'trace_{seq}.itf.json')}`,
      ...(request.main === undefined ? [] : [`--main=${request.main}`]),
      ...(request.init === undefined ? [] : [`--init=${request.init}`]),
      ...(request.step === undefined ? [] : [`--step=${request.step}`]),
      ...(request.invariant === undefined ? [] : [`--invariant=${request.invariant}`]),
    ];
    const result = spawnSync(process.execPath, args, {
      cwd: workDir,
      encoding: 'utf8',
      env: { ...process.env, QUINT_HOME: join(workDir, 'quint-home') },
      timeout: 120_000,
    });
    if (result.status !== 0) {
      throw new Error(`quint run failed (${String(result.status)}): ${result.stdout}\n${result.stderr}`);
    }
    const files = readdirSync(workDir)
      .filter((name) => /^trace_\d+\.itf\.json$/.test(name))
      .sort((left, right) => Number(left.match(/\d+/)![0]) - Number(right.match(/\d+/)![0]));
    if (files.length !== request.traces) {
      throw new Error(`quint run wrote ${files.length} traces, expected ${request.traces}`);
    }
    return files.map((name) => {
      const itf = JSON.parse(readFileSync(join(workDir, name), 'utf8')) as { states: Array<Record<string, unknown>> };
      return itf.states.map((raw) => {
        const variables = Object.fromEntries(
          Object.entries(raw)
            .filter(([key]) => !ITF_META_KEYS.has(key))
            .map(([key, value]) => [key, decodeItfValue(value)]),
        );
        return {
          action: typeof raw['mbt::actionTaken'] === 'string' ? raw['mbt::actionTaken'] : '',
          picks: decodePicks(raw['mbt::nondetPicks']),
          state: parse(variables),
        };
      });
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
