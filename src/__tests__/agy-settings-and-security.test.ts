import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, platform, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => ({ ...await importOriginal<typeof fs>() }));

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync) };
});

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  return { ...os, platform: vi.fn(os.platform) };
});

vi.mock('cross-spawn', () => ({
  default: (...args: Parameters<typeof spawn>) => spawn(...args),
}));

import { spawn } from 'node:child_process';
import { callAgy } from '../infra/agy/client.js';
import { AGY_HOOK_TEMP_PREFIX, stageDenyBypassSandboxHook } from '../infra/agy/hooks.js';
import { guardHookBoundary } from '../infra/agy/hook-boundary.js';
import { buildAgyEnv, normalizeDarwinSandboxEnv } from '../infra/agy/process.js';
import { buildAgyInvocation } from '../infra/agy/settings.js';
import { ProviderRegistry, getProvider } from '../infra/providers/index.js';
import type { ProviderType } from '../shared/types/provider.js';

const AGY_PROVIDER = 'agy' as ProviderType;
const DEFAULT_TEST_MODEL = 'gemini-4-neon-medium';

interface CapturedSpawn {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv | undefined;
  settingsPath: string | undefined;
  settingsJson: Record<string, unknown> | undefined;
  logFilePath: string | undefined;
  stdinText: string;
}

interface SettingsPermissions {
  allow?: string[];
  ask?: string[];
  deny?: string[];
}

interface ParsedAgySettings {
  toolPermission?: string;
  enableTerminalSandbox?: boolean;
  allowNonWorkspaceAccess?: boolean;
  permissions?: SettingsPermissions;
}

let nextFakePid = 2_110_000_000;

function successNdjsonLines(conversationId = 'conv-test-001', response = 'OK'): string[] {
  return [
    `${JSON.stringify({
      event: 'init',
      conversation_id: conversationId,
      init: {
        model: DEFAULT_TEST_MODEL,
        cwd: '/tmp',
        tools: ['read_file', 'write_file', 'edit_file', 'run_command'],
        permission_mode: 'request-review',
      },
    })}\n`,
    `${JSON.stringify({
      event: 'result',
      result: {
        conversation_id: conversationId,
        status: 'SUCCESS',
        response,
        duration_seconds: 0.1,
        num_turns: 1,
      },
    })}\n`,
  ];
}

function getFlagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0 || index + 1 >= args.length) {
    return undefined;
  }
  return args[index + 1];
}

function getAllFlagValues(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) {
      values.push(args[i + 1]!);
    }
  }
  return values;
}

