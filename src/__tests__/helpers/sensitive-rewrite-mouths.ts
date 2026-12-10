/**
 * The mouths of the rewrite (docs/design/redaction-rewrite.md 2.5, 3.1 and 5.1), looked up at run
 * time. Before the rewrite they do not exist, so a static import would break the type check and the
 * collection of the whole file; a test asks for one here and fails on an expectation instead.
 */
import { expect } from 'vitest';
import type { SensitiveRange } from '../../shared/utils/sensitive-text.js';
import * as streamModule from '../../shared/utils/sensitive-stream.js';
import { createBoundedSensitiveValues } from '../../shared/utils/sensitive-value.js';
import type { StreamLike, StreamSubject } from './sensitive-stream-harness.js';
import type { BoundedSensitiveValues } from '../../shared/utils/sensitive-value.js';

export interface Finding {
  readonly span: SensitiveRange;
  readonly hidden: SensitiveRange;
  readonly raw: string;
  readonly next?: SensitiveRange;
}

export type ResumeState = { readonly __brand: 'ResumeState' };

export type CloserKind =
  | { readonly kind: 'quote'; readonly quote: '"' | "'" | '\\"' }
  | { readonly kind: 'laterQuote'; readonly quote: string }
  | { readonly kind: 'any' };

export interface OpenConstruct {
  readonly start: number;
  readonly valueStart: number;
  readonly resume: ResumeState;
  readonly closer: CloserKind;
}

export interface ScanResult {
  readonly findings: readonly Finding[];
  readonly ranges: readonly SensitiveRange[];
  readonly values: ReadonlySet<string>;
  readonly open: OpenConstruct | undefined;
  readonly end: ResumeState;
}

export type Scan = (text: string, options?: { prefix?: boolean; from?: ResumeState }) => ScanResult;

/** The export `name` of the module at `specifier`, or undefined while the module or the export is absent. */
export async function exportOf(specifier: string, name: string): Promise<unknown> {
  let loaded: Record<string, unknown>;
  try {
    loaded = await import(/* @vite-ignore */ specifier) as Record<string, unknown>;
  } catch (error) {
    // Only the absence of this module is "not there yet"; a module that fails to load must fail the test.
    const missing = error instanceof Error && /Cannot find module|Failed to (?:load url|resolve)|Does the file exist/u.test(error.message)
      && error.message.includes(specifier.split('/').at(-1)!.replace(/\.js$/u, ''));
    if (missing) return undefined;
    throw error;
  }
  return loaded[name];
}

export async function requireScanner(): Promise<Scan> {
  const scan = await exportOf('../../shared/utils/sensitive-scan.js', 'scanSensitiveText');
  expect(scan, 'scanSensitiveText in shared/utils/sensitive-scan.ts (design 2.5, 3.1)').toBeDefined();
  return scan as Scan;
}

export type KnownValueRanges = (text: string, values: ReadonlySet<string>) => SensitiveRange[];

export async function requireKnownValueRanges(): Promise<KnownValueRanges> {
  const ranges = await exportOf('../../shared/utils/sensitive-scan.js', 'knownValueRanges');
  expect(ranges, 'knownValueRanges in shared/utils/sensitive-scan.ts (design 4)').toBeDefined();
  return ranges as KnownValueRanges;
}

export function requireStreamSubject(): StreamSubject {
  const Stream = (streamModule as Record<string, unknown>).SensitiveTextStream as
    | (new () => StreamLike<BoundedSensitiveValues>)
    | undefined;
  expect(Stream, 'SensitiveTextStream in shared/utils/sensitive-stream.ts (design 5.1)').toBeDefined();
  return {
    create: () => new Stream!(),
    source: (spec) => {
      if (spec.kind === 'none') return undefined;
      if (spec.kind === 'value') return spec.value;
      const values = createBoundedSensitiveValues();
      for (const text of spec.texts) values.collect(text);
      return values;
    },
  };
}
