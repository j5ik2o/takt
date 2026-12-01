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
const STANDALONE_INQUIRY_MODULE = 'src/infra/goals/standalone-inquiries.ts';
const STANDALONE_INQUIRY_STORE = 'StandaloneInquiryStore';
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
// 単独質問の保存先。MCP 層からは scope/inquiryReaders.ts だけが触る。
const STANDALONE_INQUIRY_READERS = new Set([STANDALONE_INQUIRY_STORE]);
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

/** 再 export の連鎖をたどり、監視対象の module への言及に届くかを確かめる（2段以上の再 export に対応）。 */
function targetMentionsModule(context, source, moduleName, depth = 0, visited = new Set()) {
  if (depth > 4 || typeof source !== 'string' || !source.startsWith('.')) return false;
  const base = resolve(dirname(context.filename), source.replace(/\.js$/, '.ts'));
  if (visited.has(base)) return false;
  visited.add(base);
  const text = readModuleText(context, source);
  if (text === undefined) return false;
  if (text.includes(moduleName)) return true;
  for (const match of text.matchAll(/from\s*['"](\.[^'"]+)['"]/g)) {
    // 次の段は、そのファイルの場所を基準に相対指定子を解決する。
    const fakeContext = { ...context, filename: base };
    if (targetMentionsModule(fakeContext, match[1], moduleName, depth + 1, visited)) return true;
  }
  return false;
}

function targetMentionsLedger(context, source) {
  return targetMentionsModule(context, source, 'workspaceRegistry');
}

function targetMentionsStandaloneInquiry(context, source) {
  return targetMentionsModule(context, source, 'standalone-inquiries');
}

