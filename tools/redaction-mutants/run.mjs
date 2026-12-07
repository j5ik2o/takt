#!/usr/bin/env node
// Applies each mutant of docs/design/redaction-rewrite.md 9 to a temporary copy of the tree and runs
// P10, P7 and P8 on it. Prints one table. Exits 0 only when the unchanged copy passes all three and
// every mutant fails at least one; a mutant without a patch is "未定義" and fails the run.
//
//   node tools/redaction-mutants/run.mjs [--only <name>] [--runs <n>]
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { MUTANTS } from './mutants.mjs';

const root = resolve(import.meta.dirname, '../..');
const { values: options } = parseArgs({ options: { only: { type: 'string' }, runs: { type: 'string', default: '400' } } });
const selected = options.only === undefined ? MUTANTS : MUTANTS.filter(({ name }) => name === options.only);
if (selected.length === 0) throw new Error(`unknown mutant: ${options.only}`);
const patchOf = (name) => join(root, 'src/__tests__/mutants', `${name}.patch`);
const PROPERTIES = ['P10', 'P7', 'P8'];
const PROBE = 'src/__tests__/sensitive-mutant-probe.pbt.test.ts';

function copyTree() {
  const copy = mkdtempSync(join(tmpdir(), 'takt-mutant-'));
  const wanted = readdirSync(root).filter((name) => /^(?:src|scripts|package\.json|tsconfig.*\.json|vitest\..*)$/u.test(name));
  for (const name of wanted) cpSync(join(root, name), join(copy, name), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));
  return copy;
}

/** 'pass', 'fail' (a counterexample) or 'error' (the property did not run to a verdict) per property. */
function measure(patch) {
  const copy = copyTree();
  try {
    if (patch !== undefined) {
      const applied = spawnSync('git', ['apply', patch], { cwd: copy, encoding: 'utf8' });
      if (applied.status !== 0) return { note: `patch が当たらない: ${applied.stderr.trim().split('\n')[0]}` };
    }
    const report = join(copy, 'report.json');
    const run = spawnSync(join(root, 'node_modules/.bin/vitest'), [
      'run', '--config', 'vitest.config.unit.parallel.ts', PROBE, '--reporter=json', `--outputFile=${report}`,
    ], { cwd: copy, encoding: 'utf8', env: { ...process.env, TAKT_MUTANT_PROBE: '1', TAKT_PBT_NUM_RUNS: options.runs } });
    if (!existsSync(report)) return { note: `vitest が結果を出さない (exit ${run.status})` };
    const tests = JSON.parse(readFileSync(report, 'utf8')).testResults.flatMap((file) => file.assertionResults);
    return Object.fromEntries(PROPERTIES.map((property) => {
      const test = tests.find(({ title }) => title === property);
      if (test?.status === 'passed') return [property, 'pass'];
      const message = test?.status === 'failed' ? test.failureMessages.join('\n') : '';
      // A mutant that only crashes proves nothing about the property.
      const counterexample = message.includes('Property failed') && !/\b(?:Reference|Type|Syntax|Range)Error\b/u.test(message);
      return [property, counterexample ? 'fail' : 'error'];
    }));
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

const row = (cells) => `| ${cells.join(' | ')} |`;
const cellsOf = (result) => PROPERTIES.map((property) => result[property] ?? '-');
console.log(row(['変異', '外すもの', '設計が落とす性質', ...PROPERTIES, '判定']));
console.log(row(Array(7).fill('---')));

let ok = true;
const defined = selected.filter(({ name }) => existsSync(patchOf(name)));
if (defined.length > 0) {
  const base = measure(undefined);
  const clean = PROPERTIES.every((property) => base[property] === 'pass');
  console.log(row(['(変異なし)', '-', '-', ...cellsOf(base), clean ? 'ok' : `基準が通らない ${base.note ?? ''}`]));
  if (!clean) process.exit(1);
}
for (const { name, change, expected, quint } of selected) {
  const label = quint === false ? `${name}（台の呼び名）` : name;
  if (!defined.some((mutant) => mutant.name === name)) {
    ok = false;
    console.log(row([label, change, expected, '-', '-', '-', '未定義']));
    continue;
  }
  const result = measure(patchOf(name));
  const broken = result.note !== undefined || PROPERTIES.some((property) => result[property] === 'error');
  const caught = PROPERTIES.some((property) => result[property] === 'fail');
  ok &&= caught && !broken;
  const verdict = broken ? `エラー ${result.note ?? ''}` : caught ? '落ちた' : '生き残り';
  console.log(row([label, change, expected, ...cellsOf(result), verdict]));
}
process.exit(ok ? 0 : 1);
