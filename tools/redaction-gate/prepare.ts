// Builds the trees the gate runs on, under tools/redaction-gate/.work (not committed):
//   impl/base       `git archive` of e626fcce3 (the frozen "before")
//   impl/candidate  a copy of the working tree's src/shared (or `git archive` of --candidate-rev)
//   impl/<name>     `git archive` of each --tree name=rev
//   display        a copy of the working tree's src/shared whose ToolActivityDisplay runs the implementation under test
// Each tree gets the hooks of design 8.1 (what each preview and known-value masking hid, by range), inserted at exact
// anchors. A missing anchor stops the script: the gate never runs on a tree it could not instrument.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORK } from './lib/work.js';

export const BASE_REV = 'e626fcce319bd8083bbdaed706300bb1b238638d';
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: HERE, encoding: 'utf8' }).trim();

function archive(rev: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  const tar = execFileSync('git', ['archive', '--format=tar', rev, 'src/shared'], { cwd: ROOT, maxBuffer: 1 << 30 });
  execFileSync('tar', ['-x', '-C', dest], { input: tar });
}

function copyWorktree(dest: string): void {
  mkdirSync(join(dest, 'src'), { recursive: true });
  cpSync(join(ROOT, 'src/shared'), join(dest, 'src/shared'), { recursive: true });
}

function patchOneOf(file: string, variants: readonly (readonly [anchor: string, replacement: string])[]): void {
  const text = readFileSync(file, 'utf8');
  let matched: { at: number; anchor: string; replacement: string } | undefined;
  for (const [anchor, replacement] of variants) {
    const at = text.indexOf(anchor);
    if (at < 0) continue;
    if (text.indexOf(anchor, at + 1) >= 0 || matched !== undefined) {
      throw new Error(`${file}: expected exactly one anchor match across variants\n${anchor}`);
    }
    matched = { at, anchor, replacement };
  }
  if (matched === undefined) {
    throw new Error(`${file}: none of the expected anchors matched\n${variants.map(([anchor]) => anchor).join('\n---\n')}`);
  }
  writeFileSync(file, text.slice(0, matched.at) + matched.replacement + text.slice(matched.at + matched.anchor.length));
}

function patch(file: string, anchor: string, replacement: string): void {
  patchOneOf(file, [[anchor, replacement]]);
}

const EMIT = '(globalThis as { __REDACTION_GATE_EMIT?: unknown[] }).__REDACTION_GATE_EMIT?.push';

/** The hooks of the current stream (the frozen copy of 337062193's stream) and of the known-value masking. */
function instrumentRedaction(tree: string): void {
  const utils = join(tree, 'src/shared/utils');
  patch(
    join(utils, 'sensitive-stream.ts'),
    '    return sliceUtf8(maskSensitiveRanges(text, ranges), 0, SENSITIVE_PREVIEW_BYTES, true).content;',
    `    ${EMIT}({ kind: 'preview', text, ranges });\n` +
      '    return sliceUtf8(maskSensitiveRanges(text, ranges), 0, SENSITIVE_PREVIEW_BYTES, true).content;',
  );
  patchOneOf(join(utils, 'sensitive-text.ts'), [
    [
      '  return maskSensitiveRanges(text, [\n    ...displayRanges(text, display),\n' +
        '    ...occurrences.flatMap((occurrence) => occurrence.ranges),\n    ...composed,\n  ]);',
      '  const gateRanges = [\n    ...displayRanges(text, display),\n' +
        '    ...occurrences.flatMap((occurrence) => occurrence.ranges),\n    ...composed,\n  ];\n' +
        `  ${EMIT}({ kind: 'known', text, ranges: gateRanges });\n` +
        '  return maskSensitiveRanges(text, gateRanges);',
    ],
    [
      '  return e626.maskSensitiveRanges(text, [\n    ...displayRanges(text),\n' +
        '    ...occurrences.flatMap((occurrence) => occurrence.ranges),\n    ...composed,\n' +
        '    ...executionSecretRanges(text, getExecutionSecrets()),\n  ]);',
      '  const gateRanges = [\n    ...displayRanges(text),\n' +
        '    ...occurrences.flatMap((occurrence) => occurrence.ranges),\n    ...composed,\n' +
        '    ...executionSecretRanges(text, getExecutionSecrets()),\n  ];\n' +
        `  ${EMIT}({ kind: 'known', text, ranges: gateRanges });\n` +
        '  return e626.maskSensitiveRanges(text, gateRanges);',
    ],
  ]);
}

