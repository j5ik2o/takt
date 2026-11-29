const REMOVAL_FUNCTIONS = new Set(['rm', 'rmSync', 'rmdir', 'rmdirSync']);
const CLONE_REMOVAL_FUNCTIONS = new Set(['rm', 'rmSync', 'rmdir', 'rmdirSync', 'unlink', 'unlinkSync']);
const FS_MODULES = new Set(['node:fs', 'fs', 'node:fs/promises', 'fs/promises']);
const CHILD_PROCESS_MODULES = new Set(['node:child_process', 'child_process']);
const FILE_REMOVAL_COMMANDS = new Set(['execFile', 'execFileSync', 'spawn', 'spawnSync']);
const SHELL_COMMANDS = new Set(['exec', 'execSync']);
const SHELLS = new Set(['sh', 'bash', 'zsh']);
const RM_COMMAND_PATTERN = /\brm\s+(?:-\w*[rR]\w*|--recursive)\b/;
const REPORT_MESSAGE = '作業用クローンを手放すなら、src/infra/task/clone.ts の retireClone を通してください。クローンを消してよいのは、作ったばかりのクローンを捨てる removeFreshCloneTree だけです。一時の置き場を消すなら、scripts/recursive-removal-lint-rules.mjs の許可の一覧に、ファイル・関数・件数と、消す物の理由を書いてください。';
const CLONE_FILE = 'src/infra/task/clone.ts';
const GATE_FUNCTIONS = new Set(['retireClone', 'retireWorkerWorkspace']);
const FRESH_CLONE_CALLERS = new Set(['createSharedClone', 'createSharedCloneAbortable', 'discardFreshClone']);
// 許可の一覧は、ファイル・囲む名前つきの関数・その関数の中の再帰削除の件数の組である。
// 件数が一覧とちょうど同じときだけ通し、残った行（stale）も報告する。
export const recursiveRemovalAllowlist = [
  { file: 'src/infra/task/clone.ts', function: 'removeFreshCloneTree', count: 1, reason: '同じ呼び出しで作ったばかりのクローンを捨てる' },
  { file: 'src/features/workerPool/remoteTaskExecutor.ts', function: 'workspace', count: 1, reason: '#271。worker の作業場所の削除' },
  { file: 'src/features/web-ui/task-actions.ts', function: 'cleanupCentralResources', count: 1, reason: '#282・#284。Web UI のクローンの削除' },
  { file: 'src/infra/task/centralStateRepository.ts', function: 'deleteTask', count: 1, reason: '#282。中央の run の削除' },
  { file: 'src/features/merge/index.ts', function: 'runPrMergeWorkflow', count: 1, reason: '重6。準備が済む前に止まった PR のクローンの作り直し。別の issue で直す' },
  { file: 'src/infra/task/projectLocalTaktSync.ts', function: 'removePath', count: 1, reason: '重7。再実行の準備の `.takt` の同期。別の issue で直す' },
  { file: 'src/infra/task/clone-exec.ts', function: 'cleanupPartialClone', count: 1, reason: '同じ処理で作った一時のクローンと置き場' },
  { file: 'src/infra/workflow/system/system-pr-sync-worktree.ts', function: 'removePrSyncClone', count: 1, reason: '同じ処理で作った一時のクローンと置き場' },
  { file: 'src/features/caccia/index.ts', function: 'cleanupOwnedTemporaryClonesOnExit', count: 1, reason: '同じ処理で作った一時のクローンと置き場' },
  { file: 'src/features/caccia/index.ts', function: 'removeOwnedTemporaryClone', count: 1, reason: '同じ処理で作った一時のクローンと置き場' },
  { file: 'src/infra/goals/merge-git.ts', function: 'mergeGoalBranch', count: 1, reason: '同じ処理で作った一時のクローンと置き場' },
  { file: 'src/features/tasks/execute/taskSpecContext.ts', function: 'restageTaskSpecForExecution', count: 1, reason: '作りかけの run の文脈、ゴールのファイル' },
  { file: 'src/features/tasks/execute/taskSpecContext.ts', function: 'stageTaskSpecForExecution', count: 1, reason: '作りかけの run の文脈、ゴールのファイル' },
  { file: 'src/features/tasks/execute/goalSpecificationContext.ts', function: 'stageGoalSpecificationsForExecution', count: 1, reason: '作りかけの run の文脈、ゴールのファイル' },
  { file: 'src/infra/goals/store.ts', function: 'delete', count: 1, reason: '作りかけの run の文脈、ゴールのファイル' },
  { file: 'src/commands/repertoire/add.ts', function: 'repertoireAddCommand', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/commands/repertoire/remove.ts', function: 'repertoireRemoveCommand', count: 2, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/features/config/deploySkillInternal.ts', function: 'cleanDir', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/features/config/ejectStepFragments.ts', function: 'validateEjectStepFragmentPlan', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/features/exec/facetEditor.ts', function: 'runEditor', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/features/interactive/clipboardImage.ts', function: 'readMacOSClipboardImage', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/features/interactive/imageAttachments.ts', function: 'cleanup', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/features/repertoire/atomic-update.ts', function: 'atomicReplace', count: 2, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/features/repertoire/atomic-update.ts', function: 'cleanupResiduals', count: 2, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/features/tasks/githubImages.ts', function: 'cleanup', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/features/tasks/execute/workflowExecutionBundle.ts', function: 'publishWorkflowExecutionBundle', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/features/workflowAuthoring/attachExecutionBundle.ts', function: 'validateFullResumeStack', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/claude/mcp-config.ts', function: 'cleanup', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/claude/mcp-config.ts', function: 'prepareClaudeMcpConfig', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/config/project/sessionStore.ts', function: 'clearClaudeProjectSessions', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/config/traced/tracedConfigRuntimeBridge.ts', function: 'runRuntimeLoaderProcess', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/copilot/client.ts', function: 'cleanupTmpDir', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/deepseek-harness/credential-patch.ts', function: 'createDeepSeekCredentialPatch', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/deepseek-harness/credential-patch.ts', function: 'dispose', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/deepseek-harness/credential-patch.ts', function: 'disposeSync', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/deepseek-harness/git-plugin.ts', function: 'dispose', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/deepseek-harness/git-plugin.ts', function: 'resolveDeepSeekHarnessGitPlugins', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/deepseek-harness/managed-package.ts', function: 'installLocked', count: 2, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/deepseek-harness/npm-plugin.ts', function: 'dispose', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/deepseek-harness/npm-plugin.ts', function: 'resolveDeepSeekHarnessNpmPlugins', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/deepseek-harness/runtime-state-lock.mjs', function: 'cleanupDeepSeekRuntimeResources', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/deepseek-harness/runtime-state-lock.mjs', function: 'withDeepSeekRuntimeStateFileLock', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/devin/client.ts', function: 'call', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/formal-spec/formalSpecVerifier.ts', function: 'removeVerifyRunDirectory', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/managed-providers/package.ts', function: 'installManagedSdk', count: 2, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/progress-notes/store.ts', function: 'hashTrackedDiff', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/providers/mcp/copilot.ts', function: 'prepare', count: 2, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/providers/mcp/cursor.ts', function: 'prepare', count: 4, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/service/syncConflictFiles.ts', function: 'indexEntriesOf', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/service/syncConflictFiles.ts', function: 'stageChangesAfterPreexistingEdit', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/service/syncConflictFiles.ts', function: 'validateAndStage', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/task/enqueueService.ts', function: 'cleanupTaskSpecDirectory', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/task/companion-git-diff-reader.ts', function: 'createFrozenIndex', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/task/companion-git-diff-reader.ts', function: 'readDiff', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/infra/worker-pool/workerRegistry.ts', function: 'remove', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
  { file: 'src/shared/utils/private-file.ts', function: 'removePrivateDirectory', count: 1, reason: 'provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない' },
];

function literalString(node) {
  return node !== null && node !== undefined && node.type === 'Literal' && typeof node.value === 'string'
    ? node.value : undefined;
}

function memberPropertyName(member) {
  if (!member.computed && member.property.type === 'Identifier') return member.property.name;
  return literalString(member.property);
}

function isComputedUnknown(member) {
  return member.computed && member.property.type !== 'Literal';
}

const recursiveRemovalThroughGate = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Report recursive removal that does not pass through the retireClone gate',
    },
    messages: {
      throughGate: REPORT_MESSAGE,
    },
    schema: [],
  },
  create(context) {
    const filename = context.filename.replaceAll('\\', '/');
    const isCloneFile = filename === CLONE_FILE || filename.endsWith(`/${CLONE_FILE}`);
    const fsNamespaces = new Set();
    const fsPromisesObjects = new Set();
    const fsFunctions = new Map();
    const childProcessNamespaces = new Set();
    const childProcessFunctions = new Map();
    const metaRemovalLocals = new Set();
    const functionStack = [];
    const functionNodes = new Map();
    const candidates = [];

    const report = (node) => context.report({ node, messageId: 'throughGate' });
    const nearestFunctionName = () => {
      for (let index = functionStack.length - 1; index >= 0; index--) {
        if (functionStack[index] !== null) return functionStack[index];
      }
      return null;
    };

    function resolveFsObject(node) {
      if (node.type === 'Identifier') {
        return fsNamespaces.has(node.name) || fsPromisesObjects.has(node.name);
      }
      if (node.type === 'MemberExpression') {
        return memberPropertyName(node) === 'promises'
          && node.object.type === 'Identifier' && fsNamespaces.has(node.object.name);
      }
      return false;
    }

    function fsCallName(callee, names) {
      if (callee.type === 'Identifier') {
        const imported = fsFunctions.get(callee.name);
        return imported !== undefined && names.has(imported) ? imported : undefined;
      }
      if (callee.type === 'MemberExpression' && resolveFsObject(callee.object)) {
        if (isComputedUnknown(callee)) return 'computed';
        const name = memberPropertyName(callee);
        return name !== undefined && names.has(name) ? name : undefined;
      }
      return undefined;
    }

    function isRecursiveRemoval(node, name) {
      if (name === 'computed') return true;
      const options = node.arguments[1];
      if (options === undefined) return false;
      if (options.type !== 'ObjectExpression') return true;
      if (options.properties.some((property) => property.type === 'SpreadElement')) return true;
      return options.properties.some((property) => property.type === 'Property'
        && (property.key.type === 'Identifier' && property.key.name === 'recursive'
          || literalString(property.key) === 'recursive')
        && property.value.type === 'Literal' && property.value.value === true);
    }

    function containsRmLiteral(node) {
      const text = literalString(node);
      if (text !== undefined) return RM_COMMAND_PATTERN.test(text);
      if (node.type === 'ArrayExpression') {
        return node.elements.some((element) => element !== null && containsRmLiteral(element));
      }
      if (node.type === 'TemplateLiteral') {
        return node.quasis.some((quasi) => RM_COMMAND_PATTERN.test(quasi.value.cooked ?? ''));
      }
      return false;
    }

    function childProcessCallName(callee) {
      if (callee.type === 'Identifier') return childProcessFunctions.get(callee.name);
      if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier'
        && childProcessNamespaces.has(callee.object.name)) {
        return memberPropertyName(callee);
      }
      return undefined;
    }

    function isChildProcessRemoval(node) {
      const name = childProcessCallName(node.callee);
      if (name === undefined) return false;
      const command = literalString(node.arguments[0]);
      if (FILE_REMOVAL_COMMANDS.has(name)) {
        if (command === 'rm') return true;
        if (command !== undefined && SHELLS.has(command)) {
          return node.arguments.slice(1).some((argument) => containsRmLiteral(argument));
        }
        return false;
      }
      if (SHELL_COMMANDS.has(name)) {
        if (command !== undefined) return RM_COMMAND_PATTERN.test(command);
        const first = node.arguments[0];
        return first?.type === 'TemplateLiteral'
          && first.quasis.some((quasi) => RM_COMMAND_PATTERN.test(quasi.value.cooked ?? ''));
      }
      return false;
    }

    function trackDestructuring(pattern, fromPromises) {
      for (const property of pattern.properties) {
        if (property.type !== 'Property' || property.value.type !== 'Identifier') continue;
        const keyName = property.key.type === 'Identifier' ? property.key.name : literalString(property.key);
        if (keyName === undefined) continue;
        if (!fromPromises && keyName === 'promises') fsPromisesObjects.add(property.value.name);
        else if (REMOVAL_FUNCTIONS.has(keyName) || CLONE_REMOVAL_FUNCTIONS.has(keyName)) {
          fsFunctions.set(property.value.name, keyName);
        }
      }
    }

    function pushFunction(node) {
      let name = null;
      const parent = node.parent;
      if (node.type === 'FunctionDeclaration') {
        name = node.id?.name ?? null;
      } else if (parent?.type === 'VariableDeclarator' && parent.init === node && parent.id.type === 'Identifier') {
        name = parent.id.name;
      } else if (parent?.type === 'Property' && parent.value === node && !parent.computed && parent.key.type === 'Identifier') {
        name = parent.key.name;
      } else if (parent?.type === 'MethodDefinition' && parent.value === node) {
        name = parent.key.type === 'Identifier' ? parent.key.name : literalString(parent.key) ?? null;
      } else if (parent?.type === 'PropertyDefinition' && parent.value === node && parent.key.type === 'Identifier') {
        name = parent.key.name;
      } else if (parent?.type === 'AssignmentExpression' && parent.right === node && parent.left.type === 'Identifier') {
        name = parent.left.name;
      }
      functionStack.push(name);
      if (name !== null && !functionNodes.has(name)) functionNodes.set(name, node);
    }

    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (source === 'rimraf') {
          report(node);
          return;
        }
        const isFs = FS_MODULES.has(source);
        const isChildProcess = CHILD_PROCESS_MODULES.has(source);
        for (const specifier of node.specifiers) {
          if (specifier.type !== 'ImportSpecifier') continue;
          const imported = specifier.imported.type === 'Identifier'
            ? specifier.imported.name : literalString(specifier.imported);
          if (imported === 'removeCloneMeta') metaRemovalLocals.add(specifier.local.name);
        }
        if (!isFs && !isChildProcess) return;
        for (const specifier of node.specifiers) {
          if (specifier.type === 'ImportNamespaceSpecifier' || specifier.type === 'ImportDefaultSpecifier') {
            if (isFs) fsNamespaces.add(specifier.local.name);
            else childProcessNamespaces.add(specifier.local.name);
          } else if (specifier.type === 'ImportSpecifier') {
            const imported = specifier.imported.type === 'Identifier'
              ? specifier.imported.name : literalString(specifier.imported);
            if (imported === undefined) continue;
            if (isFs) {
              if (imported === 'promises' && !source.includes('promises')) fsPromisesObjects.add(specifier.local.name);
              else fsFunctions.set(specifier.local.name, imported);
            } else {
              childProcessFunctions.set(specifier.local.name, imported);
            }
          }
        }
      },
      VariableDeclarator(node) {
        if (node.init === null || node.init === undefined) return;
        if (node.id.type === 'Identifier') {
          if (node.init.type === 'MemberExpression' && memberPropertyName(node.init) === 'promises'
            && node.init.object.type === 'Identifier' && fsNamespaces.has(node.init.object.name)) {
            fsPromisesObjects.add(node.id.name);
          }
          return;
        }
        if (node.id.type !== 'ObjectPattern') return;
        if (node.init.type === 'Identifier') {
          if (fsNamespaces.has(node.init.name)) trackDestructuring(node.id, false);
          else if (fsPromisesObjects.has(node.init.name)) trackDestructuring(node.id, true);
        } else if (node.init.type === 'MemberExpression' && memberPropertyName(node.init) === 'promises'
          && node.init.object.type === 'Identifier' && fsNamespaces.has(node.init.object.name)) {
          trackDestructuring(node.id, true);
        }
      },
      FunctionDeclaration(node) { pushFunction(node); },
      'FunctionDeclaration:exit'() { functionStack.pop(); },
      FunctionExpression(node) { pushFunction(node); },
      'FunctionExpression:exit'() { functionStack.pop(); },
      ArrowFunctionExpression(node) { pushFunction(node); },
      'ArrowFunctionExpression:exit'() { functionStack.pop(); },
      CallExpression(node) {
        const functionName = nearestFunctionName();
        if (isCloneFile) {
          // 規則5: 関所の関数の中の削除と、removeFreshCloneTree の許可外の呼び出しは常時報告する。
          const gateCall = fsCallName(node.callee, CLONE_REMOVAL_FUNCTIONS);
          const isGateViolation = functionName !== null && GATE_FUNCTIONS.has(functionName)
            && (gateCall !== undefined
              || node.callee.type === 'Identifier'
                && (node.callee.name === 'removeCloneMeta' || metaRemovalLocals.has(node.callee.name) || node.callee.name === 'removeFreshCloneTree')
              || node.callee.type === 'MemberExpression'
                && memberPropertyName(node.callee) === 'removeCloneMeta');
          const isFreshCallViolation = node.callee.type === 'Identifier'
            && node.callee.name === 'removeFreshCloneTree'
            && (functionName === null || !FRESH_CLONE_CALLERS.has(functionName));
          if (isGateViolation || isFreshCallViolation) {
            report(node);
            return;
          }
        }
        const removalName = fsCallName(node.callee, REMOVAL_FUNCTIONS);
        if ((removalName !== undefined && isRecursiveRemoval(node, removalName)) || isChildProcessRemoval(node)) {
          candidates.push({ node, functionName });
        }
      },
      'Program:exit'() {
        const entries = recursiveRemovalAllowlist.filter((entry) =>
          filename === entry.file || filename.endsWith(`/${entry.file}`));
        const groups = new Map();
        for (const candidate of candidates) {
          if (candidate.functionName === null) {
            report(candidate.node);
            continue;
          }
          const group = groups.get(candidate.functionName) ?? [];
          group.push(candidate.node);
          groups.set(candidate.functionName, group);
        }
        const matched = new Set();
        for (const [functionName, nodes] of groups) {
          const entry = entries.find((candidate) => candidate.function === functionName);
          if (entry !== undefined && entry.count === nodes.length) {
            matched.add(entry);
            continue;
          }
          if (entry !== undefined) matched.add(entry);
          for (const node of nodes) report(node);
        }
        for (const entry of entries) {
          if (matched.has(entry)) continue;
          report(functionNodes.get(entry.function) ?? context.sourceCode.ast);
        }
      },
    };
  },
};

export const recursiveRemovalLintPlugin = {
  rules: { 'recursive-removal-through-gate': recursiveRemovalThroughGate },
};

export const recursiveRemovalRules = {
  'takt/recursive-removal-through-gate': 'error',
};
