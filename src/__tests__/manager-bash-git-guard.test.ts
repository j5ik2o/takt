import { describe, expect, it, vi } from 'vitest';
import { evaluateManagerBashCommand } from '../features/manager/bashGitWriteGuard.js';
import { SdkOptionsBuilder } from '../infra/claude/options-builder.js';
import { createManagerTurnExecutor, type ManagerTurnInput } from '../features/manager/turnExecutor.js';
import type { ProviderAgent } from '../infra/providers/types.js';
import { makeProvider } from './test-helpers.js';

describe('evaluateManagerBashCommand (#226 manager Bash guard)', () => {
  it.each([
    'git merge origin/main',
    'git -C /tmp/wt merge main',
    'git --git-dir=/tmp/.git --work-tree=/tmp/wt merge main',
    'git -c user.name=Bot merge origin/main',
    'git merge --continue',
    'git commit -m "Merge main"',
    'git commit --quiet --no-verify -m "x"',
    'git --git-dir=.git commit -m x',
    'git push origin HEAD:refs/heads/takt/foo',
    'cd /tmp/wt && git merge origin/main',
    'git status; git push origin feat',
    'FOO=1 BAR=2 git push origin feat',
    'env GIT_DIR=.git git push origin feat',
    'env -i -u HOME GIT_DIR=.git git commit -m x',
    'command git merge origin/main',
    'builtin command git push origin feat',
    '\\git merge origin/main',
    '/usr/bin/git commit -m x',
    'git \\\n  push origin HEAD',
    'git \\\r\n  merge origin/main',
    'echo "$(git push origin main)"',
    'echo "`git merge origin/main`"',
    '(git merge origin/main)',
    '((git push origin HEAD))',
    'git pull --no-rebase --no-ff -s ours origin topic',
    'git pull origin main',
  ])('denies direct git write command: %s', (command) => {
    const decision = evaluateManagerBashCommand(command);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('takt_merge_goal_pr');
  });

  it.each([
    'git merge --abort',
    'git merge --quit',
    'git -C /tmp/wt merge --abort',
    'git status',
    'git status # inspect; git push origin main',
    'git diff HEAD~1',
    'git log --oneline -n 5',
    'git show HEAD',
    'git rev-parse HEAD',
    'git merge-base HEAD origin/main',
    'git merge-tree --write-tree HEAD origin/main',
    'npm test',
    'cargo test',
    'gh pr view 123',
    'echo "git merge origin/main"',
    'echo "git push origin main"',
    'echo foo#bar',
  ])('allows read-only and safe cleanup command: %s', (command) => {
    expect(evaluateManagerBashCommand(command)).toEqual({ allowed: true });
  });
});

