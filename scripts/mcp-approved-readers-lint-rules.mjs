import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { MCP_APPROVED_READER_ALLOWLIST } from './mcp-approved-readers-allowlist.mjs';

// takt-mcp の許可範囲の関所を迂回する依存を落とす規則（docs/design/mcp-scope-family.md、PR-1 の red 25）。
// 台帳の生の reader への直接 import、別名の再 export を経た呼出し、動的 import、fs の直接読取りを診断する。
// 既存の呼出辺は、許可一覧（mcp-approved-readers-allowlist.mjs）の
// 呼出元・呼出先・symbol の完全一致でだけ通す。ディレクトリ単位の例外は無い。
// 承認済みの reader（scope/readers.ts の readLedger など）への依存は診断しない。

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER_MODULE = 'src/infra/config/global/workspaceRegistry.ts';
const LEDGER_READERS = new Set(['readWorkspaceRegistry', 'readWorkspace', 'findWorkspaceForRepository']);
const FS_MODULES = new Map([
  ['node:fs', 'node:fs'], ['fs', 'node:fs'],
  ['node:fs/promises', 'node:fs/promises'], ['fs/promises', 'node:fs/promises'],
]);
const FS_READERS = new Set([
  'readFile', 'readFileSync', 'createReadStream', 'readdir', 'readdirSync',
  'opendir', 'opendirSync', 'readlink', 'readlinkSync', 'realpath', 'realpathSync',
]);
const DYNAMIC_IMPORT_SYMBOL = '(dynamic import)';

const allowlist = new Set(MCP_APPROVED_READER_ALLOWLIST.map(
  ({ caller, callee, symbol }) => `${caller}\0${callee}\0${symbol}`,
));

function callerOf(context) {
  return relative(repositoryRoot, context.filename).replaceAll('\\', '/');
}

function isAllowed(context, callee, symbol) {
  return allowlist.has(`${callerOf(context)}\0${callee}\0${symbol}`);
}

/** import の指定子を、リポジトリ相対の呼出先（.ts）と組み立て直す。相対でない指定子はそのまま返す。 */
function resolveCallee(context, source) {
  if (typeof source !== 'string') return undefined;
  if (!source.startsWith('.')) return FS_MODULES.get(source) ?? source;
  const resolved = relative(repositoryRoot, resolve(dirname(context.filename), source)).replaceAll('\\', '/');
  return resolved.replace(/\.js$/, '.ts');
}

function isLedgerModule(context, source) {
  return resolveCallee(context, source) === LEDGER_MODULE;
}

/** 再 export 先に台帳 reader への言及がある場合だけ、重い照合へ進むための門。 */
function targetMentionsLedger(context, source) {
  if (typeof source !== 'string' || !source.startsWith('.')) return false;
  const base = resolve(dirname(context.filename), source.replace(/\.js$/, '.ts'));
  try {
    return readFileSync(base, 'utf8').includes('workspaceRegistry');
  } catch {
    return false;
  }
}

function aliasedLedgerSymbol(context, localNode) {
  const services = context.sourceCode.parserServices;
  const checker = services?.program?.getTypeChecker();
  if (checker === undefined || services.esTreeNodeToTSNodeMap === undefined) return undefined;
  try {
    const tsNode = services.esTreeNodeToTSNodeMap.get(localNode);
    const symbol = checker.getSymbolAtLocation(tsNode);
    if (symbol === undefined) return undefined;
    const target = (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
    if (!LEDGER_READERS.has(target.name)) return undefined;
    const onLedger = (target.declarations ?? []).some((declaration) =>
      relative(repositoryRoot, declaration.getSourceFile().fileName).replaceAll('\\', '/') === LEDGER_MODULE);
    return onLedger ? target.name : undefined;
  } catch {
    return undefined;
  }
}

// 型情報が無い場合の予備経路: 再 export 先のファイルを読み、台帳 reader の別名再 export かを見る。
function reexportedLedgerName(context, source, importedName) {
  if (typeof source !== 'string' || !source.startsWith('.')) return undefined;
  const base = resolve(dirname(context.filename), source.replace(/\.js$/, '.ts'));
  let text;
  try {
    text = readFileSync(base, 'utf8');
  } catch {
    return undefined;
  }
  const pattern = new RegExp(
    `export\\s*\\{[^}]*\\b(${[...LEDGER_READERS].join('|')})\\s+as\\s+${importedName}\\b[^}]*\\}\\s*from\\s*['"][^'"]*workspaceRegistry[^'"]*['"]`,
  );
  return pattern.exec(text)?.[1];
}

const mcpApprovedReadersOnly = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Require MCP file reads to go through the approved scope readers',
    },
    messages: {
      ledgerImport: 'Do not import the raw ledger reader. Read ledgers through the approved scope reader (scope/readers.ts).',
      ledgerCall: 'Do not call the raw ledger reader through a re-export alias. Read ledgers through the approved scope reader (scope/readers.ts).',
      ledgerDynamicImport: 'Do not dynamically import the raw ledger module. Read ledgers through the approved scope reader (scope/readers.ts).',
      fsRead: 'Do not read files directly with fs from MCP code. Read through the approved scope readers.',
    },
    schema: [],
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (isLedgerModule(context, source)) {
          for (const specifier of node.specifiers) {
            if (specifier.type !== 'ImportSpecifier') continue;
            const name = specifier.imported.name;
            if (LEDGER_READERS.has(name) && !isAllowed(context, LEDGER_MODULE, name)) {
              context.report({ node, messageId: 'ledgerImport' });
            }
          }
          return;
        }
        const fsCallee = FS_MODULES.get(source);
        if (fsCallee !== undefined) {
          for (const specifier of node.specifiers) {
            if (specifier.type !== 'ImportSpecifier') continue;
            const name = specifier.imported.name;
            if (FS_READERS.has(name) && !isAllowed(context, fsCallee, name)) {
              context.report({ node, messageId: 'fsRead' });
            }
          }
          return;
        }
        if (!targetMentionsLedger(context, source)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== 'ImportSpecifier') continue;
          const importedName = specifier.imported.name;
          const original = aliasedLedgerSymbol(context, specifier.local)
            ?? reexportedLedgerName(context, source, importedName);
          if (original !== undefined && !isAllowed(context, LEDGER_MODULE, original)) {
            context.report({ node, messageId: 'ledgerCall' });
            return;
          }
        }
      },
      ImportExpression(node) {
        if (node.source.type === 'Literal' && isLedgerModule(context, node.source.value)
          && !isAllowed(context, LEDGER_MODULE, DYNAMIC_IMPORT_SYMBOL)) {
          context.report({ node, messageId: 'ledgerDynamicImport' });
        }
      },
    };
  },
};

export const mcpScopeLintPlugin = {
  rules: { 'mcp-approved-readers-only': mcpApprovedReadersOnly },
};
