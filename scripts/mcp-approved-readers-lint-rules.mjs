import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { MCP_APPROVED_READER_ALLOWLIST } from './mcp-approved-readers-allowlist.mjs';

// takt-mcp の許可範囲の関所を迂回する依存を落とす規則（docs/design/mcp-scope-family.md、PR-1 の red 25）。
// 台帳の生の reader への直接 import、別名の再 export を経た呼出し（2段まで）、動的 import、
// fs の直接読取りを診断する。動的 import は台帳と fs のどちらも対象にする。
// import の形は名前付き・名前空間・既定のどれでも対象にする。
// 承認モジュールの外での Approved への型アサーションと、承認の発行関数の import も落とす。
// 既存の呼出辺は、許可一覧（mcp-approved-readers-allowlist.mjs）の
// 呼出元・呼出先・symbol の完全一致でだけ通す。ディレクトリ単位の例外は無い。
// 承認済みの reader（scope/readers.ts の readLedger など）への依存は診断しない。

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER_MODULE = 'src/infra/config/global/workspaceRegistry.ts';
const APPROVAL_MODULE = 'src/features/mcp/scope/approval.ts';
// 発行関数の import を許すのは、承認モジュール自身と登録アダプターだけ。
const APPROVAL_ISSUER_CALLERS = new Set([
  APPROVAL_MODULE,
  'src/features/mcp/server.ts',
  'src/features/mcp/epicOperations.ts',
  'src/features/director/mcp.ts',
]);
// issueApproval は発行の内部関数、runApprovalRequest は発行関数をコールバックへ渡す公開口。
// どちらも承認モジュールと登録アダプターの外からの import を落とす。
const ISSUE_FUNCTIONS = new Set(['issueApproval', 'runApprovalRequest']);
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

function readModuleText(context, source) {
  if (typeof source !== 'string' || !source.startsWith('.')) return undefined;
  const base = resolve(dirname(context.filename), source.replace(/\.js$/, '.ts'));
  try {
    return readFileSync(base, 'utf8');
  } catch {
    return undefined;
  }
}

