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
