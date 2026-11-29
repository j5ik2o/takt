import { resolve } from 'node:path';
import { ESLint, RuleTester } from 'eslint';
import { expect, it } from 'vitest';

const id = 'takt/recursive-removal-through-gate';
const eslint = new ESLint();
const clone = 'src/infra/task/clone.ts';
const snippets = [
  "import {rmSync} from 'node:fs'; rmSync(task.worktreePath, { recursive: true, force: true })",
  "import {rmSync} from 'fs'; rmSync(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })",
  ...['root', 'worktreePath', 'runPath'].map(path => `import {rm} from 'node:fs/promises'; await rm(${path}, { recursive: true, force: true })`),
  "import {rmSync as zap} from 'node:fs'; zap(p, {recursive:true})",
  "import fs from 'fs'; fs.promises.rm(p, {recursive:true})",
  "import {promises} from 'fs'; promises.rm(p, {recursive:true})",
  "import * as fsp from 'node:fs/promises'; const {rm} = fsp; rm(p, {recursive:true})",
  "import * as fs from 'fs'; fs['rmSync'](p, {recursive:true})",
  "import fs from 'node:fs'; fs[name](p, opts)",
  "import fs from 'node:fs'; fs.rmSync(p, opts)",
  "import fs from 'node:fs'; fs.rmSync(p, {...opts})",
  "import {execFileSync} from 'child_process'; execFileSync('rm', ['-rf', p])",
  "import {execFile} from 'child_process'; execFile('sh', ['-c','rm -rf x'])",
  "import {spawnSync} from 'node:child_process'; spawnSync('bash', ['-c','rm --recursive x'])",
  "import {execSync} from 'node:child_process'; execSync('rm -R x')",
  "import {execSync} from 'node:child_process'; execSync(`rm -fr ${p}`)",
  "import {rimraf} from 'rimraf'",
];

async function reports(source: string, filePath = 'src/features/tasks/list/taskDeleteActions.ts') {
  const [result] = await eslint.lintText(source, { filePath });
  expect(result!.fatalErrorCount).toBe(0);
  return result!.messages.filter(message => message.ruleId === id);
}

it.each(snippets)('reports recursive removal in %s', async code => {
  expect(await reports(code)).not.toHaveLength(0);
});

it('checks JavaScript modules under src', async () => {
  expect(await reports(snippets[0]!, 'src/infra/deepseek-harness/runtime-state-lock.mjs')).not.toHaveLength(0);
});

const remove = "fs.rmSync(p, {recursive:true})";
it.each([
  ['second removal', `function removeFreshCloneTree(p) { ${remove}; ${remove} }`],
  ['another function', `function removeFreshCloneTree(p) { ${remove} } function other(p) { ${remove} }`],
  ['anonymous function', `[p].forEach(p => { ${remove} })`],
  ['calling fresh removal elsewhere', 'function other(p) { removeFreshCloneTree(p) }'],
  ...['retireClone', 'retireWorkerWorkspace'].flatMap(name =>
    ['fs.unlinkSync(p)', 'fs.rmSync(p)', 'removeCloneMeta(p, branch)', 'removeFreshCloneTree(p)', remove]
      .map(statement => [`${name} calls ${statement}`, `function ${name}(p) { ${statement} }`])),
])('rejects %s in clone.ts', async (_description, code) => {
  const messages = await reports("import fs from 'node:fs';\n" + code, clone);
  expect(messages.some(message => message.line === 2)).toBe(true);
});

it.each(['rmSync(path, {force:true})', 'unlinkSync(path)', 'rmdirSync(dir)'])('permits %s', async call => {
  expect(await reports("import {rmSync,unlinkSync,rmdirSync} from 'node:fs'; " + call)).toEqual([]);
});

it('enables the rule for production sources and matches every allowed removal count', async () => {
  const config = await eslint.calculateConfigForFile(clone);
  expect(config.rules[id]?.[0]).toBe(2);
  const results = await eslint.lintFiles(['src/**/*.{ts,tsx,mts,mjs,js}']);
  expect(results.flatMap(result => result.messages.filter(message => message.ruleId === id))).toEqual([]);
});

it.each([
  ['removeCloneMeta as removeCloneMetaFile', 'removeCloneMetaFile', true],
  ['loadCloneMeta', 'loadCloneMeta', false],
] as const)('checks the %s import in retireClone', async (binding, local, forbidden) => {
  const source = [
    "import fs from 'node:fs';",
    `import { ${binding} } from './clone-meta.js';`,
    'function removeFreshCloneTree(p) { fs.rmSync(p, {recursive: true}) }',
    `function retireClone(p, branch) { ${local}(p, branch) }`,
  ].join('\n');
  const messages = await reports(source, clone);
  expect(messages.map(message => message.line)).toEqual(forbidden ? [4] : []);
});

it('rejects a stale allowance after the only removal in the fresh clone helper disappears', async () => {
  const code = "import fs from 'node:fs'; function removeFreshCloneTree(p) { fs.statSync(p) }";
  expect(await reports(code, clone)).not.toHaveLength(0);
});

it('checks the registered rule with ordinary and recursive calls in RuleTester', async () => {
  const config = await eslint.calculateConfigForFile(clone);
  const rule = config.plugins.takt?.rules?.['recursive-removal-through-gate'];
  expect(rule).toBeDefined();
  class InlineRuleTester extends RuleTester {
    static describe = (_name: string, run: () => void) => run();
    static it = InlineRuleTester.describe;
  }
  const filename = resolve('src/features/tasks/list/lint-fixture.js');
  new InlineRuleTester().run(id, rule, {
    valid: [{ filename, code: "import {unlinkSync} from 'node:fs'; unlinkSync(path)" }],
    invalid: [{ filename, code: snippets[0]!, errors: 1 }],
  });
});