function aliasedReaderSymbol(context, localNode, modulePath, readers) {
  const services = context.sourceCode.parserServices;
  const checker = services?.program?.getTypeChecker();
  if (checker === undefined || services.esTreeNodeToTSNodeMap === undefined) return undefined;
  try {
    const tsNode = services.esTreeNodeToTSNodeMap.get(localNode);
    const symbol = checker.getSymbolAtLocation(tsNode);
    if (symbol === undefined) return undefined;
    const target = (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
    if (!readers.has(target.name)) return undefined;
    const onModule = (target.declarations ?? []).some((declaration) =>
      relative(repositoryRoot, declaration.getSourceFile().fileName).replaceAll('\\', '/') === modulePath);
    return onModule ? target.name : undefined;
  } catch {
    return undefined;
  }
}

function aliasedLedgerSymbol(context, localNode) {
  return aliasedReaderSymbol(context, localNode, LEDGER_MODULE, LEDGER_READERS);
}

function aliasedStandaloneInquirySymbol(context, localNode) {
  return aliasedReaderSymbol(context, localNode, STANDALONE_INQUIRY_MODULE, STANDALONE_INQUIRY_READERS);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 型情報が無い場合の予備経路: 再 export の連鎖をファイル本文でたどり、台帳 reader の別名再 export かを見る。
function reexportedReaderName(context, source, importedName, readers, modulePattern, depth = 0, visited = new Set()) {
  if (depth > 4 || typeof source !== 'string' || !source.startsWith('.')) return undefined;
  const base = resolve(dirname(context.filename), source.replace(/\.js$/, '.ts'));
  if (visited.has(base)) return undefined;
  visited.add(base);
  const text = readModuleText(context, source);
  if (text === undefined) return undefined;
  const names = [...readers].join('|');
  const escaped = escapeRegExp(importedName);
  const direct = new RegExp(
    `export\\s*\\{[^}]*\\b(${names})\\s+as\\s+${escaped}(?![A-Za-z0-9_$])[^}]*\\}\\s*from\\s*['"][^'"]*${modulePattern}[^'"]*['"]`,
  );
  const directMatch = direct.exec(text);
  if (directMatch !== null) return directMatch[1];
  const sameName = new RegExp(
    `export\\s*\\{[^}]*\\b(${names})\\b(?!\\s+as\\s)[^}]*\\}\\s*from\\s*['"][^'"]*${modulePattern}[^'"]*['"]`,
  );
  const sameMatch = sameName.exec(text);
  if (sameMatch !== null && importedName === sameMatch[1]) return sameMatch[1];
  const fakeContext = { ...context, filename: base };
  // 次の段: export { X as importedName } from './next' または export { importedName } from './next'。
  const relay = new RegExp(
    `export\\s*\\{[^}]*\\b([A-Za-z_$][A-Za-z0-9_$]*)\\s+as\\s+${escaped}(?![A-Za-z0-9_$])[^}]*\\}\\s*from\\s*['"](\\.[^'"]+)['"]`,
  );
  const relayMatch = relay.exec(text);
  if (relayMatch !== null) {
    return reexportedReaderName(fakeContext, relayMatch[2], relayMatch[1], readers, modulePattern, depth + 1, visited);
  }
  const relaySame = new RegExp(
    `export\\s*\\{[^}]*(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])(?!\\s+as\\s)[^}]*\\}\\s*from\\s*['"](\\.[^'"]+)['"]`,
  );
  const relaySameMatch = relaySame.exec(text);
  if (relaySameMatch !== null) {
    return reexportedReaderName(fakeContext, relaySameMatch[1], importedName, readers, modulePattern, depth + 1, visited);
  }
  for (const match of text.matchAll(/export\s*\*\s*from\s*['"](\.[^'"]+)['"]/g)) {
    if (readers.has(importedName) && match[1].includes(modulePattern)) return importedName;
    const found = reexportedReaderName(fakeContext, match[1], importedName, readers, modulePattern, depth + 1, visited);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** `export * as ns from '...'` 形式の名前空間再 export の参照先をたどる。 */
function reexportedNamespaceTarget(context, source, importedName, depth = 0, visited = new Set()) {
  if (depth > 4 || typeof source !== 'string' || !source.startsWith('.')) return undefined;
  const base = resolve(dirname(context.filename), source.replace(/\.js$/, '.ts'));
  if (visited.has(base)) return undefined;
  visited.add(base);
  const text = readModuleText(context, source);
  if (text === undefined) return undefined;
  const fakeContext = { ...context, filename: base };
  const escaped = escapeRegExp(importedName);
  const nsExport = new RegExp(
    `export\\s*\\*\\s*as\\s+${escaped}(?![A-Za-z0-9_$])\\s*from\\s*['"](\\.[^'"]+)['"]`,
  );
  const nsMatch = nsExport.exec(text);
  if (nsMatch !== null) {
    return { context: fakeContext, source: nsMatch[1] };
  }
  const relay = new RegExp(
    `export\\s*\\{[^}]*\\b([A-Za-z_$][A-Za-z0-9_$]*)\\s+as\\s+${escaped}(?![A-Za-z0-9_$])[^}]*\\}\\s*from\\s*['"](\\.[^'"]+)['"]`,
  );
  const relayMatch = relay.exec(text);
  if (relayMatch !== null) {
    return reexportedNamespaceTarget(fakeContext, relayMatch[2], relayMatch[1], depth + 1, visited);
  }
  const relaySame = new RegExp(
    `export\\s*\\{[^}]*(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])(?!\\s+as\\s)[^}]*\\}\\s*from\\s*['"](\\.[^'"]+)['"]`,
  );
  const relaySameMatch = relaySame.exec(text);
  if (relaySameMatch !== null) {
    return reexportedNamespaceTarget(fakeContext, relaySameMatch[1], importedName, depth + 1, visited);
  }
  for (const match of text.matchAll(/export\s*\*\s*from\s*['"](\.[^'"]+)['"]/g)) {
    const found = reexportedNamespaceTarget(fakeContext, match[1], importedName, depth + 1, visited);
    if (found !== undefined) return found;
  }
  return undefined;
}

function checksForReexportSource(context, source) {
  const checks = [];
  if (targetMentionsLedger(context, source)) {
    checks.push({
      callee: LEDGER_MODULE,
      messageId: 'ledgerCall',
      aliased: aliasedLedgerSymbol,
      reexported: reexportedLedgerName,
    });
  }
  if (targetMentionsStandaloneInquiry(context, source)) {
    checks.push({
      callee: STANDALONE_INQUIRY_MODULE,
      messageId: 'standaloneCall',
      aliased: aliasedStandaloneInquirySymbol,
      reexported: reexportedStandaloneInquiryName,
    });
  }
  return checks;
}

function reexportedLedgerName(context, source, importedName) {
  return reexportedReaderName(context, source, importedName, LEDGER_READERS, 'workspaceRegistry');
}

function reexportedStandaloneInquiryName(context, source, importedName) {
  return reexportedReaderName(context, source, importedName, STANDALONE_INQUIRY_READERS, 'standalone-inquiries');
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
      standaloneImport: 'Do not import StandaloneInquiryStore from MCP code. Read standalone inquiries through the approved scope reader (scope/inquiryReaders.ts).',
      standaloneCall: 'Do not call StandaloneInquiryStore through a re-export alias. Read standalone inquiries through the approved scope reader (scope/inquiryReaders.ts).',
      standaloneDynamicImport: 'Do not dynamically import StandaloneInquiryStore. Read standalone inquiries through the approved scope reader (scope/inquiryReaders.ts).',
      fsRead: 'Do not read files directly with fs from MCP code. Read through the approved scope readers.',
      brandAssertion: 'Do not forge an Approved target with a type assertion outside the approval module (scope/approval.ts).',
      approvalImport: 'Do not import the approval issuance function outside the approval module and the registration adapters.',
    },
    schema: [],
  },
  create(context) {
    // 名前空間・既定の import の束縛（local 名 -> { callee, readers, messageId }）。
    const memberBindings = new Map();
    // 再 export 元への名前空間 import・動的 import の束縛（local 名 -> { context, source, checks }）。
    const reexportNamespaceBindings = new Map();

    function addReexportNamespaceBinding(localName, bindingContext, source, checksToAdd) {
      const existing = reexportNamespaceBindings.get(localName);
      if (existing === undefined) {
        reexportNamespaceBindings.set(localName, { context: bindingContext, source, checks: [...checksToAdd] });
      } else {
        for (const check of checksToAdd) {
          if (!existing.checks.includes(check)) {
            existing.checks.push(check);
          }
        }
      }
    }

    function registerReexportedNamespace(localName, targetContext, targetSource) {
      const targetCallee = resolveCallee(targetContext, targetSource);
      if (targetCallee === LEDGER_MODULE) {
        memberBindings.set(localName, { callee: LEDGER_MODULE, readers: LEDGER_READERS, messageId: 'ledgerCall' });
        return;
      }
      if (targetCallee === STANDALONE_INQUIRY_MODULE) {
        memberBindings.set(localName, {
          callee: STANDALONE_INQUIRY_MODULE, readers: STANDALONE_INQUIRY_READERS, messageId: 'standaloneCall',
        });
        return;
      }
      const targetChecks = checksForReexportSource(targetContext, targetSource);
      if (targetChecks.length > 0) {
        addReexportNamespaceBinding(localName, targetContext, targetSource, targetChecks);
      }
    }

    function bindDynamicImportTarget(pattern, source, checks) {
      if (pattern.type === 'Identifier') {
        addReexportNamespaceBinding(pattern.name, context, source, checks);
        return;
      }
      if (pattern.type !== 'ObjectPattern') return;
      for (const prop of pattern.properties) {
        if (prop.type !== 'Property') continue;
        const importedName = prop.computed
          ? (prop.key.type === 'Literal' ? String(prop.key.value) : undefined)
          : (prop.key.type === 'Identifier'
            ? prop.key.name
            : (prop.key.type === 'Literal' ? String(prop.key.value) : undefined));
        if (importedName === undefined) continue;
        let reported = false;
        for (const check of checks) {
          const original = (!prop.computed ? check.aliased(context, prop.key) : undefined)
            ?? check.reexported(context, source, importedName);
          if (original !== undefined && !isAllowed(context, check.callee, original)) {
            context.report({ node: prop, messageId: check.messageId });
            reported = true;
            break;
          }
        }
        if (!reported && prop.value.type === 'Identifier') {
          const nsTarget = reexportedNamespaceTarget(context, source, importedName);
          if (nsTarget !== undefined) {
            registerReexportedNamespace(prop.value.name, nsTarget.context, nsTarget.source);
          }
        }
      }
    }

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
        if (callee === STANDALONE_INQUIRY_MODULE) {
          for (const specifier of node.specifiers) {
            if (specifier.type === 'ImportSpecifier') {
              const name = specifier.imported.name;
              if (STANDALONE_INQUIRY_READERS.has(name) && !isAllowed(context, STANDALONE_INQUIRY_MODULE, name)) {
                context.report({ node, messageId: 'standaloneImport' });
              }
            } else {
              memberBindings.set(specifier.local.name, {
                callee: STANDALONE_INQUIRY_MODULE, readers: STANDALONE_INQUIRY_READERS, messageId: 'standaloneCall',
              });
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
        const checks = checksForReexportSource(context, source);
        if (checks.length === 0) return;
        for (const check of checks) {
          for (const specifier of node.specifiers) {
            if (specifier.type === 'ImportSpecifier') {
              const importedName = specifier.imported.name;
              const original = check.aliased(context, specifier.local)
                ?? check.reexported(context, source, importedName);
              if (original !== undefined && !isAllowed(context, check.callee, original)) {
                context.report({ node, messageId: check.messageId });
                break;
              }
            } else if (specifier.type === 'ImportNamespaceSpecifier') {
              addReexportNamespaceBinding(specifier.local.name, context, source, [check]);
            }
          }
        }
        for (const specifier of node.specifiers) {
          if (specifier.type !== 'ImportSpecifier') continue;
          const nsTarget = reexportedNamespaceTarget(context, source, specifier.imported.name);
          if (nsTarget !== undefined) {
            registerReexportedNamespace(specifier.local.name, nsTarget.context, nsTarget.source);
          }
        }
      },
      MemberExpression(node) {
        const property = node.computed
          ? (node.property.type === 'Literal' ? String(node.property.value) : undefined)
          : (node.property.type === 'Identifier' ? node.property.name : undefined);
        if (property === undefined) return;
        if (node.object.type === 'Identifier') {
          const binding = memberBindings.get(node.object.name);
          if (binding !== undefined) {
            if (binding.readers.has(property) && !isAllowed(context, binding.callee, property)) {
              context.report({ node, messageId: binding.messageId });
            }
            return;
          }
          const reexportBinding = reexportNamespaceBindings.get(node.object.name);
          if (reexportBinding === undefined) return;
          for (const check of reexportBinding.checks) {
            const original = (!node.computed ? check.aliased(context, node.property) : undefined)
              ?? check.reexported(reexportBinding.context, reexportBinding.source, property);
            if (original !== undefined && !isAllowed(context, check.callee, original)) {
              context.report({ node, messageId: check.messageId });
              return;
            }
          }
          return;
        }
        const awaitedImport = node.object.type === 'AwaitExpression' && node.object.argument.type === 'ImportExpression'
          ? node.object.argument
          : undefined;
        if (awaitedImport !== undefined && awaitedImport.source.type === 'Literal' && typeof awaitedImport.source.value === 'string') {
          const source = awaitedImport.source.value;
          for (const check of checksForReexportSource(context, source)) {
            const original = (!node.computed ? check.aliased(context, node.property) : undefined)
              ?? check.reexported(context, source, property);
            if (original !== undefined && !isAllowed(context, check.callee, original)) {
              context.report({ node, messageId: check.messageId });
              return;
            }
          }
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
        if (node.source.type !== 'Literal' || typeof node.source.value !== 'string') return;
        const source = node.source.value;
        if (isLedgerModule(context, source)
          && !isAllowed(context, LEDGER_MODULE, DYNAMIC_IMPORT_SYMBOL)) {
          context.report({ node, messageId: 'ledgerDynamicImport' });
          return;
        }
        if (resolveCallee(context, source) === STANDALONE_INQUIRY_MODULE
          && !isAllowed(context, STANDALONE_INQUIRY_MODULE, DYNAMIC_IMPORT_SYMBOL)) {
          context.report({ node, messageId: 'standaloneDynamicImport' });
          return;
        }
        const fsCallee = FS_MODULES.get(source);
        if (fsCallee !== undefined && !isAllowed(context, fsCallee, DYNAMIC_IMPORT_SYMBOL)) {
          context.report({ node, messageId: 'fsRead' });
          return;
        }
        const checks = checksForReexportSource(context, source);
        if (checks.length === 0) return;
        const valueNode = node.parent?.type === 'AwaitExpression' ? node.parent : node;
        if (valueNode.parent?.type === 'VariableDeclarator' && valueNode.parent.init === valueNode) {
          bindDynamicImportTarget(valueNode.parent.id, source, checks);
        } else if (valueNode.parent?.type === 'AssignmentExpression' && valueNode.parent.right === valueNode) {
          bindDynamicImportTarget(valueNode.parent.left, source, checks);
        } else if (
          node.parent?.type === 'MemberExpression'
          && node.parent.object === node
          && !node.parent.computed
          && node.parent.property.type === 'Identifier'
          && node.parent.property.name === 'then'
          && node.parent.parent?.type === 'CallExpression'
          && node.parent.parent.callee === node.parent
        ) {
          const callback = node.parent.parent.arguments[0];
          if ((callback?.type === 'ArrowFunctionExpression' || callback?.type === 'FunctionExpression')
            && callback.params[0] !== undefined) {
            bindDynamicImportTarget(callback.params[0], source, checks);
          }
        }
      },
    };
  },
};

export const mcpScopeLintPlugin = {
  rules: { 'mcp-approved-readers-only': mcpApprovedReadersOnly },
};