/** 再 export の連鎖をたどり、台帳への言及に届くかを確かめる（2段以上の再 export に対応）。 */
function targetMentionsLedger(context, source, depth = 0, visited = new Set()) {
  if (depth > 4 || typeof source !== 'string' || !source.startsWith('.')) return false;
  const base = resolve(dirname(context.filename), source.replace(/\.js$/, '.ts'));
  if (visited.has(base)) return false;
  visited.add(base);
  const text = readModuleText(context, source);
  if (text === undefined) return false;
  if (text.includes('workspaceRegistry')) return true;
  for (const match of text.matchAll(/from\s*['"](\.[^'"]+)['"]/g)) {
    const next = resolve(dirname(base), match[1].replace(/\.js$/, '.ts'));
    const nextSource = `./${relative(dirname(base), next).replaceAll('\\', '/')}`;
    const savedFilename = context.filename;
    void savedFilename;
    // 次の段は、そのファイルの場所を基準に相対指定子を解決する。
    const fakeContext = { ...context, filename: base };
    if (targetMentionsLedger(fakeContext, match[1], depth + 1, visited)) return true;
    void nextSource;
  }
  return false;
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

// 型情報が無い場合の予備経路: 再 export の連鎖をファイル本文でたどり、台帳 reader の別名再 export かを見る。
function reexportedLedgerName(context, source, importedName, depth = 0) {
  if (depth > 4) return undefined;
  const text = readModuleText(context, source);
  if (text === undefined) return undefined;
  const direct = new RegExp(
    `export\\s*\\{[^}]*\\b(${[...LEDGER_READERS].join('|')})\\s+as\\s+${importedName}\\b[^}]*\\}\\s*from\\s*['"][^'"]*workspaceRegistry[^'"]*['"]`,
  );
  const directMatch = direct.exec(text);
  if (directMatch !== null) return directMatch[1];
  const sameName = new RegExp(
    `export\\s*\\{[^}]*\\b(${[...LEDGER_READERS].join('|')})\\b(?!\\s+as\\s)[^}]*\\}\\s*from\\s*['"][^'"]*workspaceRegistry[^'"]*['"]`,
  );
  const sameMatch = sameName.exec(text);
  if (sameMatch !== null && importedName === sameMatch[1]) return sameMatch[1];
  // 次の段: export { X as importedName } from './next' または export { importedName } from './next'。
  const relay = new RegExp(
    `export\\s*\\{[^}]*\\b([A-Za-z_$][A-Za-z0-9_$]*)\\s+as\\s+${importedName}\\b[^}]*\\}\\s*from\\s*['"](\\.[^'"]+)['"]`,
  );
  const relayMatch = relay.exec(text);
  if (relayMatch !== null) {
    const base = resolve(dirname(context.filename), source.replace(/\.js$/, '.ts'));
    const fakeContext = { ...context, filename: base };
    return reexportedLedgerName(fakeContext, relayMatch[2], relayMatch[1], depth + 1);
  }
  const relaySame = new RegExp(
    `export\\s*\\{[^}]*\\b${importedName}\\b[^}]*\\}\\s*from\\s*['"](\\.[^'"]+)['"]`,
  );
  const relaySameMatch = relaySame.exec(text);
  if (relaySameMatch !== null) {
    const base = resolve(dirname(context.filename), source.replace(/\.js$/, '.ts'));
    const fakeContext = { ...context, filename: base };
    return reexportedLedgerName(fakeContext, relaySameMatch[1], importedName, depth + 1);
  }
  return undefined;
}

/** 型参照が Approved かを見る（Approved<...> の形）。 */
function isApprovedTypeReference(typeNode) {
  if (typeNode === undefined || typeNode.type !== 'TSTypeReference') return false;
  const name = typeNode.typeName;
  return (name.type === 'Identifier' && name.name === 'Approved')
    || (name.type === 'TSQualifiedName' && name.right.name === 'Approved');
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
      brandAssertion: 'Do not forge an Approved target with a type assertion outside the approval module (scope/approval.ts).',
      approvalImport: 'Do not import the approval issuance function outside the approval module and the registration adapters.',
    },
    schema: [],
  },
  create(context) {
    // 名前空間・既定の import の束縛（local 名 -> { callee, readers, messageId }）。
    const memberBindings = new Map();
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        const callee = resolveCallee(context, source);
        if (callee === APPROVAL_MODULE) {
          if (!APPROVAL_ISSUER_CALLERS.has(callerOf(context))) {
            for (const specifier of node.specifiers) {
              if (specifier.type === 'ImportSpecifier' && ISSUE_FUNCTIONS.has(specifier.imported.name)) {
                context.report({ node, messageId: 'approvalImport' });
              }
            }
          }
          return;
        }
        if (isLedgerModule(context, source)) {
          for (const specifier of node.specifiers) {
            if (specifier.type === 'ImportSpecifier') {
              const name = specifier.imported.name;
              if (LEDGER_READERS.has(name) && !isAllowed(context, LEDGER_MODULE, name)) {
                context.report({ node, messageId: 'ledgerImport' });
              }
            } else {
              memberBindings.set(specifier.local.name, { callee: LEDGER_MODULE, readers: LEDGER_READERS, messageId: 'ledgerCall' });
            }
          }
          return;
        }
        const fsCallee = FS_MODULES.get(source);
        if (fsCallee !== undefined) {
          for (const specifier of node.specifiers) {
            if (specifier.type === 'ImportSpecifier') {
              const name = specifier.imported.name;
              if (FS_READERS.has(name) && !isAllowed(context, fsCallee, name)) {
                context.report({ node, messageId: 'fsRead' });
              }
            } else {
              memberBindings.set(specifier.local.name, { callee: fsCallee, readers: FS_READERS, messageId: 'fsRead' });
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
      MemberExpression(node) {
        if (node.object.type !== 'Identifier') return;
        const binding = memberBindings.get(node.object.name);
        if (binding === undefined) return;
        const property = node.computed
          ? (node.property.type === 'Literal' ? String(node.property.value) : undefined)
          : node.property.name;
        if (property === undefined || !binding.readers.has(property)) return;
        if (!isAllowed(context, binding.callee, property)) {
          context.report({ node, messageId: binding.messageId });
        }
      },
      TSAsExpression(node) {
        if (callerOf(context) === APPROVAL_MODULE) return;
        if (isApprovedTypeReference(node.typeAnnotation)) {
          context.report({ node, messageId: 'brandAssertion' });
        }
      },
      TSTypeAssertion(node) {
        if (callerOf(context) === APPROVAL_MODULE) return;
        if (isApprovedTypeReference(node.typeAnnotation)) {
          context.report({ node, messageId: 'brandAssertion' });
        }
      },
      ImportExpression(node) {
        if (node.source.type !== 'Literal') return;
        if (isLedgerModule(context, node.source.value)
          && !isAllowed(context, LEDGER_MODULE, DYNAMIC_IMPORT_SYMBOL)) {
          context.report({ node, messageId: 'ledgerDynamicImport' });
          return;
        }
        const fsCallee = FS_MODULES.get(node.source.value);
        if (fsCallee !== undefined && !isAllowed(context, fsCallee, DYNAMIC_IMPORT_SYMBOL)) {
          context.report({ node, messageId: 'fsRead' });
        }
      },
    };
  },
};

export const mcpScopeLintPlugin = {
  rules: { 'mcp-approved-readers-only': mcpApprovedReadersOnly },
};
