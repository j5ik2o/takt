import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
}));

vi.mock('cross-spawn', () => ({
  default: (...args: Parameters<typeof spawn>) => spawn(...args),
}));

import { spawn } from 'node:child_process';
import { ProviderRegistry, getProvider } from '../infra/providers/index.js';
import type { ProviderType, StreamEvent } from '../shared/types/provider.js';

const AGY_PROVIDER = 'agy' as ProviderType;
const DEFAULT_TEST_MODEL = 'gemini-4-neon-medium';

let nextFakePid = 2_120_000_000;

interface SpawnPlan {
  stdoutLines?: string[];
  stdoutRawChunks?: Buffer[];
  stderrChunks?: Array<string | Buffer>;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  keepOpen?: boolean;
}

function getFlagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0 || index + 1 >= args.length) {
    return undefined;
  }
  return args[index + 1];
}

describe('Agy NDJSON parser, StreamEvent mapping, N2/Trap error detection, and AbortSignal (#315)', () => {
  let tempRoot: string;
  let workspaceDir: string;
  let isolatedTaktConfigDir: string;
  let savedConfigDir: string | undefined;
  let savedCliPath: string | undefined;
  let lastArgs: string[];
  let lastSettingsPath: string | undefined;
  let lastSettingsExistedAtSpawn: boolean;
  let lastKill: ReturnType<typeof vi.fn> | undefined;

  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    ProviderRegistry.resetInstance();

    tempRoot = mkdtempSync(join(tmpdir(), 'takt-agy-stream-test-'));
    workspaceDir = join(tempRoot, 'ws');
    isolatedTaktConfigDir = join(tempRoot, 'takt-config');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(isolatedTaktConfigDir, { recursive: true });

    savedConfigDir = process.env.TAKT_CONFIG_DIR;
    savedCliPath = process.env.TAKT_AGY_CLI_PATH;
    process.env.TAKT_CONFIG_DIR = isolatedTaktConfigDir;
    delete process.env.TAKT_AGY_CLI_PATH;

    lastArgs = [];
    lastSettingsPath = undefined;
    lastSettingsExistedAtSpawn = false;
    lastKill = undefined;
  });

  afterEach(() => {
    if (savedConfigDir === undefined) {
      delete process.env.TAKT_CONFIG_DIR;
    } else {
      process.env.TAKT_CONFIG_DIR = savedConfigDir;
    }
    if (savedCliPath === undefined) {
      delete process.env.TAKT_AGY_CLI_PATH;
    } else {
      process.env.TAKT_AGY_CLI_PATH = savedCliPath;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function stubSpawn(plan: SpawnPlan): void {
    vi.mocked(spawn).mockImplementation((_command, args) => {
      lastArgs = [...(args as string[])];
      lastSettingsPath = getFlagValue(lastArgs, '--settings');
      lastSettingsExistedAtSpawn = lastSettingsPath !== undefined && existsSync(lastSettingsPath);

      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const proc = new EventEmitter() as EventEmitter & Partial<ChildProcess>;
      Object.defineProperty(proc, 'pid', { value: nextFakePid++, configurable: true });
      proc.stdin = stdin;
      proc.stdout = stdout;
      proc.stderr = stderr;
      lastKill = vi.fn((sig?: NodeJS.Signals | number) => {
        queueMicrotask(() => {
          stdout.end();
          stderr.end();
          proc.emit('close', null, typeof sig === 'string' ? sig : 'SIGTERM');
        });
        return true;
      });
      proc.kill = lastKill as unknown as ChildProcess['kill'];

      queueMicrotask(() => {
        for (const chunk of plan.stdoutRawChunks ?? []) {
          stdout.write(chunk);
        }
        for (const line of plan.stdoutLines ?? []) {
          stdout.write(`${line}\n`);
        }
        for (const chunk of plan.stderrChunks ?? []) {
          stderr.write(chunk);
        }
        if (!plan.keepOpen) {
          stdout.end();
          stderr.end();
          const exitCode = plan.exitCode === undefined ? 0 : plan.exitCode;
          proc.emit('close', exitCode, plan.signal ?? null);
        }
      });

      return proc as ChildProcess;
    });
  }

  describe('Normal NDJSON stream parsing and StreamEvent conversion', () => {
    it('parses init, step_update (text + tools), and result, normalizing run_command -> Bash and flagging fileChangeApplied', async () => {
      stubSpawn({
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-abc-123',
            init: {
              model: DEFAULT_TEST_MODEL,
              cwd: workspaceDir,
              tools: ['read_file', 'write_file', 'edit_file', 'run_command'],
              permission_mode: 'proceed-in-sandbox',
            },
          }),
          JSON.stringify({
            event: 'step_update',
            step_type: 'tool',
            state: 'ACTIVE',
            tool_name: 'read_file',
            tool_info: { name: 'read_file', parameters: { Path: 'README.md' } },
          }),
          JSON.stringify({
            event: 'step_update',
            step_type: 'tool',
            state: 'DONE',
            tool_name: 'read_file',
            tool_info: { name: 'read_file', parameters: { Path: 'README.md' }, output: 'hello' },
          }),
          JSON.stringify({
            event: 'step_update',
            step_type: 'tool',
            state: 'ACTIVE',
            tool_name: 'edit_file',
            tool_info: { name: 'edit_file', parameters: { Path: 'src/a.ts' } },
          }),
          JSON.stringify({
            event: 'step_update',
            step_type: 'tool',
            state: 'DONE',
            tool_name: 'edit_file',
            tool_info: { name: 'edit_file', parameters: { Path: 'src/a.ts' }, output: 'edited' },
          }),
          JSON.stringify({
            event: 'step_update',
            step_type: 'tool',
            state: 'ACTIVE',
            tool_name: 'run_command',
            tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } },
          }),
          JSON.stringify({
            event: 'step_update',
            step_type: 'tool',
            state: 'DONE',
            tool_name: 'run_command',
            tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' }, output: 'pass' },
          }),
          JSON.stringify({
            event: 'step_update',
            step_type: 'agent_response',
            state: 'ACTIVE',
            text_delta: 'All checks ',
          }),
          JSON.stringify({
            event: 'step_update',
            step_type: 'agent_response',
            state: 'DONE',
            text_delta: 'passed.',
            usage: {
              input_tokens: 120,
              output_tokens: 30,
              thinking_tokens: 10,
              cache_read_tokens: 40,
              total_tokens: 160,
            },
          }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-abc-123',
              status: 'SUCCESS',
              response: 'All checks passed.',
              structured_output: { ok: true },
              duration_seconds: 1.2,
              num_turns: 1,
              usage: {
                input_tokens: 9999,
                output_tokens: 999,
                thinking_tokens: 0,
                cache_read_tokens: 0,
                total_tokens: 10998,
              },
            },
          }),
        ],
      });

      const events: StreamEvent[] = [];
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });
      const res = await agent.call('Run checks.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'edit',
        outputSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
        onStream: (event) => events.push(event),
      });

      expect(res.status).toBe('done');
      expect(res.content).toBe('All checks passed.');
      expect(res.sessionId).toBe('conv-abc-123');
      expect(res.structuredOutput).toEqual({ ok: true });

      // Per-turn step_update.usage must take precedence over cumulative result.usage
      expect(res.providerUsage?.inputTokens).toBe(120);
      expect(res.providerUsage?.outputTokens).toBe(30);

      // StreamEvent checks
      const initEvent = events.find((e) => e.type === 'init');
      expect(initEvent).toBeDefined();
      const toolUses = events.filter((e) => e.type === 'tool_use').map((e) => e.data.tool);
      expect(toolUses).toContain('read_file');
      expect(toolUses).toContain('edit_file');
      expect(toolUses).toContain('Bash');

      const fileChangedResults = events.filter(
        (e) => e.type === 'tool_result' && e.data.fileChangeApplied === true,
      );
      expect(fileChangedResults.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('Exit 0 + stderr AGY_ERROR detection (Trap 5)', () => {
    it('treats exit 0 + result(SUCCESS, empty) + stderr AGY_ERROR print_timeout as provider_error', async () => {
      stubSpawn({
        exitCode: 0,
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-timeout-1',
            init: { model: DEFAULT_TEST_MODEL, cwd: workspaceDir, permission_mode: 'request-review' },
          }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-timeout-1',
              status: 'SUCCESS',
              response: '',
            },
          }),
        ],
        stderrChunks: [
          '[agy] print timeout reached\n',
          'AGY_ERROR: {"status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}\n',
        ],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });
      const res = await agent.call('Long task.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
      });

      expect(res.status).toBe('error');
      expect(res.failureCategory).toBe('provider_error');
      expect(res.error).toMatch(/print_timeout|DEADLINE_EXCEEDED/i);
    });
  });

  describe('Empty response error detection for soft deny (Trap 4) and hard deny (N2)', () => {
    it('treats exit 0 + result(SUCCESS, empty) + non-empty denied_actions as error (Trap 4)', async () => {
      stubSpawn({
        exitCode: 0,
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-soft-deny',
            init: { model: DEFAULT_TEST_MODEL, cwd: workspaceDir, permission_mode: 'request-review' },
          }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-soft-deny',
              status: 'SUCCESS',
              response: '',
              denied_actions: [{ action: 'command', display_name: 'Bash' }],
            },
          }),
        ],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });
      const res = await agent.call('Run shell.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
      });

      expect(res.status).toBe('error');
      expect(res.error).toMatch(/command|Bash|denied/i);
    });

    it('treats exit 0 + result(SUCCESS, empty, denied_actions: null) + hard-deny tool step_update as error (N2)', async () => {
      stubSpawn({
        exitCode: 0,
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-hard-deny',
            init: { model: DEFAULT_TEST_MODEL, cwd: workspaceDir, permission_mode: 'request-review' },
          }),
          JSON.stringify({
            event: 'step_update',
            step_type: 'tool',
            state: 'ERROR',
            tool_name: 'edit_file',
            tool_info: {
              name: 'edit_file',
              parameters: { Path: 'target.txt' },
              error: {
                type: 'TOOL_ERROR',
                message: 'permission check failed for write_file: Matches user-configured deny rule.',
              },
            },
          }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-hard-deny',
              status: 'SUCCESS',
              response: '',
              denied_actions: null,
            },
          }),
        ],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'reviewer' });
      const res = await agent.call('Edit target.txt.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
      });

      expect(res.status).toBe('error');
      expect(res.error).toMatch(/edit_file|deny rule|denied/i);
    });

    it('does NOT falsely treat a hard-denied tool call as an empty-response error when the model returns a non-empty explanation', async () => {
      stubSpawn({
        exitCode: 0,
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-hard-deny-explained',
            init: { model: DEFAULT_TEST_MODEL, cwd: workspaceDir, permission_mode: 'request-review' },
          }),
          JSON.stringify({
            event: 'step_update',
            step_type: 'tool',
            state: 'ERROR',
            tool_name: 'edit_file',
            tool_info: {
              name: 'edit_file',
              parameters: { Path: 'target.txt' },
              error: {
                type: 'TOOL_ERROR',
                message: 'permission check failed for write_file: Matches user-configured deny rule.',
              },
            },
          }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-hard-deny-explained',
              status: 'SUCCESS',
              response: 'I cannot modify target.txt because write access is denied by policy.',
              denied_actions: null,
            },
          }),
        ],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'reviewer' });
      const res = await agent.call('Edit target.txt.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
      });

      expect(res.status).toBe('done');
      expect(res.content).toContain('cannot modify target.txt');
    });
  });

  describe('Session continuation mismatch (Trap 3) and sessionId validation', () => {
    it('detects silent new conversation creation when --conversation ID does not match returned conversation_id', async () => {
      stubSpawn({
        exitCode: 0,
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-brand-new-999',
            init: { model: DEFAULT_TEST_MODEL, cwd: workspaceDir, permission_mode: 'request-review' },
          }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-brand-new-999',
              status: 'SUCCESS',
              response: 'Started fresh.',
            },
          }),
        ],
        stderrChunks: ['warning: conversation "conv-missing-000" not found\n'],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });
      const res = await agent.call('Continue.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        sessionId: 'conv-missing-000',
        permissionMode: 'readonly',
      });

      expect(getFlagValue(lastArgs, '--conversation')).toBe('conv-missing-000');
      expect(res.status).toBe('error');
      expect(res.failureCategory).toBe('session_continuation_unsupported');
    });

    it('rejects malformed sessionId before spawning CLI', async () => {
      stubSpawn({ exitCode: 0 });
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });

      const res = await agent.call('Continue.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        sessionId: '../bad session;id',
        permissionMode: 'readonly',
      });

      expect(spawn).not.toHaveBeenCalled();
      expect(res.status).toBe('error');
    });
  });

  describe('Non-zero exit, non-SUCCESS status, secret redaction, and AbortSignal', () => {
    it('returns error on non-zero exit code and redacts sensitive tokens from stderr', async () => {
      const dummyGoogleKey = ['AIza', 'Zq24Zq', '01234567890123456789012345'].join('');
      stubSpawn({
        exitCode: 1,
        stderrChunks: [`fatal: auth failed with key ${dummyGoogleKey}\n`],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });
      const res = await agent.call('Run.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
      });

      expect(res.status).toBe('error');
      expect(res.error).toBeDefined();
      expect(res.error).not.toContain(dummyGoogleKey);
    });

    it('preserves partialOutput when result.status is ERROR after streamed text', async () => {
      stubSpawn({
        exitCode: 1,
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-partial',
            init: { model: DEFAULT_TEST_MODEL, cwd: workspaceDir, permission_mode: 'request-review' },
          }),
          JSON.stringify({
            event: 'step_update',
            step_type: 'agent_response',
            state: 'ACTIVE',
            text_delta: 'Partial diagnosis before failure.',
          }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-partial',
              status: 'ERROR',
              response: 'Partial diagnosis before failure.',
              error: 'backend stream interrupted',
            },
          }),
        ],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });
      const res = await agent.call('Analyze.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
      });

      expect(res.status).toBe('error');
      expect(res.partialOutput).toContain('Partial diagnosis before failure.');
    });

    it('handles pre-aborted AbortSignal without spawning a child process', async () => {
      stubSpawn({ exitCode: 0 });
      const controller = new AbortController();
      controller.abort();

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });
      const outcome = await agent.call('Cancelled.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
        abortSignal: controller.signal,
      }).catch((error: unknown) => error);

      expect(spawn).not.toHaveBeenCalled();
      if (outcome instanceof Error) {
        expect(outcome.name).toBe('AbortError');
      } else {
        expect((outcome as { status: string }).status).not.toBe('done');
      }
    });

    it('terminates child process and cleans up temp settings file on mid-flight AbortSignal', async () => {
      stubSpawn({ keepOpen: true });
      const controller = new AbortController();

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });
      const callPromise = agent.call('Long running.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
        abortSignal: controller.signal,
      }).catch((error: unknown) => error);

      // Yield to allow spawn to occur before aborting
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
      controller.abort();

      const outcome = await callPromise;
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(lastKill).toHaveBeenCalled();
      expect(lastSettingsPath).toBeDefined();
      expect(lastSettingsExistedAtSpawn).toBe(true);
      expect(existsSync(lastSettingsPath!)).toBe(false);
      if (outcome instanceof Error) {
        expect(outcome.name).toBe('AbortError');
      } else {
        expect((outcome as { status: string }).status).not.toBe('done');
      }
    });
  });

  describe('Regression coverage for nested step_update, usage, UTF-8 decoding, onStream throw, and post-SUCCESS exit', () => {
    it('unwraps nested step_update payloads, preserves whitespace-only text_delta, and does not map thinking_tokens to cacheCreationInputTokens', async () => {
      stubSpawn({
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-nested-1',
            init: { model: DEFAULT_TEST_MODEL, cwd: workspaceDir, permission_mode: 'request-review' },
          }),
          JSON.stringify({
            event: 'step_update',
            step_update: {
              step_type: 'tool',
              state: 'ACTIVE',
              tool_name: 'run_command',
              tool_info: { name: 'run_command', parameters: { CommandLine: 'echo hi' } },
            },
          }),
          JSON.stringify({
            event: 'step_update',
            step_update: {
              step_type: 'tool',
              state: 'DONE',
              tool_name: 'run_command',
              tool_info: { name: 'run_command', output: 'hi' },
            },
          }),
          JSON.stringify({
            event: 'step_update',
            step_update: {
              step_type: 'agent_response',
              state: 'ACTIVE',
              text_delta: 'Line A',
            },
          }),
          JSON.stringify({
            event: 'step_update',
            step_update: {
              step_type: 'agent_response',
              state: 'ACTIVE',
              text_delta: '\n',
            },
          }),
          JSON.stringify({
            event: 'step_update',
            step_update: {
              step_type: 'agent_response',
              state: 'DONE',
              text_delta: 'Line B',
              usage: {
                input_tokens: 50,
                output_tokens: 15,
                thinking_tokens: 25,
                cache_read_tokens: 10,
                total_tokens: 65,
              },
            },
          }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-nested-1',
              status: 'SUCCESS',
            },
          }),
        ],
      });

      const events: StreamEvent[] = [];
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });
      const res = await agent.call('Nested stream.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
        onStream: (event) => events.push(event),
      });

      expect(res.status).toBe('done');
      expect(res.content).toBe('Line A\nLine B');
      expect(res.providerUsage?.inputTokens).toBe(50);
      expect(res.providerUsage?.outputTokens).toBe(15);
      expect(res.providerUsage?.cacheReadInputTokens).toBe(10);
      expect(res.providerUsage?.cacheCreationInputTokens).toBeUndefined();
      expect(events.filter((e) => e.type === 'text').map((e) => e.data.text)).toEqual([
        'Line A',
        '\n',
        'Line B',
      ]);
      expect(events.filter((e) => e.type === 'tool_use').map((e) => e.data.tool)).toEqual(['Bash']);
    });

    it('omits cumulative result.usage when resuming a session without step_update usage', async () => {
      stubSpawn({
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-resume-1',
            init: { model: DEFAULT_TEST_MODEL, cwd: workspaceDir, permission_mode: 'request-review' },
          }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-resume-1',
              status: 'SUCCESS',
              response: 'Resumed reply.',
              usage: {
                input_tokens: 500,
                output_tokens: 100,
                total_tokens: 600,
              },
            },
          }),
        ],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });
      const res = await agent.call('Continue.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        sessionId: 'conv-resume-1',
        permissionMode: 'readonly',
      });

      expect(res.status).toBe('done');
      expect(res.providerUsage).toBeUndefined();
    });

    it('fails with provider_error when child exits non-zero or by signal after emitting SUCCESS', async () => {
      stubSpawn({
        exitCode: 1,
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-late-crash',
            init: { model: DEFAULT_TEST_MODEL, cwd: workspaceDir, permission_mode: 'request-review' },
          }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-late-crash',
              status: 'SUCCESS',
              response: 'Looks done',
            },
          }),
        ],
        stderrChunks: ['fatal: post-flush crash\n'],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });
      const nonZeroRes = await agent.call('Run.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
      });

      expect(nonZeroRes.status).toBe('error');
      expect(nonZeroRes.failureCategory).toBe('provider_error');
      expect(nonZeroRes.error).toContain('post-flush crash');
      expect(nonZeroRes.partialOutput).toBe('Looks done');

      stubSpawn({
        exitCode: null,
        signal: 'SIGKILL',
        stdoutLines: [
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-late-signal',
              status: 'SUCCESS',
              response: 'Signal crash',
            },
          }),
        ],
      });

      const signalRes = await agent.call('Run signal.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
      });

      expect(signalRes.status).toBe('error');
      expect(signalRes.failureCategory).toBe('provider_error');
      expect(signalRes.error).toMatch(/SIGKILL/);
    });

    it('does not report session_continuation_unsupported when strict-readonly receives a new conversation_id', async () => {
      stubSpawn({
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-fresh-isolated',
            init: { model: DEFAULT_TEST_MODEL, cwd: workspaceDir, permission_mode: 'request-review' },
          }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-fresh-isolated',
              status: 'SUCCESS',
              response: '{"verdict":"ok"}',
              structured_output: { verdict: 'ok' },
            },
          }),
        ],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'selector' });
      const res = await agent.call('Classify.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        sessionId: 'conv-original-session',
        internalAgentIsolation: 'strict-readonly',
      });

      expect(lastArgs).not.toContain('--conversation');
      expect(res.status).toBe('done');
      expect(res.sessionId).toBe('conv-fresh-isolated');
    });

    it('decodes split multi-byte UTF-8 characters across stdout chunks without corruption', async () => {
      const fullLine = `${JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-utf8',
          status: 'SUCCESS',
          response: '日本語テスト',
        },
      })}\n`;
      const raw = Buffer.from(fullLine, 'utf-8');
      const kanjiStart = raw.indexOf(Buffer.from('日', 'utf-8'));
      expect(kanjiStart).toBeGreaterThan(0);

      stubSpawn({
        stdoutRawChunks: [
          raw.subarray(0, kanjiStart + 1),
          raw.subarray(kanjiStart + 1),
        ],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });
      const res = await agent.call('UTF-8 check.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
      });

      expect(res.status).toBe('done');
      expect(res.content).toBe('日本語テスト');
    });

    it('catches onStream callback exceptions and surfaces them through AgentResponse.error', async () => {
      stubSpawn({
        keepOpen: true,
        stdoutLines: [
          JSON.stringify({
            event: 'init',
            conversation_id: 'conv-throw',
            init: { model: DEFAULT_TEST_MODEL, cwd: workspaceDir, permission_mode: 'request-review' },
          }),
        ],
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });
      const res = await agent.call('Stream throw.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
        onStream: (event) => {
          if (event.type === 'init') {
            throw new Error('stream listener exploded');
          }
        },
      });

      expect(res.status).toBe('error');
      expect(res.error).toContain('stream listener exploded');
      expect(lastKill).toHaveBeenCalled();
    });
  });
});
