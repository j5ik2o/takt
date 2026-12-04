export interface BashGitGuardDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

const DENY_REASON =
  'Direct git merge/pull/commit/push from manager Bash is prohibited. Use TAKT MCP tools instead: '
  + 'takt_merge_goal_pr (PR sync/conflict resolution/push/merge), takt_merge_goal_task (goal branch merge), '
  + 'takt_complete_goal (goal branch push & PR publication), takt_publish_pr_failed_goal_task, or takt_enqueue_goal_task.';

const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
  '--list-cmds',
]);

const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/u;

interface ShellParse {
  readonly segments: string[][];
  unparseable: string | undefined;
}

interface PendingHereDoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

const WORD_TERMINATORS = new Set([' ', '\t', '\n', '\r', ';', '&', '|', '<', '>', '(', ')']);
const REDIRECTION_FD_PATTERN = /^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})$/u;
const HERE_DOC_DELIMITER_PATTERN = /^[A-Za-z0-9_.-]+$/u;
const OPEN_SUBSCRIPT_PATTERN = /\[[^\]]*$/u;
const LEGACY_SUBSTITUTION_ESCAPE_PATTERN = /\\[$`"\\\r\n]/u;
const ENV_SPLIT_OPTION = '--split-string';
const ENV_SHORT_SPLIT_OPTION = /^-[0iv]*S/u;

function markUnparseable(parse: ShellParse, detail: string): void {
  parse.unparseable ??= detail;
}

/**
 * Reads a here-document delimiter word. `quoted` is true when any part of the word is quoted,
 * which makes the body literal data in Bash.
 */
function readHereDocDelimiter(
  command: string,
  index: number,
): { delimiter: string; quoted: boolean; end: number } | undefined {
  let i = index;
  while (command[i] === ' ' || command[i] === '\t') i += 1;
  let delimiter = '';
  let quoted = false;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === "'" || ch === '"') {
      const close = command.indexOf(ch, i + 1);
      if (close === -1) return undefined;
      const part = command.slice(i + 1, close);
      if (ch === '"' && part.includes('\\')) return undefined;
      delimiter += part;
      quoted = true;
      i = close + 1;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= command.length || command[i + 1] === '\n') return undefined;
      delimiter += command[i + 1]!;
      quoted = true;
      i += 2;
      continue;
    }
    if (WORD_TERMINATORS.has(ch)) break;
    delimiter += ch;
    i += 1;
  }
  if (!HERE_DOC_DELIMITER_PATTERN.test(delimiter)) return undefined;
  return { delimiter, quoted, end: i };
}

/** Skips here-document bodies that start at `index`; returns the index after the last terminator line. */
function skipHereDocBodies(
  command: string,
  index: number,
  pending: PendingHereDoc[],
  parse: ShellParse,
): number {
  let position = index;
  for (const hereDoc of pending) {
    for (;;) {
      if (position >= command.length) {
        markUnparseable(parse, 'unterminated here-document');
        pending.length = 0;
        return command.length;
      }
      const newline = command.indexOf('\n', position);
      const lineEnd = newline === -1 ? command.length : newline;
      const rawLine = command.slice(position, lineEnd);
      const line = hereDoc.stripTabs ? rawLine.replace(/^\t+/u, '') : rawLine;
      position = newline === -1 ? command.length : newline + 1;
      if (line === hereDoc.delimiter) break;
      if (line.startsWith(hereDoc.delimiter) && /^[)`]/u.test(line.slice(hereDoc.delimiter.length))) {
        markUnparseable(parse, 'here-document terminator followed by a closing substitution on the same line');
      }
    }
  }
  pending.length = 0;
  return position;
}

