// Git merge single-gate guard for #226 / #47.
//
// Every `git merge` argument list in takt must go through src/infra/task/git-merge-gate.ts
// (`buildGitMergeArgs`), which requires an explicit fast-forward mode (`ff` / `no-ff` / `ff-only`)
// or explicit `--ff --squash` / `--abort` so calls never depend on ambient `merge.ff` config.

import { isAbsolute, relative } from 'node:path';

const GATE_FILE = 'src/infra/task/git-merge-gate.ts';
const EXEC_STRING_CALLEES = new Set(['exec', 'execSync']);
const GIT_MERGE_SHELL_PATTERN = /(?:^|[\s;&|(`])git(?:\s+[^\s;&|]+)*\s+merge(?:\s|$)/u;

function filenameOf(context) {
  const filename = typeof context.filename === 'string' ? context.filename : '';
  const cwd = typeof context.cwd === 'string' ? context.cwd : process.cwd();
  return (isAbsolute(filename) ? relative(cwd, filename) : filename).replaceAll('\\', '/');
}

function isGateFile(context) {
  return filenameOf(context) === GATE_FILE;
}

function staticStringValue(node) {
  if (node === null || node === undefined) return undefined;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') {
    return node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw ?? '').join(' ');
  }
  return undefined;
}

function firstArrayElementString(node) {
  if (node === null || node === undefined || node.type !== 'ArrayExpression') return undefined;
  const first = node.elements[0];
  if (first === null || first === undefined || first.type === 'SpreadElement') return undefined;
  if (first.type === 'Literal' && typeof first.value === 'string') return first.value;
  if (first.type === 'TemplateLiteral' && first.expressions.length === 0) {
    return first.quasis[0]?.value.cooked ?? first.quasis[0]?.value.raw;
  }
  return undefined;
}

function calleeName(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return node.property.name;
  }
  return undefined;
}

function isGitInvocationCall(node) {
  const firstArg = staticStringValue(node.arguments[0]);
  if (firstArg === 'git' || firstArg === 'git.exe') return true;
  const name = calleeName(node.callee);
  return name !== undefined && /git/iu.test(name);
}

const gitMergeThroughGate = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Require every git merge invocation to go through src/infra/task/git-merge-gate.ts',
    },
    messages: {
      directMergeArgs:
        'Do not construct raw ["merge", ...] git arguments outside src/infra/task/git-merge-gate.ts. '
        + 'Use buildGitMergeArgs from src/infra/task/git-merge-gate.js instead.',
      directMergeShell:
        'Do not invoke "git merge" via shell exec/execSync outside src/infra/task/git-merge-gate.ts. '
        + 'Use buildGitMergeArgs from src/infra/task/git-merge-gate.js instead.',
    },
    schema: [],
  },
  create(context) {
    if (isGateFile(context)) return {};
    const mergeArgVars = new Set();

    return {
      VariableDeclarator(node) {
        if (node.id.type !== 'Identifier') return;
        if (firstArrayElementString(node.init) === 'merge') {
          mergeArgVars.add(node.id.name);
        }
      },
      ArrayExpression(node) {
        if (firstArrayElementString(node) !== 'merge') return;
        const parent = node.parent;
        if (parent?.type === 'CallExpression' && parent.arguments.includes(node)) {
          context.report({ node, messageId: 'directMergeArgs' });
        }
      },
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (name !== undefined && EXEC_STRING_CALLEES.has(name)) {
          const firstArg = staticStringValue(node.arguments[0]);
          if (firstArg !== undefined && GIT_MERGE_SHELL_PATTERN.test(firstArg)) {
            context.report({ node, messageId: 'directMergeShell' });
            return;
          }
        }
        if (mergeArgVars.size > 0 && isGitInvocationCall(node)) {
          for (const arg of node.arguments) {
            if (arg.type === 'Identifier' && mergeArgVars.has(arg.name)) {
              context.report({ node: arg, messageId: 'directMergeArgs' });
            }
          }
        }
      },
    };
  },
};

export const gitMergeGateLintPlugin = {
  rules: { 'git-merge-through-gate': gitMergeThroughGate },
};
