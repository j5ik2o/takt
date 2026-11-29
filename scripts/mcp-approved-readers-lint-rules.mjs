import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';

// takt-mcp の許可範囲の関所を迂回する依存を落とす規則（docs/design/mcp-scope-family.md、PR-1 の red 25）。
// 台帳の生の reader への直接 import、別名の再 export を経た呼出し、動的 import、fs の直接読取りを診断する。
// 承認済みの reader（scope/readers.ts の readLedger など）への依存は診断しない。

const LEDGER_MODULE = 'infra/config/global/workspaceRegistry';
const LEDGER_READER = 'readWorkspaceRegistry';
const FS_MODULES = new Set(['node:fs', 'node:fs/promises', 'fs', 'fs/promises']);
const FS_READERS = new Set([
  'readFile', 'readFileSync', 'createReadStream', 'readdir', 'readdirSync',
  'opendir', 'opendirSync', 'readlink', 'readlinkSync', 'realpath', 'realpathSync',
]);

function isLedgerModule(source) {
  return typeof source === 'string' && source.replaceAll('\\', '/').includes(LEDGER_MODULE);
}

function aliasedLedgerSymbol(context, localNode) {
  const services = context.sourceCode.parserServices;
  const checker = services?.program?.getTypeChecker();
  if (checker === undefined || services.esTreeNodeToTSNodeMap === undefined) return false;
  try {
    const tsNode = services.esTreeNodeToTSNodeMap.get(localNode);
    const symbol = checker.getSymbolAtLocation(tsNode);
    if (symbol === undefined) return false;
    const target = (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
    if (target.name !== LEDGER_READER) return false;
    return (target.declarations ?? []).some((declaration) =>
      declaration.getSourceFile().fileName.replaceAll('\\', '/').includes(LEDGER_MODULE));
  } catch {
    return false;
  }
}

// 型情報が無い場合の予備経路: 再 export 先のファイルを読み、台帳 reader の別名再 export かを見る。
function reexportedLedgerName(context, source, importedName) {
  if (typeof source !== 'string' || !source.startsWith('.')) return false;
  const base = resolve(dirname(context.filename), source.replace(/\.js$/, '.ts'));
  let text;
  try {
    text = readFileSync(base, 'utf8');
  } catch {
    return false;
  }
  const pattern = new RegExp(
    `export\\s*\\{[^}]*\\b${LEDGER_READER}\\s+as\\s+${importedName}\\b[^}]*\\}\\s*from\\s*['"][^'"]*workspaceRegistry[^'"]*['"]`,
  );
  return pattern.test(text);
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
        if (isLedgerModule(source)) {
          if (node.specifiers.some((specifier) =>
            specifier.type === 'ImportSpecifier' && specifier.imported.name === LEDGER_READER)) {
            context.report({ node, messageId: 'ledgerImport' });
          }
          return;
        }
        if (FS_MODULES.has(source)) {
          if (node.specifiers.some((specifier) =>
            specifier.type === 'ImportSpecifier' && FS_READERS.has(specifier.imported.name))) {
            context.report({ node, messageId: 'fsRead' });
          }
          return;
        }
        for (const specifier of node.specifiers) {
          if (specifier.type !== 'ImportSpecifier') continue;
          const importedName = specifier.imported.name;
          if (aliasedLedgerSymbol(context, specifier.local)
            || reexportedLedgerName(context, source, importedName)) {
            context.report({ node, messageId: 'ledgerCall' });
            return;
          }
        }
      },
      ImportExpression(node) {
        if (node.source.type === 'Literal' && isLedgerModule(node.source.value)) {
          context.report({ node, messageId: 'ledgerDynamicImport' });
        }
      },
    };
  },
};

export const mcpScopeLintPlugin = {
  rules: { 'mcp-approved-readers-only': mcpApprovedReadersOnly },
};
