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
