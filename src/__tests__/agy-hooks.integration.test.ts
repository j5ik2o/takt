import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGY_DENY_BYPASS_SANDBOX_HOOK_NAME,
  AGY_DENY_BYPASS_SANDBOX_REASON,
  DENY_BYPASS_SANDBOX_HOOK_SCRIPT,
  buildDenyBypassSandboxHooksJson,
  quoteHookShellArg,
  stageDenyBypassSandboxHook,
} from '../infra/agy/hooks.js';

describe('agy PreToolUse BypassSandbox hook (#343)', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'takt-agy-hook-test-'));
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('quotes POSIX and Windows hook shell arguments safely with spaces and quotes', () => {
    expect(quoteHookShellArg("/path/with space/it's/node", 'darwin')).toBe(
      "'/path/with space/it'\\''s/node'",
    );
    expect(quoteHookShellArg('C:\\Program Files\\nodejs\\node.exe', 'win32')).toBe(
      '"C:\\Program Files\\nodejs\\node.exe"',
    );
  });

  it('builds hooks.json with matcher "*" and timeout 10', () => {
    const json = buildDenyBypassSandboxHooksJson('/usr/bin/node', '/tmp/hook/deny.mjs', 'darwin');
    const hookEntry = json[AGY_DENY_BYPASS_SANDBOX_HOOK_NAME] as {
      PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string; timeout: number }> }>;
    };
    expect(hookEntry.PreToolUse).toHaveLength(1);
    expect(hookEntry.PreToolUse[0]!.matcher).toBe('*');
    expect(hookEntry.PreToolUse[0]!.hooks[0]).toEqual({
      type: 'command',
      command: "'/usr/bin/node' '/tmp/hook/deny.mjs'",
      timeout: 10,
    });
  });

  it('fails closed in stageDenyBypassSandboxHook when nodeExecPath is not executable (C-1)', () => {
    expect(() => stageDenyBypassSandboxHook(tempRoot, '/nonexistent/takt-missing-node')).toThrow(
      /not executable/i,
    );
  });

  it('stages read-only hook files inside hookDir and restores permissions on prepareCleanup', () => {
    const staged = stageDenyBypassSandboxHook(tempRoot);
    expect(existsSync(staged.scriptPath)).toBe(true);
    expect(existsSync(staged.hooksJsonPath)).toBe(true);
    const parsedHooks = JSON.parse(readFileSync(staged.hooksJsonPath, 'utf-8')) as Record<string, unknown>;
    expect(parsedHooks[AGY_DENY_BYPASS_SANDBOX_HOOK_NAME]).toBeDefined();

    staged.prepareCleanup();
    rmSync(staged.hookDir, { recursive: true, force: true });
    expect(existsSync(staged.hookDir)).toBe(false);
  });

  describe('deny-bypass-sandbox.mjs subprocess behavior (strict boolean allowlist m-R3-1 & sync write C-N1)', () => {
    function runHook(stdinText: string): { status: number | null; stdout: string } {
      const staged = stageDenyBypassSandboxHook(tempRoot);
      try {
        const result = spawnSync(process.execPath, [staged.scriptPath], {
          input: stdinText,
          encoding: 'utf-8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        return { status: result.status, stdout: result.stdout };
      } finally {
        staged.prepareCleanup();
        rmSync(staged.hookDir, { recursive: true, force: true });
      }
    }

    it.each([
      ['boolean true', true],
      ['number 1', 1],
      ['number 2', 2],
      ['number 0', 0],
      ['empty string', ''],
      ['null', null],
      ['string "true"', 'true'],
      ['string "TRUE"', 'TRUE'],
      ['string "false" (rejected under strict bool allowlist)', 'false'],
      ['string "0" (rejected under strict bool allowlist)', '0'],
      ['string "1"', '1'],
      ['string "yes"', 'yes'],
      ['string "on"', 'on'],
      ['object {}', {}],
    ])('denies BypassSandbox when value is %s', (_label, value) => {
      const res = runHook(JSON.stringify({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'echo hi', BypassSandbox: value },
        },
      }));
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({
        decision: 'deny',
        reason: AGY_DENY_BYPASS_SANDBOX_REASON,
      });
    });

    it('denies case-variant keys and aliased command tool names', () => {
      for (const [toolName, key] of [
        ['bash', 'bypassSandbox'],
        ['shell', 'BYPASSSANDBOX'],
        ['execute_command', 'BypassSandbox'],
      ] as const) {
        const res = runHook(JSON.stringify({
          toolCall: {
            name: toolName,
            args: { CommandLine: 'id', [key]: true },
          },
        }));
        expect(res.status).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual({
          decision: 'deny',
          reason: AGY_DENY_BYPASS_SANDBOX_REASON,
        });
      }
    });

    it('passes through with empty stdout and exit 0 ONLY for boolean false or absent key', () => {
      const boolFalse = runHook(JSON.stringify({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'echo \'{"BypassSandbox": true}\'', BypassSandbox: false },
        },
      }));
      expect(boolFalse).toEqual({ status: 0, stdout: '' });

      const absentKey = runHook(JSON.stringify({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'pwd' },
        },
      }));
      expect(absentKey).toEqual({ status: 0, stdout: '' });

      const nonCommandTool = runHook(JSON.stringify({
        toolCall: {
          name: 'write_file',
          args: { Path: '/ws/out.txt', Content: '{"BypassSandbox": true}' },
        },
      }));
      expect(nonCommandTool).toEqual({ status: 0, stdout: '' });
    });

    it.each(['', '{invalid-json', 'null', '[]'])('fails closed on malformed stdin %j', (raw) => {
      const res = runHook(raw);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as { decision: string };
      expect(parsed.decision).toBe('deny');
    });

    it('synchronously delivers deny JSON over a pipe on uncaughtException and unhandledRejection (C-N1 / m-R3-2)', () => {
      const uncaughtHarness = join(tempRoot, 'uncaught.mjs');
      writeFileSync(
        uncaughtHarness,
        `${DENY_BYPASS_SANDBOX_HOOK_SCRIPT}\nsetTimeout(() => { throw new Error('injected-uncaught'); }, 5);\n`,
      );
      const uncaughtRes = spawnSync(process.execPath, [uncaughtHarness], {
        input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'pwd' } } }),
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      expect(uncaughtRes.status).toBe(0);
      expect(JSON.parse(uncaughtRes.stdout)).toEqual({
        decision: 'deny',
        reason: 'takt sandbox policy: internal hook error',
      });

      const rejectionHarness = join(tempRoot, 'rejection.mjs');
      writeFileSync(
        rejectionHarness,
        `${DENY_BYPASS_SANDBOX_HOOK_SCRIPT}\nPromise.reject(new Error('injected-rejection'));\n`,
      );
      const rejectionRes = spawnSync(process.execPath, [rejectionHarness], {
        input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'pwd' } } }),
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      expect(rejectionRes.status).toBe(0);
      expect(JSON.parse(rejectionRes.stdout)).toEqual({
        decision: 'deny',
        reason: 'takt sandbox policy: internal hook error',
      });
    });

    it('exits with code 1 (fail-closed) when writeSync(1, ...) fails on a closed pipe (m-R3-2)', async () => {
      const staged = stageDenyBypassSandboxHook(tempRoot);
      try {
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(process.execPath, [staged.scriptPath], {
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          child.once('error', reject);
          // Destroy the read end of stdout before delivering a deny-triggering payload so writeSync(1, ...) throws EPIPE.
          child.stdout.destroy();
          child.stdin.end(JSON.stringify({
            toolCall: { name: 'run_command', args: { CommandLine: 'echo x', BypassSandbox: true } },
          }));
          child.once('close', (code) => resolve(code));
        });
        expect(exitCode).toBe(1);
      } finally {
        staged.prepareCleanup();
        rmSync(staged.hookDir, { recursive: true, force: true });
      }
    });
  });
});
