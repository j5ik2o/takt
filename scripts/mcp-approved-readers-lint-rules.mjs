import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { MCP_APPROVED_READER_ALLOWLIST } from './mcp-approved-readers-allowlist.mjs';

// takt-mcp の許可範囲の関所を迂回する依存を落とす規則（docs/design/mcp-scope-family.md、PR-1 / PR-5）。
// 台帳・ワークフロー・runtimeConfig・configSnapshot・単独質問の生の reader への直接 import、
// barrel・別名の再 export・名前空間再 export を経た呼出し（TypeChecker 優先 + 4 段静的フォールバック）、
// 動的 import、fs の直接読取りを診断する。
// 承認モジュールの外での Approved への型アサーションと、承認の発行関数の import も落とす。
// 既存の呼出辺は、許可一覧（mcp-approved-readers-allowlist.mjs）の
// 呼出元・呼出先・symbol の完全一致でだけ通す。ディレクトリ単位の例外は無い。

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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

const PROTECTED_READER_TARGETS = [
  {
    id: 'ledger',
    modules: new Set(['src/infra/config/global/workspaceRegistry.ts']),
    symbols: new Set(['readWorkspaceRegistry', 'readWorkspace', 'findWorkspaceForRepository']),
    messages: {
      import: 'ledgerImport',
      call: 'ledgerCall',
      dynamicImport: 'ledgerDynamicImport',
    },
  },
  {
    id: 'workflow',
    modules: new Set([
      'src/infra/config/loaders/workflowResolver.ts',
      'src/infra/config/loaders/workflowFileLoader.ts',
      'src/infra/config/loaders/workflowResolvedLoader.ts',
      'src/infra/config/loaders/workflowCallResolver.ts',
      'src/infra/config/loaders/workflowLoader.ts',
      'src/infra/config/loaders/workflowDiscovery.ts',
    ]),
    symbols: new Set([
      'loadWorkflowByIdentifier',
      'loadWorkflowByIdentifierForWorkflowCall',
      'loadWorkflow',
      'listWorkflows',
      'listWorkflowEntries',
      'loadAllWorkflows',
      'loadAllWorkflowsWithSources',
      'loadAllWorkflowDiscovery',
      'loadAllWorkflowDiscoveryWithSources',
      'loadAllStandaloneWorkflows',
      'loadAllStandaloneWorkflowsWithSources',
      'listStandaloneWorkflowEntries',
      'loadWorkflowFromFile',
      'loadWorkflowFromFileForDiscovery',
      'loadWorkflowFileWithResolutionOptions',
      'resolveWorkflowCallTarget',
      'getBuiltinWorkflow',
    ]),
    messages: {
      import: 'workflowImport',
      call: 'workflowCall',
      dynamicImport: 'workflowDynamicImport',
    },
  },
  {
    id: 'runtimeConfig',
    modules: new Set([
      'src/infra/config/runtime-provider/loader.ts',
      'src/infra/config/runtime-provider/invocation.ts',
    ]),
    symbols: new Set([
      'loadRuntimeProviderFileAt',
      'resolveRuntimeProviderFile',
      'resolveRuntimeProviderFileWithOrigins',
      'resolveInvocationRuntimeProviderFileWithOrigins',
    ]),
    messages: {
      import: 'runtimeConfigImport',
      call: 'runtimeConfigCall',
      dynamicImport: 'runtimeConfigDynamicImport',
    },
  },
  {
    id: 'configSnapshot',
    modules: new Set([
      'src/infra/config/project/projectConfig.ts',
      'src/infra/config/global/globalConfig.ts',
      'src/infra/config/global/globalConfigCore.ts',
    ]),
    symbols: new Set([
      'loadProjectConfig',
      'loadProjectConfigTraceState',
      'loadGlobalConfig',
      'loadGlobalConfigTraceState',
    ]),
    messages: {
      import: 'configImport',
      call: 'configCall',
      dynamicImport: 'configDynamicImport',
    },
  },
  {
    // 単独質問の保存先。MCP 層からは scope/inquiryReaders.ts だけが触る。
    id: 'standaloneInquiry',
    modules: new Set(['src/infra/goals/standalone-inquiries.ts']),
    symbols: new Set(['StandaloneInquiryStore']),
    messages: {
      import: 'standaloneImport',
      call: 'standaloneCall',
      dynamicImport: 'standaloneDynamicImport',
    },
  },
];

