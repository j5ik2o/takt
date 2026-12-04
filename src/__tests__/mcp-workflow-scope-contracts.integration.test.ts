import { join } from 'node:path';
import { ESLint } from 'eslint';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

const repositoryRoot = process.cwd();
const fixtureDirectory = 'src/__tests__/fixtures/mcp-scope-lint';
const rule = 'takt/mcp-approved-readers-only';

const preamble = [
  "import type { Approved, ApprovalIssuer, CheckedCwd, ConfigApprovalTarget, WorkflowApprovalTarget } from '../features/mcp/scope/approval.js';",
  "import { listApprovedWorkflows, readApprovedConfigSnapshot, readApprovedRuntimeAssignments, readApprovedWorkflow, type ApprovedWorkflowReadResult, type ApprovedWorkflowSummary } from '../features/mcp/scope/readers.js';",
  "import type { ManagerRuntimeAssignment } from '../features/manager/runtimeAssignmentSelection.js';",
  "import type { ConfigSnapshot } from '../infra/config/configSnapshot.js';",
  "declare const workflowApproval: Approved<'workflow'>;",
  "declare const configApproval: Approved<'config'>;",
  "declare const ledgerApproval: Approved<'ledger'>;",
  'declare const checkedCwd: CheckedCwd;',
  'declare const issuer: ApprovalIssuer;',
  'declare const workflowTarget: WorkflowApprovalTarget;',
  'declare const configTarget: ConfigApprovalTarget;',
];

const typeFixtures = {
  '正例1: readApprovedWorkflow は workflow+config 承認で ApprovedWorkflowReadResult を返す': {
    file: 'workflow-read-positive.ts',
    call: "export const r1: ApprovedWorkflowReadResult = readApprovedWorkflow(workflowApproval, configApproval, { identifier: 'default' });",
    expected: [],
  },
  '正例2: listApprovedWorkflows は workflow+config 承認で ApprovedWorkflowSummary[] を返す': {
    file: 'workflow-list-positive.ts',
    call: 'export const r2: readonly ApprovedWorkflowSummary[] = listApprovedWorkflows(workflowApproval, configApproval, {});',
    expected: [],
  },
  '正例3: readApprovedRuntimeAssignments は config 承認で ManagerRuntimeAssignment[] を返す': {
    file: 'runtime-assignments-positive.ts',
    call: 'export const r3: readonly ManagerRuntimeAssignment[] = readApprovedRuntimeAssignments(configApproval, { configuredNames: [] });',
    expected: [],
  },
  '正例4: readApprovedConfigSnapshot は config 承認で ConfigSnapshot を返す': {
    file: 'config-snapshot-positive.ts',
    call: 'export const r4: ConfigSnapshot = readApprovedConfigSnapshot(configApproval);',
    expected: [],
  },
  '正例5 (M2\'): ApprovalIssuer.issue は workflow/config ターゲットを型付きで運搬できる': {
    file: 'approval-target-transport-positive.ts',
    call: "export const r5: readonly [Approved<'workflow'> | undefined, Approved<'config'> | undefined] = [issuer.issue('workflow', 'get', workflowTarget), issuer.issue('config', 'get', configTarget)];",
    expected: [],
  },
  '負例1: CheckedCwd を Approved<workflow> に渡せない': {
    file: 'workflow-checked-cwd.ts',
    call: "export const e1 = readApprovedWorkflow(checkedCwd, configApproval, { identifier: 'default' });",
    expected: [2345],
  },
  '負例2: 異種 Kind (ledger) を第 1 引数に渡せない': {
    file: 'workflow-wrong-first-kind.ts',
    call: "export const e2 = readApprovedWorkflow(ledgerApproval, configApproval, { identifier: 'default' });",
    expected: [2345],
  },
  '負例3: 異種 Kind (ledger) を第 2 引数 config 承認に渡せない': {
    file: 'workflow-wrong-second-kind.ts',
    call: "export const e3 = readApprovedWorkflow(workflowApproval, ledgerApproval, { identifier: 'default' });",
    expected: [2345],
  },
  '負例4: config 承認引数を省略できない': {
    file: 'workflow-missing-argument.ts',
    call: "export const e4 = readApprovedWorkflow(workflowApproval, { identifier: 'default' });",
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

  const virtualDir = join(repositoryRoot, 'src', '__virtual_workflow_scope_types__');
  const sources = new Map<string, string>(
    Object.values(typeFixtures).map(({ file, call }) => [
      join(virtualDir, file),
      [...preamble, call, ''].join('\n'),
    ]),
  );

  const options: ts.CompilerOptions = { ...config.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  const directoryExists = host.directoryExists?.bind(host);
  host.fileExists = (path) => sources.has(path) || fileExists(path);
  host.readFile = (path) => sources.get(path) ?? readFile(path);
  host.directoryExists = (path) => path === virtualDir || (directoryExists?.(path) ?? true);

  const program = ts.createProgram([...sources.keys()], options, host);
  for (const path of sources.keys()) {
    const source = program.getSourceFile(path);
    if (source === undefined) throw new Error(`Fixture was not compiled: ${path}`);
    typeDiagnostics.set(
      path,
      [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)].map((diagnostic) => ({
        code: diagnostic.code,
        line: source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
      })),
    );
  }
}, 120_000);

