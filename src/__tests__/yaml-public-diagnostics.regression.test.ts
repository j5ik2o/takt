import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ESLint } from 'eslint';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readDaemonConfiguration } from '../features/daemon/configuration.js';
import { createTaktMcpServer } from '../features/mcp/server.js';
import { invalidateGlobalConfigCache, loadGlobalConfig } from '../infra/config/global/globalConfig.js';
import { inspectWorkflowFile } from '../infra/config/loaders/workflowDoctor.js';
import { loadWorkflowFromFile } from '../infra/config/loaders/workflowFileLoader.js';
import { getGlobalConfigPath, getProjectConfigPath } from '../infra/config/paths.js';
import { loadProjectConfig } from '../infra/config/project/projectConfig.js';
import { invalidateResolvedConfigCache } from '../infra/config/resolveConfigValue.js';
import {
  loadRuntimeProviderFileAt,
  resolveRuntimeProviderFile,
  resolveRuntimeProviderFileWithOrigins,
} from '../infra/config/runtime-provider/loader.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import {
  DeepSeekCredentialSettingsError,
  readDeepSeekCredentialSelector,
} from '../infra/deepseek-harness/credential-settings.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { TSX_ESM_LOADER } from './helpers/typescript-source.js';

/** Made-up secret tokens assembled at run time so no secret literal lives in source. */
const MARKER = ['Zq24Zq', 'fake', 'fake', 'fake'].join('');
const SECRET_TAG_NAME = ['Zq24Zq', 'fake', 'fake'].join('');
const SECRET_TAG = `!${SECRET_TAG_NAME}`;
const UNKNOWN_TAG = '!secret';

const REPO_ROOT = process.cwd();
const MCP_SOURCE_ENTRYPOINT = join(REPO_ROOT, 'src', 'app', 'mcp', 'index.ts');
const CLI_SOURCE_ENTRYPOINT = join(REPO_ROOT, 'src', 'app', 'cli', 'index.ts');

const BROKEN_RUNTIME_CASES = [
  {
    shape: 'duplicate mapping key with non-secret key name',
    content: [
      'version: 1',
      'mcp:',
      '  servers:',
      '    demo:',
      '      env:',
      `        LABEL: ${MARKER}-1`,
      `        LABEL: ${MARKER}-2`,
      '',
    ].join('\n'),
    leakedKey: 'LABEL:',
    expectedDiagnostic: ['DUPLICATE_KEY', 'line 7, column 9'],
  },
  {
    shape: 'unclosed flow sequence',
    content: [
      'version: 1',
      'mcp:',
      '  servers:',
      '    demo:',
      `      args: [${MARKER}-on-error-line`,
      '',
    ].join('\n'),
    leakedKey: 'args:',
    expectedDiagnostic: ['BAD_INDENT', 'line 6, column 1'],
  },
  {
    shape: 'unresolved alias',
    content: [
      'version: 1',
      'mcp:',
      '  servers:',
      '    demo:',
      `      command: *${MARKER}`,
      '',
    ].join('\n'),
    leakedKey: 'command:',
    expectedDiagnostic: ['ReferenceError'],
  },
] as const;

const DUPLICATE_KEY_RUNTIME_YAML = BROKEN_RUNTIME_CASES[0].content;

const VALID_RUNTIME_YAML = [
  'version: 1',
  'provider:',
  '  defaults:',
  '    profile: main',
  '  profiles:',
  '    main:',
  '      provider: mock',
  '      model: mock-model',
  '  assignments:',
  '    cost:',
  '      defaults:',
  '        profile: main',
  'mcp:',
  '  servers:',
  '    demo:',
  '      command: demo-server',
  '',
].join('\n');

const VALID_WORKFLOW_YAML = [
  'name: clean-workflow',
  'description: Normal workflow control',
  'max_steps: 2',
  'initial_step: work',
  'steps:',
  '  - name: work',
  '    rules:',
  '      - condition: done',
  '        next: COMPLETE',
  '',
].join('\n');

const UNKNOWN_TAG_WORKFLOW_YAML = [
  'name: unsafe-workflow',
  `description: ${UNKNOWN_TAG} ${MARKER}`,
  'max_steps: 2',
  'initial_step: work',
  'steps:',
  '  - name: work',
  '    rules:',
  '      - condition: done',
  '        next: COMPLETE',
  '',
].join('\n');

const DUPLICATE_KEY_WORKFLOW_YAML = [
  'name: duplicate-workflow',
  `description: ${MARKER}-1`,
  `description: ${MARKER}-2`,
  'max_steps: 1',
  'initial_step: work',
  'steps:',
  '  - name: work',
  '    instruction: "{task}"',
  '',
].join('\n');

function writeTextFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf-8');
}

function captureThrownError(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('Expected action to throw an Error, but it succeeded');
}

