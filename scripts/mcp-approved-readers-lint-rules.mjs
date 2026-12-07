import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { MCP_APPROVED_READER_ALLOWLIST } from './mcp-approved-readers-allowlist.mjs';

// takt-mcp の許可範囲の関所を迂回する依存を落とす規則（docs/design/mcp-scope-family.md、PR-1 / PR-5）。
// 台帳・ワークフロー・runtimeConfig・configSnapshot・単独質問の生の reader への直接 import、
// barrel・別名の再 export・名前空間再 export を経た呼出し（TypeChecker 優先 + 4 段静的フォールバック）、
// 動的 import、fs の直接読取りを診断する。
// 承認モジュールの外での Approved への型アサーションと、承認の発行関数の import・再 export、
// 承認モジュールを名前空間・既定・動的 import で丸ごと持ち出すことも落とす。
// createRequire の require と process.getBuiltinModule での読み込みは動的 import と同じに扱い、
// 指定子が静的に決まらない読み込みと、登録アダプターの外の生の McpServer.registerTool も落とす。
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
// 生の McpServer.registerTool に触れてよいのは、登録アダプターの本体（呼出元と、それを囲む関数の名前の完全一致）だけ。
// 読み取りだけの道具も承認を発行するので、例外にせずアダプターで登録する。
const TOOL_REGISTRATION_ADAPTERS = new Set([
  'src/features/mcp/server.ts\0registerTool',
  'src/features/mcp/epicOperations.ts\0registerEpicTools',
  'src/features/director/mcp.ts\0registerGuarded',
]);
const RAW_TOOL_REGISTRATION = 'registerTool';
const CREATE_REQUIRE_MODULES = new Set(['node:module', 'module']);
const TS_EXPRESSION_WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion']);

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
  // 開いた記述子・FileHandle から読めるので、open も読取りとして扱う。flag が書込みだけかは見ない。
  'open', 'openSync',
]);
const FS_PROMISES_BINDING = { callee: 'node:fs/promises', readers: FS_READERS, messageId: 'fsRead' };
const DYNAMIC_IMPORT_SYMBOL = '(dynamic import)';
// 指定子が静的に決まらない読み込み（補間のあるテンプレートリテラル・変数・式）の許可一覧の呼出先。
const NON_STATIC_SPECIFIER = '(non-static specifier)';

const allowlist = new Set(MCP_APPROVED_READER_ALLOWLIST.map(
  ({ caller, callee, symbol }) => `${caller}\0${callee}\0${symbol}`,
));

/** 文字列リテラルと補間の無いテンプレートリテラルの値。それ以外は undefined。 */
function staticString(node) {
  if (node?.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

/** import・export・分割代入のキーの名前。計算キーは静的な文字列のときだけ。 */
function keyName(key, computed) {
  if (computed) return staticString(key);
  return key.type === 'Identifier' ? key.name : staticString(key);
}

function unwrapTypeAssertions(node) {
  let current = node;
  while (current !== undefined && current !== null && TS_EXPRESSION_WRAPPERS.has(current.type)) current = current.expression;
  return current;
}

/** 囲む関数の名前。無名の関数は、型アサーションを外して代入先の変数の名前を使う。 */
function enclosingFunctionName(node) {
  for (let current = node.parent; current !== undefined && current !== null; current = current.parent) {
    if (current.type === 'FunctionDeclaration') return current.id?.name;
    if (current.type !== 'FunctionExpression' && current.type !== 'ArrowFunctionExpression') continue;
    let holder = current.parent;
    while (holder !== undefined && holder !== null && TS_EXPRESSION_WRAPPERS.has(holder.type)) holder = holder.parent;
    if (holder?.type === 'VariableDeclarator' && holder.id.type === 'Identifier') return holder.id.name;
    return current.id?.name;
  }
  return undefined;
}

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

/** TypeScript AST から実在する相対再 export 宣言だけを抽出する（コメント・文字列リテラルを除外）。 */
function parseStaticReexports(filePath, text) {
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, false);
  const namedExports = [];
  const namespaceExports = [];
  const starSources = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue;
    const specifier = statement.moduleSpecifier;
    if (specifier === undefined || !ts.isStringLiteral(specifier) || !specifier.text.startsWith('.')) continue;
    const source = specifier.text;
    const clause = statement.exportClause;
    if (clause === undefined) {
      starSources.push(source);
      continue;
    }
    if (ts.isNamespaceExport(clause)) {
      namespaceExports.push({ exportedName: clause.name.text, source });
      continue;
    }
    if (ts.isNamedExports(clause)) {
      for (const element of clause.elements) {
        if (element.isTypeOnly) continue;
        const exportedName = element.name.text;
        const originalName = element.propertyName?.text ?? exportedName;
        namedExports.push({ exportedName, originalName, source });
      }
    }
  }
  return { namedExports, namespaceExports, starSources };
}