describe('Agy CLI arguments, --settings policy, N1 paired deny, and env isolation (#315)', () => {
  let tempRoot: string;
  let workspaceDir: string;
  let extraDir: string;
  let isolatedTaktConfigDir: string;
  let savedEnv: Record<string, string | undefined>;
  let captured: CapturedSpawn | undefined;

  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    ProviderRegistry.resetInstance();

    tempRoot = mkdtempSync(join(tmpdir(), 'takt-agy-sec-test-'));
    workspaceDir = join(tempRoot, 'ws');
    extraDir = join(tempRoot, 'extra');
    isolatedTaktConfigDir = join(tempRoot, 'takt-config');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(extraDir, { recursive: true });
    mkdirSync(isolatedTaktConfigDir, { recursive: true });

    savedEnv = {
      TAKT_CONFIG_DIR: process.env.TAKT_CONFIG_DIR,
      TAKT_AGY_CLI_PATH: process.env.TAKT_AGY_CLI_PATH,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN,
      TAKT_CENTRAL_API_KEY: process.env.TAKT_CENTRAL_API_KEY,
      PATH: process.env.PATH,
      Path: process.env.Path,
      SHELL: process.env.SHELL,
      TEMP: process.env.TEMP,
      TMPDIR: process.env.TMPDIR,
    };
    process.env.TAKT_CONFIG_DIR = isolatedTaktConfigDir;
    delete process.env.TAKT_AGY_CLI_PATH;
    captured = undefined;
  });

  afterEach(() => {
    vi.mocked(platform).mockReset();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function stubSuccessfulSpawn(options?: { exitCode?: number }): void {
    vi.mocked(spawn).mockImplementation((command, args, spawnOptions) => {
      const argList = [...(args as string[])];
      const settingsPath = getFlagValue(argList, '--settings');
      let settingsJson: Record<string, unknown> | undefined;
      if (settingsPath && existsSync(settingsPath)) {
        settingsJson = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
      }
      const logFilePath = getFlagValue(argList, '--log-file');

      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdinChunks: Buffer[] = [];
      stdin.on('data', (chunk: Buffer | string) => {
        stdinChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      const record: CapturedSpawn = {
        command: String(command),
        args: argList,
        env: spawnOptions?.env as NodeJS.ProcessEnv | undefined,
        settingsPath,
        settingsJson,
        logFilePath,
        stdinText: '',
      };
      captured = record;

      const proc = new EventEmitter() as EventEmitter & Partial<ChildProcess>;
      Object.defineProperty(proc, 'pid', { value: nextFakePid++, configurable: true });
      proc.stdin = stdin;
      proc.stdout = stdout;
      proc.stderr = stderr;
      proc.kill = vi.fn(() => true) as unknown as ChildProcess['kill'];

      stdin.on('finish', () => {
        record.stdinText = Buffer.concat(stdinChunks).toString('utf-8');
      });

      queueMicrotask(() => {
        for (const line of successNdjsonLines()) {
          stdout.write(line);
        }
        stdout.end();
        stderr.end();
        proc.emit('close', options?.exitCode ?? 0, null);
      });

      return proc as ChildProcess;
    });
  }

  describe('Headless NDJSON flags, stdin prompt delivery, and temp --settings lifecycle', () => {
    it('builds stream-json headless args without -p or --mode and sends prompt + systemPrompt over stdin', async () => {
      stubSuccessfulSpawn();
      const agent = getProvider(AGY_PROVIDER).setup({
        name: 'inspector',
        systemPrompt: 'System guidance line.',
      });

      await agent.call('Inspect the asset.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        effort: 'medium',
        permissionMode: 'readonly',
      });

      expect(captured).toBeDefined();
      expect(captured!.args).toContain('--input-format');
      expect(getFlagValue(captured!.args, '--input-format')).toBe('stream-json');
      expect(captured!.args).toContain('--output-format');
      expect(getFlagValue(captured!.args, '--output-format')).toBe('stream-json');
      expect(captured!.args).toContain('--disable-slash-commands');
      expect(getFlagValue(captured!.args, '--print-timeout')).toBe('0s');
      expect(getFlagValue(captured!.args, '--model')).toBe(DEFAULT_TEST_MODEL);
      expect(getFlagValue(captured!.args, '--effort')).toBe('medium');

      // Trap 1 & Trap 2: never use -p/--print/--prompt or --mode
      expect(captured!.args).not.toContain('-p');
      expect(captured!.args).not.toContain('--print');
      expect(captured!.args).not.toContain('--prompt');
      expect(captured!.args).not.toContain('--mode');

      // Prompt and systemPrompt are sent via stdin NDJSON, not argv
      expect(captured!.args.join(' ')).not.toContain('System guidance line.');
      expect(captured!.args.join(' ')).not.toContain('Inspect the asset.');
      const stdinPayload = JSON.parse(captured!.stdinText.trim()) as {
        event?: string;
        message?: { content?: string };
      };
      expect(stdinPayload.event).toBe('user');
      expect(stdinPayload.message?.content).toContain('System guidance line.');
      expect(stdinPayload.message?.content).toContain('Inspect the asset.');
    });

    it('passes --settings as a temporary file outside workspace/.gemini and ~/.gemini and cleans it up after execution', async () => {
      stubSuccessfulSpawn();
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });

      await agent.call('Check file.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
      });

      expect(captured?.settingsPath).toBeDefined();
      expect(captured?.settingsJson).toBeDefined();

      const resolvedSettingsPath = resolve(captured!.settingsPath!);
      const workspaceGeminiDir = resolve(workspaceDir, '.gemini');
      const homeGeminiDir = resolve(homedir(), '.gemini');

      expect(resolvedSettingsPath.startsWith(workspaceGeminiDir)).toBe(false);
      expect(resolvedSettingsPath.startsWith(homeGeminiDir)).toBe(false);
      expect(existsSync(join(workspaceDir, '.gemini', 'settings.json'))).toBe(false);

      // Temp settings file (and temp log file if used) must be cleaned up after completion
      expect(existsSync(captured!.settingsPath!)).toBe(false);
      if (captured!.logFilePath) {
        expect(existsSync(captured!.logFilePath)).toBe(false);
      }
    });

    it('passes --print-timeout <N>ms when providerOptions.agy.printTimeoutMs is configured', async () => {
      stubSuccessfulSpawn();
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });

      await agent.call('Bounded run.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
        providerOptions: {
          agy: {
            printTimeoutMs: 120_000,
          },
        } as never,
      });

      expect(getFlagValue(captured!.args, '--print-timeout')).toBe('120000ms');
    });

    it('defaults --model to gemini-4-neon-medium when model is omitted and preserves explicit model', async () => {
      stubSuccessfulSpawn();
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });

      await agent.call('Default model run.', {
        cwd: workspaceDir,
        permissionMode: 'readonly',
      });
      expect(getFlagValue(captured!.args, '--model')).toBe(DEFAULT_TEST_MODEL);

      await agent.call('Explicit model run.', {
        cwd: workspaceDir,
        model: 'custom-agy-model',
        permissionMode: 'readonly',
      });
      expect(getFlagValue(captured!.args, '--model')).toBe('custom-agy-model');
    });
  });

  describe('Permission mode mapping and N1 paired write_file/edit_file deny rules', () => {
    it('enforces readonly deny set including paired write_file(*) and edit_file(*) plus command/mcp without invalid unsandboxed(*)', async () => {
      stubSuccessfulSpawn();
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'reviewer' });

      await agent.call('Read only.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
        providerOptions: {
          agy: {
            permissions: {
              deny: ['command(rm -rf)'],
            },
          },
        } as never,
      });

      const settings = captured?.settingsJson as ParsedAgySettings;
      expect(settings.toolPermission).toBe('request-review');
      expect(settings.allowNonWorkspaceAccess).toBe(false);
      expect(settings.permissions?.deny).toEqual(
        expect.arrayContaining([
          'write_file(*)',
          'edit_file(*)',
          'command(*)',
          'mcp(*)',
          'command(rm -rf)',
        ]),
      );
      expect(settings.permissions?.deny).not.toContain('unsandboxed(*)');
      expect(captured!.args).not.toContain('--sandbox');
      expect(captured!.args).not.toContain('--dangerously-skip-permissions');
    });

    it('enforces strict-readonly deny set including read_url(*) and execute_url(*) via setupIsolatedStructured', async () => {
      stubSuccessfulSpawn();
      const provider = getProvider(AGY_PROVIDER);
      const isolated = provider.setupIsolatedStructured!({ name: 'selector' });

      const outputSchema = {
        type: 'object',
        properties: { verdict: { type: 'string' } },
        required: ['verdict'],
      };

      await isolated.call('Classify.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        sessionId: 'should-be-cleared-in-isolated',
        outputSchema,
      });

      const settings = captured?.settingsJson as ParsedAgySettings;
      expect(settings.toolPermission).toBe('request-review');
      expect(settings.allowNonWorkspaceAccess).toBe(false);
      expect(settings.permissions?.deny).toEqual(
        expect.arrayContaining([
          'write_file(*)',
          'edit_file(*)',
          'command(*)',
          'mcp(*)',
          'read_url(*)',
          'execute_url(*)',
        ]),
      );
      expect(settings.permissions?.deny).not.toContain('unsandboxed(*)');
      expect(captured!.args).not.toContain('--conversation');
      expect(captured!.args).toContain('--json-schema');
    });

    it('throws when setupIsolatedStructured is called without outputSchema', async () => {
      stubSuccessfulSpawn();
      const isolated = getProvider(AGY_PROVIDER).setupIsolatedStructured!({ name: 'selector' });

      await expect(
        isolated.call('Classify.', {
          cwd: workspaceDir,
          model: DEFAULT_TEST_MODEL,
        }),
      ).rejects.toThrow(/output schema/i);
    });

    it('defaults edit mode to sandbox: true with PreToolUse hook dir and realpath workspace write_file allow (no invalid unsandboxed(*))', async () => {
      stubSuccessfulSpawn();
      const realWs = realpathSync(workspaceDir);
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });

      await agent.call('Edit file.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'edit',
      });

      const settings = captured?.settingsJson as ParsedAgySettings;
      const addDirs = getAllFlagValues(captured!.args, '--add-dir');
      const hookDir = addDirs.find((dir) => dir.includes(AGY_HOOK_TEMP_PREFIX));
      expect(hookDir).toBeDefined();
      expect(captured!.args).toContain('--sandbox');
      expect(captured!.args).not.toContain('--mode');
      expect(captured!.args).not.toContain('accept-edits');
      expect(settings.toolPermission).toBe('proceed-in-sandbox');
      expect(settings.enableTerminalSandbox).toBe(true);
      expect(settings.allowNonWorkspaceAccess).toBe(false);
      expect(settings.permissions?.allow).toContain(`write_file(${realWs})`);
      expect(settings.permissions?.deny).toEqual(
        expect.arrayContaining(['mcp(*)', `write_file(${hookDir})`]),
      );
      expect(settings.permissions?.deny).not.toContain('unsandboxed(*)');
      expect(settings.permissions?.deny).not.toContain(`edit_file(${hookDir})`);
      // Temp hook dir is cleaned up after call completes
      expect(existsSync(hookDir!)).toBe(false);
    });

    it('guards edit mode with sandbox: false by asking on command(*) unless explicitly opted in (C1)', async () => {
      stubSuccessfulSpawn();
      const realWs = realpathSync(workspaceDir);
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });

      await agent.call('Edit without shell.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'edit',
        providerOptions: {
          agy: {
            sandbox: false,
          },
        } as never,
      });

      const settings = captured?.settingsJson as ParsedAgySettings;
      expect(captured!.args).not.toContain('--sandbox');
      expect(settings.toolPermission).toBe('request-review');
      expect(settings.enableTerminalSandbox).toBe(false);
      expect(settings.allowNonWorkspaceAccess).toBe(false);
      expect(settings.permissions?.allow).toContain(`write_file(${realWs})`);
      expect(settings.permissions?.allow).not.toContain('command(*)');
      expect(settings.permissions?.allow).not.toContain('unsandboxed(*)');
      expect(settings.permissions?.ask).toEqual(['command(*)']);
      expect(settings.permissions?.deny).toContain('mcp(*)');
      expect(settings.permissions?.deny).not.toContain('unsandboxed(*)');
    });

    it('allows command(*) in edit mode only when sandbox: false AND allowUnsandboxedCommands: true (without invalid unsandboxed(*))', async () => {
      stubSuccessfulSpawn();
      const realWs = realpathSync(workspaceDir);
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });

      await agent.call('Run build.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'edit',
        providerOptions: {
          agy: {
            sandbox: false,
            allowUnsandboxedCommands: true,
          },
        } as never,
      });

      const settings = captured?.settingsJson as ParsedAgySettings;
      expect(settings.toolPermission).toBe('request-review');
      expect(settings.enableTerminalSandbox).toBe(false);
      expect(settings.permissions?.allow).toEqual(
        expect.arrayContaining([`write_file(${realWs})`, 'command(*)']),
      );
      expect(settings.permissions?.allow).not.toContain('unsandboxed(*)');
      expect(settings.permissions?.deny).toContain('mcp(*)');
      expect(settings.permissions?.deny).not.toContain('unsandboxed(*)');
    });

    it('translates explicit user unsandboxed(*) deny into PreToolUse hook while preserving other user deny rules', async () => {
      stubSuccessfulSpawn();
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });

      await agent.call('Run build with user deny.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'edit',
        providerOptions: {
          agy: {
            sandbox: false,
            allowUnsandboxedCommands: true,
            permissions: {
              deny: ['unsandboxed(*)', 'command(rm -rf)'],
            },
          },
        } as never,
      });

      const settings = captured?.settingsJson as ParsedAgySettings;
      const addDirs = getAllFlagValues(captured!.args, '--add-dir');
      const hookDir = addDirs.find((dir) => dir.includes(AGY_HOOK_TEMP_PREFIX));
      expect(hookDir).toBeDefined();
      expect(settings.permissions?.deny).toEqual(
        expect.arrayContaining(['mcp(*)', 'command(rm -rf)', `write_file(${hookDir})`]),
      );
      expect(settings.permissions?.deny).not.toContain('unsandboxed(*)');
    });

    it('enforces strict-readonly even when permissionMode is full or bypassPermissions is true', async () => {
      stubSuccessfulSpawn();
      const isolated = getProvider(AGY_PROVIDER).setupIsolatedStructured!({ name: 'selector' });

      await isolated.call('Classify safely.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'full',
        bypassPermissions: true,
        outputSchema: {
          type: 'object',
          properties: { verdict: { type: 'string' } },
          required: ['verdict'],
        },
      });

      expect(captured!.args).not.toContain('--dangerously-skip-permissions');
      expect(captured!.args).not.toContain('--sandbox');
      const settings = captured?.settingsJson as ParsedAgySettings;
      expect(settings.toolPermission).toBe('request-review');
      expect(settings.allowNonWorkspaceAccess).toBe(false);
      expect(settings.permissions?.deny).toEqual(
        expect.arrayContaining([
          'write_file(*)',
          'edit_file(*)',
          'command(*)',
          'mcp(*)',
          'read_url(*)',
          'execute_url(*)',
        ]),
      );
      expect(settings.permissions?.deny).not.toContain('unsandboxed(*)');
    });

    it('adds paired write_file(<realExtra>) and edit_file(<realExtra>) denies for readonly --add-dir directories in edit mode (C5/N1)', async () => {
      stubSuccessfulSpawn();
      const imagePath = join(extraDir, 'sample.png');
      writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const realExtra = realpathSync(extraDir);

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });
      await agent.call('Inspect [Image #1] and edit workspace.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'edit',
        imageAttachments: [{ placeholder: '[Image #1]', path: imagePath }],
      });

      const addDirs = getAllFlagValues(captured!.args, '--add-dir');
      expect(addDirs).toContain(realExtra);

      const settings = captured?.settingsJson as ParsedAgySettings;
      expect(settings.permissions?.deny).toEqual(
        expect.arrayContaining([
          `write_file(${realExtra})`,
          `edit_file(${realExtra})`,
        ]),
      );
    });

    it('preserves explicit permissions.deny rules even in full mode or with bypassPermissions', async () => {
      stubSuccessfulSpawn();
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'full-agent' });

      await agent.call('Run full.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'full',
        bypassPermissions: true,
        providerOptions: {
          agy: {
            permissions: {
              deny: ['command(rm -rf /)', 'write_file(/etc/*)'],
            },
          },
        } as never,
      });

      expect(captured!.args).toContain('--dangerously-skip-permissions');
      expect(captured!.args).toContain('--disable-slash-commands');
      const settings = captured?.settingsJson as ParsedAgySettings;
      expect(settings.permissions?.deny).toEqual(
        expect.arrayContaining(['command(rm -rf /)', 'write_file(/etc/*)']),
      );
    });
  });

  describe('Environment variable isolation (§7 裁定 3)', () => {
    it('strips GEMINI_API_KEY and other provider/VCS/TAKT credentials from child process env', async () => {
      stubSuccessfulSpawn();

      // Build dummy tokens dynamically at runtime (no literal secrets in source).
      process.env.GEMINI_API_KEY = ['AIza', 'Zq24Zq', '01234567890123456789012345'].join('');
      process.env.ANTHROPIC_API_KEY = ['sk-ant-', 'Zq24Zq', '-dummy-token'].join('');
      process.env.OPENAI_API_KEY = ['sk-', 'Zq24Zq', '-dummy-token'].join('');
      process.env.GITHUB_TOKEN = ['ghp_', 'Zq24Zq', '012345678901234567890123456789'].join('');
      process.env.COPILOT_GITHUB_TOKEN = ['ghu_', 'Zq24Zq', '012345678901234567890123456789'].join('');
      process.env.TAKT_CENTRAL_API_KEY = ['takt_', 'Zq24Zq', '_central'].join('');

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'inspector' });
      await agent.call('Check env.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'readonly',
      });

      expect(captured?.env).toBeDefined();
      expect(captured!.env!.GEMINI_API_KEY).toBeUndefined();
      expect(captured!.env!.ANTHROPIC_API_KEY).toBeUndefined();
      expect(captured!.env!.OPENAI_API_KEY).toBeUndefined();
      expect(captured!.env!.GITHUB_TOKEN).toBeUndefined();
      expect(captured!.env!.COPILOT_GITHUB_TOKEN).toBeUndefined();
      expect(captured!.env!.TAKT_CONFIG_DIR).toBeUndefined();
      expect(captured!.env!.TAKT_CENTRAL_API_KEY).toBeUndefined();
      // Basic runtime env must remain available for host agy OAuth execution
      expect(captured!.env!.PATH).toBeDefined();
    });
  });

  describe('macOS sandbox PATH and SHELL normalization (#327)', () => {
    it('exposes sandboxEnabled on AgyInvocationPlan matching --sandbox emission', () => {
      const editDefault = buildAgyInvocation({ cwd: workspaceDir, permissionMode: 'edit' }, undefined);
      expect(editDefault.sandboxEnabled).toBe(true);
      expect(editDefault.args).toContain('--sandbox');

      const editDisabled = buildAgyInvocation(
        { cwd: workspaceDir, permissionMode: 'edit', sandbox: false },
        undefined,
      );
      expect(editDisabled.sandboxEnabled).toBe(false);
      expect(editDisabled.args).not.toContain('--sandbox');

      const fullDefault = buildAgyInvocation({ cwd: workspaceDir, permissionMode: 'full' }, undefined);
      expect(fullDefault.sandboxEnabled).toBe(false);
      expect(fullDefault.args).not.toContain('--sandbox');

      const fullSandbox = buildAgyInvocation(
        { cwd: workspaceDir, permissionMode: 'full', sandbox: true },
        undefined,
      );
      expect(fullSandbox.sandboxEnabled).toBe(true);
      expect(fullSandbox.args).toContain('--sandbox');

      const readonlyPlan = buildAgyInvocation({ cwd: workspaceDir, permissionMode: 'readonly' }, undefined);
      expect(readonlyPlan.sandboxEnabled).toBe(false);
      expect(readonlyPlan.args).not.toContain('--sandbox');

      const strictReadonly = buildAgyInvocation(
        {
          cwd: workspaceDir,
          permissionMode: 'full',
          sandbox: true,
          internalAgentIsolation: 'strict-readonly',
        },
        undefined,
      );
      expect(strictReadonly.sandboxEnabled).toBe(false);
      expect(strictReadonly.args).not.toContain('--sandbox');
    });

    it('prepends /bin and normalizes Nix SHELL to /bin/zsh on darwin when /bin/zsh exists', () => {
      const env: NodeJS.ProcessEnv = {
        PATH: '/etc/profiles/per-user/u/bin:/usr/bin:/bin',
        SHELL: '/etc/profiles/per-user/u/bin/zsh',
      };

      normalizeDarwinSandboxEnv(env, 'darwin', (p) => p === '/bin/zsh');

      expect(env.PATH).toBe('/bin:/etc/profiles/per-user/u/bin:/usr/bin');
      expect(env.SHELL).toBe('/bin/zsh');
    });

    it('is idempotent when /bin is already first and SHELL is already a standard /bin shell', () => {
      const zshEnv: NodeJS.ProcessEnv = {
        PATH: '/bin:/usr/bin',
        SHELL: '/bin/zsh',
      };
      normalizeDarwinSandboxEnv(zshEnv, 'darwin', (p) => p === '/bin/zsh');
      expect(zshEnv.PATH).toBe('/bin:/usr/bin');
      expect(zshEnv.SHELL).toBe('/bin/zsh');

      const shEnv: NodeJS.ProcessEnv = {
        PATH: '/bin:/usr/bin',
        SHELL: '/bin/sh',
      };
      normalizeDarwinSandboxEnv(shEnv, 'darwin', (p) => p === '/bin/zsh' || p === '/bin/sh');
      expect(shEnv.SHELL).toBe('/bin/sh');

      const bashEnv: NodeJS.ProcessEnv = {
        PATH: '/bin:/usr/bin',
        SHELL: '/bin/bash',
      };
      normalizeDarwinSandboxEnv(bashEnv, 'darwin', (p) => p === '/bin/zsh' || p === '/bin/bash');
      expect(bashEnv.SHELL).toBe('/bin/bash');
    });

    it('replaces a missing standard SHELL with an existing fallback on darwin', () => {
      const env: NodeJS.ProcessEnv = { SHELL: '/bin/zsh' };

      normalizeDarwinSandboxEnv(env, 'darwin', (p) => p === '/bin/sh');

      expect(env.SHELL).toBe('/bin/sh');
    });

    it('deduplicates /bin and /bin/ entries and handles boundary or malformed PATH and SHELL values', () => {
      const dupEnv: NodeJS.ProcessEnv = {
        PATH: '/run/current-system/sw/bin:/bin/:/usr/bin:/bin',
        SHELL: '/run/current-system/sw/bin/zsh',
      };
      normalizeDarwinSandboxEnv(dupEnv, 'darwin', (p) => p === '/bin/zsh');
      expect(dupEnv.PATH).toBe('/bin:/run/current-system/sw/bin:/usr/bin');
      expect(dupEnv.SHELL).toBe('/bin/zsh');

      const emptyPathEnv: NodeJS.ProcessEnv = { PATH: '', SHELL: '' };
      normalizeDarwinSandboxEnv(emptyPathEnv, 'darwin', (p) => p === '/bin/zsh');
      expect(emptyPathEnv.PATH).toBe('/bin');
      expect(emptyPathEnv.SHELL).toBe('/bin/zsh');

      const undefinedPathEnv: NodeJS.ProcessEnv = {};
      normalizeDarwinSandboxEnv(undefinedPathEnv, 'darwin', (p) => p === '/bin/zsh');
      expect(undefinedPathEnv.PATH).toBe('/bin');
      expect(undefinedPathEnv.SHELL).toBe('/bin/zsh');

      const colonsOnlyEnv: NodeJS.ProcessEnv = { PATH: ':::', SHELL: '/opt/homebrew/bin/zsh' };
      normalizeDarwinSandboxEnv(colonsOnlyEnv, 'darwin', (p) => p === '/bin/zsh');
      expect(colonsOnlyEnv.PATH).toBe('/bin');
      expect(colonsOnlyEnv.SHELL).toBe('/bin/zsh');

      const noisyColonsEnv: NodeJS.ProcessEnv = {
        PATH: ':/etc/profiles/per-user/u/bin::/usr/bin:',
        SHELL: '/nix/store/abc-zsh-5.9/bin/zsh',
      };
      normalizeDarwinSandboxEnv(noisyColonsEnv, 'darwin', (p) => p === '/bin/zsh');
      expect(noisyColonsEnv.PATH).toBe('/bin:/etc/profiles/per-user/u/bin:/usr/bin');
      expect(noisyColonsEnv.SHELL).toBe('/bin/zsh');
    });

    it('falls back to /bin/sh when /bin/zsh does not exist, and leaves env unchanged when no standard shell exists on darwin', () => {
      const fallbackEnv: NodeJS.ProcessEnv = {
        PATH: '/etc/profiles/per-user/u/bin:/usr/bin:/bin',
        SHELL: '/etc/profiles/per-user/u/bin/zsh',
      };

      normalizeDarwinSandboxEnv(fallbackEnv, 'darwin', (p) => p === '/bin/sh');

      expect(fallbackEnv.PATH).toBe('/bin:/etc/profiles/per-user/u/bin:/usr/bin');
      expect(fallbackEnv.SHELL).toBe('/bin/sh');

      const noShellEnv: NodeJS.ProcessEnv = {
        PATH: '/etc/profiles/per-user/u/bin:/usr/bin:/bin',
        SHELL: '/etc/profiles/per-user/u/bin/zsh',
      };

      normalizeDarwinSandboxEnv(noShellEnv, 'darwin', () => false);

      expect(noShellEnv.PATH).toBe('/etc/profiles/per-user/u/bin:/usr/bin:/bin');
      expect(noShellEnv.SHELL).toBe('/etc/profiles/per-user/u/bin/zsh');
    });

    it('leaves PATH and SHELL unchanged on linux and win32', () => {
      const linuxEnv: NodeJS.ProcessEnv = {
        PATH: '/nix/var/nix/profiles/default/bin:/usr/bin:/bin',
        SHELL: '/run/current-system/sw/bin/zsh',
      };
      normalizeDarwinSandboxEnv(linuxEnv, 'linux', () => true);
      expect(linuxEnv.PATH).toBe('/nix/var/nix/profiles/default/bin:/usr/bin:/bin');
      expect(linuxEnv.SHELL).toBe('/run/current-system/sw/bin/zsh');

      const winEnv: NodeJS.ProcessEnv = {
        Path: 'C:\\Windows\\System32;C:\\Tools',
        PATH: 'C:\\Windows\\System32',
        SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe',
      };
      normalizeDarwinSandboxEnv(winEnv, 'win32', () => true);
      expect(winEnv.Path).toBe('C:\\Windows\\System32;C:\\Tools');
      expect(winEnv.PATH).toBe('C:\\Windows\\System32');
      expect(winEnv.SHELL).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    });

    it('buildAgyEnv normalizes only on Darwin', () => {
      const nixPath = '/etc/profiles/per-user/u/bin:/usr/bin:/bin';
      const nixShell = '/etc/profiles/per-user/u/bin/zsh';
      process.env.PATH = nixPath;
      process.env.SHELL = nixShell;

      const darwinEnv = buildAgyEnv(undefined, 'darwin', (p) => p === '/bin/zsh');
      expect(darwinEnv.PATH).toBe('/bin:/etc/profiles/per-user/u/bin:/usr/bin');
      expect(darwinEnv.SHELL).toBe('/bin/zsh');

      const linuxEnv = buildAgyEnv(undefined, 'linux', () => true);
      expect(linuxEnv.PATH).toBe(nixPath);
      expect(linuxEnv.SHELL).toBe(nixShell);

      const winEnv = buildAgyEnv(undefined, 'win32', () => true);
      expect(winEnv.PATH).toBe(nixPath);
      expect(winEnv.SHELL).toBe(nixShell);
    });

    it('normalizes Nix PATH and SHELL through a Darwin provider call when sandbox is disabled', async () => {
      stubSuccessfulSpawn();
      const nixPath = '/etc/profiles/per-user/u/bin:/usr/bin:/bin';
      const nixShell = '/etc/profiles/per-user/u/bin/zsh';
      process.env.PATH = nixPath;
      process.env.SHELL = nixShell;

      const realExistsSync = existsSync;
      try {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
        const shellExists = vi.spyOn(fs, 'existsSync')
          .mockImplementation((path) => path === '/bin/zsh' || realExistsSync(path));
        const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });
        const response = await agent.call('Edit without sandbox.', {
          cwd: workspaceDir,
          model: DEFAULT_TEST_MODEL,
          permissionMode: 'edit',
          providerOptions: {
            agy: {
              sandbox: false,
              allowUnsandboxedCommands: true,
            },
          } as never,
        });

        expect(response.status).toBe('done');
        expect(shellExists).toHaveBeenCalledWith('/bin/zsh');
        expect(captured?.args).not.toContain('--sandbox');
        expect(captured?.settingsJson?.enableTerminalSandbox).toBe(false);
        expect(captured?.env?.PATH).toBe('/bin:/etc/profiles/per-user/u/bin:/usr/bin');
        expect(captured?.env?.SHELL).toBe('/bin/zsh');
      } finally {
        vi.restoreAllMocks();
      }
    });

    it.runIf(process.platform === 'darwin' && existsSync('/bin/zsh'))(
      'passes normalized PATH and SHELL to spawned agy process on darwin when sandbox is enabled',
      async () => {
        stubSuccessfulSpawn();
        const nixPath = '/etc/profiles/per-user/u/bin:/usr/bin:/bin';
        const nixShell = '/etc/profiles/per-user/u/bin/zsh';
        process.env.PATH = nixPath;
        process.env.SHELL = nixShell;

        const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });
        await agent.call('Edit in sandbox.', {
          cwd: workspaceDir,
          model: DEFAULT_TEST_MODEL,
          permissionMode: 'edit',
        });

        expect(captured?.env?.PATH).toBe('/bin:/etc/profiles/per-user/u/bin:/usr/bin');
        expect(captured?.env?.SHELL).toBe('/bin/zsh');

        await agent.call('Full in sandbox.', {
          cwd: workspaceDir,
          model: DEFAULT_TEST_MODEL,
          permissionMode: 'full',
          providerOptions: {
            agy: {
              sandbox: true,
            },
          } as never,
        });

        expect(captured?.env?.PATH).toBe('/bin:/etc/profiles/per-user/u/bin:/usr/bin');
        expect(captured?.env?.SHELL).toBe('/bin/zsh');
      },
    );

    it('emits write_file(<hookDir>) settings in full mode when sandbox: true even with empty denyRules (M-N1)', async () => {
      stubSuccessfulSpawn();
      const agent = getProvider(AGY_PROVIDER).setup({ name: 'full-sandboxed' });

      await agent.call('Full in sandbox with no user deny rules.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'full',
        providerOptions: {
          agy: {
            sandbox: true,
          },
        } as never,
      });

      const addDirs = getAllFlagValues(captured!.args, '--add-dir');
      const hookDir = addDirs.find((dir) => dir.includes(AGY_HOOK_TEMP_PREFIX));
      expect(hookDir).toBeDefined();
      expect(captured!.args).toContain('--sandbox');
      expect(captured!.args).toContain('--dangerously-skip-permissions');
      expect(captured!.args).toContain('--settings');
      const settings = captured?.settingsJson as ParsedAgySettings;
      expect(settings.permissions?.deny).toEqual([`write_file(${hookDir})`]);
      expect(existsSync(hookDir!)).toBe(false);
    });

    it.each([
      ['win32', 'TEMP'],
      ['linux', 'TMPDIR'],
    ] as const)('fails closed before spawning agy when staged hookDir sorts before workspace cwd (C-2, %s)', async (os, tempVariable) => {
      vi.mocked(platform).mockReturnValue(os);
      stubSuccessfulSpawn();
      const zzzWorkspace = join(tempRoot, 'zzzz-workspace-after-tmp');
      mkdirSync(zzzWorkspace, { recursive: true });
      const lowTmpRoot = mkdtempSync(join(tempRoot, 'aaa-low-tmp-'));
      process.env.TMPDIR = lowTmpRoot;
      process.env.TEMP = lowTmpRoot;

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });
      const response = await agent.call('Should fail closed before spawn.', {
        cwd: zzzWorkspace,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'edit',
      });

      expect(response.status).toBe('error');
      expect(response.error).toMatch(/sorts before workspace/i);
      expect(response.error).toContain(`set ${tempVariable} to a directory that sorts lexicographically after ${realpathSync.native(zzzWorkspace)}`);
      expect(vi.mocked(spawn)).not.toHaveBeenCalled();
    });

    it('rejects a missing final readonly directory before notifying or spawning', async () => {
      stubSuccessfulSpawn();
      const stagingParent = join(tempRoot, 'zzz-staging');
      mkdirSync(stagingParent);
      process.env.TMPDIR = stagingParent;
      process.env.TEMP = stagingParent;
      const onActivity = vi.fn();

      const response = await callAgy('coder', 'Inspect a fixture.', {
        cwd: workspaceDir,
        permissionMode: 'edit',
        readonlyFileReadPaths: [join(tempRoot, 'missing', 'note.txt')],
        onActivity,
      });

      expect(response.status).toBe('error');
      expect(response.error).toMatch(/resolve.*directory/i);
      expect(onActivity).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(readdirSync(stagingParent)).toEqual([]);
    });

    it.each(['cwd', 'explicit', 'alias', 'image', 'readonly'] as const)(
      'rejects staging below the protected %s directory',
      async (source) => {
        stubSuccessfulSpawn();
        const stagingParent = join(tempRoot, 'zzz-staging');
        mkdirSync(stagingParent);
        process.env.TMPDIR = stagingParent;
        process.env.TEMP = stagingParent;
        const alias = join(tempRoot, 'staging-alias');
        if (source === 'alias') symlinkSync(stagingParent, alias, 'junction');
        const file = join(stagingParent, 'keep.txt');
        writeFileSync(file, 'fixture');
        const onActivity = vi.fn();

        const response = await callAgy('coder', 'Inspect a fixture.', {
          cwd: source === 'cwd' ? stagingParent : workspaceDir,
          permissionMode: 'edit',
          addDirs: source === 'explicit' ? [stagingParent] : source === 'alias' ? [alias] : [],
          imageAttachments: source === 'image' ? [{ placeholder: '[Image #1]', path: file }] : [],
          readonlyFileReadPaths: source === 'readonly' ? [file] : [],
          onActivity,
        });

        expect(response.status).toBe('error');
        expect(response.error).toMatch(/inside a protected directory/i);
        expect(onActivity).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
        expect(readdirSync(stagingParent)).toEqual(['keep.txt']);
        expect(readFileSync(file, 'utf8')).toBe('fixture');
      },
    );

    it('protects a deduplicated directory that also has a staging source', () => {
      const stagedOwner = join(tempRoot, 'zzz-staging');
      mkdirSync(stagedOwner);
      const staged = stageDenyBypassSandboxHook(stagedOwner);
      try {
        const plan = buildAgyInvocation({
          cwd: workspaceDir,
          permissionMode: 'edit',
          addDirs: [staged.hookDir],
          readonlyFileReadPaths: [join(staged.hookDir, 'fixture.txt')],
        }, undefined, staged);

        expect(getAllFlagValues(plan.args, '--add-dir')).toEqual([staged.hookDir]);
        expect(() => guardHookBoundary(workspaceDir, plan.addDirs, staged))
          .toThrow(/inside a protected directory/i);
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        staged.prepareCleanup();
      }
    });

    it('keeps cwd and ordered add-dir flags for distinct fixture directories', async () => {
      stubSuccessfulSpawn();
      const stagingParent = join(tempRoot, 'zzz-staging');
      const sibling = join(tempRoot, 'zzz-staging-sibling');
      mkdirSync(stagingParent);
      mkdirSync(sibling);
      process.env.TMPDIR = stagingParent;
      process.env.TEMP = stagingParent;

      const response = await callAgy('coder', 'Inspect a fixture.', {
        cwd: workspaceDir,
        permissionMode: 'edit',
        addDirs: [extraDir, sibling, extraDir],
        readonlyFileReadPaths: [join(sibling, 'note.txt')],
      });

      expect(response.status).toBe('done');
      expect(spawn).toHaveBeenCalledOnce();
      expect(vi.mocked(spawn).mock.calls[0]?.[2]).toMatchObject({ cwd: realpathSync.native(workspaceDir) });
      const addDirs = getAllFlagValues(captured?.args ?? [], '--add-dir');
      expect(addDirs).toEqual([
        realpathSync.native(extraDir),
        realpathSync.native(sibling),
        expect.stringContaining(AGY_HOOK_TEMP_PREFIX),
      ]);
      expect(readdirSync(stagingParent)).toEqual([]);
    });

    it.each([
      ['settings.json', 'missing'],
      ['hook/.agents/hooks.json', 'unknown'],
      ['hook/deny-bypass-sandbox.mjs', 'different'],
      ['hook/.agents', 'wrong kind'],
      ['hook', 'different'],
      ['.', 'unknown'],
      ['..', 'different'],
      ['protected', 'unreadable'],
    ] as const)('rejects staging before spawn and preserves it when %s is %s', async (entry, observation) => {
      stubSuccessfulSpawn();
      const stagingParent = join(tempRoot, 'zzz-staging');
      mkdirSync(stagingParent);
      process.env.TMPDIR = stagingParent;
      process.env.TEMP = stagingParent;
      const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
      const protectedFile = join(extraDir, 'keep.txt');
      writeFileSync(protectedFile, 'fixture');
      const before = new Map<string, bigint>();
      let hookDir: string | undefined;
      const onActivity = vi.fn(() => {
        const [attempt] = readdirSync(stagingParent);
        if (attempt === undefined) throw new Error('Missing staged fixture');
        const root = realpathSync.native(join(stagingParent, attempt));
        hookDir = join(root, 'hook');
        for (const path of ['.', 'settings.json', 'hook', 'hook/.agents',
          'hook/.agents/hooks.json', 'hook/deny-bypass-sandbox.mjs']) {
          const absolute = join(root, path);
          before.set(absolute, fs.lstatSync(absolute, { bigint: true }).mode);
        }
        const target = entry === 'protected' ? realpathSync.native(extraDir) : join(root, entry);
        vi.mocked(lstatSync).mockImplementation((path, options) => {
          const current = fs.lstatSync(path, options);
          if (path !== target || current === undefined || typeof current.ino !== 'bigint') return current;
          switch (observation) {
            case 'missing':
              throw Object.assign(new Error('Synthetic missing entry'), { code: 'ENOENT' });
            case 'unreadable':
              throw Object.assign(new Error('Synthetic unreadable entry'), { code: 'EACCES' });
            case 'unknown':
              return Object.assign(current, { birthtimeNs: 0n });
            case 'different':
              return Object.assign(current, { ino: current.ino + 1n });
            case 'wrong kind':
              return Object.assign(current, { isDirectory: () => false, isFile: () => true });
          }
        });
      });

      try {
        const response = await callAgy('coder', 'Inspect a fixture.', {
          cwd: workspaceDir,
          permissionMode: 'edit',
          addDirs: [extraDir],
          onActivity,
        });

        expect(onActivity).toHaveBeenCalledOnce();
        expect(response.status).toBe('error');
        expect(response.error).toMatch(/identity changed|could not resolve|synthetic missing/i);
        expect(spawn).not.toHaveBeenCalled();
        expect(before.size).toBe(6);
        for (const [path, mode] of before) {
          expect(fs.lstatSync(path, { bigint: true }).mode).toBe(mode);
        }
        expect(readFileSync(protectedFile, 'utf8')).toBe('fixture');
      } finally {
        vi.mocked(lstatSync).mockReset();
        if (process.platform !== 'win32' && hookDir !== undefined && existsSync(hookDir)) {
          chmodSync(hookDir, 0o700);
          const agentsDir = join(hookDir, '.agents');
          if (existsSync(agentsDir)) chmodSync(agentsDir, 0o700);
        }
      }
    });

    it('removes only owned entries when a callback fails after staging', async () => {
      stubSuccessfulSpawn();
      const stagingParent = join(tempRoot, 'zzz-staging');
      mkdirSync(stagingParent);
      process.env.TMPDIR = stagingParent;
      process.env.TEMP = stagingParent;
      let attemptDir: string | undefined;

      const response = await callAgy('coder', 'Inspect a fixture.', {
        cwd: workspaceDir,
        permissionMode: 'edit',
        onActivity: () => {
          const [attempt] = readdirSync(stagingParent);
          if (attempt === undefined) throw new Error('Missing staged fixture');
          attemptDir = join(stagingParent, attempt);
          writeFileSync(join(attemptDir, 'keep.txt'), 'fixture');
          throw new Error('Simulated callback failure');
        },
      });

      expect(response.error).toMatch(/simulated callback failure/i);
      expect(spawn).not.toHaveBeenCalled();
      expect(attemptDir).toBeDefined();
      expect(readdirSync(attemptDir!)).toEqual(['keep.txt']);
    });

    it('rejects a changed staging identity and leaves the replacement directory intact', async () => {
      stubSuccessfulSpawn();
      const stagingParent = join(tempRoot, 'zzz-staging');
      mkdirSync(stagingParent);
      process.env.TMPDIR = stagingParent;
      process.env.TEMP = stagingParent;
      let replacementFile: string | undefined;

      const response = await callAgy('coder', 'Inspect a fixture.', {
        cwd: workspaceDir,
        permissionMode: 'edit',
        onActivity: () => {
          const [attempt] = readdirSync(stagingParent);
          if (attempt === undefined) throw new Error('Missing staged fixture');
          const hook = join(stagingParent, attempt, 'hook');
          const moved = join(stagingParent, 'original-hook');
          if (process.platform !== 'win32') chmodSync(hook, 0o700);
          renameSync(hook, moved);
          if (process.platform !== 'win32') {
            chmodSync(join(moved, '.agents'), 0o700);
          }
          mkdirSync(hook);
          replacementFile = join(hook, 'keep.txt');
          writeFileSync(replacementFile, 'fixture');
        },
      });

      expect(response.error).toMatch(/directory identity changed/i);
      expect(spawn).not.toHaveBeenCalled();
      expect(replacementFile).toBeDefined();
      expect(readFileSync(replacementFile!, 'utf8')).toBe('fixture');
    });

    it('cleans up temporary hook directory on spawn error and AbortSignal abort (M-4)', async () => {
      const capturedHookDirs: string[] = [];
      vi.mocked(spawn).mockImplementationOnce((_command, args) => {
        const addDirs = getAllFlagValues(args as string[], '--add-dir');
        const hookDir = addDirs.find((dir) => dir.includes(AGY_HOOK_TEMP_PREFIX));
        if (hookDir) capturedHookDirs.push(hookDir);
        throw new Error('simulated spawn failure');
      });

      const agent = getProvider(AGY_PROVIDER).setup({ name: 'coder' });
      const errRes = await agent.call('Trigger spawn throw.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'edit',
      });
      expect(errRes.status).toBe('error');
      expect(capturedHookDirs).toHaveLength(1);
      expect(existsSync(capturedHookDirs[0]!)).toBe(false);

      const controller = new AbortController();
      vi.mocked(spawn).mockImplementationOnce((_command, args) => {
        const addDirs = getAllFlagValues(args as string[], '--add-dir');
        const hookDir = addDirs.find((dir) => dir.includes(AGY_HOOK_TEMP_PREFIX));
        if (hookDir) capturedHookDirs.push(hookDir);
        const child = new EventEmitter() as ChildProcess;
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        Object.assign(child, {
          pid: ++nextFakePid,
          stdin,
          stdout,
          stderr,
          kill: vi.fn(() => {
            queueMicrotask(() => {
              stdin.end();
              stdout.end();
              stderr.end();
              child.emit('close', null, 'SIGTERM');
            });
            return true;
          }),
        });
        queueMicrotask(() => controller.abort());
        return child;
      });

      const abortRes = await agent.call('Trigger abort.', {
        cwd: workspaceDir,
        model: DEFAULT_TEST_MODEL,
        permissionMode: 'edit',
        abortSignal: controller.signal,
      });
      expect(abortRes.status).toBe('error');
      expect(capturedHookDirs).toHaveLength(2);
      expect(existsSync(capturedHookDirs[1]!)).toBe(false);
    });
  });
});