/** ToolActivityDisplay with its redaction entry points routed to the rig, and its output limits switchable. */
function instrumentDisplay(tree: string): void {
  const facade = join(tree, 'src/shared/utils/sensitiveText.ts');
  renameSync(facade, join(tree, 'src/shared/utils/sensitiveText.orig.ts'));
  writeFileSync(
    facade,
    [
      "export * from './sensitiveText.orig.js';",
      `import { displayHooks } from ${JSON.stringify(join(HERE, 'lib/display-hooks.ts'))};`,
      'export const sanitizeSensitiveText = (text: string): string => displayHooks().display(text);',
      'export const sanitizeSensitiveTextWithKnownValues = (text: string, source: unknown): string => displayHooks().known(text, source);',
      'export const createSensitiveTextStreamRedactor = () => displayHooks().redactor();',
      '',
    ].join('\n'),
  );
  const presentation = join(tree, 'src/shared/tool-activity/presentation.ts');
  patch(presentation, 'export const COMPACT_RESULT_LINES = 3;', 'export let COMPACT_RESULT_LINES = 3;');
  patch(presentation, 'export const COMPACT_RESULT_BYTES = 1024;', 'export let COMPACT_RESULT_BYTES = 1024;');
  patch(presentation, 'export const CI_RESULT_LINES = 80;', 'export let CI_RESULT_LINES = 80;');
  patch(
    presentation,
    'export const CI_RESULT_BYTES = 16 * 1024;',
    'export let CI_RESULT_BYTES = 16 * 1024;\n' +
      'export function setGateDisplayLimits(on: boolean): void {\n' +
      '  COMPACT_RESULT_LINES = on ? 3 : 1e9; COMPACT_RESULT_BYTES = on ? 1024 : 1e12;\n' +
      '  CI_RESULT_LINES = on ? 80 : 1e9; CI_RESULT_BYTES = on ? 16 * 1024 : 1e12;\n}',
  );
}

export function prepare(options: { candidateRev?: string; trees?: Record<string, string> } = {}): void {
  rmSync(WORK, { recursive: true, force: true });
  const base = join(WORK, 'impl/base');
  archive(BASE_REV, base);
  instrumentRedaction(base);
  const candidate = join(WORK, 'impl/candidate');
  if (options.candidateRev === undefined) copyWorktree(candidate);
  else archive(options.candidateRev, candidate);
  instrumentRedaction(candidate);
  // Extra trees, for example the candidate without one optimisation for `speed.ts pair` (design 8.3, 5.3-4).
  for (const [name, rev] of Object.entries(options.trees ?? {})) {
    archive(rev, join(WORK, 'impl', name));
    instrumentRedaction(join(WORK, 'impl', name));
  }
  const display = join(WORK, 'display');
  copyWorktree(display);
  instrumentDisplay(display);
  writeFileSync(join(WORK, 'prepared.json'), JSON.stringify({ base: BASE_REV, candidate: options.candidateRev ?? 'worktree' }));
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--candidate-rev');
  const trees: Record<string, string> = {};
  process.argv.forEach((a, i) => {
    if (a !== '--tree') return;
    const [name, rev] = (process.argv[i + 1] ?? '').split('=');
    if (!name || !rev || name === 'base' || name === 'candidate') throw new Error('--tree takes name=rev (not base or candidate)');
    trees[name] = rev;
  });
  prepare({ candidateRev: at >= 0 ? process.argv[at + 1] : undefined, trees });
  if (!existsSync(join(WORK, 'prepared.json'))) throw new Error('prepare did not finish');
  console.log(`prepared ${WORK}`);
}