/**
 * Parses a shell command string into simple command segments (redirections removed), respecting
 * single/double quotes, backslash line continuations, unquoted word-start `#` comments, subshell
 * parentheses, nested `$(...)` / backtick command substitutions (including inside `"..."`), and
 * quoted here-documents (`<<'EOF'`, `<<-"EOF"`, `<<\EOF`) whose bodies are skipped as data at
 * any nesting level.
 *
 * Constructs the guard does not model are recorded in `parse.unparseable` and the command is
 * denied: unclosed quotes / substitutions / parentheses / parameter expansions / here-documents,
 * unquoted here-documents, here-document delimiters outside `[A-Za-z0-9_.-]+`, `<<` inside
 * arithmetic, parameter expansion, or a subscript, process substitution, arithmetic commands `((`,
 * function definitions, ambiguous escapes in legacy command substitutions, and special Bash quoting.
 * Command evaluation also rejects `case`, `coproc`, `function`, `eval`, and split-string `env`.
 */
function parseShellSegments(
  command: string,
  startIndex: number,
  stopChar: ')' | '`' | null,
  parse: ShellParse,
  arithmetic = false,
): number {
  let current: string[] = [];
  let token = '';
  let wordStarted = false;
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  let parameterBraceDepth = 0;
  let redirectTargetPending = false;
  const pendingHereDocs: PendingHereDoc[] = [];

  const pushToken = (): void => {
    if (wordStarted) {
      if (redirectTargetPending) {
        redirectTargetPending = false;
      } else {
        current.push(token);
      }
    }
    token = '';
    wordStarted = false;
  };

  const pushSegment = (): void => {
    pushToken();
    if (redirectTargetPending) {
      markUnparseable(parse, 'redirection without a target');
      redirectTargetPending = false;
    }
    if (current.length > 0) {
      parse.segments.push(current);
      current = [];
    }
  };

  const parseNested = (from: number, nestedStop: ')' | '`'): number => {
    const nestedArithmetic = nestedStop === ')' && command[from - 2] === '$' && command[from] === '(';
    const end = parseShellSegments(command, from, nestedStop, parse, nestedArithmetic);
    if (nestedStop === '`' && LEGACY_SUBSTITUTION_ESCAPE_PATTERN.test(command.slice(from, end))) {
      markUnparseable(parse, 'escape inside legacy command substitution');
    }
    if (pendingHereDocs.length > 0 && command.slice(from, end).includes('\n')) {
      markUnparseable(parse, 'here-document body inside a nested command');
    }
    return end;
  };

  const finish = (end: number): number => {
    pushSegment();
    if (pendingHereDocs.length > 0) markUnparseable(parse, 'unterminated here-document');
    return end;
  };

  for (let i = startIndex; i < command.length; i += 1) {
    const ch = command[i]!;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }

    // Backslash-newline is a line continuation in Bash (outside single quotes): strip both.
    if (ch === '\\') {
      if (command[i + 1] === '\n') {
        i += 1;
        continue;
      }
      if (command[i + 1] === '\r' && command[i + 2] === '\n') {
        i += 2;
        continue;
      }
      if (i + 1 < command.length) {
        token += command[i + 1]!;
        wordStarted = true;
        i += 1;
        continue;
      }
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '$' && command[i + 1] === '(') {
        i = parseNested(i + 2, ')');
      } else if (ch === '`') {
        i = parseNested(i + 1, '`');
      } else {
        token += ch;
      }
      continue;
    }

    // Unquoted mode
    if (stopChar === '`' && ch === '`') {
      return finish(i);
    }

    if (stopChar === ')' && ch === ')' && parenDepth === 0) {
      return finish(i);
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      wordStarted = true;
      continue;
    }

    if (ch === '#' && !wordStarted) {
      pushSegment();
      while (i + 1 < command.length && command[i + 1] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '$' && command[i + 1] === "'") markUnparseable(parse, 'ANSI-C quoting');
    if (ch === '$' && command[i + 1] === '"') markUnparseable(parse, 'locale-translated quoting');

    if (ch === '$' && command[i + 1] === '{') {
      parameterBraceDepth += 1;
      token += '${';
      wordStarted = true;
      i += 1;
      continue;
    }

    if (ch === '}' && parameterBraceDepth > 0) {
      parameterBraceDepth -= 1;
      token += ch;
      continue;
    }

    if (ch === '$' && command[i + 1] === '(') {
      if (redirectTargetPending) {
        wordStarted = true;
      } else {
        pushToken();
      }
      i = parseNested(i + 2, ')');
      continue;
    }

    if (ch === '`') {
      if (redirectTargetPending) {
        wordStarted = true;
      } else {
        pushToken();
      }
      i = parseNested(i + 1, '`');
      continue;
    }

    if (ch === '<' || ch === '>' || (ch === '&' && command[i + 1] === '>')) {
      const insideExpression = arithmetic || parameterBraceDepth > 0 || OPEN_SUBSCRIPT_PATTERN.test(token);
      if (wordStarted && REDIRECTION_FD_PATTERN.test(token)) {
        token = '';
        wordStarted = false;
      } else {
        pushToken();
      }
      if (redirectTargetPending) {
        markUnparseable(parse, 'redirection without a target');
        redirectTargetPending = false;
      }
      const next = command[i + 1];
      if ((ch === '<' || ch === '>') && next === '(') {
        markUnparseable(parse, 'process substitution');
        i = parseNested(i + 2, ')');
        continue;
      }
      if (ch === '<' && next === '<' && command[i + 2] === '<') {
        i += 2;
      } else if (ch === '<' && next === '<' && insideExpression) {
        markUnparseable(parse, 'shift operator inside arithmetic, parameter expansion, or subscript');
        i += 1;
        continue;
      } else if (ch === '<' && next === '<') {
        const stripTabs = command[i + 2] === '-';
        const hereDoc = readHereDocDelimiter(command, i + (stripTabs ? 3 : 2));
        if (hereDoc === undefined) {
          markUnparseable(parse, 'here-document without a supported delimiter');
          i += stripTabs ? 2 : 1;
          continue;
        }
        if (!hereDoc.quoted) {
          markUnparseable(parse, 'unquoted here-document');
        }
        pendingHereDocs.push({ delimiter: hereDoc.delimiter, stripTabs });
        i = hereDoc.end - 1;
        continue;
      } else if (ch === '&') {
        i += command[i + 2] === '>' ? 2 : 1;
      } else if (next === '&' || next === '>' || (ch === '>' && next === '|')) {
        i += 1;
      }
      redirectTargetPending = true;
      continue;
    }

    if (ch === '(') {
      if (command[i + 1] === '(') {
        markUnparseable(parse, 'arithmetic command');
      } else if (!(wordStarted && token.endsWith('=')) && /^[ \t]*\)/u.test(command.slice(i + 1))) {
        markUnparseable(parse, 'function definition');
      }
      parenDepth += 1;
      pushSegment();
      continue;
    }

    if (ch === ')') {
      if (parenDepth > 0) {
        parenDepth -= 1;
      } else {
        markUnparseable(parse, 'unbalanced parenthesis');
      }
      pushSegment();
      continue;
    }

    if (ch === '\n') {
      pushSegment();
      if (pendingHereDocs.length > 0) {
        i = skipHereDocBodies(command, i + 1, pendingHereDocs, parse) - 1;
      }
      continue;
    }

    if (ch === ';' || ch === '\r') {
      pushSegment();
      continue;
    }

    if (ch === '&' || ch === '|') {
      pushSegment();
      if (command[i + 1] === ch) i += 1;
      continue;
    }

    if (/\s/u.test(ch)) {
      pushToken();
      continue;
    }

    token += ch;
    wordStarted = true;
  }

  if (quote !== null) markUnparseable(parse, 'unclosed quote');
  if (stopChar !== null) markUnparseable(parse, 'unclosed command substitution');
  if (parenDepth > 0) markUnparseable(parse, 'unclosed parenthesis');
  if (parameterBraceDepth > 0) markUnparseable(parse, 'unclosed parameter expansion');
  return finish(command.length);
}

