export interface BashGitGuardDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

const DENY_REASON =
  'Direct git merge/commit/push from manager Bash is prohibited. Use TAKT MCP tools instead: '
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
 * Splits a shell command string into simple command segments, respecting single/double
 * quotes and backslash escapes, while also extracting `$(...)` and backtick bodies.
 */
function splitShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  let token = '';
  let quote: "'" | '"' | null = null;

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

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }

    if (ch === '\\' && i + 1 < command.length) {
      // Preserve escaped character as part of the token (strips leading \ from \git).
      token += command[i + 1]!;
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '$' && command[i + 1] === '(') {
        pushSegment();
        i += 1;
      } else if (ch === '`') {
        pushSegment();
      } else {
        token += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (ch === '$' && command[i + 1] === '(') {
      pushSegment();
      i += 1;
      continue;
    }

    if (ch === ')' || ch === '`' || ch === ';' || ch === '\n' || ch === '\r') {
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

    if (gitCommand.subcommand === 'commit' || gitCommand.subcommand === 'push') {
      return { allowed: false, reason: DENY_REASON };
    }
    if (gitCommand.subcommand === 'merge' && !isSafeMergeCleanupOnly(gitCommand.args)) {
      return { allowed: false, reason: DENY_REASON };
    }
  }
  return { allowed: true };
}
