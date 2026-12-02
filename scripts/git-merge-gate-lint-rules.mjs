// Git merge single-gate guard for #226 / #47.
//
// Every `git merge` argument list in takt must go through src/infra/task/git-merge-gate.ts
// (`buildGitMergeArgs`), which requires an explicit fast-forward mode (`ff` / `no-ff` / `ff-only`)
// or explicit `--ff --squash` / `--abort` so calls never depend on ambient `merge.ff` config.

import { isAbsolute, relative } from 'node:path';

const GATE_FILE = 'src/infra/task/git-merge-gate.ts';
const EXEC_STRING_CALLEES = new Set(['exec', 'execSync']);
// Git global options that consume the following word as their value.
const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env',
]);
// Stands for a word whose value is unknown statically (a template expression or a non-literal element).
const OPAQUE_WORD = null;
const SHELL_COMMAND_SEPARATOR = /[;&|()`\n]|\$\(/u;

/**
 * Returns the git subcommand named by `words` (the words after the `git` executable),
 * skipping global options and their values. Returns undefined when the subcommand is
 * absent or not statically known.
 */
function gitSubcommand(words) {
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (word === OPAQUE_WORD || word === undefined) return undefined;
    if (word === '--') return typeof words[index + 1] === 'string' ? words[index + 1] : undefined;
    if (!word.startsWith('-')) return word;
    index += GIT_GLOBAL_OPTIONS_WITH_VALUE.has(word) ? 2 : 1;
  }
  return undefined;
}

function isGitExecutableWord(word) {
  return typeof word === 'string' && (word === 'git' || word === 'git.exe' || word.endsWith('/git'));
}

function shellInvokesGitMerge(words) {
  for (const segment of words) {
    for (let index = 0; index < segment.length; index += 1) {
      if (isGitExecutableWord(segment[index]) && gitSubcommand(segment.slice(index + 1)) === 'merge') {
        return true;
      }
    }
  }
  return false;
}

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
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? node.quasis[0]?.value.raw;
  }
  return undefined;
}

/** Splits a static shell string (or template literal) into command segments of words. */
function shellWords(node) {
  if (node === null || node === undefined) return undefined;
  let parts;
  if (node.type === 'Literal' && typeof node.value === 'string') {
    parts = [node.value];
  } else if (node.type === 'TemplateLiteral') {
    parts = [];
    node.quasis.forEach((quasi, index) => {
      parts.push(quasi.value.cooked ?? quasi.value.raw ?? '');
      if (index < node.expressions.length) parts.push(OPAQUE_WORD);
    });
  } else {
    return undefined;
  }
  const segments = [[]];
  let pending = '';
  const flushWord = () => {
    if (pending.length > 0) segments.at(-1).push(pending.replaceAll(/["']/gu, ''));
    pending = '';
  };
  for (const part of parts) {
    if (part === OPAQUE_WORD) {
      pending += '\0';
      continue;
    }
    for (const piece of part.split(/(\s+|\$\(|[;&|()`\n])/u)) {
      if (piece === '') continue;
      if (SHELL_COMMAND_SEPARATOR.test(piece)) {
        flushWord();
        segments.push([]);
      } else if (/^\s+$/u.test(piece)) {
        flushWord();
      } else {
        pending += piece;
      }
    }
  }
  flushWord();
  return segments.map((segment) => segment.map((word) => (word.includes('\0') ? OPAQUE_WORD : word)));
}

function arrayWords(node) {
  if (node === null || node === undefined || node.type !== 'ArrayExpression') return undefined;
  const words = [];
  for (const element of node.elements) {
    if (element === null || element.type === 'SpreadElement') break;
    words.push(staticStringValue(element) ?? OPAQUE_WORD);
  }
  return words;
}

function isMergeArgsArray(node) {
  const words = arrayWords(node);
  return words !== undefined && gitSubcommand(words) === 'merge';
}

function resolveVariable(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope !== null; scope = scope.upper) {
    const reference = scope.references.find((ref) => ref.identifier === identifier);
    if (reference !== undefined) return reference.resolved;
  }
  return null;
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
    const sourceCode = context.sourceCode;
    const mergeArgVariables = new Set();
    const gitCallIdentifierArgs = [];

    return {
      VariableDeclarator(node) {
        if (node.id.type !== 'Identifier' || !isMergeArgsArray(node.init)) return;
        for (const variable of sourceCode.getDeclaredVariables(node)) {
          mergeArgVariables.add(variable);
        }
      },
      ArrayExpression(node) {
        if (!isMergeArgsArray(node)) return;
        const parent = node.parent;
        if (parent?.type === 'CallExpression' && parent.arguments.includes(node)) {
          context.report({ node, messageId: 'directMergeArgs' });
        }
      },
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (name !== undefined && EXEC_STRING_CALLEES.has(name)) {
          const words = shellWords(node.arguments[0]);
          if (words !== undefined && shellInvokesGitMerge(words)) {
            context.report({ node, messageId: 'directMergeShell' });
            return;
          }
        }
        if (isGitInvocationCall(node)) {
          for (const arg of node.arguments) {
            if (arg.type === 'Identifier') gitCallIdentifierArgs.push(arg);
          }
        }
      },
      'Program:exit'() {
        for (const arg of gitCallIdentifierArgs) {
          const variable = resolveVariable(sourceCode, arg);
          if (variable !== null && mergeArgVariables.has(variable)) {
            context.report({ node: arg, messageId: 'directMergeArgs' });
          }
        }
      },
    };
  },
};

export const gitMergeGateLintPlugin = {
  rules: { 'git-merge-through-gate': gitMergeThroughGate },
};
