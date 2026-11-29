import { join } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

/**
 * docs/design/mcp-scope-family.md の red「生の reader に届く新しい依存を lint で拒む」。
 * リポジトリの eslint.config.js は src/__tests__/ を対象外にするので、ignore を外し、
 * fixtures にだけ規則を有効にして適用する。規則の本体と plugin の登録は、リポジトリの設定のものを使う。
 */
const root = process.cwd();
const fixtureDirectory = 'src/__tests__/fixtures/mcp-scope-lint';
const rule = 'takt/mcp-approved-readers-only';

async function applyRule(file: string) {
  const path = join(root, fixtureDirectory, file);
  const eslint = new ESLint({
    cwd: root,
    ignore: false,
    overrideConfig: [{
      files: [`${fixtureDirectory}/**/*.ts`],
      languageOptions: { parserOptions: {
        projectService: false, project: [`./${fixtureDirectory}/tsconfig.json`], tsconfigRootDir: root,
      } },
      rules: { [rule]: 'error' },
    }],
  });
  try {
    const [result] = await eslint.lintFiles([path]);
    return {
      failure: undefined,
      linted: result?.filePath === path,
      fatal: result!.messages.filter((message) => message.fatal === true).map((message) => message.message),
      reported: result!.messages.filter((message) => message.ruleId === rule).map((message) => message.message),
    };
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error), linted: false, fatal: [], reported: [] };
  }
}

describe('生の reader に届く新しい依存を lint で拒む', () => {
  it.each([
    ['台帳の直接 import', 'direct-ledger-import.ts'],
    ['別名の再 export を経た呼出し', 'reexport-alias-call.ts'],
    ['動的 import', 'dynamic-import.ts'],
    ['fs の直接読取り', 'fs-direct-read.ts'],
    ['名前空間の import の fs の読取り', 'namespace-fs-read.ts'],
    ['名前空間の import の台帳の reader の呼出し', 'namespace-ledger-read.ts'],
    ['既定の import の fs の読取り', 'default-fs-read.ts'],
    ['承認モジュールの外の Approved への型アサーション', 'approval-brand-assertion.ts'],
    ['承認モジュールと登録アダプターの外の issueApproval の import', 'issue-approval-import.ts'],
    ['2段の再 export を経た台帳の reader の呼出し', 'two-level-reexport-call.ts'],
    ['承認モジュールと登録アダプターの外の runApprovalRequest の import', 'run-approval-request-import.ts'],
    ['node:fs/promises の動的 import', 'dynamic-import-fs-promises.ts'],
    ['fs の動的 import', 'dynamic-import-fs.ts'],
  ])('%s を takt/mcp-approved-readers-only が診断する', async (_name, file) => {
    const outcome = await applyRule(file);
    expect(outcome).toMatchObject({ failure: undefined, linted: true, fatal: [] });
    expect(outcome.reported.length).toBeGreaterThan(0);
  }, 60_000);

  it('承認済みの reader だけを呼ぶ正例は診断しない', async () => {
    expect(await applyRule('approved-reader.ts')).toEqual({ failure: undefined, linted: true, fatal: [], reported: [] });
  }, 60_000);

  it('対象外の名前空間の import と、承認でない型へのアサーションは診断しない', async () => {
    expect(await applyRule('unrelated-namespace-and-assertion.ts'))
      .toEqual({ failure: undefined, linted: true, fatal: [], reported: [] });
  }, 60_000);
});