async function captureRejectedError(action: () => Promise<unknown>): Promise<Error> {
  try {
    await action();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('Expected async action to reject with an Error, but it resolved');
}

function renderWarningArg(arg: unknown): string {
  if (arg instanceof Error) {
    const code = 'code' in arg && typeof arg.code === 'string' ? `[${arg.code}] ` : '';
    return `${code}${arg.name}: ${arg.message}`;
  }
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

interface CapturedWarnings {
  readonly emitWarningTexts: readonly string[];
  readonly consoleWarnTexts: readonly string[];
  readonly allTexts: readonly string[];
}

function captureProcessWarningsSync<T>(action: () => T): { result: T; warnings: CapturedWarnings } {
  const emitWarningTexts: string[] = [];
  const consoleWarnTexts: string[] = [];
  const emitSpy = vi.spyOn(process, 'emitWarning').mockImplementation((...args: unknown[]) => {
    emitWarningTexts.push(args.map(renderWarningArg).join(' '));
  });
  const consoleSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    consoleWarnTexts.push(args.map(renderWarningArg).join(' '));
  });
  try {
    const result = action();
    return {
      result,
      warnings: {
        emitWarningTexts,
        consoleWarnTexts,
        allTexts: [...emitWarningTexts, ...consoleWarnTexts],
      },
    };
  } finally {
    emitSpy.mockRestore();
    consoleSpy.mockRestore();
  }
}

async function captureProcessWarningsAsync<T>(action: () => Promise<T>): Promise<{ result: T; warnings: CapturedWarnings }> {
  const emitWarningTexts: string[] = [];
  const consoleWarnTexts: string[] = [];
  const emitSpy = vi.spyOn(process, 'emitWarning').mockImplementation((...args: unknown[]) => {
    emitWarningTexts.push(args.map(renderWarningArg).join(' '));
  });
  const consoleSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    consoleWarnTexts.push(args.map(renderWarningArg).join(' '));
  });
  try {
    const result = await action();
    return {
      result,
      warnings: {
        emitWarningTexts,
        consoleWarnTexts,
        allTexts: [...emitWarningTexts, ...consoleWarnTexts],
      },
    };
  } finally {
    emitSpy.mockRestore();
    consoleSpy.mockRestore();
  }
}

function createIsolatedSubprocessEnv(root: string): {
  homeDir: string;
  configDir: string;
  projectDir: string;
  env: Record<string, string>;
} {
  const homeDir = join(root, 'home');
  const configDir = join(root, 'takt-config');
  const projectDir = join(root, 'project');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  const env: Record<string, string> = {
    ...getDefaultEnvironment(),
    HOME: homeDir,
    TAKT_CONFIG_DIR: configDir,
    XDG_CONFIG_HOME: join(root, 'xdg-config'),
    XDG_DATA_HOME: join(root, 'xdg-data'),
    XDG_CACHE_HOME: join(root, 'xdg-cache'),
    TAKT_NO_TTY: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const key of ['TAKT_HOME', 'TAKT_CONFIG', 'TAKT_PROJECT_DIR', 'TAKT_NOTIFY_WEBHOOK']) {
    delete env[key];
  }

  execFileSync('git', ['init', '-q', projectDir], { env, stdio: 'pipe' });
  return { homeDir, configDir, projectDir, env };
}

async function callMcpStdioTool(options: {
  toolSet: 'manager' | 'all';
  projectDir: string;
  env: Record<string, string>;
  toolName: string;
  args: Record<string, unknown>;
}): Promise<{ isError: boolean; text: string; stderr: string }> {
  const stderrChunks: Buffer[] = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', TSX_ESM_LOADER, MCP_SOURCE_ENTRYPOINT, '--tool-set', options.toolSet],
    cwd: options.projectDir,
    env: options.env,
    stderr: 'pipe',
  });
  const stderrStream = transport.stderr;
  let resolveStderrEnded: (() => void) | undefined;
  const stderrEnded = new Promise<void>((resolve) => {
    resolveStderrEnded = resolve;
  });
  if (stderrStream === null) {
    resolveStderrEnded?.();
  } else {
    stderrStream.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stderrStream.once('end', () => resolveStderrEnded?.());
    stderrStream.once('close', () => resolveStderrEnded?.());
  }

  const client = new Client({ name: 'yaml-public-diagnostics-regression', version: '1.0.0' });
  await client.connect(transport);
  let result: Awaited<ReturnType<Client['callTool']>>;
  try {
    result = await client.callTool({ name: options.toolName, arguments: options.args });
  } finally {
    await client.close();
    await Promise.race([
      stderrEnded,
      new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    ]);
  }

  return {
    isError: result.isError === true,
    text: firstTextContent(result.content),
    stderr: Buffer.concat(stderrChunks).toString('utf-8'),
  };
}

function runCliCommand(options: {
  args: readonly string[];
  projectDir: string;
  env: Record<string, string>;
}): { status: number | null; stdout: string; stderr: string } {
  const spawned = spawnSync(
    process.execPath,
    ['--import', TSX_ESM_LOADER, CLI_SOURCE_ENTRYPOINT, ...options.args],
    {
      cwd: options.projectDir,
      env: options.env,
      encoding: 'utf-8',
      timeout: scaledMs(30_000),
    },
  );
  if (spawned.error !== undefined) {
    throw spawned.error;
  }
  return {
    status: spawned.status,
    stdout: spawned.stdout ?? '',
    stderr: spawned.stderr ?? '',
  };
}