describe('evaluateManagerBashCommand shell syntax (#226 案F)', () => {
  it.each([
    'git 2>/dev/null push origin HEAD',
    '2>/dev/null git push origin HEAD',
    'git -C /tmp/wt >/dev/null merge origin/main',
    'if git merge origin/main; then echo ok; fi',
    'if true; then git push origin HEAD; fi',
    'while git pull origin main; do sleep 1; done',
    'for f in a; do git commit -m "$f"; done',
    '! git push origin HEAD',
    '{ git push origin HEAD; }',
    "cat <<'EOF'\ndon't\nEOF\ngit push origin HEAD",
    "cat <<'EOF' && git merge origin/main\nbody\nEOF",
  ])('denies git write hidden behind redirection, reserved words, or a here-document: %j', (command) => {
    const decision = evaluateManagerBashCommand(command);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('takt_merge_goal_pr');
    expect(decision.reason).toContain('Direct git merge/pull/commit/push');
  });

  it.each([
    'git status 2>/dev/null',
    'git log --oneline > /tmp/log.txt 2>&1',
    'git diff HEAD~1 &> /tmp/diff.txt',
    'cat < README.md',
    'git log -n 1 <<< ignored',
    'echo hi > "$(mktemp)"',
    'if git rev-parse --verify HEAD >/dev/null 2>&1; then echo ok; else echo ng; fi',
    'while read -r f; do git log -n 1 -- "$f"; done < files.txt',
    'for f in a b; do git show "$f"; done',
    '! git diff --quiet',
    '{ git status; git log -n 1; }',
    'time -p git status',
    'echo $((1 + 2))',
    'files=()',
    'echo "${HOME}" ${PATH:-/bin}',
    'printf "%s" "$(git status --short)"',
    'echo "`git status --short`"',
    'env -i -u HOME LANG=C git status --short',
    'printf "%s" "text $\'example\'"',
    "printf '%s' 'text $\"example\"'",
    'printf "%s" \\$\'example\'',
    "cat <<'EOF'\ndon't\nEOF\ngit status",
    "cat <<\\EOF\ngit push origin main\nEOF",
    'cat <<-"EOF"\n\tgit merge origin/main\n\tEOF\necho done',
    "cat <<'A' <<'B'\ngit push\nA\ngit commit\nB\necho ok",
    "gh pr create --body \"$(cat <<'EOF'\nhas ) and ` and git push origin main\nEOF\n)\"",
    "echo \"$(cat <<'EOF'\ngit merge x\nEOF\n)\" > /tmp/out.txt",
  ])('allows read-only command using supported syntax: %j', (command) => {
    expect(evaluateManagerBashCommand(command)).toEqual({ allowed: true });
  });

  it.each([
    ['cat <<EOF\nx\nEOF', 'unquoted here-document'],
    ["cat <<'EOF'\nno terminator", 'unterminated here-document'],
    ["cat <<'EOF'", 'unterminated here-document'],
    ["echo \"$(cat <<'EOF'\nx\nEOF)\"", 'here-document terminator followed by a closing substitution'],
    ["cat <<'E$(x)'\nbody\nE$(x)", 'here-document without a supported delimiter'],
    ["cat <<'EOF'`x`\nbody\nEOF", 'here-document without a supported delimiter'],
    ["echo $(( 1 <<'EOF' ))\nbody\nEOF", 'shift operator inside arithmetic'],
    ["echo ${x:-1<<'EOF'}\nbody\nEOF", 'shift operator inside arithmetic'],
    ["a[1<<'EOF']=1\nbody\nEOF", 'shift operator inside arithmetic'],
    ['echo ${x', 'unclosed parameter expansion'],
    ["echo 'unclosed", 'unclosed quote'],
    ['echo $(git status', 'unclosed command substitution'],
    ['(git status', 'unclosed parenthesis'],
    ['echo )', 'unbalanced parenthesis'],
    ['git status >', 'redirection without a target'],
    ['diff <(git show A:f) <(git show B:f)', 'process substitution'],
    ['((n = 1 + 2))', 'arithmetic command'],
    ['for ((i = 0; i < 2; i++)); do echo $i; done', 'arithmetic command'],
    ['f() { git status; }', 'function definition'],
    ['function f { git status; }', 'function command'],
    ['case $x in a) echo a;; esac', 'case command'],
    ['coproc git status', 'coproc command'],
    ['eval echo hi', 'eval command'],
    ['command eval echo hi', 'eval command'],
    ['echo `echo \\$HOME`', 'escape inside legacy command substitution'],
    ["printf '%s' $'ordinary text'", 'ANSI-C quoting'],
    ['printf "%s" $"ordinary text"', 'locale-translated quoting'],
    ["env -S 'printf hello'", 'env split-string option'],
    ["env --split-string='printf hello'", 'env split-string option'],
    ["env -iS 'printf hello'", 'env split-string option'],
  ])('denies syntax the guard does not model: %j', (command, detail) => {
    const decision = evaluateManagerBashCommand(command);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('cannot safely analyze');
    expect(decision.reason).toContain(detail);
    expect(decision.reason).toContain('takt_merge_goal_pr');
  });

  it('reports the git write reason even when the command also uses unsupported syntax', () => {
    const decision = evaluateManagerBashCommand('((git push origin HEAD))');
    expect(decision.reason).toContain('Direct git merge/pull/commit/push');
  });
});

describe('SdkOptionsBuilder Bash PreToolUse wiring (#226)', () => {
  it.each([
    { permissionMode: 'full' as const, aiReviewPermissions: false },
    { permissionMode: 'full' as const, aiReviewPermissions: true },
  ])('registers Bash PreToolUse hook under %j', async (mode) => {
    const built = new SdkOptionsBuilder({
      cwd: '/repo',
      permissionMode: mode.permissionMode,
      aiReviewPermissions: mode.aiReviewPermissions,
      bashCommandGuard: evaluateManagerBashCommand,
    }).build();

    const bashMatchers = (built.hooks?.PreToolUse ?? []).filter((entry) => entry.matcher === 'Bash');
    expect(bashMatchers.length).toBeGreaterThan(0);

    const hook = bashMatchers[0]!.hooks[0]!;
    const denied = await hook(
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git merge origin/main' } } as never,
      undefined,
      { signal: new AbortController().signal },
    );
    expect(denied).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
      },
    });

    const allowed = await hook(
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git merge --abort' } } as never,
      undefined,
      { signal: new AbortController().signal },
    );
    expect(allowed).toEqual({ continue: true });
  });
});

describe('createManagerTurnExecutor forwards bashCommandGuard', () => {
  it('passes evaluateManagerBashCommand to provider call options', async () => {
    const call = vi.fn<ProviderAgent['call']>().mockResolvedValue({
      persona: 'manager',
      status: 'done',
      content: '',
      timestamp: new Date(),
      structuredOutput: { message: 'ok', summary: null },
      sessionId: 'sess-1',
    });
    const executor = createManagerTurnExecutor('/repository', {
      ctx: {
        providerType: 'claude',
        lang: 'en',
        model: undefined,
        provider: makeProvider({ setup: () => ({ call }) }),
      },
      strategy: { systemPrompt: 'manager' },
    });
    const input: ManagerTurnInput = {
      prompt: 'check status',
      sessionId: undefined,
      abortSignal: new AbortController().signal,
      assignment: { kind: 'repository', repositoryDirectory: '/repository' },
    };

    await executor.execute(input);

    expect(call).toHaveBeenCalledOnce();
    const options = call.mock.calls[0]![1];
    expect(options.bashCommandGuard).toBe(evaluateManagerBashCommand);
  });
});