function isResolvableStaticTarget(fromFile, source) {
  const targetFile = resolveRelativeTsFile(fromFile, source);
  if (targetFile === undefined) return false;
  const targetCallee = relative(repositoryRoot, targetFile).replaceAll('\\', '/');
  return MODULE_TO_TARGET.has(targetCallee) || readModuleText(targetFile) !== undefined;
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

  const { namedExports, starSources } = parseStaticReexports(nextFile, text);

  // 実在する明示的再 export / 別名は export * より優先する。
  for (const entry of namedExports) {
    if (entry.exportedName !== importedName) continue;
    if (isResolvableStaticTarget(nextFile, entry.source)) {
      return resolveViaStaticReexports(nextFile, entry.source, entry.originalName, depth + 1, visited);
    }
  }

  // export * from './...'
  for (const starSource of starSources) {
    const found = resolveViaStaticReexports(nextFile, starSource, importedName, depth + 1, visited);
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

  const { namedExports, namespaceExports, starSources } = parseStaticReexports(nextFile, text);

  const nsEntry = namespaceExports.find((entry) => entry.exportedName === importedName);
  if (nsEntry !== undefined) {
    return { fromFile: nextFile, source: nsEntry.source };
  }

  for (const entry of namedExports) {
    if (entry.exportedName !== importedName) continue;
    if (isResolvableStaticTarget(nextFile, entry.source)) {
      return reexportedNamespaceTarget(nextFile, entry.source, entry.originalName, depth + 1, visited);
    }
  }

  for (const starSource of starSources) {
    const found = reexportedNamespaceTarget(nextFile, starSource, importedName, depth + 1, visited);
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
      approvalModuleObject: 'Do not take the approval module as a namespace, default, or dynamic import outside the approval module and the registration adapters, because it carries the issuance function. Import only the names you need.',
      approvalReexport: 'Do not re-export the approval issuance function outside the approval module and the registration adapters.',
      rawToolRegistration: 'Do not register an MCP tool with the raw McpServer.registerTool. Register it through the approval registration adapter (registerTool in mcp/server.ts or registerGuarded in director/mcp.ts) and list it in scope/registry.ts.',
      nonStaticModuleLoad: 'Do not load a module from a non-static specifier. The lint cannot check what it loads; use a string literal specifier.',
    },
    schema: [],
  },
  create(context) {
    // 名前空間・既定の import の束縛（Variable または識別子名 -> { callee, readers, messageId }）。
    const memberBindings = new Map();
    // 再 export 元への名前空間 import・動的 import の束縛（Variable または識別子名 -> { fromFile, source }）。
    const reexportNamespaceBindings = new Map();

    function bindingKeyOf(identifierNode) {
      let scope = context.sourceCode.getScope(identifierNode);
      while (scope !== null && scope !== undefined) {
        const variable = scope.set.get(identifierNode.name);
        if (variable !== undefined) {
          return variable;
        }
        scope = scope.upper;
      }
      return identifierNode.name;
    }

    /** fs・保護された reader の名前空間に届く式の束縛。`fs.promises` は node:fs/promises として扱う。 */
    function memberBindingOf(expression) {
      const objectNode = unwrapTypeAssertions(expression);
      if (objectNode.type === 'Identifier') return memberBindings.get(bindingKeyOf(objectNode));
      if (objectNode.type !== 'MemberExpression' || keyName(objectNode.property, objectNode.computed) !== 'promises') return undefined;
      return memberBindingOf(objectNode.object)?.callee === 'node:fs' ? FS_PROMISES_BINDING : undefined;
    }

    /** 宣言の後に再代入される変数か。再代入された変数の参照先は静的に決まらない。 */
    function isReassigned(variable) {
      return variable.references.some((reference) => reference.isWrite() && !reference.init);
    }

    /** 識別子で宣言した変数（分割代入でないもの）の初期値。再代入される変数は別名として追わない。 */
    function variableInitializers(identifierNode) {
      const variable = bindingKeyOf(identifierNode);
      if (typeof variable === 'string' || isReassigned(variable)) return [];
      return variable.defs
        .filter((def) => def.type === 'Variable' && def.node.id.type === 'Identifier' && def.node.init !== null)
        .map((def) => def.node.init);
    }

    /**
     * node:module の createRequire を指す式か。名前空間・既定の import 経由のメンバー参照と、
     * createRequire のキーから分割代入した変数と、別名（4段まで）も含める。
     */
    function isCreateRequire(expression, depth = 0) {
      const calleeNode = unwrapTypeAssertions(expression);
      if (calleeNode.type === 'MemberExpression') return keyName(calleeNode.property, calleeNode.computed) === 'createRequire';
      if (calleeNode.type !== 'Identifier' || depth > 4) return false;
      const variable = bindingKeyOf(calleeNode);
      if (typeof variable === 'string' || isReassigned(variable)) return false;
      const definedAsCreateRequire = variable.defs.some((def) => (def.type === 'ImportBinding'
        && def.node.type === 'ImportSpecifier' && keyName(def.node.imported, false) === 'createRequire'
        && CREATE_REQUIRE_MODULES.has(def.parent.source.value))
        || (def.type === 'Variable' && def.name.parent?.type === 'Property' && def.name.parent.value === def.name
          && keyName(def.name.parent.key, def.name.parent.computed) === 'createRequire'));
      if (definedAsCreateRequire) return true;
      return variableInitializers(calleeNode).some((init) => isCreateRequire(init, depth + 1));
    }

    /** createRequire が作った require 関数を指す式か。変数は宣言の初期値から、別名は4段までたどる。 */
    function isRequireFunction(expression, depth = 0) {
      const calleeNode = unwrapTypeAssertions(expression);
      if (calleeNode?.type === 'CallExpression') return isCreateRequire(calleeNode.callee);
      if (calleeNode?.type !== 'Identifier' || depth > 4) return false;
      return variableInitializers(calleeNode).some((init) => isRequireFunction(init, depth + 1));
    }

    /** 指定子を引数に取ってモジュールを読み込む呼出し（createRequire の require、process.getBuiltinModule）。 */
    function isModuleLoadCall(callNode) {
      const calleeNode = unwrapTypeAssertions(callNode.callee);
      if (calleeNode.type === 'MemberExpression') return keyName(calleeNode.property, calleeNode.computed) === 'getBuiltinModule';
      return isRequireFunction(calleeNode);
    }

    /** 宣言の後に再代入されない変数にだけ束縛を移す。 */
    function bindAlias(identifierNode, binding) {
      const key = bindingKeyOf(identifierNode);
      if (typeof key !== 'string' && isReassigned(key)) return;
      memberBindings.set(key, binding);
    }

    function isApprovalIssuerCaller() {
      return APPROVAL_ISSUER_CALLERS.has(callerOf(context));
    }

    function checkApprovalReexport(node) {
      if (node.source === null || node.source === undefined || node.exportKind === 'type') return;
      if (resolveCallee(context, node.source.value) !== APPROVAL_MODULE || isApprovalIssuerCaller()) return;
      const exposesIssuer = node.type === 'ExportAllDeclaration' || node.specifiers.some((specifier) =>
        specifier.exportKind !== 'type' && ISSUE_FUNCTIONS.has(keyName(specifier.local, false)));
      if (exposesIssuer) context.report({ node, messageId: 'approvalReexport' });
    }

    function registerReexportedNamespace(localNode, targetFromFile, targetSource) {
      const targetCallee = resolveCalleeFromFile(targetFromFile, targetSource);
      const directTarget = targetCallee !== undefined ? MODULE_TO_TARGET.get(targetCallee) : undefined;
      if (directTarget !== undefined) {
        memberBindings.set(bindingKeyOf(localNode), {
          callee: targetCallee,
          readers: directTarget.symbols,
          messageId: directTarget.messages.call,
        });
        return;
      }
      if (typeof targetSource === 'string' && targetSource.startsWith('.')) {
        reexportNamespaceBindings.set(bindingKeyOf(localNode), { fromFile: targetFromFile, source: targetSource });
      }
    }

    function bindDynamicImportTarget(pattern, source) {
      if (pattern.type === 'Identifier') {
        reexportNamespaceBindings.set(bindingKeyOf(pattern), { fromFile: context.filename, source });
        return;
      }
      if (pattern.type !== 'ObjectPattern') return;
      const callee = resolveCallee(context, source);
      for (const prop of pattern.properties) {
        if (prop.type !== 'Property') continue;
        const importedName = keyName(prop.key, prop.computed);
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
            registerReexportedNamespace(prop.value, nsTarget.fromFile, nsTarget.source);
          }
        }
      }
    }

    /**
     * import()・require()・process.getBuiltinModule() の指定子を調べる。静的に決まらない指定子は許可一覧の外で落とす。
     * fs は、読み込んだ値がどこへ渡るかを追わず、読み込みの時点で落とす。
     */
    function checkModuleLoad(node, specifierNode, isImportExpression) {
      if (specifierNode === undefined) return;
      const source = staticString(specifierNode);
      if (source === undefined) {
        if (!isAllowed(context, NON_STATIC_SPECIFIER, DYNAMIC_IMPORT_SYMBOL)) context.report({ node, messageId: 'nonStaticModuleLoad' });
        return;
      }
      const callee = resolveCallee(context, source);
      if (callee === APPROVAL_MODULE) {
        if (!isApprovalIssuerCaller()) context.report({ node, messageId: 'approvalModuleObject' });
        return;
      }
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
      let valueNode = node;
      while (valueNode.parent?.type === 'AwaitExpression' || TS_EXPRESSION_WRAPPERS.has(valueNode.parent?.type)) valueNode = valueNode.parent;
      if (valueNode.parent?.type === 'VariableDeclarator' && valueNode.parent.init === valueNode) {
        bindDynamicImportTarget(valueNode.parent.id, source);
      } else if (valueNode.parent?.type === 'AssignmentExpression' && valueNode.parent.right === valueNode) {
        bindDynamicImportTarget(valueNode.parent.left, source);
      } else if (
        isImportExpression
        && node.parent?.type === 'MemberExpression'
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
    }

    /**
     * 束縛のパターン（宣言・引数）の分割代入の元が持つ registerTool が、McpServer の宣言でないと型から確かめられるか。
     * 承認の登録アダプターを持つ依存からの取り出しだけを通す。型が引けないときと代入式の分割代入は確かめられないとする。
     */
    function destructuresNonServerRegisterTool(patternNode) {
      const services = context.sourceCode.parserServices;
      const checker = services?.program?.getTypeChecker();
      const tsNode = services?.esTreeNodeToTSNodeMap?.get(patternNode);
      if (checker === undefined || tsNode === undefined || !ts.isObjectBindingPattern(tsNode)) return false;
      const declarations = checker.getTypeAtLocation(tsNode).getProperty(RAW_TOOL_REGISTRATION)?.declarations ?? [];
      return declarations.length > 0 && declarations.every((declaration) =>
        !(ts.isClassDeclaration(declaration.parent) && declaration.parent.name?.text === 'McpServer'));
    }

    function checkRawToolRegistration(node, propertyName) {
      if (propertyName !== RAW_TOOL_REGISTRATION) return;
      if (TOOL_REGISTRATION_ADAPTERS.has(`${callerOf(context)}\0${enclosingFunctionName(node)}`)) return;
      context.report({ node, messageId: 'rawToolRegistration' });
    }

    return {
      ImportDeclaration(node) {
        if (node.importKind === 'type') return;
        const source = node.source.value;
        const callee = resolveCallee(context, source);
        if (callee === APPROVAL_MODULE) {
          if (isApprovalIssuerCaller()) return;
          for (const specifier of node.specifiers) {
            if (specifier.type !== 'ImportSpecifier') {
              context.report({ node: specifier, messageId: 'approvalModuleObject' });
            } else if (specifier.importKind !== 'type' && ISSUE_FUNCTIONS.has(keyName(specifier.imported, false))) {
              context.report({ node, messageId: 'approvalImport' });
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
              memberBindings.set(bindingKeyOf(specifier.local), {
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
              const name = keyName(specifier.imported, false);
              if (FS_READERS.has(name) && !isAllowed(context, fsCallee, name)) {
                context.report({ node, messageId: 'fsRead' });
              } else if (name === 'promises' && fsCallee === 'node:fs') {
                memberBindings.set(bindingKeyOf(specifier.local), FS_PROMISES_BINDING);
              }
            } else {
              memberBindings.set(bindingKeyOf(specifier.local), { callee: fsCallee, readers: FS_READERS, messageId: 'fsRead' });
            }
          }
          return;
        }
        if (typeof source !== 'string' || !source.startsWith('.')) return;
        for (const specifier of node.specifiers) {
          if (specifier.type === 'ImportNamespaceSpecifier') {
            reexportNamespaceBindings.set(bindingKeyOf(specifier.local), { fromFile: context.filename, source });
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
            registerReexportedNamespace(specifier.local, nsTarget.fromFile, nsTarget.source);
          }
        }
      },
      MemberExpression(node) {
        const propertyNameOf = (memberNode) => keyName(memberNode.property, memberNode.computed);
        const resolveNamespaceChain = (targetNode, depth = 0) => {
          if (depth > 4) return undefined;
          if (targetNode.type === 'Identifier') {
            return reexportNamespaceBindings.get(bindingKeyOf(targetNode));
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
        checkRawToolRegistration(node, property);
        const binding = memberBindingOf(node.object);
        if (binding !== undefined) {
          if (binding.readers.has(property) && !isAllowed(context, binding.callee, property)) {
            context.report({ node, messageId: binding.messageId });
          }
          return;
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
        const source = staticString(awaitedImport?.source);
        if (source !== undefined) {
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
      ObjectPattern(node) {
        // 宣言・代入式・引数・入れ子の分割代入。登録アダプターを持つ依存から取り出す形だけを型で見分けて通す。
        for (const prop of node.properties) {
          if (prop.type !== 'Property' || keyName(prop.key, prop.computed) !== RAW_TOOL_REGISTRATION) continue;
          if (!destructuresNonServerRegisterTool(node)) checkRawToolRegistration(prop, RAW_TOOL_REGISTRATION);
        }
      },
      VariableDeclarator(node) {
        if (node.init === null || node.init === undefined) return;
        const binding = memberBindingOf(node.init);
        if (binding === undefined) return;
        if (node.id.type === 'Identifier') {
          bindAlias(node.id, binding);
          return;
        }
        if (node.id.type !== 'ObjectPattern') return;
        for (const prop of node.id.properties) {
          if (prop.type === 'RestElement') {
            if (prop.argument.type === 'Identifier') bindAlias(prop.argument, binding);
            continue;
          }
          const name = keyName(prop.key, prop.computed);
          if (name === undefined) continue;
          if (binding.readers.has(name) && !isAllowed(context, binding.callee, name)) {
            context.report({ node: prop, messageId: binding.messageId });
          } else if (name === 'promises' && binding.callee === 'node:fs' && prop.value.type === 'Identifier') {
            bindAlias(prop.value, FS_PROMISES_BINDING);
          }
        }
      },
      ExportNamedDeclaration: checkApprovalReexport,
      ExportAllDeclaration: checkApprovalReexport,
      ImportExpression(node) {
        checkModuleLoad(node, node.source, true);
      },
      CallExpression(node) {
        if (isModuleLoadCall(node)) checkModuleLoad(node, node.arguments[0], false);
      },
    };
  },
};

export const mcpScopeLintPlugin = {
  rules: { 'mcp-approved-readers-only': mcpApprovedReadersOnly },
};
