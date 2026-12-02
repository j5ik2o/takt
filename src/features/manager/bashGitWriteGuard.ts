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

/**
 * Parses a shell command string into simple command segments, respecting single/double
 * quotes, backslash line continuations, unquoted word-start `#` comments, subshell
 * parentheses, and nested `$(...)` / backtick command substitutions (including inside `"..."`).
 */
function parseShellSegments(
  command: string,
  startIndex: number,
  stopChar: ')' | '`' | null,
  segments: string[][],
): number {
  let current: string[] = [];
  let token = '';
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;

  const pushToken = (): void => {
    if (token.length > 0) {
      current.push(token);
      token = '';
    }
  };

  const pushSegment = (): void => {
    pushToken();
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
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
        i += 1;
        continue;
      }
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '$' && command[i + 1] === '(') {
        i = parseShellSegments(command, i + 2, ')', segments);
      } else if (ch === '`') {
        i = parseShellSegments(command, i + 1, '`', segments);
      } else {
        token += ch;
      }
      continue;
    }

    // Unquoted mode
    if (stopChar === '`' && ch === '`') {
      pushSegment();
      return i;
    }

    if (stopChar === ')' && ch === ')' && parenDepth === 0) {
      pushSegment();
      return i;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (ch === '#' && token.length === 0) {
      pushSegment();
      while (i + 1 < command.length && command[i + 1] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '$' && command[i + 1] === '(') {
      pushToken();
      i = parseShellSegments(command, i + 2, ')', segments);
      continue;
    }

    if (ch === '`') {
      pushToken();
      i = parseShellSegments(command, i + 1, '`', segments);
      continue;
    }

    if (ch === '(') {
      if (stopChar === ')') parenDepth += 1;
      pushSegment();
      continue;
    }

    if (ch === ')') {
      if (stopChar === ')' && parenDepth > 0) parenDepth -= 1;
      pushSegment();
      continue;
    }

    if (ch === ';' || ch === '\n' || ch === '\r') {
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
  }

  pushSegment();
  return command.length;
}

function splitShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  parseShellSegments(command, 0, null, segments);
  return segments;
}

function unwrapCommandPrefix(tokens: readonly string[]): readonly string[] {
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
        if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir' || arg === '-S') {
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

export function evaluateManagerBashCommand(command: string): BashGitGuardDecision {
  for (const segment of splitShellSegments(command)) {
    const unwrapped = unwrapCommandPrefix(segment);
    const gitCommand = extractGitSubcommand(unwrapped);
    if (gitCommand === undefined) continue;

    if (gitCommand.subcommand === 'commit' || gitCommand.subcommand === 'push' || gitCommand.subcommand === 'pull') {
      return { allowed: false, reason: DENY_REASON };
    }
    if (gitCommand.subcommand === 'merge' && !isSafeMergeCleanupOnly(gitCommand.args)) {
      return { allowed: false, reason: DENY_REASON };
    }
  }
  return { allowed: true };
}
