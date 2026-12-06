// The seven groups of design 8.1: the union of the inputs both comparison rigs used,
// deduplicated by (text, declared secrets). A duplicate is counted in its first family.
import {
  families2103,
  fixedCases,
  families194,
  familiesExtra,
  randomCases,
  sourceCases,
  MARKERS,
} from './cases-rw.js';
import { families as familiesV3, S as S3 } from './cases-v3.js';
import { issueCases } from './issues-cases.js';

export type UCase = { id: string; family: string; writes: string[]; secrets: string[] };

const fam2103 = (id: string): string => {
  if (id.startsWith('read2-')) return '2103-read2(380)';
  if (id.startsWith('keys-')) return '2103-keys(1200)';
  if (id.startsWith('tests-')) return '2103-tests-T1T7W5(960)';
  if (id.startsWith('matrix-')) return '2103-matrix(2853)';
  if (id.startsWith('lottery-')) return '2103-lottery(30000)';
  return '2103-other';
};

const famFixed = (id: string): string => {
  if (id.startsWith('rc-')) return '213-v2-reader-cases';
  if (id.startsWith('c213-')) return '213-v2-c213-writes';
  if (id.startsWith('tA-')) return '194-tableA';
  if (id.startsWith('J-')) return '194-ruleJ-tails';
  if (id.startsWith('K-')) return '215-tableK';
  if (id.startsWith('p-')) return '231-p';
  if (id.startsWith('234-')) return '234-bearer-nl';
  if (id.startsWith('232-')) return '232-user-nl';
  if (id.startsWith('hk')) return 'header-keys-quoted';
  if (id.startsWith('oq-')) return 'outer-quotes';
  if (id.startsWith('iss-')) return '212-218-219-214-shapes';
  return 'fixed-other';
};

const fam194 = (id: string): string => {
  if (id.startsWith('D-')) return '194-D(3120)';
  if (id.startsWith('C-')) return '194-C-FS6p-u(480)';
  if (id.startsWith('E-')) return '194-E-daemon-json-esc(288)';
  if (id.startsWith('KU-')) return '194-KU-seed-curl(36)';
  return '194-other';
};

export const GROUPS = ['2103', 'fixed', '194', 'extra', 'random', 'v3', 'issues'] as const;
export type GroupName = (typeof GROUPS)[number];
export const RANDOM_CASES = 20_000;

export function group(name: GroupName): UCase[] {
  const out: UCase[] = [];
  const push = (family: string, id: string, writes: string[], secrets: string[]) =>
    out.push({ id, family, writes, secrets });
  if (name === '2103') {
    for (const c of families2103()) push(fam2103(c.id), c.id, c.writes, c.secrets);
  } else if (name === 'fixed') {
    for (const c of fixedCases()) push(famFixed(c.id), c.id, c.writes, c.secrets);
    for (const c of sourceCases()) push('known-source-cases', c.id, c.later, c.secrets);
  } else if (name === '194') {
    for (const c of families194()) push(fam194(c.id), c.id, c.writes, c.secrets);
  } else if (name === 'extra') {
    for (const c of familiesExtra()) push('extra-long-closed', c.id, c.writes, c.secrets);
  } else if (name === 'random') {
    for (const c of randomCases(RANDOM_CASES)) push('random-rw-seed(20000)', c.id, c.writes, c.secrets);
  } else if (name === 'v3') {
    for (const [fam, cases] of familiesV3()) {
      for (const c of cases) {
        const text = c.writes.join('');
        const secrets: string[] = [];
        if (text.includes(S3)) secrets.push(S3);
        if (text.includes('ZQ24ZQ')) secrets.push('ZQ24ZQ');
        push(`v3-${fam}`, `${fam}#${out.length}`, c.writes, secrets);
      }
    }
  } else {
    for (const c of issueCases()) push(c.issue, c.id, c.writes, c.secrets);
  }
  return out;
}

/** Deduplicate by (text, secrets); the first family keeps the case. */
export function dedupe(cases: UCase[]): { cases: UCase[]; dropped: number; perFamilyDropped: Record<string, number> } {
  const seen = new Set<string>();
  const kept: UCase[] = [];
  const perFamilyDropped: Record<string, number> = {};
  for (const c of cases) {
    const key = c.writes.join('') + '\u0000' + [...c.secrets].sort().join('\u0001');
    if (seen.has(key)) {
      perFamilyDropped[c.family] = (perFamilyDropped[c.family] ?? 0) + 1;
      continue;
    }
    seen.add(key);
    kept.push(c);
  }
  return { cases: kept, dropped: cases.length - kept.length, perFamilyDropped };
}

/** Every input of the gate: each group deduplicated on its own (117,817 inputs, design 2.3). */
export function gateCases(): UCase[] {
  return GROUPS.flatMap((name) => dedupe(group(name)).cases);
}

export { MARKERS, S3 };
