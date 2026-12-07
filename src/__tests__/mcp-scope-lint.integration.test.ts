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

  // 承認の発行の口と、テンプレートリテラルや fs.promises を経た読取り（#302）。どの規則で落ちたかまで確かめる。
  const approvalModuleObject = 'Do not take the approval module as a namespace, default, or dynamic import';
  const approvalReexport = 'Do not re-export the approval issuance function';
  const fsRead = 'Do not read files directly with fs from MCP code.';
  it.each([
    ['名前空間の import を経た runApprovalRequest の参照', 'namespace-run-approval-request.ts', approvalModuleObject],
    ['名前空間からの分割代入で取り出した runApprovalRequest', 'namespace-run-approval-destructure.ts', approvalModuleObject],
    ['承認モジュールの動的 import', 'dynamic-import-approval.ts', approvalModuleObject],
    ['runApprovalRequest の別名の再 export', 'reexport-approval-source.ts', approvalReexport],
    ['承認モジュールの export *', 'reexport-star-approval-source.ts', approvalReexport],
    ['承認モジュールの export * as', 'reexport-star-as-approval-source.ts', approvalReexport],
    ['補間の無いテンプレートリテラルでの node:fs の動的 import', 'dynamic-import-fs-template.ts', fsRead],
    ['補間の無いテンプレートリテラルでの台帳の動的 import', 'dynamic-import-ledger-template.ts', 'Do not dynamically import the raw ledger module.'],
    ['テンプレートリテラルの計算キーでの fs の読取り', 'namespace-fs-template-key.ts', fsRead],
    ['fs の名前空間の promises を経た読取り', 'fs-promises-member-read.ts', fsRead],
    ['fs から名前付きで import した promises の読取り', 'fs-promises-named-read.ts', fsRead],
    ['fs の名前空間の promises の別名を経た読取り', 'fs-promises-alias-read.ts', fsRead],
    ['fs の名前空間の promises の、再代入しない let の別名を経た読取り', 'fs-promises-let-alias-read.ts', fsRead],
    ['fs の名前空間から分割代入で取り出した読取りの関数', 'namespace-fs-destructure-read.ts', fsRead],
    ['fs の名前空間から分割代入で取り出した promises の読取り', 'namespace-fs-destructure-promises-read.ts', fsRead],
  ])('%s を takt/mcp-approved-readers-only が診断する', async (_name, file, message) => {
    const outcome = await applyRule(file);
    expect(outcome).toMatchObject({ failure: undefined, linted: true, fatal: [] });
    expect(outcome.reported).toEqual([expect.stringContaining(message)]);
  }, 60_000);

  // 承認の登録アダプターの外の道具の登録と、#302 で範囲の外にした読取りの経路（#402）。
  const rawToolRegistration = 'Do not register an MCP tool with the raw McpServer.registerTool.';
  const nonStaticModuleLoad = 'Do not load a module from a non-static specifier.';
  const ledgerDynamicImport = 'Do not dynamically import the raw ledger module.';
  it.each([
    ['生の McpServer.registerTool での道具の登録', 'raw-register-tool.ts', rawToolRegistration],
    ['テンプレートリテラルの計算キーで届く生の registerTool', 'raw-register-tool-computed.ts', rawToolRegistration],
    ['分割代入で取り出した生の registerTool', 'raw-register-tool-destructure.ts', rawToolRegistration],
    ['代入式の分割代入で取り出した生の registerTool', 'raw-register-tool-assignment.ts', rawToolRegistration],
    ['node:fs/promises の open で得た FileHandle からの読取り', 'fs-promises-open-read.ts', fsRead],
    ['fs の名前空間の promises.open で得た FileHandle からの読取り', 'fs-promises-member-open-read.ts', fsRead],
    ['createRequire の require で読み込んだ node:fs の読取り', 'create-require-fs-read.ts', fsRead],
    ['createRequire の別名で作った require で読み込んだ node:fs の読取り', 'create-require-alias-read.ts', fsRead],
    ['createRequire の戻り値をその場で呼んで取り出した読取りの関数', 'create-require-direct-call-read.ts', fsRead],
    ['createRequire の require での台帳のモジュールの読み込み', 'create-require-ledger.ts', ledgerDynamicImport],
    ['createRequire の require への静的に決まらない指定子', 'create-require-non-static.ts', nonStaticModuleLoad],
    ['補間のあるテンプレートリテラルでの動的 import', 'dynamic-import-interpolated-template.ts', nonStaticModuleLoad],
    ['変数の指定子での動的 import', 'dynamic-import-identifier.ts', nonStaticModuleLoad],
    ['process.getBuiltinModule で取り出した node:fs の読取り', 'builtin-module-fs-read.ts', fsRead],
    ['createRequire の require で読み込んで関数から返した node:fs の読取り', 'create-require-escape-read.ts', fsRead],
    ['process.getBuiltinModule で取り出してオブジェクトに入れた node:fs の読取り', 'builtin-module-object-read.ts', fsRead],
    ['node:module の名前空間から分割代入で別名にした createRequire で読み込んだ node:fs の読取り', 'create-require-namespace-destructure-read.ts', fsRead],
    ['McpServer を渡して引数の分割代入で取り出した生の registerTool', 'raw-register-tool-parameter-destructure.ts', rawToolRegistration],
    ['McpServer を依存の型へ広げてから分割代入で取り出した生の registerTool', 'raw-register-tool-widened-destructure.ts', rawToolRegistration],
    ['McpServer を依存の型の引数へ渡して分割代入で取り出した生の registerTool', 'raw-register-tool-widened-parameter-destructure.ts', rawToolRegistration],
    ['node:module の名前空間から省略記法の分割代入で取り出した createRequire で読み込んだ node:fs の読取り', 'create-require-namespace-shorthand-read.ts', fsRead],
  ])('%s を takt/mcp-approved-readers-only が診断する', async (_name, file, message) => {
    const outcome = await applyRule(file);
    expect(outcome).toMatchObject({ failure: undefined, linted: true, fatal: [] });
    expect(outcome.reported).toEqual([expect.stringContaining(message)]);
  }, 60_000);

  it.each([
    ['引数で受け取った承認の登録アダプターでの読み取りだけの道具の登録', 'register-tool-through-adapter.ts'],
    ['createRequire の require での対象外の組み込み・JSON の読み込みと resolve', 'create-require-safe.ts'],
    ['createRequire の戻り値から分割代入した resolve での場所の解決', 'create-require-destructured-resolve-safe.ts'],
    ['createRequire で初期化してから別の関数へ再代入した変数の呼出し', 'create-require-reassigned-alias-safe.ts'],
    ['承認モジュールの型だけの参照、照合の関数、対象外のテンプレートリテラル、読取りでない fs.promises', 'approval-types-and-unrelated-template.ts'],
    ['fs の名前空間からの読取りでない関数の分割代入と別名', 'namespace-fs-destructure-safe.ts'],
    ['別の実装へ再代入した後の fs.promises の別名の呼出し', 'fs-promises-reassigned-alias-safe.ts'],
  ])('%s は診断しない', async (_name, file) => {
    expect(await applyRule(file)).toEqual({ failure: undefined, linted: true, fatal: [], reported: [] });
  }, 60_000);

  it('承認済みの reader だけを呼ぶ正例は診断しない', async () => {
    expect(await applyRule('approved-reader.ts')).toEqual({ failure: undefined, linted: true, fatal: [], reported: [] });
  }, 60_000);

  it('対象外の名前空間の import と、承認でない型へのアサーションは診断しない', async () => {
    expect(await applyRule('unrelated-namespace-and-assertion.ts'))
      .toEqual({ failure: undefined, linted: true, fatal: [], reported: [] });
  }, 60_000);
});