function parseShellCommand(command: string): ShellParse {
  const parse: ShellParse = { segments: [], unparseable: undefined };
  parseShellSegments(command, 0, null, parse);
  return parse;
}

const RESERVED_WORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'do', 'done', '!', '{', '}', 'esac']);
const UNSUPPORTED_COMMAND_WORDS = new Set(['case', 'coproc', 'function']);

/** Drops reserved words that can precede a command (`if git ...`, `then git ...`, `! git ...`, `time -p git ...`). */
function stripReservedWords(tokens: readonly string[]): readonly string[] {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (RESERVED_WORDS.has(token)) {
      index += 1;
      continue;
    }
    if (token === 'time') {
      index += 1;
      while (tokens[index] === '-p') index += 1;
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

function unwrapCommandPrefix(tokens: readonly string[], parse: ShellParse): readonly string[] {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (ENV_ASSIGNMENT_PATTERN.test(token)) {
      index += 1;
      continue;
    }
    if (token === 'command' || token === 'builtin') {
      index += 1;
      while (index < tokens.length && tokens[index]!.startsWith('-')) {
        if (tokens[index] === '--') {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (token === 'env' || token.endsWith('/env')) {
      index += 1;
      while (index < tokens.length) {
        const arg = tokens[index]!;
        if (arg === '--') {
          index += 1;
          break;
        }
        const name = arg.split('=', 1)[0]!;
        if (ENV_SHORT_SPLIT_OPTION.test(arg) || (name.startsWith('--s') && ENV_SPLIT_OPTION.startsWith(name))) {
          markUnparseable(parse, 'env split-string option');
          return [];
        }
        if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') {
          index += 2;
          continue;
        }
        if (arg.startsWith('-') || ENV_ASSIGNMENT_PATTERN.test(arg)) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

function isGitExecutable(token: string): boolean {
  return token === 'git' || token.endsWith('/git');
}

function extractGitSubcommand(tokens: readonly string[]): { subcommand: string; args: readonly string[] } | undefined {
  if (tokens.length === 0 || !isGitExecutable(tokens[0]!)) return undefined;
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === '--') {
      index += 1;
      break;
    }
    if (!token.startsWith('-')) {
      return { subcommand: token, args: tokens.slice(index + 1) };
    }
    if (GIT_GLOBAL_OPTIONS_WITH_VALUE.has(token)) {
      index += 2;
      continue;
    }
    index += 1;
  }
  return undefined;
}

function isSafeMergeCleanupOnly(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  return args.every((arg) => arg === '--abort' || arg === '--quit');
}

function unparseableReason(detail: string): string {
  return `The manager Bash guard cannot safely analyze this command (${detail}), so it is denied. `
    + 'Rewrite it as simple commands joined by ;, &&, ||, |, if/while/for, or subshells; '
    + "pass literal text through a quoted here-document (<<'EOF') or a file; "
    + 'and use TAKT MCP tools for git integration: takt_merge_goal_pr, takt_merge_goal_task, or takt_complete_goal.';
}

export function evaluateManagerBashCommand(command: string): BashGitGuardDecision {
  const parse = parseShellCommand(command);
  let unsupportedCommand: string | undefined;
  for (const segment of parse.segments) {
    const body = stripReservedWords(segment);
    if (body.length > 0 && UNSUPPORTED_COMMAND_WORDS.has(body[0]!)) {
      unsupportedCommand ??= `${body[0]} command`;
    }
    const unwrapped = unwrapCommandPrefix(body, parse);
    if (unwrapped[0] === 'eval') {
      unsupportedCommand ??= 'eval command';
    }
    const gitCommand = extractGitSubcommand(unwrapped);
    if (gitCommand === undefined) continue;

    if (gitCommand.subcommand === 'commit' || gitCommand.subcommand === 'push' || gitCommand.subcommand === 'pull') {
      return { allowed: false, reason: DENY_REASON };
    }
    if (gitCommand.subcommand === 'merge' && !isSafeMergeCleanupOnly(gitCommand.args)) {
      return { allowed: false, reason: DENY_REASON };
    }
  }
  const unparseable = unsupportedCommand ?? parse.unparseable;
  if (unparseable !== undefined) {
    return { allowed: false, reason: unparseableReason(unparseable) };
  }
  return { allowed: true };
}
