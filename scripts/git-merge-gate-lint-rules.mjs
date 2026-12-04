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
const SHELL_COMMAND_SEPARATOR = /[;&|\n]/u;
const SHELL_PREFIX_WORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}']);
const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z_0-9]*=/u;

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

function shellCommandIndex(words) {
  let index = 0;
  while (typeof words[index] === 'string') {
    const word = words[index];
    if (SHELL_PREFIX_WORDS.has(word) || SHELL_ASSIGNMENT.test(word)) {
      index += 1;
      continue;
    }
    if (word === 'command' || word === 'exec' || word === 'time' || word === 'env') {
      index += 1;
      if (word === 'command' && (words[index] === '-v' || words[index] === '-V')) return undefined;
      while (typeof words[index] === 'string' && words[index].startsWith('-')) {
        const option = words[index++];
        if (option === '--') break;
        if (word === 'env' && (option === '-u' || option === '--unset')) index += 1;
        if (word === 'exec' && option === '-a') index += 1;
      }
      continue;
    }
    return index;
  }
  return undefined;
}

function shellInvokesGitMerge(segments) {
  return segments.some((words) => {
    const index = shellCommandIndex(words);
    return index !== undefined && isGitExecutableWord(words[index])
      && gitSubcommand(words.slice(index + 1)) === 'merge';
  });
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

/** Collects static words by command. An interpolation or substitution makes its outer word opaque. */
function shellWords(node) {
  let source;
  if (node?.type === 'Literal' && typeof node.value === 'string') {
    source = node.value;
  } else if (node?.type === 'TemplateLiteral') {
    source = node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join('\0');
  } else {
    return undefined;
  }

  const segments = [];
  function scan(start, end) {
    let words = [];
    let word = '';
    let started = false;
    let quote = '';
    let quotedWord = false;
    let redirectTarget = false;
    const append = (value) => {
      started = true;
      word += value;
    };
    const flushWord = () => {
      if (!started) return;
      if (!redirectTarget) words.push(word.includes('\0') ? OPAQUE_WORD : word);
      word = '';
      started = false;
      quotedWord = false;
      redirectTarget = false;
    };
    const flushCommand = () => {
      flushWord();
      if (words.length > 0) segments.push(words);
      words = [];
      redirectTarget = false;
    };

    for (let index = start; index < source.length; index += 1) {
      const char = source[index];
      const next = source[index + 1];
      if (quote === "'") {
        if (char === quote) quote = '';
        else append(char);
      } else if (char === '\\' && next !== undefined
        && (quote === '' || ['$', '`', '"', '\\', '\n'].includes(next))) {
        if (next !== '\n') append(next);
        index += 1;
      } else if (char === quote) {
        quote = '';
      } else if (!quote && char === end) {
        flushCommand();
        return index;
      } else if (char === '$' && next === '(') {
        index = scan(index + 2, ')');
        append('\0');
      } else if (char === '`') {
        index = scan(index + 1, '`');
        append('\0');
      } else if (quote) {
        append(char);
      } else if (char === '"' || char === "'") {
        quote = char;
        started = true;
        quotedWord = true;
      } else if (char === '#' && !started) {
        const newline = source.indexOf('\n', index);
        index = newline < 0 ? source.length : newline - 1;
      } else if (char === '<' || char === '>' || (char === '&' && next === '>')) {
        const operator = /^(?:&>>?|<<<|<<-|<<|<>|<&|<|>>|>\||>&|>)/u.exec(source.slice(index))?.[0];
        if (!quotedWord && !redirectTarget && /^[0-9]+$/u.test(word)) {
          word = '';
          started = false;
        }
        flushWord();
        redirectTarget = true;
        index += (operator?.length ?? 1) - 1;
      } else if (char === '(') {
        flushCommand();
        index = scan(index + 1, ')');
      } else if (SHELL_COMMAND_SEPARATOR.test(char)) {
        flushCommand();
      } else if (/\s/u.test(char)) {
        flushWord();
      } else {
        append(char);
      }
    }
    flushCommand();
    return source.length;
  }
  scan(0, '');
  return segments;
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

/** Returns the containing statement only for a whole, unconditional binding write. */
function directWriteStatement(reference) {
  const { identifier } = reference;
  const parent = identifier.parent;
  if (parent?.type === 'VariableDeclarator' && parent.id === identifier) return parent.parent;
  if (parent?.type === 'AssignmentExpression' && parent.operator === '=' && parent.left === identifier
    && parent.parent?.type === 'ExpressionStatement') {
    return parent.parent;
  }
  return undefined;
}

function isMergeBindingAtCall(variable, argument) {
  const writes = variable.references.filter((reference) => reference.isWrite());
  const call = argument.parent;
  const statement = call?.parent;
  const block = statement?.parent;
  if (statement?.type === 'ExpressionStatement' && statement.expression === call
    && (block?.type === 'Program' || block?.type === 'BlockStatement')
    && writes.every((write) => directWriteStatement(write)?.parent === block)) {
    // These writes and the call are sibling statements in one statement list.
    const preceding = writes.filter((write) => write.identifier.range[0] < statement.range[0]);
    const latest = preceding.reduce((left, right) =>
      left.identifier.range[0] < right.identifier.range[0] ? right : left, preceding[0]);
    const words = arrayWords(latest?.writeExpr);
    const subcommand = words === undefined ? undefined : gitSubcommand(words);
    if (subcommand !== undefined) return subcommand === 'merge';
    return preceding.some((write) => isMergeArgsArray(write.writeExpr));
  }

  // A conditional or cross-scope write may reach the call, so retain known merge values.
  return writes.some((write) => isMergeArgsArray(write.writeExpr));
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
    const gitCallIdentifierArgs = [];

    return {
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
          if (variable !== null && isMergeBindingAtCall(variable, arg)) {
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
