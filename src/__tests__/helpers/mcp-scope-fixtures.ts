import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createDirectorMcpServer, type DirectorStateActions } from '../../features/director/mcp.js';
import { createTaktMcpServer, type TaktMcpServerOptions } from '../../features/mcp/server.js';
import type { McpResponseResources } from '../../features/mcp/responseResources.js';
import type { TurnToolScope } from '../../features/daemonTurn/toolScope.js';
import { GoalStore } from '../../infra/goals/store.js';
import { GoalSchema, type Goal } from '../../infra/goals/schema.js';
import { goalRecord } from './goal-fixtures.js';
import { TSX_ESM_LOADER } from './typescript-source.js';

/**
 * takt-mcp の許可範囲の族（docs/design/mcp-scope-family.md）の red で共有する足場。
 *
 * 下の `Observed...` の型と `createObserved...` は、PR-1 で足す観測口を本番の型より先に書いたもの。
 * 本番の型に観測口が入ったら、この局所の型を消して本番の型をそのまま使う。
 */
export interface ObservedApproval {
  readonly requestId: string;
  readonly tool: string;
  readonly kind: string;
  readonly purpose: string;
  readonly target: object;
}

export type ApprovalObserver = (event: ObservedApproval) => void;

export interface ToolRegistration {
  readonly server: string;
  readonly name: string;
  readonly purpose: string;
}

export const APPROVAL_KINDS = ['ledger', 'question', 'questionStore', 'workflow', 'config', 'project', 'proposal'] as const;

export const SCOPE_MODULES = {
  readers: '../../features/mcp/scope/readers.js',
  registry: '../../features/mcp/scope/registry.js',
} as const;

/** まだ無いモジュールを、収集の失敗にせず assert で落とすために読み込む。 */
export async function loadScopeModule(specifier: string): Promise<Record<string, unknown>> {
  try {
    return await import(/* @vite-ignore */ specifier) as Record<string, unknown>;
  } catch (error) {
    return { loadFailure: error instanceof Error ? error.message : String(error) };
  }
}

export function createObservedTaktServer(
  options: TaktMcpServerOptions, observeApproval: ApprovalObserver,
): McpServer {
  const observed: TaktMcpServerOptions & { observeApproval: ApprovalObserver } = { ...options, observeApproval };
  return createTaktMcpServer({}, observed);
}

type CreateObservedDirector = (
  configDirectory: string, actions: DirectorStateActions, signal: AbortSignal,
  responses: McpResponseResources, turnScope: TurnToolScope | undefined, observeApproval: ApprovalObserver,
) => McpServer;

export const createObservedDirectorServer: CreateObservedDirector = createDirectorMcpServer;

export async function connectInMemory(server: McpServer): Promise<{ client: Client; close(): Promise<void> }> {
  const client = new Client({ name: 'mcp-scope-red', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

export async function listToolNames(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.map(({ name }) => name).sort();
}

/** ソースの takt-mcp を stdio で起動して tools/list の実名を読む。設定は試験ごとの TAKT_CONFIG_DIR だけを渡す。 */
export async function listStdioToolNames(toolSet: string, extraEnvironment: Record<string, string> = {}): Promise<string[]> {
  const client = new Client({ name: 'mcp-scope-red-stdio', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', TSX_ESM_LOADER, 'src/__tests__/helpers/mcp-source-stdio-entrypoint.ts', '--tool-set', toolSet],
    cwd: process.cwd(),
    env: { ...getDefaultEnvironment(), TAKT_CONFIG_DIR: process.env.TAKT_CONFIG_DIR!, ...extraEnvironment },
    stderr: 'pipe',
  });
  try {
    await client.connect(transport);
    return await listToolNames(client);
  } finally { await client.close(); }
}

export function resultText(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result as CallToolResult).content.map((content) => content.type === 'text' ? content.text : '').join('\n');
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' },
  }).trim();
}

export interface ScopeSandbox {
  readonly root: string;
  repository(name: string): string;
  dispose(): void;
}

export function createScopeSandbox(): ScopeSandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-mcp-scope-')));
  return {
    root,
    repository(name) {
      const directory = join(root, name);
      mkdirSync(directory);
      writeFileSync(join(directory, '.gitignore'), '.takt/\n');
      git(directory, 'init', '--quiet', '--initial-branch=main');
      git(directory, 'add', '--', '.gitignore');
      git(directory, '-c', 'user.name=TAKT test', '-c', 'user.email=takt-test@example.invalid',
        'commit', '--quiet', '-m', 'fixture');
      return directory;
    },
    dispose() { rmSync(root, { recursive: true, force: true }); },
  };
}

export async function saveGoal(repositoryDirectory: string, overrides: Partial<Goal> = {}): Promise<Goal> {
  return new GoalStore(repositoryDirectory).create(GoalSchema.parse({ ...goalRecord(), ...overrides }));
}
