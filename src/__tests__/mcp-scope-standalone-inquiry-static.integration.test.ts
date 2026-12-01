import { join } from 'node:path';
import { ESLint } from 'eslint';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Issue #260 固定回帰テスト（静的契約: TypeScript 型負例 + ESLint バイパス負例）。
 *
 * - 型負例は、まだ存在しない scope/inquiryReaders.ts によって tsconfig.tests.json が壊れないよう
 *   ts.createProgram で仮想ファイルをコンパイルして検証する。
 * - ESLint 負例は、src/__tests__/fixtures/mcp-scope-lint/ に置いた StandaloneInquiryStore への
 *   直接 import・別名再 export 呼出し・動的 import が takt/mcp-approved-readers-only で検出されることを検証する。
 */
const repositoryRoot = process.cwd();
const lintFixtureDirectory = 'src/__tests__/fixtures/mcp-scope-lint';
const lintRule = 'takt/mcp-approved-readers-only';

const typePreamble = [
  "import type { Approved, CheckedCwd } from '../features/mcp/scope/approval.js';",
  "import { listStandaloneInquiries, withdrawStandaloneInquiry } from '../features/mcp/scope/inquiryReaders.js';",
  "declare const questionStore: Approved<'questionStore'>;",
  "declare const question: Approved<'question'>;",
  'declare const cwd: CheckedCwd;',
];

const typeFixtures = {
  '正例: questionStore 承認で一覧・question 承認で取り下げを呼べる': {
    file: 'scope-standalone-inquiry-positive.ts',
    call: 'export const results = [listStandaloneInquiries(questionStore, { offset: 0, limit: 50 }), withdrawStandaloneInquiry(question, "resolved")];',
    expected: [],
  },
  'CheckedCwd を listStandaloneInquiries に渡せない': {
    file: 'scope-standalone-inquiry-checked-cwd.ts',
    call: 'export const result = listStandaloneInquiries(cwd, { offset: 0, limit: 50 });',
    expected: [2345],
  },
  '異種の Approved(questionStore) を withdrawStandaloneInquiry に渡せない': {
    file: 'scope-standalone-inquiry-wrong-kind.ts',
    call: 'export const result = withdrawStandaloneInquiry(questionStore, "resolved");',
    expected: [2345],
  },
  'listStandaloneInquiries の承認引数を省略できない': {
    file: 'scope-standalone-inquiry-missing-arg.ts',
    call: 'export const result = listStandaloneInquiries();',
    expected: [2554],
  },
} as const;

const typeDiagnostics = new Map<string, { code: number; line: number; message: string }[]>();

beforeAll(() => {
  const config = ts.getParsedCommandLineOfConfigFile(join(repositoryRoot, 'tsconfig.json'), { noEmit: true }, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  });
  if (config === undefined) throw new Error('tsconfig.json is unreadable');
  const sources = new Map<string, string>(Object.values(typeFixtures).map(({ file, call }) => [
    join(repositoryRoot, 'src', '__virtual_scope_standalone_types__', file), [...typePreamble, call, ''].join('\n'),
  ]));
  const options: ts.CompilerOptions = { ...config.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  const directoryExists = host.directoryExists?.bind(host);
  host.fileExists = (path) => sources.has(path) || fileExists(path);
  host.readFile = (path) => sources.get(path) ?? readFile(path);
  host.directoryExists = (path) => path === join(repositoryRoot, 'src', '__virtual_scope_standalone_types__')
    || (directoryExists?.(path) ?? true);
  const program = ts.createProgram([...sources.keys()], options, host);
  for (const path of sources.keys()) {
    const source = program.getSourceFile(path);
    if (source === undefined) throw new Error(`Fixture was not compiled: ${path}`);
    typeDiagnostics.set(path, [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
      .map((diagnostic) => ({
        code: diagnostic.code,
        line: source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
      })));
  }
}, 120_000);

async function applyLintRule(file: string) {
  const filePath = join(repositoryRoot, lintFixtureDirectory, file);
  const eslint = new ESLint({
    cwd: repositoryRoot,
    ignore: false,
    overrideConfig: [{
      files: [`${lintFixtureDirectory}/**/*.ts`],
      languageOptions: {
        parserOptions: {
          projectService: false,
          project: [`./${lintFixtureDirectory}/tsconfig.json`],
          tsconfigRootDir: repositoryRoot,
        },
      },
      rules: { [lintRule]: 'error' },
    }],
  });
  try {
    const [result] = await eslint.lintFiles([filePath]);
    return {
      failure: undefined,
      linted: result?.filePath === filePath,
      fatal: result!.messages.filter((message) => message.fatal === true).map((message) => message.message),
      reported: result!.messages.filter((message) => message.ruleId === lintRule).map((message) => message.message),
    };
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error), linted: false, fatal: [], reported: [] };
  }
}

describe('Issue #260: 単独質問の型契約（scope/inquiryReaders.ts）', () => {
  it.each(Object.entries(typeFixtures))('%s', (_name, { file, expected }) => {
    const actual = typeDiagnostics.get(join(repositoryRoot, 'src', '__virtual_scope_standalone_types__', file))!;
    expect(actual.map(({ code, line }) => ({ code, line })), actual.map(({ message }) => message).join('\n'))
      .toEqual(expected.map((code) => ({ code, line: typePreamble.length + 1 })));
  });
});

describe('Issue #260: StandaloneInquiryStore の直接利用を ESLint で拒む', () => {
  it.each([
    ['StandaloneInquiryStore の直接 import', 'direct-standalone-inquiry-import.ts'],
    ['別名の再 export を経た StandaloneInquiryStore 呼出し', 'reexport-standalone-inquiry-call.ts'],
    ['台帳と混在する再 export を経た StandaloneInquiryStore 呼出し', 'reexport-mixed-standalone-inquiry-call.ts'],
    ['別名の再 export への名前空間 import を経た StandaloneInquiryStore 呼出し', 'reexport-namespace-standalone-inquiry-call.ts'],
    ['export * as ns による名前空間再 export を経た StandaloneInquiryStore 呼出し', 'reexport-namespace-export-standalone-inquiry-call.ts'],
    ['StandaloneInquiryStore の動的 import', 'dynamic-import-standalone-inquiry.ts'],
    ['再 export 元への動的 import を経た StandaloneInquiryStore 呼出し', 'dynamic-import-reexport-standalone-inquiry.ts'],
    ['再 export 元への動的 import 分割代入を経た StandaloneInquiryStore 呼出し', 'dynamic-import-reexport-destructured-standalone-inquiry.ts'],
  ])('%s を takt/mcp-approved-readers-only が診断する', async (_name, file) => {
    const outcome = await applyLintRule(file);
    expect(outcome).toMatchObject({ failure: undefined, linted: true, fatal: [] });
    expect(outcome.reported.length).toBeGreaterThan(0);
  }, 60_000);
});
