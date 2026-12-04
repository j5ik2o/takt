import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stdioTransportState = vi.hoisted(() => ({
  factory: vi.fn(),
}));

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
  StdioServerTransport: vi.fn(function StdioServerTransport() {
    return stdioTransportState.factory();
  }),
}));

import { connectTaktMcpServerToHttp, connectTaktMcpServerToStdio } from '../app/mcp/index.js';
import { MANAGER_ASSIGNMENT_ENV } from '../features/manager/assignment.js';
import { startManagerMcpConnection } from '../features/manager/managerMcpConnection.js';
import {
  freezeMcpRoot,
  isInsideDirectory as isInsideMcpRootDirectory,
  isPathAllowedByFrozenMcpRoot,
  isPathAllowedByMcpRoot,
} from '../features/mcp/mcpRoot.js';
import { createTaktMcpServer } from '../features/mcp/server.js';
import { isInsideDirectory } from '../features/mcp/standaloneInquiryScope.js';
import { firstTextContent } from './helpers/mcp-content.js';

function initGitRepo(directory: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: directory });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: directory });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: directory });
  writeFileSync(join(directory, 'README.md'), 'init\n', 'utf-8');
  execFileSync('git', ['add', 'README.md'], { cwd: directory });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: directory });
}

function parseHttpStartup(lines: readonly string[]): { url: string; authorization: string } {
  const joined = lines.join('');
  const urlMatch = joined.match(/MCP HTTP listening on (http:\/\/[^\s]+)/u);
  const authMatch = joined.match(/Authorization: (Bearer [^\s]+)/u);
  if (urlMatch === null || authMatch === null) {
    throw new Error(`Unexpected HTTP startup output: ${joined}`);
  }
  return { url: urlMatch[1]!, authorization: authMatch[1]! };
}

