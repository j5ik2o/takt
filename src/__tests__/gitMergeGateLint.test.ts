import { ESLint } from 'eslint';
import { expect, it } from 'vitest';

const RULE_ID = 'takt/git-merge-through-gate';
const eslint = new ESLint();

async function reports(source: string, filePath = 'src/features/tasks/list/taskSyncAction.ts') {
  const [result] = await eslint.lintText(source, { filePath });
  expect(result!.fatalErrorCount).toBe(0);
  return result!.messages.filter((message) => message.ruleId === RULE_ID);
}

it.each([
  "import { execFileSync } from 'node:child_process'; execFileSync('git', ['merge', 'origin/main']);",
  "import { execFileSync } from 'node:child_process'; execFileSync('git', ['merge', '--no-edit', branch]);",
  "import { execFileSync } from 'node:child_process'; execFileSync('git', ['merge', '--squash', branch]);",
  "import { execFileSync } from 'node:child_process'; execFileSync('git', ['merge', '--abort']);",
  "const git = (args: string[]) => args; git(['merge', '--ff', '--no-edit', 'main']);",
  "import { execSync } from 'node:child_process'; execSync('git merge origin/main');",
  "import { exec } from 'node:child_process'; exec(`git -C ${dir} merge main`);",
  "import { execFileSync } from 'node:child_process'; const args = ['merge', '--ff', branch]; execFileSync('git', args);",
  "const git = (args: string[]) => args; const args = ['merge', '--no-edit', 'main']; git(args);",
  "import { execFileSync } from 'node:child_process'; execFileSync('git', ['-C', dir, 'merge', 'main']);",
  "import { execFileSync } from 'node:child_process'; execFileSync('git', ['-c', 'merge.ff=true', '--no-pager', 'merge', 'main']);",
  "import { execFileSync } from 'node:child_process'; const args = ['-C', dir, 'merge', 'main']; execFileSync('git', args);",
  "import { execSync } from 'node:child_process'; execSync('cd repo && git -c core.x=merge merge main');",
  `execSync('git -C "work tree" merge main');`,
  `execSync('git -C "work & tree" merge main');`,
  `execSync('env LC_ALL=C command git merge main');`,
  `execSync('echo "$(git merge main)"');`,
  "import { execFileSync } from 'node:child_process'; function run() { execFileSync('git', args); } const args = ['merge', 'main']; run();",
])('rejects direct git merge outside gate: %s', async (code) => {
  expect(await reports(code)).not.toHaveLength(0);
});

it('allows merge args inside src/infra/task/git-merge-gate.ts while rejecting the same call outside', async () => {
  const code = "import { execFileSync } from 'node:child_process'; execFileSync('git', ['merge', '--ff', '--no-edit', 'main']);";
  expect(await reports(code)).not.toHaveLength(0);
  expect(await reports(code, 'src/infra/task/git-merge-gate.ts')).toEqual([]);
});

it('allows buildGitMergeArgs usage, non-git merge arrays, and non-merge git commands outside gate', async () => {
  const code = [
    "import { execFileSync } from 'node:child_process';",
    "import { buildGitMergeArgs } from '../../../infra/task/git-merge-gate.js';",
    "const actions = ['merge', 'delete']; console.log(actions);",
    "execFileSync('git', buildGitMergeArgs({ kind: 'merge', ffMode: 'ff', ref: 'origin/main' }));",
    "execFileSync('git', ['merge-base', '--is-ancestor', 'a', 'b']);",
    "execFileSync('git', ['merge-tree', '--write-tree', 'a', 'b']);",
  ].join('\n');
  expect(await reports(code)).toEqual([]);
});

it.each([
  "import { execSync } from 'node:child_process'; execSync('git log --grep merge');",
  "execSync('echo git merge');",
  `execSync('printf "%s" "text; git merge main"');`,
  "import { exec } from 'node:child_process'; exec(`git -C ${dir} log --grep merge`);",
  "import { execSync } from 'node:child_process'; execSync('git -C merge status');",
  "import { execFileSync } from 'node:child_process'; execFileSync('git', ['-C', 'merge', 'status']);",
  "import { execFileSync } from 'node:child_process'; execFileSync('git', ['log', '--grep', 'merge']);",
  "import { execFileSync } from 'node:child_process'; execFileSync('git', [sub, 'merge']);",
])('allows git commands whose subcommand is not merge: %s', async (code) => {
  expect(await reports(code)).toEqual([]);
});

it('treats redirection operands and comments as shell syntax in static lint input', async () => {
  const write = ['git', 'merge', 'main'].join(' ');
  const shell = (command: string) => 'execSync(' + JSON.stringify(command) + ')';
  expect(await reports(shell('2> discarded.log ' + write))).toHaveLength(1);
  expect(await reports(shell('echo text # ; ' + write))).toEqual([]);
  expect(await reports(shell('echo "#" ; ' + write))).toHaveLength(1);
  expect(await reports(shell('echo x > $( ' + write + ' )'))).toHaveLength(1);
});

it('uses the latest straight-line assignment to Git arguments', async () => {
  const read = `let args = ['merge', 'main']; args = ['status']; execFileSync('git', args);`;
  const merge = `let args = ['status']; args = ['merge', 'main']; execFileSync('git', args);`;
  expect(await reports(read)).toEqual([]);
  expect(await reports(merge)).toHaveLength(1);
});

it('still reports a possible merge following a conditional Git argument reassignment', async () => {
  const source = `let args = ['merge', 'main']; if (readOnly) args = ['status']; execFileSync('git', args);`;
  expect(await reports(source)).toHaveLength(1);
});

it('tracks merge argument arrays by binding, not by name', async () => {
  const shadowed = [
    "import { execFileSync } from 'node:child_process';",
    "const args = ['merge', 'delete'];",
    'console.log(args);',
    "function showStatus() { const args = ['status']; execFileSync('git', args); }",
    'showStatus();',
  ].join('\n');
  expect(await reports(shadowed)).toEqual([]);

  const sameBinding = [
    "import { execFileSync } from 'node:child_process';",
    "const args = ['merge', 'main'];",
    "function run() { const other = ['status']; execFileSync('git', other); execFileSync('git', args); }",
    'run();',
  ].join('\n');
  const messages = await reports(sameBinding);
  expect(messages).toHaveLength(1);
  expect(messages[0]!.line).toBe(3);
});