describe('issue #286 YAML public diagnostics regressions', () => {
  let root: string;
  let globalDir: string;
  let projectDir: string;
  let projectConfigDir: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-issue286-yaml-diag-')));
    globalDir = join(root, 'global-.takt');
    projectDir = join(root, 'project');
    projectConfigDir = join(projectDir, '.takt');
    mkdirSync(globalDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    invalidateGlobalConfigCache();
    invalidateResolvedConfigCache(projectDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    invalidateGlobalConfigCache();
    invalidateResolvedConfigCache(projectDir);
    rmSync(root, { recursive: true, force: true });
  });

  describe('#276 broken runtime.yaml public diagnostics', () => {
    it.each(BROKEN_RUNTIME_CASES)(
      'loadRuntimeProviderFileAt returns only public diagnostics without source lines for $shape',
      ({ content, leakedKey, expectedDiagnostic }) => {
        const runtimePath = join(globalDir, 'runtime.yaml');
        writeTextFile(runtimePath, content);

        const error = captureThrownError(() => loadRuntimeProviderFileAt(runtimePath));

        expect(error.message).toContain(`Invalid runtime file "${runtimePath}"`);
        for (const token of expectedDiagnostic) {
          expect(error.message).toContain(token);
        }
        expect(error.message).not.toContain(MARKER);
        expect(error.message).not.toContain(leakedKey);
        expect(error.cause).toBeUndefined();
      },
    );

    it('resolveRuntimeProviderFile returns only public diagnostics for a broken project runtime.yaml', () => {
      const projectRuntimePath = join(projectConfigDir, 'runtime.yaml');
      writeTextFile(projectRuntimePath, DUPLICATE_KEY_RUNTIME_YAML);

      const error = captureThrownError(() => resolveRuntimeProviderFile({
        globalConfigDir: globalDir,
        projectConfigDir,
      }));

      expect(error.message).toContain(`Invalid runtime file "${projectRuntimePath}"`);
      expect(error.message).toContain('DUPLICATE_KEY');
      expect(error.message).toContain('line 7, column 9');
      expect(error.message).not.toContain(MARKER);
      expect(error.message).not.toContain('LABEL:');
      expect(error.cause).toBeUndefined();
    });

    it('resolveRuntimeProviderFileWithOrigins does not double-wrap or leak source lines for a broken --runtime-file', () => {
      const selectedFile = join(root, 'selected', 'runtime.custom.yaml');
      writeTextFile(selectedFile, DUPLICATE_KEY_RUNTIME_YAML);

      const error = captureThrownError(() => resolveRuntimeProviderFileWithOrigins({
        globalConfigDir: globalDir,
        projectConfigDir,
        runtimeFilePath: selectedFile,
      }));

      const prefix = `Invalid runtime file "${selectedFile}"`;
      expect(error.message).toContain(prefix);
      expect(error.message.indexOf(prefix)).toBe(error.message.lastIndexOf(prefix));
      expect(error.message).toContain('DUPLICATE_KEY');
      expect(error.message).toContain('line 7, column 9');
      expect(error.message).not.toContain(MARKER);
      expect(error.message).not.toContain('LABEL:');
      expect(error.cause).toBeUndefined();
    });

    it.each([
      { toolSet: 'manager' as const, layer: 'global' as const },
      { toolSet: 'manager' as const, layer: 'project' as const },
      { toolSet: 'all' as const, layer: 'global' as const },
      { toolSet: 'all' as const, layer: 'project' as const },
    ])(
      'MCP takt_list_runtime_assignments ($toolSet, $layer runtime.yaml) omits source lines and tokens from error responses',
      async ({ toolSet, layer }) => {
        execFileSync('git', ['init', '-q', projectDir], {
          env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' },
          stdio: 'pipe',
        });
        writeTextFile(getGlobalConfigPath(), 'manager:\n  runtime_assignments:\n    - cost\n');
        const runtimePath = layer === 'global'
          ? join(process.env.TAKT_CONFIG_DIR!, 'runtime.yaml')
          : join(projectConfigDir, 'runtime.yaml');
        writeTextFile(runtimePath, DUPLICATE_KEY_RUNTIME_YAML);

        const server = createTaktMcpServer({}, {
          toolSet,
          allowedProjectRoot: projectDir,
          ...(toolSet === 'manager'
            ? { managerAssignment: { kind: 'repository' as const, repositoryDirectory: projectDir } }
            : {}),
        });
        const client = new Client({ name: 'issue276-inmemory', version: '1.0.0' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        try {
          const result = await client.callTool({
            name: 'takt_list_runtime_assignments',
            arguments: { cwd: projectDir },
          });
          const text = firstTextContent(result.content);

          expect(result.isError, text).toBe(true);
          expect(text).toContain('DUPLICATE_KEY');
          expect(text).toContain('line 7, column 9');
          expect(text).not.toContain(MARKER);
          expect(text).not.toContain('LABEL:');
        } finally {
          await client.close();
          await server.close();
        }
      },
    );

    it.each(['global', 'project'] as const)(
      'MCP stdio subprocess takt_list_runtime_assignments (%s runtime.yaml) leaks neither response nor stderr',
      async (layer) => {
        const isolatedRoot = realpathSync(mkdtempSync(join(tmpdir(), `takt-issue276-stdio-${layer}-`)));
        try {
          const { configDir, projectDir: subProjectDir, env } = createIsolatedSubprocessEnv(isolatedRoot);
          writeTextFile(join(configDir, 'config.yaml'), 'manager:\n  runtime_assignments:\n    - cost\n');
          const runtimePath = layer === 'global'
            ? join(configDir, 'runtime.yaml')
            : join(subProjectDir, '.takt', 'runtime.yaml');
          writeTextFile(runtimePath, DUPLICATE_KEY_RUNTIME_YAML);

          const response = await callMcpStdioTool({
            toolSet: 'manager',
            projectDir: subProjectDir,
            env,
            toolName: 'takt_list_runtime_assignments',
            args: { cwd: subProjectDir },
          });

          expect(response.isError, response.text).toBe(true);
          expect(response.text).toContain('DUPLICATE_KEY');
          expect(response.text).toContain('line 7, column 9');
          expect(response.text).not.toContain(MARKER);
          expect(response.text).not.toContain('LABEL:');
          expect(response.stderr).not.toContain(MARKER);
          expect(response.stderr).not.toContain('LABEL:');
        } finally {
          rmSync(isolatedRoot, { recursive: true, force: true });
        }
      },
    );
  });

  describe('#277 unknown YAML tags and warnings never leak source lines or tokens', () => {
    it.each([
      { label: 'standard unknown tag', tag: UNKNOWN_TAG },
      { label: 'token-bearing tag name', tag: SECRET_TAG },
    ])(
      'loadGlobalConfig and loadProjectConfig emit only safe warning diagnostics for $label',
      ({ tag }) => {
        writeTextFile(getGlobalConfigPath(), `anthropic_api_key: ${tag} ${MARKER}\n`);
        writeTextFile(getProjectConfigPath(projectDir), `base_branch: ${tag} ${MARKER}\n`);

        const globalRun = captureProcessWarningsSync(() => loadGlobalConfig());
        const projectRun = captureProcessWarningsSync(() => loadProjectConfig(projectDir));

        for (const [warnings, expectedPosition, keyName] of [
          [globalRun.warnings, 'line 1, column 20', 'anthropic_api_key:'],
          [projectRun.warnings, 'line 1, column 14', 'base_branch:'],
        ] as const) {
          expect(warnings.allTexts.length).toBeGreaterThan(0);
          const combined = warnings.allTexts.join('\n');
          expect(combined).toContain('TAG_RESOLVE_FAILED');
          expect(combined).toContain(expectedPosition);
          expect(combined).not.toContain(MARKER);
          expect(combined).not.toContain(SECRET_TAG_NAME);
          expect(combined).not.toContain(UNKNOWN_TAG);
          expect(combined).not.toContain(keyName);
        }
      },
    );

    it.each([
      { layer: 'global' as const, key: 'anthropic_api_key', expectedPosition: 'line 1, column 20' },
      { layer: 'project' as const, key: 'base_branch', expectedPosition: 'line 1, column 14' },
    ])(
      'MCP stdio takt_list_workflows with unknown tag in $layer config.yaml never leaks source line or token to stderr',
      async ({ layer, key, expectedPosition }) => {
        const isolatedRoot = realpathSync(mkdtempSync(join(tmpdir(), `takt-issue277-config-${layer}-`)));
        try {
          const { configDir, projectDir: subProjectDir, env } = createIsolatedSubprocessEnv(isolatedRoot);
          const target = layer === 'global'
            ? join(configDir, 'config.yaml')
            : join(subProjectDir, '.takt', 'config.yaml');
          writeTextFile(target, `${key}: ${SECRET_TAG} ${MARKER}\n`);

          const response = await callMcpStdioTool({
            toolSet: 'manager',
            projectDir: subProjectDir,
            env,
            toolName: 'takt_list_workflows',
            args: { cwd: subProjectDir },
          });

          expect(response.isError, response.text).toBe(false);
          expect(response.text).not.toContain(MARKER);
          expect(response.text).not.toContain(SECRET_TAG_NAME);
          expect(response.stderr).toContain('TAG_RESOLVE_FAILED');
          expect(response.stderr).toContain(expectedPosition);
          expect(response.stderr).not.toContain(MARKER);
          expect(response.stderr).not.toContain(SECRET_TAG_NAME);
          expect(response.stderr).not.toContain(`${key}:`);
        } finally {
          rmSync(isolatedRoot, { recursive: true, force: true });
        }
      },
    );

    it('CLI takt list --non-interactive --format json with unknown tag in global config.yaml never leaks source line to stderr', () => {
      const isolatedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'takt-issue277-cli-')));
      try {
        const { configDir, projectDir: subProjectDir, env } = createIsolatedSubprocessEnv(isolatedRoot);
        writeTextFile(join(configDir, 'config.yaml'), `anthropic_api_key: ${UNKNOWN_TAG} ${MARKER}\n`);

        const result = runCliCommand({
          args: ['list', '--non-interactive', '--format', 'json'],
          projectDir: subProjectDir,
          env,
        });

        expect(result.status, result.stderr).toBe(0);
        expect(() => JSON.parse(result.stdout)).not.toThrow();
        expect(result.stderr).toContain('TAG_RESOLVE_FAILED');
        expect(result.stderr).toContain('line 1, column 20');
        expect(result.stderr).not.toContain(MARKER);
        expect(result.stderr).not.toContain(UNKNOWN_TAG);
        expect(result.stderr).not.toContain('anthropic_api_key:');
      } finally {
        rmSync(isolatedRoot, { recursive: true, force: true });
      }
    });

    it('loadRuntimeProviderFileAt emits only safe warning diagnostics for unknown tag in runtime.yaml', () => {
      const runtimePath = join(globalDir, 'runtime.yaml');
      writeTextFile(runtimePath, [
        'version: 1',
        'mcp:',
        '  servers:',
        '    demo:',
        '      command: demo-server',
        '      env:',
        `        TOKEN: ${UNKNOWN_TAG} ${MARKER}`,
        '',
      ].join('\n'));

      const { warnings } = captureProcessWarningsSync(() => loadRuntimeProviderFileAt(runtimePath));
      const combined = warnings.allTexts.join('\n');

      expect(warnings.allTexts.length).toBeGreaterThan(0);
      expect(combined).toContain('TAG_RESOLVE_FAILED');
      expect(combined).toContain('line 7, column 16');
      expect(combined).not.toContain(MARKER);
      expect(combined).not.toContain(UNKNOWN_TAG);
      expect(combined).not.toContain('TOKEN:');
    });

    it.each(['global', 'project'] as const)(
      'MCP stdio takt_list_runtime_assignments with unknown tag in %s runtime.yaml never leaks source line to stderr',
      async (layer) => {
        const isolatedRoot = realpathSync(mkdtempSync(join(tmpdir(), `takt-issue277-runtime-${layer}-`)));
        try {
          const { configDir, projectDir: subProjectDir, env } = createIsolatedSubprocessEnv(isolatedRoot);
          writeTextFile(join(configDir, 'config.yaml'), 'manager:\n  runtime_assignments:\n    - cost\n');
          const runtimePath = layer === 'global'
            ? join(configDir, 'runtime.yaml')
            : join(subProjectDir, '.takt', 'runtime.yaml');
          writeTextFile(runtimePath, [
            'version: 1',
            'mcp:',
            '  servers:',
            '    demo:',
            '      command: demo-server',
            '      env:',
            `        TOKEN: ${SECRET_TAG} ${MARKER}`,
            '',
          ].join('\n'));

          const response = await callMcpStdioTool({
            toolSet: 'manager',
            projectDir: subProjectDir,
            env,
            toolName: 'takt_list_runtime_assignments',
            args: { cwd: subProjectDir },
          });

          expect(response.isError, response.text).toBe(false);
          expect(response.text).not.toContain(MARKER);
          expect(response.text).not.toContain(SECRET_TAG_NAME);
          expect(response.stderr).toContain('TAG_RESOLVE_FAILED');
          expect(response.stderr).toContain('line 7, column 16');
          expect(response.stderr).not.toContain(MARKER);
          expect(response.stderr).not.toContain(SECRET_TAG_NAME);
          expect(response.stderr).not.toContain('TOKEN:');
        } finally {
          rmSync(isolatedRoot, { recursive: true, force: true });
        }
      },
    );

    it('loadWorkflowFromFile emits only safe warning diagnostics for unknown tag in workflow YAML', () => {
      const unknownTagWorkflowPath = join(projectConfigDir, 'workflows', 'unsafe.yaml');
      writeTextFile(unknownTagWorkflowPath, UNKNOWN_TAG_WORKFLOW_YAML);

      const loadRun = captureProcessWarningsSync(() => loadWorkflowFromFile(unknownTagWorkflowPath, projectDir));
      const loadWarnings = loadRun.warnings.allTexts.join('\n');
      expect(loadWarnings).toContain('TAG_RESOLVE_FAILED');
      expect(loadWarnings).toContain('line 2, column 14');
      expect(loadWarnings).not.toContain(MARKER);
      expect(loadWarnings).not.toContain(UNKNOWN_TAG);
      expect(loadWarnings).not.toContain('description:');
    });

    it('inspectWorkflowFile reports safe TAG_RESOLVE_FAILED diagnostic without leaking source line or token', () => {
      const unknownTagWorkflowPath = join(projectConfigDir, 'workflows', 'unsafe.yaml');
      writeTextFile(unknownTagWorkflowPath, UNKNOWN_TAG_WORKFLOW_YAML);

      const doctorRun = captureProcessWarningsSync(() => inspectWorkflowFile(unknownTagWorkflowPath, projectDir));
      const doctorWarnings = doctorRun.warnings.allTexts.join('\n');
      expect(doctorWarnings).not.toContain(MARKER);
      expect(doctorWarnings).not.toContain(UNKNOWN_TAG);
      expect(doctorWarnings).not.toContain('description:');
      const doctorDiagnosticText = doctorRun.result.diagnostics.map((d) => `${d.level}: ${d.message}`).join('\n');
      expect(doctorRun.result.diagnostics.some(
        (d) => d.level === 'warning' && d.message.includes('TAG_RESOLVE_FAILED') && d.message.includes('line 2, column 14'),
      )).toBe(true);
      expect(doctorDiagnosticText).not.toContain(MARKER);
      expect(doctorDiagnosticText).not.toContain(UNKNOWN_TAG);
      expect(doctorDiagnosticText).not.toContain('description:');
    });

    it('loadWorkflowFromFile returns only public diagnostics for a duplicate key in workflow YAML', () => {
      const duplicateWorkflowPath = join(projectConfigDir, 'workflows', 'duplicate.yaml');
      writeTextFile(duplicateWorkflowPath, DUPLICATE_KEY_WORKFLOW_YAML);

      const parseError = captureThrownError(() => loadWorkflowFromFile(duplicateWorkflowPath, projectDir));
      expect(parseError.message).toContain('DUPLICATE_KEY');
      expect(parseError.message).toContain('line 3, column 1');
      expect(parseError.message).not.toContain(MARKER);
      expect(parseError.message).not.toContain('description:');
      expect(parseError.cause).toBeUndefined();
    });

    it('MCP stdio takt_get_workflow with unknown tag in workflow YAML never leaks source line to stderr', async () => {
      const isolatedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'takt-issue277-workflow-')));
      try {
        const { projectDir: subProjectDir, env } = createIsolatedSubprocessEnv(isolatedRoot);
        const workflowPath = join(subProjectDir, '.takt', 'workflows', 'unsafe.yaml');
        writeTextFile(workflowPath, UNKNOWN_TAG_WORKFLOW_YAML);

        const response = await callMcpStdioTool({
          toolSet: 'manager',
          projectDir: subProjectDir,
          env,
          toolName: 'takt_get_workflow',
          args: { cwd: subProjectDir, workflow: workflowPath },
        });

        expect(response.isError, response.text).toBe(false);
        expect(JSON.parse(response.text)).toMatchObject({ name: 'unsafe-workflow' });
        expect(response.stderr).toContain('TAG_RESOLVE_FAILED');
        expect(response.stderr).toContain('line 2, column 14');
        expect(response.stderr).not.toContain(MARKER);
        expect(response.stderr).not.toContain(UNKNOWN_TAG);
        expect(response.stderr).not.toContain('description:');
      } finally {
        rmSync(isolatedRoot, { recursive: true, force: true });
      }
    });

    it('sanitizes unknown-directive warnings in config.yaml without echoing directive name or arguments', () => {
      writeTextFile(getGlobalConfigPath(), `%${SECRET_TAG_NAME} arg\n---\nlanguage: en\n`);
      const directiveRun = captureProcessWarningsSync(() => loadGlobalConfig());
      const directiveWarnings = directiveRun.warnings.allTexts.join('\n');
      expect(directiveWarnings).toContain('BAD_DIRECTIVE');
      expect(directiveWarnings).toContain('line 1, column 1');
      expect(directiveWarnings).not.toContain(SECRET_TAG_NAME);
      expect(directiveWarnings).not.toContain('arg');
    });

    it('suppresses collection-key toJS() warnings (addPairToJSMap) in config.yaml', () => {
      writeTextFile(getGlobalConfigPath(), `[${MARKER}]: 1\n`);
      const collectionConfigRun = captureProcessWarningsSync(() => {
        try {
          loadGlobalConfig();
        } catch {
          // Schema rejection after YAML parsing is acceptable; only warning leakage is tested.
        }
      });
      expect(collectionConfigRun.warnings.allTexts.join('\n')).not.toContain(MARKER);
    });

    it('sanitizes parse errors and suppresses collection-key warnings in readDaemonConfiguration', async () => {
      const daemonConfigPath = join(root, 'daemon-config.yaml');
      writeTextFile(daemonConfigPath, `language: ${MARKER}-1\nlanguage: ${MARKER}-2\n`);
      const daemonError = await captureRejectedError(() => readDaemonConfiguration(daemonConfigPath));
      expect(daemonError.message).toContain('DUPLICATE_KEY');
      expect(daemonError.message).toContain('line 2, column 1');
      expect(daemonError.message).not.toContain(MARKER);
      expect(daemonError.cause).toBeUndefined();

      writeTextFile(daemonConfigPath, `[${MARKER}]: 1\n`);
      const daemonCollectionRun = await captureProcessWarningsAsync(async () => {
        try {
          await readDaemonConfiguration(daemonConfigPath);
        } catch {
          // Schema rejection is acceptable; collection-key warning must not fire.
        }
      });
      expect(daemonCollectionRun.warnings.allTexts.join('\n')).not.toContain(MARKER);
    });

    it('sanitizes toJS() alias errors and suppresses collection-key warnings in DaemonPersistedFiles.markGoalTaskCompletionPublished (review-r1 §2.1)', async () => {
      const persisted = new DaemonPersistedFiles(globalDir);
      const tasksPath = join(projectConfigDir, 'tasks.yaml');
      writeTextFile(tasksPath, `tasks:\n  - name: *${MARKER}\n`);
      const aliasError = await captureRejectedError(() => persisted.markGoalTaskCompletionPublished(projectDir, {
        goalId: '650e8400-e29b-41d4-a716-446655440001',
        taskName: 'task-1',
        status: 'completed',
        runSlug: 'run-1',
        executionId: 'exec-1',
      }));
      expect(aliasError.message).toContain('ReferenceError');
      expect(aliasError.message).not.toContain(MARKER);
      expect(aliasError.cause).toBeUndefined();

      writeTextFile(tasksPath, `[${MARKER}]: 1\n`);
      const persistedCollectionRun = await captureProcessWarningsAsync(() =>
        persisted.markGoalTaskCompletionPublished(projectDir, {
          goalId: '650e8400-e29b-41d4-a716-446655440001',
          taskName: 'task-1',
          status: 'completed',
          runSlug: 'run-1',
          executionId: 'exec-1',
        }),
      );
      expect(persistedCollectionRun.result).toBe(false);
      expect(persistedCollectionRun.warnings.allTexts.join('\n')).not.toContain(MARKER);
    });
  });

  describe('ESLint YAML single-gate guard (including createRequire and .mjs coverage)', () => {
    const ruleId = 'takt/yaml-parse-through-gate';
    const eslint = new ESLint();

    async function lintRule(code: string, filePath: string) {
      const [result] = await eslint.lintText(code, { filePath });
      expect(result!.fatalErrorCount).toBe(0);
      return result!.messages.filter((message) => message.ruleId === ruleId);
    }

    it.each([
      {
        label: 'named parse import in .ts',
        filePath: 'src/infra/config/runtime-provider/loader.ts',
        code: "import { parse } from 'yaml';\nexport const x = parse('a: 1');\n",
      },
      {
        label: 'parseDocument import in .ts',
        filePath: 'src/features/daemon/configuration.ts',
        code: "import { parseDocument } from 'yaml';\nexport const x = parseDocument('a: 1');\n",
      },
      {
        label: 'direct createRequire call in .ts (review-r1 §2.2)',
        filePath: 'src/commands/repertoire/add.ts',
        code: "import { createRequire } from 'node:module';\nconst { parse } = createRequire(import.meta.url)('yaml');\nexport const x = parse('a: 1');\n",
      },
      {
        label: 'bound createRequire call in .ts (review-r1 §2.2)',
        filePath: 'src/commands/repertoire/add.ts',
        code: "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst { parse } = require('yaml');\nexport const x = parse('a: 1');\n",
      },
      {
        label: 'createRequire escape hatch in .mjs (review-r1 §2.2 & §3.3)',
        filePath: 'src/infra/deepseek-harness/runtime-supervisor.mjs',
        code: "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nexport const y = req('yaml');\n",
      },
      {
        label: 'dynamic import of yaml',
        filePath: 'src/infra/config/runtime-provider/loader.ts',
        code: "export async function load() { return await import('yaml'); }\n",
      },
      {
        label: 'js-yaml import',
        filePath: 'src/infra/config/runtime-provider/loader.ts',
        code: "import { load } from 'js-yaml';\nexport const x = load('a: 1');\n",
      },
    ])('rejects direct YAML parsing via $label', async ({ filePath, code }) => {
      const messages = await lintRule(code, filePath);
      expect(messages.length).toBeGreaterThan(0);
    });

    it('permits stringify-only and type-only yaml imports outside the gate', async () => {
      const code = [
        "import { stringify as stringifyYaml } from 'yaml';",
        "import type { Document } from 'yaml';",
        'export const out: string = stringifyYaml({ ok: true });',
        'export type Doc = Document;',
        '',
      ].join('\n');

      const messages = await lintRule(code, 'src/infra/config/global/globalConfigCore.ts');
      expect(messages).toEqual([]);
    });
  });

  describe('normal controls (valid YAML and credential-settings equivalence stay green)', () => {
    it('loads valid global and project config.yaml without warnings', () => {
      writeTextFile(getGlobalConfigPath(), 'language: en\nprovider: mock\n');
      writeTextFile(getProjectConfigPath(projectDir), 'language: ja\n');

      const globalRun = captureProcessWarningsSync(() => loadGlobalConfig());
      const projectRun = captureProcessWarningsSync(() => loadProjectConfig(projectDir));

      expect(globalRun.result.language).toBe('en');
      expect(projectRun.result.language).toBe('ja');
      expect(globalRun.warnings.allTexts).toEqual([]);
      expect(projectRun.warnings.allTexts).toEqual([]);
    });

    it('loads valid global and project runtime.yaml without warnings', () => {
      writeTextFile(join(globalDir, 'runtime.yaml'), VALID_RUNTIME_YAML);
      writeTextFile(join(projectConfigDir, 'runtime.yaml'), [
        'version: 1',
        'provider:',
        '  defaults:',
        '    profile: local',
        '  profiles:',
        '    local:',
        '      provider: mock',
        '      model: local-model',
        '',
      ].join('\n'));

      const singleRun = captureProcessWarningsSync(() => loadRuntimeProviderFileAt(join(globalDir, 'runtime.yaml')));
      const resolvedRun = captureProcessWarningsSync(() => resolveRuntimeProviderFile({
        globalConfigDir: globalDir,
        projectConfigDir,
      }));

      expect(singleRun.result?.provider?.profiles?.main?.model).toBe('mock-model');
      expect(resolvedRun.result?.provider?.profiles?.local?.model).toBe('local-model');
      expect(resolvedRun.result?.provider?.profiles?.main?.model).toBe('mock-model');
      expect(singleRun.warnings.allTexts).toEqual([]);
      expect(resolvedRun.warnings.allTexts).toEqual([]);
    });

    it('loads and inspects valid workflow YAML without warnings', () => {
      const workflowPath = join(projectConfigDir, 'workflows', 'clean.yaml');
      writeTextFile(workflowPath, VALID_WORKFLOW_YAML);

      const loadRun = captureProcessWarningsSync(() => loadWorkflowFromFile(workflowPath, projectDir));
      const doctorRun = captureProcessWarningsSync(() => inspectWorkflowFile(workflowPath, projectDir));

      expect(loadRun.result.name).toBe('clean-workflow');
      expect(loadRun.warnings.allTexts).toEqual([]);
      expect(doctorRun.result.diagnostics).toEqual([]);
      expect(doctorRun.warnings.allTexts).toEqual([]);
    });

    it('serves valid runtime.yaml and workflow YAML through MCP stdio and CLI with clean stderr', async () => {
      const isolatedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'takt-issue286-normal-controls-')));
      try {
        const { configDir, projectDir: subProjectDir, env } = createIsolatedSubprocessEnv(isolatedRoot);
        writeTextFile(join(configDir, 'config.yaml'), 'language: en\nmanager:\n  runtime_assignments:\n    - cost\n');
        writeTextFile(join(configDir, 'runtime.yaml'), VALID_RUNTIME_YAML);
        const workflowPath = join(subProjectDir, '.takt', 'workflows', 'clean.yaml');
        writeTextFile(workflowPath, VALID_WORKFLOW_YAML);

        const runtimeResponse = await callMcpStdioTool({
          toolSet: 'manager',
          projectDir: subProjectDir,
          env,
          toolName: 'takt_list_runtime_assignments',
          args: { cwd: subProjectDir },
        });
        expect(runtimeResponse.isError, runtimeResponse.text).toBe(false);
        expect(JSON.parse(runtimeResponse.text)).toMatchObject({
          runtimeAssignments: [expect.objectContaining({ name: 'cost' })],
        });
        expect(runtimeResponse.stderr).not.toContain('YAMLWarning');

        const workflowResponse = await callMcpStdioTool({
          toolSet: 'manager',
          projectDir: subProjectDir,
          env,
          toolName: 'takt_get_workflow',
          args: { cwd: subProjectDir, workflow: workflowPath },
        });
        expect(workflowResponse.isError, workflowResponse.text).toBe(false);
        expect(JSON.parse(workflowResponse.text)).toMatchObject({ name: 'clean-workflow' });
        expect(workflowResponse.stderr).not.toContain('YAMLWarning');

        const cliResult = runCliCommand({
          args: ['list', '--non-interactive', '--format', 'json'],
          projectDir: subProjectDir,
          env,
        });
        expect(cliResult.status, cliResult.stderr).toBe(0);
        expect(() => JSON.parse(cliResult.stdout)).not.toThrow();
        expect(cliResult.stderr).not.toContain('YAMLWarning');
      } finally {
        rmSync(isolatedRoot, { recursive: true, force: true });
      }
    });

    it('reads valid daemon configuration and rewrites persisted tasks.yaml cleanly without warnings', async () => {
      const daemonConfigPath = join(root, 'valid-daemon-config.yaml');
      writeTextFile(daemonConfigPath, 'language: en\n');
      const daemonRun = await captureProcessWarningsAsync(() => readDaemonConfiguration(daemonConfigPath));
      expect(daemonRun.result.language).toBe('en');
      expect(daemonRun.warnings.allTexts).toEqual([]);

      const tasksPath = join(projectConfigDir, 'tasks.yaml');
      writeTextFile(tasksPath, [
        '# keep-this-comment',
        'tasks:',
        '  - name: task-1',
        '    goal_id: 650e8400-e29b-41d4-a716-446655440001',
        '    status: completed',
        '    run_slug: run-1',
        '    execution_id: exec-1',
        '    completion_publication_pending: true',
        '',
      ].join('\n'));
      const persisted = new DaemonPersistedFiles(globalDir);
      const publishRun = await captureProcessWarningsAsync(() =>
        persisted.markGoalTaskCompletionPublished(projectDir, {
          goalId: '650e8400-e29b-41d4-a716-446655440001',
          taskName: 'task-1',
          status: 'completed',
          runSlug: 'run-1',
          executionId: 'exec-1',
        }),
      );
      expect(publishRun.result).toBe(true);
      expect(publishRun.warnings.allTexts).toEqual([]);
      const rewritten = readFileSync(tasksPath, 'utf-8');
      expect(rewritten).toContain('# keep-this-comment');
      expect(rewritten).not.toContain('completion_publication_pending');
    });

    it.each([
      { label: 'empty file', content: '', accepted: true },
      { label: 'single document separator only', content: '---\n', accepted: true },
      { label: 'single explicit document with end marker', content: '---\na: 1\n...\n', accepted: true },
      { label: 'two empty documents', content: '---\n---\n', accepted: false },
      { label: 'document followed by second separator', content: 'a: 1\n---\n', accepted: false },
      { label: 'two non-empty documents', content: 'a: 1\n---\nb: 2\n', accepted: false },
      { label: 'two documents with explicit end marker', content: 'a: 1\n...\n---\nb: 2\n', accepted: false },
    ])(
      'credential-settings equivalence fixture ($label) preserves single/multi-document contract without warnings (review-r1 §3.2)',
      async ({ content, accepted }) => {
        const settingsPath = join(root, 'settings.yaml');
        writeTextFile(settingsPath, content);

        if (accepted) {
          const { result, warnings } = await captureProcessWarningsAsync(() =>
            readDeepSeekCredentialSelector(settingsPath),
          );
          expect(result.ref).toBe('DEEPSEEK_API_KEY');
          expect(warnings.allTexts).toEqual([]);
        } else {
          const { result: error, warnings } = await captureProcessWarningsAsync(() =>
            captureRejectedError(() => readDeepSeekCredentialSelector(settingsPath)),
          );
          expect(error).toBeInstanceOf(DeepSeekCredentialSettingsError);
          if (!(error instanceof DeepSeekCredentialSettingsError)) {
            throw error;
          }
          expect(error.classification).toBe('invalid-settings');
          expect(error.message).not.toContain('b: 2');
          expect(warnings.allTexts).toEqual([]);
        }
      },
    );
  });
});
