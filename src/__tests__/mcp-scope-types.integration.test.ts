import { join } from 'node:path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * docs/design/mcp-scope-family.md の red「cwd を台帳読取りに渡せない」。
 * 型の負例は、まだ無いモジュールで npm test の tsc を落とさないように、試験の中で仮想のファイルをコンパイルする。
 */
const repositoryRoot = process.cwd();

const preamble = [
  "import type { Approved, CheckedCwd } from '../features/mcp/scope/approval.js';",
  "import { readLedger } from '../features/mcp/scope/readers.js';",
  "import type { Workspace } from '../infra/config/global/workspaceRegistry.js';",
  'declare const ledger: Approved<\'ledger\'>;',
  'declare const question: Approved<\'question\'>;',
  'declare const cwd: CheckedCwd;',
];

// 各ファイルの最後の1行だけが、確かめる呼出しである。
const fixtures = {
  '正例: ledger の承認は読める': {
    file: 'scope-ledger-positive.ts',
    call: 'export const result: Promise<Workspace> = readLedger(ledger);',
    expected: [],
  },
  'CheckedCwd を Approved に渡せない': {
    file: 'scope-checked-cwd.ts',
    call: 'export const result = readLedger(cwd);',
    expected: [2345],
  },
  '異種の Approved を渡せない': {
    file: 'scope-other-kind.ts',
    call: 'export const result = readLedger(question);',
    expected: [2345],
  },
  '引数を省略できない': {
    file: 'scope-missing-argument.ts',
    call: 'export const result = readLedger();',
    expected: [2554],
  },
} as const;

const diagnostics = new Map<string, { code: number; line: number; message: string }[]>();

beforeAll(() => {
  const config = ts.getParsedCommandLineOfConfigFile(join(repositoryRoot, 'tsconfig.json'), { noEmit: true }, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  });
  if (config === undefined) throw new Error('tsconfig.json is unreadable');
  const sources = new Map<string, string>(Object.values(fixtures).map(({ file, call }) => [
    join(repositoryRoot, 'src', '__virtual_scope_types__', file), [...preamble, call, ''].join('\n'),
  ]));
  const options: ts.CompilerOptions = { ...config.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  const directoryExists = host.directoryExists?.bind(host);
  host.fileExists = (path) => sources.has(path) || fileExists(path);
  host.readFile = (path) => sources.get(path) ?? readFile(path);
  host.directoryExists = (path) => path === join(repositoryRoot, 'src', '__virtual_scope_types__')
    || (directoryExists?.(path) ?? true);
  const program = ts.createProgram([...sources.keys()], options, host);
  for (const path of sources.keys()) {
    const source = program.getSourceFile(path);
    if (source === undefined) throw new Error(`Fixture was not compiled: ${path}`);
    diagnostics.set(path, [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
      .map((diagnostic) => ({
        code: diagnostic.code,
        line: source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
      })));
  }
}, 120_000);

describe('cwd を台帳読取りに渡せない', () => {
  it.each(Object.entries(fixtures))('%s', (_name, { file, expected }) => {
    const actual = diagnostics.get(join(repositoryRoot, 'src', '__virtual_scope_types__', file))!;
    // 確かめる呼出しの行の診断だけが、期待した番号で出る。import が解決できないときはここで落ちる。
    expect(actual.map(({ code, line }) => ({ code, line })), actual.map(({ message }) => message).join('\n'))
      .toEqual(expected.map((code) => ({ code, line: preamble.length + 1 })));
  });
});