async function connectHttpClient(url: string, headers: Record<string, string>): Promise<Client> {
  const client = new Client({ name: 'mcp-root-freeze-http-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } });
  await client.connect(transport);
  return client;
}

describe('takt-mcp allowed project root freeze (#263)', () => {
  const originalCwd = process.cwd();
  const originalArgv = process.argv;
  const originalManagerAssignmentEnv = process.env[MANAGER_ASSIGNMENT_ENV];

  let tempRoot: string;
  let launchDir: string;
  let movedDir: string;
  let victimDir: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    stdioTransportState.factory.mockReset();
    tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'takt-mcp-root-freeze-')));
    launchDir = join(tempRoot, 'launch-dir');
    movedDir = join(tempRoot, 'launch-dir-moved');
    victimDir = join(tempRoot, 'victim-repo');
    mkdirSync(join(launchDir, '.takt'), { recursive: true });
    mkdirSync(join(victimDir, '.takt'), { recursive: true });
    process.argv = ['node', 'takt-mcp'];
    delete process.env[MANAGER_ASSIGNMENT_ENV];
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop()!;
      await cleanup();
    }
    process.chdir(originalCwd);
    process.argv = originalArgv;
    if (originalManagerAssignmentEnv === undefined) {
      delete process.env[MANAGER_ASSIGNMENT_ENV];
    } else {
      process.env[MANAGER_ASSIGNMENT_ENV] = originalManagerAssignmentEnv;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function swapLaunchDirToVictim(): void {
    renameSync(launchDir, movedDir);
    symlinkSync(victimDir, launchDir);
  }

  async function startHttpViaEntrypoint(args: readonly string[]): Promise<{ url: string; authorization: string }> {
    process.argv = ['node', 'takt-mcp', '--http', '--http-port', '0', ...args];
    const lines: string[] = [];
    let shutdown: (() => void) | undefined;
    let exitedResolve: (() => void) | undefined;
    const exited = new Promise<void>((resolve) => {
      exitedResolve = resolve;
    });
    await connectTaktMcpServerToHttp({
      writeStartup: (line) => { lines.push(line); },
      onSignal: (handler) => { shutdown = handler; },
      exit: () => { exitedResolve?.(); },
    });
    cleanups.push(async () => {
      shutdown?.();
      await exited;
    });
    return parseHttpStartup(lines);
  }

  it('freezes the root once and rejects victim, swapped symlink, and moved dir without re-resolving the root', () => {
    const frozen = freezeMcpRoot(launchDir);

    expect(isPathAllowedByFrozenMcpRoot(launchDir, frozen)).toBe(true);
    expect(isPathAllowedByFrozenMcpRoot(victimDir, frozen)).toBe(false);

    swapLaunchDirToVictim();

    expect(isPathAllowedByFrozenMcpRoot(victimDir, frozen)).toBe(false);
    expect(isPathAllowedByFrozenMcpRoot(launchDir, frozen)).toBe(false);
    expect(isPathAllowedByFrozenMcpRoot(movedDir, frozen)).toBe(false);
    expect(isPathAllowedByMcpRoot(victimDir, frozen)).toBe(false);
    expect(isPathAllowedByMcpRoot(launchDir, frozen)).toBe(false);
    expect(freezeMcpRoot(frozen)).toBe(frozen);
  });

  it('rejects victim and swapped symlink on an existing InMemory session after rename+symlink swap', async () => {
    const server = createTaktMcpServer({}, { toolSet: 'all', allowedProjectRoot: launchDir });
    const client = new Client({ name: 'mcp-root-freeze-inmem', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });

    const before = await client.callTool({ name: 'takt_list_goals', arguments: { cwd: launchDir } });
    expect(before.isError, firstTextContent(before.content)).toBeUndefined();

    swapLaunchDirToVictim();

    for (const toolName of ['takt_list_goals', 'takt_list_tasks'] as const) {
      for (const target of [victimDir, launchDir, movedDir]) {
        const result = await client.callTool({ name: toolName, arguments: { cwd: target } });
        expect(result.isError, `${toolName}(${target})`).toBe(true);
        expect(firstTextContent(result.content)).toContain('outside the allowed project root');
      }
    }
  });

  it('rejects victim and swapped symlink on both existing and new HTTP sessions after rename+symlink swap', async () => {
    initGitRepo(launchDir);
    initGitRepo(victimDir);
    process.chdir(launchDir);

    const { url, authorization } = await startHttpViaEntrypoint(['--tool-set', 'all']);
    const existingClient = await connectHttpClient(url, { authorization });
    cleanups.push(() => existingClient.close());

    const before = await existingClient.callTool({ name: 'takt_list_goals', arguments: { cwd: launchDir } });
    expect(before.isError, firstTextContent(before.content)).toBeUndefined();

    swapLaunchDirToVictim();

    const newClient = await connectHttpClient(url, { authorization });
    cleanups.push(() => newClient.close());

    for (const [label, client] of [['existing', existingClient], ['new', newClient]] as const) {
      for (const toolName of ['takt_list_goals', 'takt_list_standalone_inquiries'] as const) {
        for (const target of [victimDir, launchDir]) {
          const result = await client.callTool({ name: toolName, arguments: { cwd: target } });
          expect(result.isError, `${label} ${toolName}(${target})`).toBe(true);
          expect(firstTextContent(result.content)).toContain('outside the allowed project root');
        }
      }
    }
  });

  it('rejects victim and swapped symlink through stdio entrypoint after rename+symlink swap', async () => {
    process.chdir(launchDir);
    process.argv = ['node', 'takt-mcp', '--tool-set', 'all'];
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    stdioTransportState.factory.mockReturnValue(serverTransport);

    await connectTaktMcpServerToStdio();
    const client = new Client({ name: 'mcp-root-freeze-stdio', version: '1.0.0' });
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await serverTransport.close();
    });

    const before = await client.callTool({ name: 'takt_list_goals', arguments: { cwd: launchDir } });
    expect(before.isError, firstTextContent(before.content)).toBeUndefined();

    swapLaunchDirToVictim();

    for (const target of [victimDir, launchDir]) {
      const result = await client.callTool({ name: 'takt_list_goals', arguments: { cwd: target } });
      expect(result.isError, `stdio takt_list_goals(${target})`).toBe(true);
      expect(firstTextContent(result.content)).toContain('outside the allowed project root');
    }
  });

  it('keeps new HTTP sessions functional and fail-closed when the launch directory is deleted after startup', async () => {
    process.chdir(launchDir);
    const { url, authorization } = await startHttpViaEntrypoint(['--tool-set', 'all']);

    rmSync(launchDir, { recursive: true, force: true });

    const newClient = await connectHttpClient(url, { authorization });
    cleanups.push(() => newClient.close());

    const victimResult = await newClient.callTool({ name: 'takt_list_goals', arguments: { cwd: victimDir } });
    expect(victimResult.isError).toBe(true);
    expect(firstTextContent(victimResult.content)).toContain('outside the allowed project root');

    const deletedResult = await newClient.callTool({ name: 'takt_list_goals', arguments: { cwd: launchDir } });
    expect(deletedResult.isError).toBe(true);
  });

  it('handles relative paths and symlinks inside the allowed root correctly', () => {
    const insideSub = join(launchDir, 'sub');
    mkdirSync(insideSub, { recursive: true });
    const insideLink = join(launchDir, 'link-in');
    const outsideLink = join(launchDir, 'link-out');
    symlinkSync(insideSub, insideLink);
    symlinkSync(victimDir, outsideLink);

    const frozen = freezeMcpRoot(launchDir);
    process.chdir(launchDir);

    expect(isPathAllowedByFrozenMcpRoot(insideLink, frozen)).toBe(true);
    expect(isPathAllowedByFrozenMcpRoot(outsideLink, frozen)).toBe(false);
    expect(isPathAllowedByFrozenMcpRoot('../victim-repo', frozen)).toBe(false);
    expect(isPathAllowedByFrozenMcpRoot('./sub', frozen)).toBe(true);
  });

  it('keeps startManagerMcpConnection frozen to the startup directory and rejects victim repo on new sessions after swap', async () => {
    initGitRepo(launchDir);
    initGitRepo(victimDir);

    const connection = await startManagerMcpConnection(launchDir);
    cleanups.push(() => connection.dispose());

    swapLaunchDirToVictim();

    const headers = connection.config.headers ?? {};
    const client = await connectHttpClient(connection.config.url, headers);
    cleanups.push(() => client.close());

    const result = await client.callTool({ name: 'takt_list_goals', arguments: { cwd: victimDir } });
    expect(result.isError).toBe(true);
    expect(firstTextContent(result.content)).toContain('not assigned to this manager');
  });

  it.each([
    { target: 'C:\\Repo\\sub', root: 'C:\\Repo', inside: true, shape: 'exact case descendant' },
    { target: 'c:\\Repo\\sub', root: 'C:\\Repo', inside: true, shape: 'drive-letter case-insensitive descendant' },
    { target: 'C:\\repo\\sub', root: 'C:\\Repo', inside: false, shape: 'NTFS case-sensitive distinct directory' },
    { target: 'C:/Repo/sub', root: 'C:\\Repo', inside: true, shape: 'mixed slash separator' },
    { target: 'D:\\Repo', root: 'C:\\Repo', inside: false, shape: 'different drive root' },
    { target: 'C:\\', root: 'C:\\Repo', inside: false, shape: 'parent drive root' },
    { target: 'C:\\Repo-other', root: 'C:\\Repo', inside: false, shape: 'sibling sharing prefix' },
    { target: '\\\\host\\b\\x', root: '\\\\host\\a', inside: false, shape: 'different UNC share' },
    { target: '\\\\host\\a\\sub', root: '\\\\host\\a', inside: true, shape: 'same UNC share descendant' },
  ])('judges Windows paths consistently via isInsideDirectory: $shape', ({ target, root, inside }) => {
    expect(isInsideDirectory(target, root, path.win32)).toBe(inside);
    expect(isInsideMcpRootDirectory(target, root, path.win32)).toBe(inside);
  });

  it('freezes both allowedProjectRoot and managerAssignment at startup for HTTP --tool-set manager without MANAGER_ASSIGNMENT_ENV', async () => {
    initGitRepo(launchDir);
    initGitRepo(victimDir);
    process.chdir(launchDir);

    const { url, authorization } = await startHttpViaEntrypoint(['--tool-set', 'manager']);

    process.chdir(victimDir);
    swapLaunchDirToVictim();

    const newClient = await connectHttpClient(url, { authorization });
    cleanups.push(() => newClient.close());

    const result = await newClient.callTool({ name: 'takt_list_goals', arguments: { cwd: victimDir } });
    expect(result.isError).toBe(true);
    expect(firstTextContent(result.content)).toContain('not assigned to this manager');
  });
});