const MODULE_TO_TARGET = new Map();
for (const target of PROTECTED_READER_TARGETS) {
  for (const mod of target.modules) {
    MODULE_TO_TARGET.set(mod, target);
  }
}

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
function resolveCalleeFromFile(fromFile, source) {
  if (typeof source !== 'string') return undefined;
  if (!source.startsWith('.')) return FS_MODULES.get(source) ?? source;
  const resolved = relative(repositoryRoot, resolve(dirname(fromFile), source)).replaceAll('\\', '/');
  return resolved.replace(/\.js$/, '.ts');
}

function resolveCallee(context, source) {
  return resolveCalleeFromFile(context.filename, source);
}

function readModuleText(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function resolveRelativeTsFile(fromFile, source) {
  if (typeof source !== 'string' || !source.startsWith('.')) return undefined;
  return resolve(dirname(fromFile), source.replace(/\.js$/, '.ts'));
}

function findProtectedTargetByDecl(declFile, symbolName) {
  const target = MODULE_TO_TARGET.get(declFile);
  if (target !== undefined && target.symbols.has(symbolName)) {
    return { target, callee: declFile, symbol: symbolName };
  }
  return undefined;
}

/** TypeChecker 優先経路: 再 export / barrel / 別名を最終宣言元まで解決して照合する。 */
function resolveViaTypeChecker(context, localNode) {
  const services = context.sourceCode.parserServices;
  const checker = services?.program?.getTypeChecker();
  if (checker === undefined || services.esTreeNodeToTSNodeMap === undefined) return undefined;
  try {
    const tsNode = services.esTreeNodeToTSNodeMap.get(localNode);
    const symbol = checker.getSymbolAtLocation(tsNode);
    if (symbol === undefined) return undefined;
    const resolved = (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
    for (const declaration of resolved.declarations ?? []) {
      const declFile = relative(repositoryRoot, declaration.getSourceFile().fileName).replaceAll('\\', '/');
      const matched = findProtectedTargetByDecl(declFile, resolved.name);
      if (matched !== undefined) {
        return matched;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 静的チェーンフォールバック（TypeChecker なし環境用）: 最大 4 段まで再 export / export * を追跡する。 */
function resolveViaStaticReexports(fromFile, source, importedName, depth = 0, visited = new Map()) {
  if (depth > 4) return undefined;
  const nextFile = resolveRelativeTsFile(fromFile, source);
  if (nextFile === undefined) return undefined;
  const visitKey = `${nextFile}\0${importedName}`;
  const prevDepth = visited.get(visitKey);
  if (prevDepth !== undefined && prevDepth <= depth) return undefined;
  visited.set(visitKey, depth);

  const nextCallee = relative(repositoryRoot, nextFile).replaceAll('\\', '/');
  const direct = findProtectedTargetByDecl(nextCallee, importedName);
  if (direct !== undefined) {
    return direct;
  }

  const text = readModuleText(nextFile);
  if (text === undefined) return undefined;

  const escapedName = escapeRegExp(importedName);

  // export { Original as importedName } from './...'
  const aliasPattern = new RegExp(
    `export\\s*\\{[^}]*\\b([A-Za-z_$][A-Za-z0-9_$]*)\\s+as\\s+${escapedName}(?![A-Za-z0-9_$])[^}]*\\}\\s*from\\s*['"](\\.[^'"]+)['"]`,
    'g',
  );
  const explicitAlias = [...text.matchAll(aliasPattern)][0];
  if (explicitAlias !== undefined) {
    return resolveViaStaticReexports(nextFile, explicitAlias[2], explicitAlias[1], depth + 1, visited);
  }

  // export { importedName } from './...'
  const samePattern = new RegExp(
    `export\\s*\\{[^}]*(?<![A-Za-z0-9_$])${escapedName}(?![A-Za-z0-9_$])(?!\\s+as\\s)[^}]*\\}\\s*from\\s*['"](\\.[^'"]+)['"]`,
    'g',
  );
  const explicitSame = [...text.matchAll(samePattern)][0];
  if (explicitSame !== undefined) {
    return resolveViaStaticReexports(nextFile, explicitSame[1], importedName, depth + 1, visited);
  }

  // export * from './...'
  const starPattern = /export\s*\*\s*from\s*['"](\.[^'"]+)['"]/g;
  for (const match of text.matchAll(starPattern)) {
    const found = resolveViaStaticReexports(nextFile, match[1], importedName, depth + 1, visited);
    if (found !== undefined) return found;
  }

  return undefined;
}

/** `export * as ns from '...'` 形式の名前空間再 export の参照先をたどる。 */
function reexportedNamespaceTarget(fromFile, source, importedName, depth = 0, visited = new Map()) {
  if (depth > 4) return undefined;
  const nextFile = resolveRelativeTsFile(fromFile, source);
  if (nextFile === undefined) return undefined;
  const visitKey = `${nextFile}\0${importedName}`;
  const prevDepth = visited.get(visitKey);
  if (prevDepth !== undefined && prevDepth <= depth) return undefined;
  visited.set(visitKey, depth);

  const text = readModuleText(nextFile);
  if (text === undefined) return undefined;

  const escaped = escapeRegExp(importedName);
  const nsExport = new RegExp(
    `export\\s*\\*\\s*as\\s+${escaped}(?![A-Za-z0-9_$])\\s*from\\s*['"](\\.[^'"]+)['"]`,
  );
  const nsMatch = nsExport.exec(text);
  if (nsMatch !== null) {
    return { fromFile: nextFile, source: nsMatch[1] };
  }

  const relay = new RegExp(
    `export\\s*\\{[^}]*\\b([A-Za-z_$][A-Za-z0-9_$]*)\\s+as\\s+${escaped}(?![A-Za-z0-9_$])[^}]*\\}\\s*from\\s*['"](\\.[^'"]+)['"]`,
  );
  const relayMatch = relay.exec(text);
  if (relayMatch !== null) {
    return reexportedNamespaceTarget(nextFile, relayMatch[2], relayMatch[1], depth + 1, visited);
  }

  const relaySame = new RegExp(
    `export\\s*\\{[^}]*(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])(?!\\s+as\\s)[^}]*\\}\\s*from\\s*['"](\\.[^'"]+)['"]`,
  );
  const relaySameMatch = relaySame.exec(text);
  if (relaySameMatch !== null) {
    return reexportedNamespaceTarget(nextFile, relaySameMatch[1], importedName, depth + 1, visited);
  }

  for (const match of text.matchAll(/export\s*\*\s*from\s*['"](\.[^'"]+)['"]/g)) {
    const found = reexportedNamespaceTarget(nextFile, match[1], importedName, depth + 1, visited);
    if (found !== undefined) return found;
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
      workflowImport: 'Do not import raw workflow loaders directly. Read workflows through the approved scope reader (scope/readers.ts).',
      workflowCall: 'Do not call raw workflow loaders through a barrel or re-export alias. Read workflows through the approved scope reader (scope/readers.ts).',
      workflowDynamicImport: 'Do not dynamically import raw workflow loader modules. Read workflows through the approved scope reader (scope/readers.ts).',
      runtimeConfigImport: 'Do not import raw runtime config loaders directly. Read runtime config through the approved scope reader (scope/readers.ts).',
      runtimeConfigCall: 'Do not call raw runtime config loaders through a re-export alias. Read runtime config through the approved scope reader (scope/readers.ts).',
      runtimeConfigDynamicImport: 'Do not dynamically import raw runtime config modules. Read runtime config through the approved scope reader (scope/readers.ts).',
      configImport: 'Do not import raw config loaders directly. Read config snapshots through the approved scope reader (scope/readers.ts).',
      configCall: 'Do not call raw config loaders through a re-export alias. Read config snapshots through the approved scope reader (scope/readers.ts).',
      configDynamicImport: 'Do not dynamically import raw config modules. Read config snapshots through the approved scope reader (scope/readers.ts).',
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
    // 再 export 元への名前空間 import・動的 import の束縛（local 名 -> { fromFile, source }）。
    const reexportNamespaceBindings = new Map();

    function registerReexportedNamespace(localName, targetFromFile, targetSource) {
      const targetCallee = resolveCalleeFromFile(targetFromFile, targetSource);
      const directTarget = targetCallee !== undefined ? MODULE_TO_TARGET.get(targetCallee) : undefined;
      if (directTarget !== undefined) {
        memberBindings.set(localName, {
          callee: targetCallee,
          readers: directTarget.symbols,
          messageId: directTarget.messages.call,
        });
        return;
      }
      if (typeof targetSource === 'string' && targetSource.startsWith('.')) {
        reexportNamespaceBindings.set(localName, { fromFile: targetFromFile, source: targetSource });
      }
    }

    function bindDynamicImportTarget(pattern, source) {
      if (pattern.type === 'Identifier') {
        reexportNamespaceBindings.set(pattern.name, { fromFile: context.filename, source });
        return;
      }
      if (pattern.type !== 'ObjectPattern') return;
      const callee = resolveCallee(context, source);
      for (const prop of pattern.properties) {
        if (prop.type !== 'Property') continue;
        const importedName = prop.computed
          ? (prop.key.type === 'Literal' ? String(prop.key.value) : undefined)
          : (prop.key.type === 'Identifier'
            ? prop.key.name
            : (prop.key.type === 'Literal' ? String(prop.key.value) : undefined));
        if (importedName === undefined) continue;
        const matched = (!prop.computed ? resolveViaTypeChecker(context, prop.key) : undefined)
          ?? resolveViaStaticReexports(context.filename, source, importedName);
        if (
          matched !== undefined
          && !isAllowed(context, matched.callee, matched.symbol)
          && (callee === undefined || !isAllowed(context, callee, importedName))
        ) {
          context.report({ node: prop, messageId: matched.target.messages.call });
          continue;
        }
        if (prop.value.type === 'Identifier') {
          const nsTarget = reexportedNamespaceTarget(context.filename, source, importedName);
          if (nsTarget !== undefined) {
            registerReexportedNamespace(prop.value.name, nsTarget.fromFile, nsTarget.source);
          }
        }
      }
    }

    return {
      ImportDeclaration(node) {
        if (node.importKind === 'type') return;
        const source = node.source.value;
        const callee = resolveCallee(context, source);
        if (callee === APPROVAL_MODULE) {
          if (!APPROVAL_ISSUER_CALLERS.has(callerOf(context))) {
            for (const specifier of node.specifiers) {
              if (specifier.type === 'ImportSpecifier' && specifier.importKind !== 'type' && ISSUE_FUNCTIONS.has(specifier.imported.name)) {
                context.report({ node, messageId: 'approvalImport' });
              }
            }
          }
          return;
        }
        const directTarget = callee !== undefined ? MODULE_TO_TARGET.get(callee) : undefined;
        if (directTarget !== undefined) {
          for (const specifier of node.specifiers) {
            if (specifier.type === 'ImportSpecifier') {
              if (specifier.importKind === 'type') continue;
              const name = specifier.imported.name;
              if (directTarget.symbols.has(name) && !isAllowed(context, callee, name)) {
                context.report({ node, messageId: directTarget.messages.import });
              }
            } else {
              memberBindings.set(specifier.local.name, {
                callee,
                readers: directTarget.symbols,
                messageId: directTarget.messages.call,
              });
            }
          }
          return;
        }
        const fsCallee = FS_MODULES.get(source);
        if (fsCallee !== undefined) {
          for (const specifier of node.specifiers) {
            if (specifier.type === 'ImportSpecifier') {
              if (specifier.importKind === 'type') continue;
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
        if (typeof source !== 'string' || !source.startsWith('.')) return;
        for (const specifier of node.specifiers) {
          if (specifier.type === 'ImportNamespaceSpecifier') {
            reexportNamespaceBindings.set(specifier.local.name, { fromFile: context.filename, source });
            continue;
          }
          if (specifier.type !== 'ImportSpecifier' || specifier.importKind === 'type') continue;
          const importedName = specifier.imported.name;
          const matched = resolveViaTypeChecker(context, specifier.local)
            ?? resolveViaStaticReexports(context.filename, source, importedName);
          if (
            matched !== undefined
            && !isAllowed(context, matched.callee, matched.symbol)
            && (callee === undefined || !isAllowed(context, callee, importedName))
          ) {
            context.report({ node, messageId: matched.target.messages.call });
            return;
          }
          const nsTarget = reexportedNamespaceTarget(context.filename, source, importedName);
          if (nsTarget !== undefined) {
            registerReexportedNamespace(specifier.local.name, nsTarget.fromFile, nsTarget.source);
          }
        }
      },
      MemberExpression(node) {
        const propertyNameOf = (memberNode) => (
          memberNode.computed
            ? (memberNode.property.type === 'Literal' ? String(memberNode.property.value) : undefined)
            : (memberNode.property.type === 'Identifier' ? memberNode.property.name : undefined)
        );
        const isImportBinding = (identifierNode) => {
          let scope = context.sourceCode.getScope(identifierNode);
          while (scope !== null && scope !== undefined) {
            const variable = scope.set.get(identifierNode.name);
            if (variable !== undefined) {
              return variable.defs.some((def) => def.type === 'ImportBinding');
            }
            scope = scope.upper;
          }
          return true;
        };
        const resolveNamespaceChain = (targetNode, depth = 0) => {
          if (depth > 4) return undefined;
          if (targetNode.type === 'Identifier') {
            if (!isImportBinding(targetNode)) return undefined;
            return reexportNamespaceBindings.get(targetNode.name);
          }
          if (targetNode.type === 'MemberExpression') {
            const parentNs = resolveNamespaceChain(targetNode.object, depth + 1);
            if (parentNs === undefined) return undefined;
            const nestedProp = propertyNameOf(targetNode);
            if (nestedProp === undefined) return undefined;
            return reexportedNamespaceTarget(parentNs.fromFile, parentNs.source, nestedProp);
          }
          return undefined;
        };

        const property = propertyNameOf(node);
        if (property === undefined) return;
        if (node.object.type === 'Identifier') {
          if (!isImportBinding(node.object)) return;
          const binding = memberBindings.get(node.object.name);
          if (binding !== undefined) {
            if (binding.readers.has(property) && !isAllowed(context, binding.callee, property)) {
              context.report({ node, messageId: binding.messageId });
            }
            return;
          }
        }
        const reexportBinding = resolveNamespaceChain(node.object);
        if (reexportBinding !== undefined) {
          const matched = (!node.computed ? resolveViaTypeChecker(context, node.property) : undefined)
            ?? resolveViaStaticReexports(reexportBinding.fromFile, reexportBinding.source, property);
          if (matched !== undefined && !isAllowed(context, matched.callee, matched.symbol)) {
            context.report({ node, messageId: matched.target.messages.call });
          }
          return;
        }
        const awaitedImport = node.object.type === 'AwaitExpression' && node.object.argument.type === 'ImportExpression'
          ? node.object.argument
          : undefined;
        if (awaitedImport !== undefined && awaitedImport.source.type === 'Literal' && typeof awaitedImport.source.value === 'string') {
          const source = awaitedImport.source.value;
          if (!source.startsWith('.')) return;
          const matched = (!node.computed ? resolveViaTypeChecker(context, node.property) : undefined)
            ?? resolveViaStaticReexports(context.filename, source, property);
          if (matched !== undefined && !isAllowed(context, matched.callee, matched.symbol)) {
            context.report({ node, messageId: matched.target.messages.call });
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
        const callee = resolveCallee(context, source);
        const directTarget = callee !== undefined ? MODULE_TO_TARGET.get(callee) : undefined;
        if (directTarget !== undefined && !isAllowed(context, callee, DYNAMIC_IMPORT_SYMBOL)) {
          context.report({ node, messageId: directTarget.messages.dynamicImport });
          return;
        }
        const fsCallee = FS_MODULES.get(source);
        if (fsCallee !== undefined && !isAllowed(context, fsCallee, DYNAMIC_IMPORT_SYMBOL)) {
          context.report({ node, messageId: 'fsRead' });
          return;
        }
        if (!source.startsWith('.')) return;
        const valueNode = node.parent?.type === 'AwaitExpression' ? node.parent : node;
        if (valueNode.parent?.type === 'VariableDeclarator' && valueNode.parent.init === valueNode) {
          bindDynamicImportTarget(valueNode.parent.id, source);
        } else if (valueNode.parent?.type === 'AssignmentExpression' && valueNode.parent.right === valueNode) {
          bindDynamicImportTarget(valueNode.parent.left, source);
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
            bindDynamicImportTarget(callback.params[0], source);
          }
        }
      },
    };
  },
};

export const mcpScopeLintPlugin = {
  rules: { 'mcp-approved-readers-only': mcpApprovedReadersOnly },
};