async function applyLintRule(file: string) {
  const path = join(repositoryRoot, fixtureDirectory, file);
  const eslint = new ESLint({
    cwd: repositoryRoot,
    ignore: false,
    overrideConfig: [{
      files: [`${fixtureDirectory}/**/*.ts`],
      languageOptions: {
        parserOptions: {
          projectService: false,
          project: [`./${fixtureDirectory}/tsconfig.json`],
          tsconfigRootDir: repositoryRoot,
        },
      },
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
    return {
      failure: error instanceof Error ? error.message : String(error),
      linted: false,
      fatal: [],
      reported: [],
    };
  }
}

describe('Issue #275: TypeScript 型レベル契約（ts.createProgram）', () => {
  it.each(Object.entries(typeFixtures))('%s', (_name, { file, expected }) => {
    const actual = typeDiagnostics.get(join(repositoryRoot, 'src', '__virtual_workflow_scope_types__', file))!;
    expect(actual.map(({ code, line }) => ({ code, line })), actual.map(({ message }) => message).join('\n'))
      .toEqual(expected.map((code) => ({ code, line: preamble.length + 1 })));
  });
});

describe('Issue #275: ESLint 関所迂回検知契約（takt/mcp-approved-readers-only）', () => {
  it.each([
    ['ワークフロー生 reader の直接 import', 'direct-workflow-import.ts', 1],
    ['barrel 経由のワークフロー生 reader import', 'barrel-workflow-import.ts', 1],
    ['別名再 export 経由のワークフロー生 reader 呼出し', 'reexport-workflow-alias-call.ts', 1],
    ['名前空間再 export のネスト経由ワークフロー生 reader 呼出し', 'reexport-namespace-workflow-member-call.ts', 1],
    ['コメント内再 export に隠されない文字列メンバー参照の呼出し', 'reexport-commented-shadow-call.ts', 1],
    ['ワークフロー生 reader の動的 import', 'dynamic-import-workflow.ts', 1],
    ['runtime/config 生 reader の直接 import', 'direct-runtime-config-import.ts', 2],
  ])('%s を takt/mcp-approved-readers-only が診断する', async (_label, file, expectedCount) => {
    const outcome = await applyLintRule(file);
    expect(outcome).toMatchObject({ failure: undefined, linted: true, fatal: [] });
    expect(outcome.reported.length).toBe(expectedCount);
    if (file === 'direct-runtime-config-import.ts') {
      expect(outcome.reported.some((msg) => msg.includes('runtime'))).toBe(true);
      expect(outcome.reported.some((msg) => msg.includes('config'))).toBe(true);
    }
  }, 60_000);

  it('承認済みの workflow/config reader だけを呼ぶ正例は診断しない', async () => {
    expect(await applyLintRule('approved-workflow-reader.ts')).toEqual({
      failure: undefined,
      linted: true,
      fatal: [],
      reported: [],
    });
  }, 60_000);
});
