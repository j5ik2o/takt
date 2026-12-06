import * as goalPr from '../infra/goals/pull-request.js';
import { readManagerTestDisplay } from './helpers/manager-display-items.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { cleanup,render } from 'ink-testing-library';
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import { chmodSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createServer,type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { basename,join } from 'node:path';
import { createElement } from 'react';
import { stringify as stringifyYaml } from 'yaml';
import { afterEach,beforeEach,describe,expect,it,onTestFinished,vi } from 'vitest';
import { z } from 'zod/v4';
import { connectTaktMcpServerToStdio } from '../app/mcp/index.js';
import { MANAGER_ASSIGNMENT_ENV } from '../features/manager/assignment.js';
import { createManagerConversationPlan } from '../features/manager/conversationPlan.js';
import { ensureDaemon } from '../features/daemon/lifecycle.js';
import * as autoRun from '../features/manager/autoRun.js';
import { ManagerServiceClient } from './helpers/manager-service-client.js';
import { connectTestManagerMcp } from './helpers/manager-mcp.js';
import { startManagerMcpConnection } from '../features/manager/managerMcpConnection.js';
import { ManagerView } from '../features/manager/ManagerView.js';
import { createTaktMcpServer,TAKT_MCP_MANAGER_TOOL_NAMES } from '../features/mcp/server.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';
import { invalidateResolvedConfigCache } from '../infra/config/resolveConfigValue.js';
import { createWorkspace,removeWorkspaceRepository } from '../infra/config/global/workspaceRegistry.js';
import { projectIdForCanonicalDirectory } from '../infra/config/global/projectRegistry.js';
import * as projectConfig from '../infra/config/project/projectConfig.js';
import * as managerConfig from '../infra/config/managerConfig.js';
import * as gitRepositoryDirectory from '../infra/task/gitRepositoryDirectory.js';
import * as slackWebhook from '../shared/utils/slackWebhook.js';
import { setVerboseConsole } from '../shared/utils/debug.js';
import { StandaloneInquiryStore, type InquiryOwner } from '../infra/goals/standalone-inquiries.js';
import { GoalStore } from '../infra/goals/store.js';
import { formatGoalNotification } from '../infra/goals/notifications.js';
import { readManagerEvents, saveManagerEvent } from '../infra/goals/events.js';
import { GoalAbortMonitor, GoalAbortedError, GoalPausedError } from '../features/tasks/execute/goalAbortMonitor.js';
import { resetScenario,setMockScenario } from '../infra/mock/index.js';
import { TaskRunner } from '../infra/task/runner.js';
import { getSelfProcessIdentity } from '../infra/task/process.js';
import { getLabel } from '../shared/i18n/index.js';
import { initializeGitFixture } from './helpers/git-fixture.js';
import { goalId,goalRecord } from './helpers/goal-fixtures.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { MCP_RESPONSE_MAX_BYTES } from '../features/mcp/response.js';

const RUNNING_VERSION_NOTE = `[takt ${(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version}]`;

const stdioTransport = vi.hoisted(() => vi.fn());
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: stdioTransport }));

vi.mock('../features/daemon/lifecycle.js', () => ({ ensureDaemon: vi.fn(async () => {}) }));

vi.mock('node:crypto', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:crypto')>();
  return { ...original, randomUUID: vi.fn(original.randomUUID) };
});

const standaloneItemSchema = z.object({
  id: z.uuid(), kind: z.enum(['question', 'approval', 'operation_request']),
  body: z.string(), createdAt: z.iso.datetime().nullable(),
});

const OUTSIDE_ROOT_ERROR = 'Git repository of cwd is outside the allowed project root';
const OUTSIDE_CONFIG_ERROR = 'Project configuration of the repository is outside the allowed project root';
/** A made-up secret placed on configuration lines. The key it sits under is not one the MCP error sanitizer redacts. */
const CONFIG_LINE_MARKER = ['Zq24Zq', 'fake', 'fake', 'fake'].join('');
const DUPLICATE_KEY_CONFIG = `note: ${CONFIG_LINE_MARKER}-1\nnote: ${CONFIG_LINE_MARKER}-2\n`;
const caseInsensitiveFileSystem = existsSync(join(process.cwd(), 'PACKAGE.JSON'));
/** The repository directory module, with the work tree lookup that the root exception of standalone inquiries uses. */
const gitWorkTreeModule = gitRepositoryDirectory as typeof gitRepositoryDirectory & {
  resolveGitWorkTree(directory: string): Promise<{ root: string; gitDirectory: string } | undefined>;
};
/** A made-up fragment of an unreadable inquiry, short enough to appear whole in a JSON parse error. */
const UNREADABLE_INQUIRY_MARKER = ['Zq', '24', 'Zq'].join('');
const UNREADABLE_INQUIRY_SHAPES = [
  'JSON with a wrong separator',
  'JSON with the marker at a value position',
  'short content that is not JSON',
  'JSON with the marker as a key name',
  'a record whose ID differs from its filename',
  'a record without read permission',
] as const;

describe('standalone inquiries through manager MCP tools', () => {
  let root: string;
  let cwd: string;
  let outside: string;
  let configDirectory: string;
  let owner: InquiryOwner;
  let client: Client;
  let server: ReturnType<typeof createTaktMcpServer>;

  beforeEach(() => {
    vi.spyOn(autoRun, 'ensureManagerRun').mockResolvedValue(undefined);
    configDirectory = process.env.TAKT_CONFIG_DIR!;
    const temporaryRoot = join(process.cwd(), '.tmp');
    mkdirSync(temporaryRoot, { recursive: true });
    root = realpathSync(mkdtempSync(join(temporaryRoot, 'standalone-mcp-')));
    cwd = join(root, 'assigned');
    outside = join(root, 'outside');
    for (const directory of [cwd, outside]) {
      mkdirSync(directory);
      initializeGitFixture(directory, []);
    }
    owner = { kind: 'repository', repositoryDirectory: cwd };
  });

  afterEach(async () => {
    try { await client?.close(); }
    finally {
      try { await server?.close(); }
      finally {
        vi.restoreAllMocks();
        invalidateResolvedConfigCache(cwd);
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  async function connect(toolSet: 'manager' | 'all') {
    server = createTaktMcpServer({}, { toolSet, allowedProjectRoot: cwd, managerAssignment: owner });
    client = new Client({ name: 'standalone-inquiry-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
  }

  async function list(extra: Record<string, unknown> = {}) {
    const result = await client.callTool({ name: 'takt_list_standalone_inquiries', arguments: { cwd, ...extra } });
    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MCP_RESPONSE_MAX_BYTES);
    const value: Record<string, unknown> = JSON.parse(firstTextContent(result.content));
    const page = z.object({
      collection: z.string(), totalCount: z.number().int(), returnedCount: z.number().int(),
      offset: z.number().int(), nextOffset: z.number().int().nullable(),
    }).parse(value);
    const inquiries = z.array(standaloneItemSchema).parse(value[page.collection]);
    expect(page.returnedCount).toBe(inquiries.length);
    return { ...page, inquiries };
  }

  async function withdraw(id: string, reason: string) {
    const result = await client.callTool({ name: 'takt_withdraw_standalone_inquiry', arguments: { cwd, id, reason } });
    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MCP_RESPONSE_MAX_BYTES);
    return firstTextContent(result.content);
  }

  async function askStandalone(input: Record<string, unknown>) {
    const result = await client.callTool({ name: 'takt_ask_standalone_question', arguments: input });
    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    return z.object({ questionId: z.uuid() }).parse(JSON.parse(firstTextContent(result.content))).questionId;
  }

  it('creates a distinct pending question without changing an existing standalone inquiry', async () => {
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const collision = '650e8400-e29b-41d4-a716-446655440001';
    const actual = await vi.importActual<typeof import('node:crypto')>('node:crypto');
    let existing: Awaited<ReturnType<StandaloneInquiryStore['create']>>;
    try {
      vi.mocked(crypto.randomUUID).mockReturnValue(collision);
      existing = await store.create({ body: '既存の相談' });
    } finally { vi.mocked(crypto.randomUUID).mockImplementation(actual.randomUUID); }
    await connect('manager');

    const questionId = await askStandalone({ cwd, body: '対象のゴールを教えてください',
      options: ['A', 'B'], recommendation: 'A' });

    expect(questionId).not.toBe(existing.id);
    expect(await store.get(questionId)).toMatchObject({ id: questionId, kind: 'question', status: 'pending',
      recipient: 'human', body: '対象のゴールを教えてください', options: ['A', 'B'], recommendation: 'A',
      operation: { cwd, toolName: 'takt_ask_standalone_question' } });
    expect((await list()).inquiries.map(({ id }) => id).sort()).toEqual([existing.id, questionId].sort());
    expect(await store.get(existing.id)).toEqual(existing);
    expect(await store.list()).toHaveLength(2);
  });

  it('rejects a generated standalone question ID collision without overwriting the existing inquiry', async () => {
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const collision = '650e8400-e29b-41d4-a716-446655440001';
    const actual = await vi.importActual<typeof import('node:crypto')>('node:crypto');
    try {
      vi.mocked(crypto.randomUUID).mockReturnValue(collision);
      const existing = await store.create({ body: '既存の相談' });
      await connect('manager');
      expect((await client.listTools()).tools.map(({ name }) => name)).toContain('takt_ask_standalone_question');
      const result = await client.callTool({ name: 'takt_ask_standalone_question',
        arguments: { cwd, body: '対象のゴールを教えてください' } });
      expect(result.isError).toBe(true);
      expect(await store.list()).toEqual([existing]);
    } finally { vi.mocked(crypto.randomUUID).mockImplementation(actual.randomUUID); }
  });

  it('uses the current workspace owner and canonical repository root for a nested cwd', async () => {
    const workspace = await createWorkspace({ globalConfigDirectory: configDirectory, name: '担当', repositoryDirectories: [cwd, outside] });
    owner = { kind: 'workspace', workspaceId: workspace.id };
    const nested = join(outside, 'nested');
    mkdirSync(nested);
    await connect('manager');
    expect((await client.listTools()).tools.map(({ name }) => name)).toContain('takt_ask_standalone_question');
    expect(TAKT_MCP_MANAGER_TOOL_NAMES).toContain('takt_ask_standalone_question');
    const questionId = await askStandalone({ cwd: nested, body: 'どのゴールですか' });
    expect(await new StandaloneInquiryStore(configDirectory, owner).get(questionId))
      .toMatchObject({ operation: { cwd: outside }, status: 'pending' });
    expect((await list({ cwd: outside })).inquiries.map(({ id }) => id)).toEqual([questionId]);
    expect(await new StandaloneInquiryStore(configDirectory, { kind: 'repository', repositoryDirectory: outside }).list()).toEqual([]);
  });

  it.each(['outside', 'relative', 'missing'] as const)('rejects a %s cwd without saving a standalone question', async (condition) => {
    await connect('manager');
    expect((await client.listTools()).tools.map(({ name }) => name)).toContain('takt_ask_standalone_question');
    const result = await client.callTool({ name: 'takt_ask_standalone_question', arguments: {
      ...(condition === 'missing' ? {} : { cwd: condition === 'outside' ? outside : 'relative/path' }), body: '担当先の確認',
    } });
    expect(result.isError).toBe(true);
    expect(await new StandaloneInquiryStore(configDirectory, owner).list()).toEqual([]);
    expect(await new StandaloneInquiryStore(configDirectory, { kind: 'repository', repositoryDirectory: outside }).list()).toEqual([]);
  });

  it('creates and lists a standalone operation request', async () => {
    await connect('manager');
    const questionId = await askStandalone({ cwd, body: 'この操作を実行してください', kind: 'operation_request' });
    const store = new StandaloneInquiryStore(configDirectory, owner);
    expect(await store.get(questionId)).toMatchObject({
      id: questionId,
      kind: 'operation_request',
      status: 'pending',
      body: 'この操作を実行してください',
      operation: { cwd, toolName: 'takt_ask_standalone_question' },
    });
    expect(await list()).toMatchObject({
      inquiries: expect.arrayContaining([expect.objectContaining({
        id: questionId,
        kind: 'operation_request',
        body: 'この操作を実行してください',
      })]),
      totalCount: 1,
    });
  });

  it('does not create standalone approval inquiries through the question tool', async () => {
    await connect('manager');
    expect((await client.listTools()).tools.map(({ name }) => name)).toContain('takt_ask_standalone_question');
    const result = await client.callTool({ name: 'takt_ask_standalone_question', arguments: { cwd, body: '確認', kind: 'approval' } });
    expect(result.isError).toBe(true);
    expect(await new StandaloneInquiryStore(configDirectory, owner).list()).toEqual([]);
  });

  it('reads only pending standalone inquiries with approval identity, kind, body and creation time without saving', async () => {
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const approval = await store.create({ kind: 'approval', body: '終了した操作の承認を確認してください',
      operation: { toolName: 'Write', args: '{}', cwd } });
    const answered = await store.create({ body: '回答済みの相談' });
    await store.answer(answered.id, 'JSON');
    const withdrawn = await store.create({ body: '取り下げ済みの相談' });
    await store.withdraw(withdrawn.id, '解決済みです');
    const goalQuestion = { ...approval, id: crypto.webcrypto.randomUUID() };
    await new GoalStore(cwd).create({ ...goalRecord(), questions: [goalQuestion] });
    const before = await store.list();
    await connect('manager');

    const page = await list();

    expect(page.inquiries).toEqual([{ id: approval.id, kind: 'approval', body: approval.body, createdAt: approval.createdAt }]);
    expect(page.totalCount).toBe(1);
    expect(await new StandaloneInquiryStore(configDirectory, owner).list()).toEqual(before);
    expect(autoRun.ensureManagerRun).not.toHaveBeenCalled();
  });

  it('withdraws an obsolete approval with its original reason and timestamp and reduces pending data in the same session', async () => {
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const approval = await store.create({ kind: 'approval', body: '終了した操作の承認',
      operation: { toolName: 'Write', args: '{}', cwd } });
    await connect('manager');
    expect((await list()).inquiries.map(({ id }) => id)).toEqual([approval.id]);
    const reason = '  対象の操作は終了しました\n' + '理由'.repeat(12000);
    const before = Date.now();

    expect(await withdraw(approval.id, reason)).toMatch(/withdrawn/u);

    const restored = new StandaloneInquiryStore(configDirectory, owner);
    const [saved] = await restored.list();
    expect(saved).toMatchObject({ ...approval, status: 'withdrawn', withdrawalReason: reason });
    expect(Date.parse(saved!.withdrawnAt!)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(saved!.withdrawnAt!)).toBeLessThanOrEqual(Date.now());
    expect(await restored.listPending()).toEqual([]);
    expect(await list()).toMatchObject({ inquiries: [], totalCount: 0, nextOffset: null });
    expect(autoRun.ensureManagerRun).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'question' as const, answer: { text: 'JSON' } },
    { kind: 'operation_request' as const, answer: { report: 'completed' as const, text: '実施しました' } },
    { kind: 'approval' as const, answer: { decision: 'allow' as const, scope: 'project' as const } },
  ])('returns answered status without replacing a saved $kind answer', async ({ kind, answer }) => {
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const pending = await store.create({ kind, body: '確認してください',
      ...(kind === 'approval' ? { operation: { toolName: 'Write', args: '{}', cwd } } : {}) });
    const answered = await store.answer(pending.id, answer);
    await connect('manager');

    expect(await withdraw(pending.id, 'もう不要です')).toMatch(/answered/u);

    expect(await new StandaloneInquiryStore(configDirectory, owner).list()).toEqual([answered]);
    expect((await list()).inquiries).toEqual([]);
  });

  it('keeps the first withdrawal reason and time when the tool is called again', async () => {
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const pending = await store.create({ body: '確認してください' });
    const original = await store.withdraw(pending.id, '最初の理由');
    await connect('manager');

    expect(await withdraw(pending.id, '別の理由')).toMatch(/withdrawn/u);

    expect(await new StandaloneInquiryStore(configDirectory, owner).list()).toEqual([original]);
  });

  it.each(['manager', 'all'] as const)('reads and withdraws only the assigned repository with %s tools', async (toolSet) => {
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const local = await store.create({ body: '現在の担当先の相談' }, cwd);
    const otherStore = new StandaloneInquiryStore(configDirectory, { kind: 'repository', repositoryDirectory: outside });
    const other = await otherStore.create({ body: '別の担当先の相談' }, outside);
    await connect(toolSet);

    expect((await list()).inquiries.map(({ id }) => id)).toEqual([local.id]);
    for (const args of [{ cwd, id: other.id }, { cwd: outside, id: other.id }]) {
      const result = await client.callTool({ name: 'takt_withdraw_standalone_inquiry', arguments: { ...args, reason: '不要です' } });
      expect(result.isError).toBe(true);
    }
    const denied = await client.callTool({ name: 'takt_list_standalone_inquiries', arguments: { cwd: outside } });
    expect(denied.isError).toBe(true);
    expect(await otherStore.list()).toEqual([other]);
    await withdraw(local.id, '現在の担当先で解決しました');
    expect(await otherStore.list()).toEqual([other]);
  });

  it.each(['manager', 'all'] as const)('uses workspace ownership without reading project inquiries with %s tools', async (toolSet) => {
    const workspace = await createWorkspace({ globalConfigDirectory: configDirectory, name: '担当 workspace', repositoryDirectories: [cwd, outside] });
    owner = { kind: 'workspace', workspaceId: workspace.id };
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const shared = await store.create({ body: 'workspace の相談' }, cwd);
    const localStore = new StandaloneInquiryStore(configDirectory, { kind: 'repository', repositoryDirectory: outside });
    const local = await localStore.create({ body: 'project の相談' }, outside);
    const otherWorkspace = await createWorkspace({ globalConfigDirectory: configDirectory, name: '別の workspace', repositoryDirectories: [] });
    const otherStore = new StandaloneInquiryStore(configDirectory, { kind: 'workspace', workspaceId: otherWorkspace.id });
    const other = await otherStore.create({ body: '別の workspace の相談' });
    await connect(toolSet);

    for (const directory of toolSet === 'manager' ? [cwd, outside] : [cwd]) {
      expect((await list({ cwd: directory })).inquiries.map(({ id }) => id)).toEqual([shared.id]);
    }
    const requestCwd = toolSet === 'manager' ? outside : cwd;
    for (const id of [local.id, other.id]) {
      const result = await client.callTool({ name: 'takt_withdraw_standalone_inquiry', arguments: { cwd: requestCwd, id, reason: '不要です' } });
      expect(result.isError).toBe(true);
    }
    const result = await client.callTool({ name: 'takt_withdraw_standalone_inquiry', arguments: { cwd: requestCwd, id: shared.id, reason: '解決済みです' } });
    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    expect(await new StandaloneInquiryStore(configDirectory, owner).listPending()).toEqual([]);
    expect(await localStore.list()).toEqual([local]);
    expect(await otherStore.list()).toEqual([other]);
  });

  it('resolves the new workspace owner after adding a repository in the same MCP session', async () => {
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const local = await store.create({ body: 'project の相談' });
    await connect('manager');
    expect((await list()).inquiries.map(({ id }) => id)).toEqual([local.id]);
    const result = await client.callTool({ name: 'takt_add_workspace_repository', arguments: { repositoryDirectory: outside } });
    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    const workspace = z.object({ workspace: z.object({ id: z.uuid() }) }).parse(JSON.parse(firstTextContent(result.content))).workspace;
    const workspaceStore = new StandaloneInquiryStore(configDirectory, { kind: 'workspace', workspaceId: workspace.id });
    const shared = await workspaceStore.create({ body: '新しい workspace の相談' });

    expect((await list()).inquiries.map(({ id }) => id)).toEqual([shared.id]);
    await withdraw(shared.id, 'workspace で解決しました');
    expect(await workspaceStore.listPending()).toEqual([]);
    expect(await store.list()).toEqual([local]);
  });

  it('returns every pending inquiry once through continuation offsets and handles empty and exhausted pages', async () => {
    await connect('manager');
    expect(await list()).toMatchObject({ inquiries: [], totalCount: 0, nextOffset: null });
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const expected = [];
    for (let index = 0; index < 5; index++) expected.push(await store.create({ body: `未回答 ${index}` }));
    const answered = await store.create({ body: '回答済み' });
    await store.answer(answered.id, 'JSON');
    const ids: string[] = [];
    let offset = 0;
    for (let index = 0; index < 3; index++) {
      const page = await list({ offset, limit: 2 });
      expect(page.offset).toBe(offset);
      expect(page.totalCount).toBe(5);
      expect(page.inquiries).toHaveLength(index < 2 ? 2 : 1);
      ids.push(...page.inquiries.map(({ id }) => id));
      if (index < 2) {
        expect(page.nextOffset).toBe(offset + page.inquiries.length);
        offset = page.nextOffset!;
      } else expect(page.nextOffset).toBeNull();
    }
    expect(ids.sort()).toEqual(expected.map(({ id }) => id).sort());
    expect(await list({ offset: 10, limit: 2 })).toMatchObject({ inquiries: [], totalCount: 5, offset: 10, nextOffset: null });
  });

  it('keeps continuation offsets aligned with byte-bounded pages without truncating saved bodies', async () => {
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const body = '日本語\u0001\n"\\'.repeat(8000);
    const saved = [];
    for (let index = 0; index < 3; index++) saved.push(await store.create({ body: `${index}: ${body}` }));
    await connect('manager');
    const ids: string[] = [];
    let offset = 0;
    for (let index = 0; index < 3; index++) {
      const page = await list({ offset, limit: 50 });
      expect(page.totalCount).toBe(3);
      expect(page.inquiries.length).toBeGreaterThan(0);
      for (const inquiry of page.inquiries) {
        expect(inquiry.body.length).toBeLessThan(body.length);
        expect(inquiry.body).not.toContain('\uFFFD');
        ids.push(inquiry.id);
      }
      const nextOffset = offset + page.inquiries.length;
      expect(page.nextOffset).toBe(nextOffset < page.totalCount ? nextOffset : null);
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    }
    expect(ids.sort()).toEqual(saved.map(({ id }) => id).sort());
    expect(await new StandaloneInquiryStore(configDirectory, owner).list()).toEqual(expect.arrayContaining(saved));
  });

  it('defaults a saved missing kind without inventing a creation time or rewriting the file', async () => {
    const workspace = await createWorkspace({ globalConfigDirectory: configDirectory, name: '時刻なし', repositoryDirectories: [cwd] });
    owner = { kind: 'workspace', workspaceId: workspace.id };
    const id = crypto.webcrypto.randomUUID();
    const directory = join(configDirectory, 'workspaces', workspace.id, 'inquiries');
    mkdirSync(directory, { recursive: true });
    const path = join(directory, `${id}.json`);
    const serialized = JSON.stringify({ id, body: '保存済みの相談', recipient: 'human', status: 'pending' });
    writeFileSync(path, serialized);
    await connect('manager');

    expect((await list()).inquiries).toEqual([{ id, body: '保存済みの相談', kind: 'question', createdAt: null }]);
    expect(readFileSync(path, 'utf8')).toBe(serialized);
  });

  it('reports an unknown inquiry ID as an error without changing the saved inquiries', async () => {
    const store = new StandaloneInquiryStore(configDirectory, owner);
    const saved = await store.create({ body: '現在の相談' });
    await connect('manager');
    expect((await client.listTools()).tools.map(({ name }) => name)).toContain('takt_withdraw_standalone_inquiry');
    const result = await client.callTool({ name: 'takt_withdraw_standalone_inquiry', arguments: {
      cwd, id: crypto.webcrypto.randomUUID(), reason: '不要です',
    } });
    expect(result.isError).toBe(true);
    expect(await store.list()).toEqual([saved]);
  });

  it('reports an invalid saved inquiry instead of returning a successful partial page', async () => {
    const workspace = await createWorkspace({ globalConfigDirectory: configDirectory, name: '保存エラー', repositoryDirectories: [cwd] });
    owner = { kind: 'workspace', workspaceId: workspace.id };
    const directory = join(configDirectory, 'workspaces', workspace.id, 'inquiries');
    mkdirSync(directory, { recursive: true });
    const records = [
      { id: '650e8400-e29b-41d4-a716-446655440001', body: '未回答', recipient: 'human', status: 'pending' },
      { id: '650e8400-e29b-41d4-a716-446655440002', body: '回答の欠落', recipient: 'human', status: 'answered' },
    ];
    for (const record of records) writeFileSync(join(directory, `${record.id}.json`), JSON.stringify(record));
    await connect('manager');
    expect((await client.listTools()).tools.map(({ name }) => name)).toContain('takt_list_standalone_inquiries');

    const result = await client.callTool({ name: 'takt_list_standalone_inquiries', arguments: { cwd, limit: 1 } });

    expect(result.isError).toBe(true);
    for (const record of records) expect(JSON.parse(readFileSync(join(directory, `${record.id}.json`), 'utf8'))).toEqual(record);
  });
});

describe('manager goal execution tools through MCP', () => {
  const names = ['takt_pause_goal', 'takt_resume_goal', 'takt_abort_goal', 'takt_finish_goal'];
  let cwd: string;
  let store: GoalStore;
  let client: Client;
  let server: ReturnType<typeof createTaktMcpServer>;
  let confirmation: Awaited<ReturnType<typeof startManagerMcpConnection>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv('TAKT_NOTIFY_WEBHOOK', undefined);
    const root = join(process.cwd(), '.tmp');
    mkdirSync(root, { recursive: true });
    cwd = realpathSync(mkdtempSync(join(root, 'goal-execution-mcp-')));
    initializeGitFixture(cwd, []);
    mkdirSync(join(cwd, '.takt'));
    writeFileSync(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
    execFileSync('git', ['branch', goalRecord().branch], { cwd, stdio: 'pipe' });
    store = new GoalStore(cwd);
    await store.create(goalRecord());
    vi.spyOn(autoRun, 'ensureManagerRun').mockResolvedValue(undefined);
    confirmation = await startManagerMcpConnection(cwd);
    const goalExecutionConnection = confirmation;
    const options = { toolSet: 'manager' as const, allowedProjectRoot: cwd, goalExecutionConnection };
    server = createTaktMcpServer({}, options);
    client = new Client({ name: 'goal-execution-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
  });
  afterEach(async () => {
    try { await client.close(); }
    finally {
      try { await server.close(); } finally { await confirmation.dispose(); }
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      invalidateResolvedConfigCache(cwd);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('exposes all four state operations to the manager without adding approval passthroughs', async () => {
    const tools = (await client.listTools()).tools;
    expect(tools.map(({ name }) => name)).toEqual(expect.arrayContaining(names));
    for (const name of names) expect(TAKT_MCP_MANAGER_TOOL_NAMES.some((allowed) => allowed === name)).toBe(false);
  });

  it('exposes goal execution tools through the actual MCP child', async () => {
    const connect: (
      cwd: string,
      assignment: Parameters<typeof connectTestManagerMcp>[1],
      servers: Parameters<typeof connectTestManagerMcp>[2],
    ) => ReturnType<typeof connectTestManagerMcp> = connectTestManagerMcp;
    const connection = await connect(cwd, undefined, undefined);
    try {
      const tools = (await connection.client.listTools()).tools.map(({ name }) => name);
      for (const name of names) expect(tools).toContain(name);
      expect(tools).toContain('takt_list_goals');
    } finally { await connection.dispose(); }
  }, 30_000);

  it.each([
    { name: 'takt_pause_goal', executionStatus: 'active' },
    { name: 'takt_resume_goal', executionStatus: 'paused' },
    { name: 'takt_abort_goal', executionStatus: 'active' },
    { name: 'takt_finish_goal', executionStatus: 'aborted' },
  ] as const)('rejects $name through the public entrypoint despite the former enable flag', async ({ name, executionStatus }) => {
    await store.update(goalId, (goal) => ({ ...goal, executionStatus }));
    vi.stubEnv(MANAGER_ASSIGNMENT_ENV, JSON.stringify({ kind: 'repository', repositoryDirectory: cwd }));
    const originalArgv = process.argv;
    const reader = new Client({ name: 'public-goal-execution-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    stdioTransport.mockImplementationOnce(function StdioServerTransport() {
      return b;
    });
    try {
      process.argv = [...originalArgv.slice(0, 2), '--tool-set', 'manager', '--enable-goal-execution-tools'];
      await connectTaktMcpServerToStdio();
      await reader.connect(a);
      const tools = (await reader.listTools()).tools.map(({ name }) => name);
      expect(tools).toContain('takt_list_goals');
      const goals = await reader.callTool({ name: 'takt_list_goals', arguments: { cwd } });
      expect(goals.isError).not.toBe(true);
      for (const operation of names) expect(tools).not.toContain(operation);
      const result = await reader.callTool({ name, arguments: {
        cwd, goalId, ...(['takt_abort_goal', 'takt_finish_goal'].includes(name) ? { reason: '作業を取りやめます' } : {}),
      } });
      expect(result.isError).toBe(true);
      expect((await store.get(goalId)).executionStatus).toBe(executionStatus);
      expect(ensureDaemon).not.toHaveBeenCalled();
    } finally {
      process.argv = originalArgv;
      try { await reader.close(); } finally { await b.close(); }
    }
  });

  it.each([
    { toolSet: 'read-only', connected: false },
    { toolSet: 'read-only', connected: true },
    { toolSet: 'manager', connected: false },
  ] as const)('keeps goal execution unavailable for $toolSet connection (connected: $connected)', async ({ toolSet, connected }) => {
    const goalExecutionConnection = connected ? confirmation : undefined;
    const options = { toolSet, allowedProjectRoot: cwd, goalExecutionConnection };
    const restricted = createTaktMcpServer({}, options);
    const reader = new Client({ name: 'restricted-goal-execution-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await restricted.connect(b);
      await reader.connect(a);
      const tools = (await reader.listTools()).tools.map(({ name }) => name);
      for (const name of names) {
        expect(tools).not.toContain(name);
        const result = await reader.callTool({ name, arguments: { cwd, goalId, reason: '中止します' } });
        expect(result.isError).toBe(true);
      }
      expect((await store.get(goalId)).executionStatus).toBe('active');
    } finally { try { await reader.close(); } finally { await restricted.close(); } }
  });

  async function connectExternalGoalServer(connected = false) {
    const externalServer = createTaktMcpServer({}, {
      toolSet: 'all', allowedProjectRoot: cwd, ...(connected ? { goalExecutionConnection: confirmation } : {}),
    });
    const externalClient = new Client({ name: 'external-goal-execution-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await externalServer.connect(b);
    await externalClient.connect(a);
    return {
      client: externalClient,
      close: async () => { try { await externalClient.close(); } finally { await externalServer.close(); } },
    };
  }

  function goalExecutionArguments(name: string, extra: Record<string, unknown> = {}) {
    return {
      cwd, goalId,
      ...(['takt_abort_goal', 'takt_finish_goal'].includes(name) ? { reason: '作業を取りやめます' } : {}),
      ...extra,
    };
  }

  it.each([{ connected: false }, { connected: true }])(
    'exposes the four goal execution tools to an external all server with the manager definitions (connected: $connected)',
    async ({ connected }) => {
      const external = await connectExternalGoalServer(connected);
      try {
        const [managerTools, externalTools] = await Promise.all([client.listTools(), external.client.listTools()]);
        const managerByName = new Map(managerTools.tools.map((tool) => [tool.name, tool]));
        const externalByName = new Map(externalTools.tools.map((tool) => [tool.name, tool]));
        for (const name of names) {
          const managerTool = managerByName.get(name);
          const externalTool = externalByName.get(name);
          expect(managerTool, name).toBeDefined();
          expect(externalTool, name).toBeDefined();
          expect(externalTool!.title).toBe(managerTool!.title);
          expect(externalTool!.description).toBe(managerTool!.description);
          expect(externalTool!.inputSchema).toEqual(managerTool!.inputSchema);
        }
      } finally { await external.close(); }
    },
  );

  it('pauses, resumes, aborts and finishes through an external all server with the manager results', async () => {
    const external = await connectExternalGoalServer();
    const invoke = async (name: string) => {
      const result = await external.client.callTool({ name, arguments: goalExecutionArguments(name) });
      expect(result.isError, firstTextContent(result.content)).not.toBe(true);
      return JSON.parse(firstTextContent(result.content)) as Record<string, unknown>;
    };
    try {
      expect(await invoke('takt_pause_goal')).toEqual({ goalId, executionStatus: 'paused' });
      expect((await store.get(goalId)).executionStatus).toBe('paused');
      expect(await invoke('takt_resume_goal')).toEqual({ goalId, executionStatus: 'active' });
      expect(ensureDaemon).toHaveBeenCalledTimes(1);
      expect(autoRun.ensureManagerRun).toHaveBeenCalledExactlyOnceWith(cwd);
      expect(await invoke('takt_abort_goal')).toEqual({ goalId, executionStatus: 'aborted' });
      expect((await store.get(goalId)).workLog).toEqual([]);
      const finished = await invoke('takt_finish_goal');
      expect(Object.keys(finished).sort()).toEqual(['goal', 'targetSha', 'workLogEntryId']);
      expect(finished).toMatchObject({
        targetSha: execFileSync('git', ['rev-parse', goalRecord().branch], { cwd, encoding: 'utf8' }).trim(),
        goal: { id: goalId, status: 'completed', executionStatus: 'aborted' },
      });
      expect((await store.get(goalId)).status).toBe('completed');
    } finally { await external.close(); }
  });

  it('pauses an external goal while a task for it is running', async () => {
    const startedAt = new Date().toISOString();
    writeFileSync(join(cwd, '.takt', 'tasks.yaml'), JSON.stringify({ tasks: [{
      name: 'running-goal-task', content: '実行中の作業', status: 'running', goal_id: goalId,
      created_at: startedAt, started_at: startedAt, completed_at: null,
    }] }));
    const external = await connectExternalGoalServer();
    try {
      const result = await external.client.callTool({
        name: 'takt_pause_goal', arguments: goalExecutionArguments('takt_pause_goal'),
      });
      expect(result.isError, firstTextContent(result.content)).not.toBe(true);
      expect(JSON.parse(firstTextContent(result.content))).toEqual({ goalId, executionStatus: 'paused' });
      expect(new TaskRunner(cwd).listTaskStateItems()).toEqual([
        expect.objectContaining({ name: 'running-goal-task', status: 'running' }),
      ]);
    } finally { await external.close(); }
  });

  it('refuses external goal operations while the manager connection is changing the same goal', async () => {
    const identity = getSelfProcessIdentity();
    const startedAt = new Date().toISOString();
    const leasePath = join(cwd, '.takt', 'goals', goalId, 'driver.json');
    const external = await connectExternalGoalServer();
    try {
      for (const name of names) {
        writeFileSync(leasePath, JSON.stringify({
          driver: 'manager', operation: name.slice('takt_'.length, -'_goal'.length), pid: process.pid,
          ...(identity === undefined ? {} : { processStartTime: identity.startTime }),
          startedAt, token: crypto.randomUUID(),
        }), { mode: 0o600 });
        const result = await external.client.callTool({ name, arguments: goalExecutionArguments(name) });
        const text = firstTextContent(result.content);
        expect(result.isError, `${name}: ${text}`).toBe(true);
        expect(text, name).toContain(`Goal ${goalId} is already being changed by the manager connection`);
        expect(text, name).toContain(`PID ${process.pid}`);
        expect((await store.get(goalId)).executionStatus).toBe('active');
      }
      expect(ensureDaemon).not.toHaveBeenCalled();
      expect(autoRun.ensureManagerRun).not.toHaveBeenCalled();
    } finally { await external.close(); }
  });

  it('exposes goal execution tools through the external stdio entrypoint with --tool-set all', async () => {
    const originalArgv = process.argv;
    const reader = new Client({ name: 'external-public-goal-execution-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    stdioTransport.mockImplementationOnce(function StdioServerTransport() { return b; });
    try {
      vi.stubEnv(MANAGER_ASSIGNMENT_ENV, undefined);
      process.argv = [...originalArgv.slice(0, 2), '--tool-set', 'all'];
      await connectTaktMcpServerToStdio();
      await reader.connect(a);
      const tools = (await reader.listTools()).tools.map(({ name }) => name);
      for (const name of names) expect(tools).toContain(name);
    } finally {
      process.argv = originalArgv;
      try { await reader.close(); } finally { await b.close(); }
    }
  });

  it('pauses, resumes and aborts the same goal while preserving its records and branch', async () => {
    const question = { id: '650e8400-e29b-41d4-a716-446655440001', recipient: 'human' as const, kind: 'question' as const,
      body: '出力形式を選んでください', status: 'pending' as const };
    await store.update(goalId, (goal) => ({ ...goal, questions: [question] }));
    const runner = new TaskRunner(cwd);
    const task = runner.addTask('未実行の作業', { workflow: 'default', worktree: false, goal_id: goalId,
      goal_purpose: '結果を確認する', branch: goalRecord().branch });
    const unrelated = runner.addTask('別の作業', { workflow: 'default', worktree: false });
    const before = await store.get(goalId);
    const branchSha = () => execFileSync('git', ['rev-parse', goalRecord().branch], { cwd, encoding: 'utf8' }).trim();
    const sha = branchSha();
    let controller = new AbortController();
    let monitor = new GoalAbortMonitor(cwd, goalId, controller, { taskName: task.name, executionId: 'unstarted-task' });
    const invoke = async (name: string, extra: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: { cwd, goalId, ...extra } });
      expect(result.isError, firstTextContent(result.content)).not.toBe(true);
      return JSON.parse(firstTextContent(result.content)) as Record<string, unknown>;
    };
    try {
      expect((await store.get(goalId)).executionStatus).toBe('active');
      saveManagerEvent(cwd, { kind: 'registered', goalId });
      await invoke('takt_pause_goal');
      expect(await store.get(goalId)).toMatchObject({ id: goalId, executionStatus: 'paused', questions: [question] });
      expect(runner.listPendingTaskItems().map(({ name }) => name)).toContain(task.name);
      expect(readManagerEvents(cwd).map(({ event }) => event.goalId)).toContain(goalId);
      monitor.check();
      expect(controller.signal.reason).toBeInstanceOf(GoalPausedError);
      monitor.stop();
      expect(autoRun.ensureManagerRun).not.toHaveBeenCalled();

      await invoke('takt_resume_goal');
      expect((await store.get(goalId)).executionStatus).toBe('active');
      expect(readManagerEvents(cwd).map(({ event }) => event)).toContainEqual(expect.objectContaining({ kind: 'resumed', goalId }));
      expect(ensureDaemon).toHaveBeenCalledExactlyOnceWith();
      expect(autoRun.ensureManagerRun).toHaveBeenCalledExactlyOnceWith(cwd);
      expect((await store.get(goalId)).questions).toEqual([{ ...question, questionType: 'routine' }]);
      controller = new AbortController();
      monitor = new GoalAbortMonitor(cwd, goalId, controller, { taskName: task.name, executionId: 'unstarted-task' });
      monitor.check();
      expect(controller.signal.aborted).toBe(false);

      await invoke('takt_abort_goal', { reason: '要件の変更により中止します' });
      const aborted = await store.get(goalId);
      expect(aborted).toMatchObject({ id: goalId, executionStatus: 'aborted', objective: before.objective,
        branch: before.branch, workLog: before.workLog, acceptanceCriteria: before.acceptanceCriteria });
      expect(aborted.questions).toEqual([expect.objectContaining({ id: question.id, status: 'withdrawn' })]);
      expect(readManagerEvents(cwd).filter(({ event }) => event.goalId === goalId)).toEqual([]);
      expect(runner.listTaskStateItems()).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: task.name, status: 'failed' }),
        expect.objectContaining({ name: unrelated.name, status: 'pending' }),
      ]));
      expect(branchSha()).toBe(sha);
      await vi.waitFor(() => expect(controller.signal.reason).toBeInstanceOf(GoalAbortedError), { timeout: 3000 });
      const result = await client.callTool({ name: 'takt_resume_goal', arguments: { cwd, goalId } });
      expect(result.isError).toBe(true);
      expect(await store.get(goalId)).toEqual(aborted);
      expect(ensureDaemon).toHaveBeenCalledTimes(1);
      expect(autoRun.ensureManagerRun).toHaveBeenCalledTimes(1);
    } finally { monitor.stop(); }
  });

  it('rejects a goal operation outside the current assignment without changing either goal', async () => {
    const outside = realpathSync(mkdtempSync(join(process.cwd(), '.tmp', 'outside-goal-execution-')));
    try {
      initializeGitFixture(outside, []);
      const outsideStore = new GoalStore(outside);
      await outsideStore.create(goalRecord());
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(expect.arrayContaining(names));
      for (const name of names) {
        const result = await client.callTool({ name, arguments: {
          cwd: outside, goalId, ...(['takt_abort_goal', 'takt_finish_goal'].includes(name) ? { reason: '中止します' } : {}),
        } });
        expect(result.isError).toBe(true);
      }
      expect((await store.get(goalId)).executionStatus).toBe('active');
      expect((await outsideStore.get(goalId)).executionStatus).toBe('active');
      expect(ensureDaemon).not.toHaveBeenCalled();
      expect(autoRun.ensureManagerRun).not.toHaveBeenCalled();
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it('finishes an aborted created goal with its reason in the work log without starting daemon or manager work', async () => {
    await store.update(goalId, (goal) => ({ ...goal, executionStatus: 'aborted' }));
    const branchSha = execFileSync('git', ['rev-parse', goalRecord().branch], { cwd, encoding: 'utf8' }).trim();
    const reason = '成果は上流 PR で確定したため終了する';

    const result = await client.callTool({ name: 'takt_finish_goal', arguments: { cwd, goalId, reason } });
    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    const output = JSON.parse(firstTextContent(result.content)) as Record<string, unknown>;

    const saved = await store.get(goalId);
    expect(saved).toMatchObject({ status: 'completed', executionStatus: 'aborted' });
    expect(branchSha).toBe(saved.completion?.goalSha);
    expect(saved.completion?.targetSha).toBe(branchSha);
    const read = await client.callTool({ name: 'takt_get_goal', arguments: {
      cwd, goalId, path: 'workLog.summary', recordId: output.workLogEntryId,
    } });
    expect(JSON.parse(firstTextContent(read.content))).toMatchObject({ content: reason });
    expect(execFileSync('git', ['rev-parse', goalRecord().branch], { cwd, encoding: 'utf8' }).trim()).toBe(branchSha);
    expect(ensureDaemon).not.toHaveBeenCalled();
  });

  it('finishes an aborted awaiting_merge goal with a saved closed PR even when PR lookup is unavailable', async () => {
    const pullRequest = { number: 57, url: 'https://github.com/example/project/pull/57' };
    const branchTip = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
    await store.update(goalId, (goal) => ({ ...goal, executionStatus: 'aborted', status: 'awaiting_merge', pullRequest,
      completion: { goalBranch: goalRecord().branch, goalSha: branchTip, targetBranch: 'main', summary: '完了根拠を保存済み',
        changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
        instructions: ['以前の案内'] } }));
    execFileSync('git', ['remote', 'add', 'origin', join(cwd, 'missing-origin.git')], { cwd, stdio: 'pipe' });

    const result = await client.callTool({ name: 'takt_finish_goal', arguments: { cwd, goalId, reason: 'PR は未マージで閉じられた' } });

    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    expect(await store.get(goalId)).toMatchObject({ status: 'completed', executionStatus: 'aborted', pullRequest,
      completion: { summary: '完了根拠を保存済み', targetSha: branchTip } });
  });

  it.each(['active', 'paused'] as const)('rejects finishing a %s goal through MCP without saving', async (executionStatus) => {
    await store.update(goalId, (goal) => ({ ...goal, executionStatus }));
    const before = await store.get(goalId);

    const result = await client.callTool({ name: 'takt_finish_goal', arguments: { cwd, goalId, reason: '終了する' } });

    expect(result.isError).toBe(true);
    expect(await store.get(goalId)).toEqual(before);
    expect(ensureDaemon).not.toHaveBeenCalled();
    expect(autoRun.ensureManagerRun).not.toHaveBeenCalled();
  });

  it('keeps complete, check_completion and reopen rejecting an aborted goal after adding finishing', async () => {
    await store.update(goalId, (goal) => ({ ...goal, executionStatus: 'aborted' }));
    const before = await store.get(goalId);

    for (const name of ['takt_complete_goal', 'takt_check_goal_completion', 'takt_reopen_goal']) {
      const result = await client.callTool({ name, arguments: { cwd, goalId, reason: '理由' } });
      expect(result.isError, name).toBe(true);
    }

    expect(await store.get(goalId)).toEqual(before);
  });
});

it('keeps the workspace assignment after removing the original repository in the same MCP session', async () => {
  const temporaryRoot = join(process.cwd(), '.tmp');
  mkdirSync(temporaryRoot, { recursive: true });
  const root = realpathSync(mkdtempSync(join(temporaryRoot, 'workspace-removal-')));
  const repositories = ['original', 'added'].map((name) => join(root, name));
  for (const repository of repositories) {
    mkdirSync(repository);
    initializeGitFixture(repository, []);
    mkdirSync(join(repository, '.takt'));
    writeFileSync(join(repository, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
  }
  const [original, added] = repositories as [string, string];
  vi.stubEnv('TAKT_CONFIG_DIR', join(root, 'global'));
  const server = createTaktMcpServer({}, { toolSet: 'manager', allowedProjectRoot: original });
  const client = new Client({ name: 'workspace-removal-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const add = await client.callTool({ name: 'takt_add_workspace_repository', arguments: { repositoryDirectory: added } });
    expect(add.isError, firstTextContent(add.content)).toBeUndefined();
    const store = new GoalStore(original);
    await store.create(goalRecord());
    const remove = () => client.callTool({ name: 'takt_remove_workspace_repository', arguments: { repositoryDirectory: original } });
    expect((await remove()).isError).toBe(true);
    await store.update(goalId, (goal) => ({ ...goal, executionStatus: 'aborted' }));
    const removed = await remove();
    expect(removed.isError, firstTextContent(removed.content)).toBeUndefined();
    expect(JSON.parse(firstTextContent(removed.content)).workspace.repositoryDirectories).toEqual([added]);
    const rename = await client.callTool({ name: 'takt_rename_workspace', arguments: { name: '更新した担当' } });
    expect(rename.isError, firstTextContent(rename.content)).toBeUndefined();
    expect((await client.callTool({ name: 'takt_list_goals', arguments: { cwd: added } })).isError).toBeUndefined();
    expect((await client.callTool({ name: 'takt_list_goals', arguments: { cwd: original } })).isError).toBe(true);
  } finally {
    await client.close();
    await server.close();
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    for (const repository of repositories) invalidateResolvedConfigCache(repository);
    rmSync(root, { recursive: true, force: true });
  }
});

const questionSchema = z.object({
  id: z.string().min(1), body: z.string(), status: z.enum(['pending', 'answered', 'withdrawn']),
  options: z.array(z.string()).optional(), recommendation: z.string().optional(),
  answer: z.object({ text: z.string(), source: z.literal('tui'), answeredAt: z.iso.datetime() }).optional(),
});
const askedQuestion = {
  body: '出力形式はどれですか', options: ['CSV', 'JSON'], recommendation: 'CSV',
};

function expectAnswerSelectionGuidance(text: string, questionId: string): void {
  const guidance = text.split('\n').filter((line) => /Ctrl\+R|\^R/u.test(line));
  expect(guidance).toHaveLength(1);
  expect(guidance[0]).toContain('takt manager');
  expect(guidance[0]).not.toContain(questionId);
}

const kinds = ['question', 'awaiting_merge', 'completed', 'progress', 'blocked', 'custom'] as const;
type NotificationKind = typeof kinds[number];

describe('manager questions, answers and notifications through production boundaries', () => {
  let cwd: string;
  let client: Client;
  let closeMcp: () => Promise<void>;
  let http: Server;
  let webhook: string;
  let requests: { method: string | undefined; contentType: string | undefined; text: string }[];
  let responseStatus: number;
  let session: ManagerServiceClient | undefined;
  let app: ReturnType<typeof render> | undefined;
  let connection: Awaited<ReturnType<typeof connectTestManagerMcp>> | undefined;

  function git(args: string[], input?: string): string {
    return execFileSync('git', args, { cwd, input, encoding: 'utf8', stdio: 'pipe', env: {
      ...process.env, GIT_AUTHOR_NAME: 'Manager Test', GIT_AUTHOR_EMAIL: 'manager@example.test',
      GIT_COMMITTER_NAME: 'Manager Test', GIT_COMMITTER_EMAIL: 'manager@example.test',
    } }).trim();
  }

  function configure(disabled?: NotificationKind, mode: 'auto' | 'approve' = 'approve', completedOnly = false): void {
    writeFileSync(join(cwd, '.takt', 'config.yaml'), [
      'provider: mock', 'language: en', 'branch_name_strategy: romaji', 'manager:',
      '  auto_run: false', '  workflows: [safe]', `  main_merge: ${mode}`,
      ...((disabled === undefined && !completedOnly) ? [] : ['  notifications:',
        ...(disabled === undefined ? [] : [`    ${disabled}: false`]),
        ...(completedOnly ? ['    awaiting_merge: false'] : [])]),
    ].join('\n'));
    invalidateResolvedConfigCache(cwd);
  }

  beforeEach(async () => {
    vi.spyOn(goalPr, 'prepareGoalPullRequest').mockResolvedValue({ number: 1950, url: 'https://github.com/example/project/pull/1950' });
    vi.mocked(ensureDaemon).mockReset().mockResolvedValue(undefined);
    resetScenario();
    vi.stubEnv('COLUMNS', '100');
    vi.stubEnv('LINES', '24');
    vi.stubEnv('TAKT_NOTIFY_WEBHOOK', undefined);
    const temporaryRoot = join(process.cwd(), '.tmp');
    mkdirSync(temporaryRoot, { recursive: true });
    cwd = realpathSync(mkdtempSync(join(temporaryRoot, 'manager-questions-')));
    const globalDirectory = join(cwd, '.takt', 'global-config');
    mkdirSync(globalDirectory, { recursive: true });
    vi.stubEnv('TAKT_CONFIG_DIR', globalDirectory);
    git(['init', '--initial-branch=main']);
    git(['remote', 'add', 'origin', cwd]);
    git(['config', 'user.name', 'Manager Test']);
    git(['config', 'user.email', 'manager@example.test']);
    const tree = git(['hash-object', '-w', '-t', 'tree', '--stdin'], '');
    const sha = git(['commit-tree', tree, '-m', 'manager questions fixture']);
    git(['update-ref', 'refs/heads/main', sha]);
    git(['symbolic-ref', 'HEAD', 'refs/heads/human/work']);
    git(['update-ref', 'refs/heads/human/work', sha]);
    git(['update-ref', `refs/heads/${goalRecord().branch}`, sha]);
    mkdirSync(join(cwd, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(cwd, '.takt', 'workflows', 'safe.yaml'), [
      'name: safe', 'description: question fixture', 'max_steps: 2', 'initial_step: work', 'steps:',
      '  - name: work', '    instruction: "{task}"', '    rules:',
      '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'));
    configure();
    await new GoalStore(cwd).create(goalRecord());
    responseStatus = 200;
    requests = [];
    http = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        let payload: { text: string };
        try { payload = z.object({ text: z.string() }).parse(JSON.parse(body)); }
        catch { response.writeHead(400); response.end('Expected JSON with a text field'); return; }
        requests.push({ method: request.method, contentType: request.headers['content-type'], text: payload.text });
        if (responseStatus === 0) { request.socket.destroy(); return; }
        response.writeHead(responseStatus);
        response.end(responseStatus === 200 ? 'ok' : 'unavailable');
      });
    });
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(0, '127.0.0.1', resolve);
    });
    const address = http.address();
    if (address === null || typeof address === 'string') throw new Error('Expected a local HTTP port');
    webhook = `http://127.0.0.1:${address.port}/services/test-webhook`;
    vi.stubEnv('TAKT_NOTIFY_WEBHOOK', webhook);
    const server = createTaktMcpServer({}, { toolSet: 'manager', allowedProjectRoot: cwd });
    client = new Client({ name: 'manager-question-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closeMcp = async () => { try { await client.close(); } finally { await server.close(); } };
  });

  afterEach(async () => {
    app?.unmount();
    app = undefined;
    cleanup();
    try { await session?.dispose(); }
    finally {
      session = undefined;
      try { await connection?.dispose(); }
      finally {
        connection = undefined;
        try { await closeMcp(); }
        finally {
          await new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
          vi.unstubAllEnvs();
          vi.restoreAllMocks();
          vi.mocked(crypto.randomUUID).mockReset().mockImplementation((await vi.importActual<typeof import('node:crypto')>('node:crypto')).randomUUID);
          resetScenario();
          invalidateGlobalConfigCache();
          invalidateResolvedConfigCache(cwd);
          rmSync(cwd, { recursive: true, force: true });
        }
      }
    }
  });

  async function invoke(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: { cwd, goalId, ...args } });
    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    return JSON.parse(firstTextContent(result.content)) as Record<string, unknown>;
  }

  async function ask(input: Record<string, unknown> = askedQuestion) {
    const result = await invoke('takt_ask_goal_question', input);
    const questionId = z.string().min(1).parse(result.questionId);
    return questionSchema.parse((await invoke('takt_get_goal_question', { questionId })).question);
  }

  async function askStandaloneQuestion(directory: string) {
    const result = await client.callTool({ name: 'takt_ask_standalone_question', arguments: { cwd: directory, ...askedQuestion } });
    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    const { questionId } = z.object({ questionId: z.uuid() }).parse(JSON.parse(firstTextContent(result.content)));
    return new StandaloneInquiryStore(process.env.TAKT_CONFIG_DIR!, { kind: 'repository', repositoryDirectory: cwd }).get(questionId);
  }

  it.each(['ja', 'en'] as const)('sends a standalone question using the selected repository notification policy and %s language', async (language) => {
    configure('question');
    const selected = join(cwd, 'second-repository');
    mkdirSync(join(selected, '.takt'), { recursive: true });
    initializeGitFixture(selected, []);
    writeFileSync(join(selected, '.takt', 'config.yaml'), `provider: mock\nlanguage: ${language}\nmanager:\n  auto_run: false\n  notifications:\n    question: true\n`);
    const workspace = await createWorkspace({ globalConfigDirectory: process.env.TAKT_CONFIG_DIR!, name: '通知の担当', repositoryDirectories: [cwd, selected] });
    const nested = join(selected, 'nested');
    mkdirSync(nested);
    try {
      const result = await client.callTool({ name: 'takt_ask_standalone_question', arguments: { cwd: nested, ...askedQuestion } });
      expect(result.isError, firstTextContent(result.content)).not.toBe(true);
      const { questionId } = z.object({ questionId: z.uuid() }).parse(JSON.parse(firstTextContent(result.content)));
      const question = await new StandaloneInquiryStore(process.env.TAKT_CONFIG_DIR!, { kind: 'workspace', workspaceId: workspace.id }).get(questionId);
      expect(question).toMatchObject({ ...askedQuestion, status: 'pending', operation: { cwd: selected } });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ method: 'POST', contentType: 'application/json' });
      const text = requests[0]!.text;
      expect(text.split('\n')).toEqual([
        `*Manager｜${getLabel('manager.slack.inquiryStatus.human', language)} · second-repository · ${askedQuestion.body}*`,
        '',
        `*${getLabel('manager.slack.decision', language)}*`,
        askedQuestion.body,
        '',
        `*${getLabel('manager.answerRecommendation', language)}*`,
        askedQuestion.recommendation,
        '',
        `*${getLabel('manager.answerOptions', language)}*`,
        language === 'ja' ? '1. CSV（推奨）' : '1. CSV (recommended)',
        '2. JSON',
        '',
        getLabel('manager.notificationAnswer', language),
        getLabel('manager.slack.inquiryId', language, { id: questionId }),
      ]);
      expect(text).not.toContain(goalId);
    } finally { invalidateResolvedConfigCache(selected); }
  });

  it.each(['disabled', 'no URL'] as const)('saves a standalone question without a webhook POST when notifications are %s', async (condition) => {
    if (condition === 'disabled') configure('question');
    else vi.stubEnv('TAKT_NOTIFY_WEBHOOK', undefined);
    const question = await askStandaloneQuestion(cwd);
    expect(question).toMatchObject({ ...askedQuestion, status: 'pending' });
    expect(requests).toEqual([]);
    expect((await readManagerTestDisplay(cwd)).questions).toEqual([expect.objectContaining({ goalId: null, question: expect.objectContaining({ id: question.id }) })]);
  });

  it.each(['HTTP error', 'connection error'] as const)('returns a saved standalone question and logs a webhook %s', async (failure) => {
    responseStatus = failure === 'HTTP error' ? 503 : 0;
    const stderr = vi.spyOn(process.stderr, 'write');
    const question = await askStandaloneQuestion(cwd);
    expect(question.status).toBe('pending');
    expect(requests).toHaveLength(1);
    expect(stderr).toHaveBeenCalledWith(failure === 'HTTP error'
      ? `Slack webhook failed: HTTP 503 ${RUNNING_VERSION_NOTE}\n` : `Slack webhook connection failed ${RUNNING_VERSION_NOTE}\n`);
    expect(stderr.mock.calls.flat().join('')).not.toContain(webhook);
    expect((await readManagerTestDisplay(cwd)).questions).toEqual([expect.objectContaining({ goalId: null, question: expect.objectContaining({ id: question.id }) })]);
  });

  async function enqueue(workKey?: string) {
    return client.callTool({ name: 'takt_enqueue_goal_task', arguments: {
      cwd, goalId, task: 'Implement output validation', purpose: '出力を検証する', workflow: 'safe',
      ...(workKey === undefined ? {} : { workKey }),
    } });
  }

  async function mountManager(): Promise<void> {
    connection = await connectTestManagerMcp(cwd);
    const plan = createManagerConversationPlan(cwd, {});
    session = new ManagerServiceClient({ cwd,
      plan: { ...plan, ctx: { ...plan.ctx, mcpServers: connection.servers } } });
    await session.ready;
    app = render(createElement(ManagerView, { cwd, lang: 'en', client: session, assignment: { kind: 'repository', repositoryDirectory: cwd, repositoryDirectories: [cwd] }, initialDiagnostics: [], onExit: vi.fn() }));
    await vi.waitFor(() => expect(app!.lastFrame()?.replaceAll('\n', '')).toContain(basename(cwd)));
  }

  async function send(text: string): Promise<void> {
    app!.stdin.write(text);
    await vi.waitFor(() => expect(app!.lastFrame()).toContain(text));
    app!.stdin.write('\r');
  }

  it('saves optional question fields and reads the same question using the returned ID', async () => {
    const question = await ask();
    expect(question).toMatchObject({ ...askedQuestion, status: 'pending' });
    const stored = await invoke('takt_get_goal');
    expect(stored.goal).toMatchObject({ questions: [question] });
    const minimal = await ask({ body: '保存先はどこですか' });
    expect(minimal).toMatchObject({ body: '保存先はどこですか', status: 'pending' });
    expect(minimal.id).not.toBe(question.id);
  });

  it('preserves an existing question when the next generated ID collides', async () => {
    const collision = '650e8400-e29b-41d4-a716-446655440001';
    vi.mocked(crypto.randomUUID).mockReturnValue(collision);
    const existing = await ask({ body: '保存先はどこですか' });
    expect(existing.id).toBe(collision);
    const actual = await vi.importActual<typeof import('node:crypto')>('node:crypto');
    vi.mocked(crypto.randomUUID).mockImplementation(actual.randomUUID);
    // ロック・一時ファイルもIDを生成するため、衝突を有限の列で与える。
    for (let index = 0; index < 32; index += 1) vi.mocked(crypto.randomUUID).mockReturnValueOnce(collision);

    const result = await client.callTool({ name: 'takt_ask_goal_question', arguments: { cwd, goalId, ...askedQuestion } });

    expect(questionSchema.parse((await invoke('takt_get_goal_question', { questionId: existing.id })).question)).toEqual(existing);
    if (result.isError !== true) {
      const created = z.object({ questionId: z.string() }).parse(JSON.parse(firstTextContent(result.content)));
      expect(created.questionId).not.toBe(existing.id);
      expect((await invoke('takt_get_goal_question', { questionId: created.questionId })).question).toMatchObject(askedQuestion);
    }
  });

  it('allows manager-selected work while a question remains pending', async () => {
    const question = await ask();
    expect((await enqueue('export')).isError).not.toBe(true);
    expect(new TaskRunner(cwd).listPendingTaskItems()).toHaveLength(1);
    expect((await invoke('takt_get_goal_question', { questionId: question.id })).question).toMatchObject({ status: 'pending' });
  });

  it('withdraws a question, retains it in the list and allows its dependent work', async () => {
    const question = await ask();
    await invoke('takt_withdraw_goal_question', { questionId: question.id });
    const list = z.object({ questions: z.array(questionSchema) }).parse(await invoke('takt_list_goal_questions'));
    expect(list.questions).toEqual([expect.objectContaining({ id: question.id, status: 'withdrawn' })]);
    expect((await enqueue('export')).isError).not.toBe(true);
  });

  it('exposes the manager question and notification tools while preserving the read-only tool set', async () => {
    const added = ['takt_ask_goal_question', 'takt_list_goal_questions', 'takt_get_goal_question', 'takt_withdraw_goal_question', 'takt_notify_goal'];
    const names = (await client.listTools()).tools.map(({ name }) => name).sort();
    // The manager tool set also serves the read aliases kept for the fork's MCP clients (item 201);
    // they are added to the exact list, and stay out of TAKT_MCP_MANAGER_TOOL_NAMES.
    expect(names).toEqual([
      ...TAKT_MCP_MANAGER_TOOL_NAMES.filter((name) => name !== 'takt_wait_command'),
      'takt_list_goal_registration_proposals', 'takt_get_goal_registration_proposal',
    ].sort());
    expect(names).toEqual(expect.arrayContaining(added));
    const server = createTaktMcpServer({}, { toolSet: 'read-only', allowedProjectRoot: cwd });
    const reader = new Client({ name: 'question-read-only-test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b);
      await reader.connect(a);
      expect((await reader.listTools()).tools.map(({ name }) => name).sort()).toEqual([
        'takt_list_tasks', 'takt_get_run', 'takt_list_goals', 'takt_get_goal', 'takt_list_goal_proposals',
        'takt_get_goal_proposal',
      ].sort());
    } finally { try { await reader.close(); } finally { await server.close(); } }
  });

  it('sends a question as a Slack text POST and persists its goal event without exposing the webhook', async () => {
    const question = await ask();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: 'POST', contentType: 'application/json' });
    for (const value of [goalRecord().objective, askedQuestion.body, 'CSV', 'JSON']) expect(requests[0]!.text).toContain(value);
    expect(requests[0]!.text.split('\n')[0]).toContain(basename(cwd));
    expectAnswerSelectionGuidance(requests[0]!.text, question.id);
    expect(requests[0]!.text).not.toContain(goalId);
    expect(requests[0]!.text).not.toContain(goalId.slice(0, 8));
    const displayed = await readManagerTestDisplay(cwd);
    expect(displayed.events).toEqual([]);
    expect(displayed.questions).toEqual([expect.objectContaining({ question: expect.objectContaining(question) })]);
    expect(JSON.stringify((await invoke('takt_get_goal')).goal)).not.toContain(webhook);
    expect(JSON.stringify(displayed)).not.toContain(webhook);
  });

  it('delivers Slack from the host-connected manager MCP child process', async () => {
    await mountManager();

    const result = await connection!.client.callTool({ name: 'takt_ask_goal_question', arguments: { cwd, goalId, ...askedQuestion } });

    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    const created = z.object({ questionId: z.string().min(1) }).parse(JSON.parse(firstTextContent(result.content)));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: 'POST', contentType: 'application/json' });
    expectAnswerSelectionGuidance(requests[0]!.text, created.questionId);
    expect(requests[0]!.text).toContain(askedQuestion.body);
    expect((await invoke('takt_get_goal_question', { questionId: created.questionId })).question)
      .toMatchObject({ ...askedQuestion, id: created.questionId, status: 'pending' });
  }, 30_000);

  it.each([
    { kind: 'blocked' as const, language: 'ja' as const }, { kind: 'blocked' as const, language: 'en' as const },
    { kind: 'custom' as const, language: 'ja' as const }, { kind: 'custom' as const, language: 'en' as const },
  ])('sends $kind notifications with severity from the MCP tool to Slack and the $language TUI', async ({ kind, language }) => {
    writeFileSync(join(cwd, '.takt', 'config.yaml'), `provider: mock\nlanguage: ${language}\nmanager:\n  auto_run: false\n`);
    invalidateResolvedConfigCache(cwd);
    const body = 'warning';
    await invoke('takt_notify_goal', { kind, body, severity: 'warning' });
    expect(requests).toHaveLength(1);
    const severity = language === 'ja' ? '重要度: 警告' : 'Severity: Warning';
    expect(requests[0]!.text.split('\n')).toContain(body);
    expect(requests[0]!.text.split('\n')[1]).toBe(severity);
    expect(requests[0]!.text).not.toContain(goalId.slice(0, 8));
    const saved = await new GoalStore(cwd).get(goalId);
    expect(saved.notifications).toEqual([expect.objectContaining({ kind, body, severity: 'warning' })]);
    const display = await readManagerTestDisplay(cwd, language);
    expect(display.events).toHaveLength(1);
    expect(display.events[0]!.message.split('\n')).toContain(body);
    expect(display.events[0]!.message.split('\n')[2]).toBe(severity);
  });

  it('persists question state for the inquiry menu without sending Slack when the webhook is unset', async () => {
    vi.stubEnv('TAKT_NOTIFY_WEBHOOK', undefined);
    const question = await ask();
    expect(question.status).toBe('pending');
    expect(requests).toEqual([]);
    const display = await readManagerTestDisplay(cwd);
    expect(display.events).toEqual([]);
    expect(display.questions).toEqual([expect.objectContaining({ question: expect.objectContaining(question) })]);
  });

  it.each(['HTTP error', 'connection error'] as const)('keeps the question usable and work running while reporting a Slack %s to stderr', async (failure) => {
    responseStatus = failure === 'HTTP error' ? 503 : 0;
    const stderr = vi.spyOn(process.stderr, 'write');
    const question = await ask();
    expect(question.status).toBe('pending');
    expect(requests).toHaveLength(1);
    expectAnswerSelectionGuidance(requests[0]!.text, question.id);
    expect(stderr).toHaveBeenCalledWith(failure === 'HTTP error'
      ? `Slack webhook failed: HTTP 503 ${RUNNING_VERSION_NOTE}\n` : `Slack webhook connection failed ${RUNNING_VERSION_NOTE}\n`);
    expect(stderr.mock.calls.flat().join('')).not.toContain(webhook);
    const display = await readManagerTestDisplay(cwd);
    expect(display.questions).toEqual([expect.objectContaining({ goalId, question: expect.objectContaining(question) })]);
    expect(display.events).toEqual([]);
    expect(JSON.stringify(display)).not.toContain(webhook);
    expect((await enqueue('export')).isError).not.toBe(true);
    expect(new TaskRunner(cwd).listPendingTaskItems()).toHaveLength(1);
    await invoke('takt_withdraw_goal_question', { questionId: question.id });
    expect((await invoke('takt_get_goal_question', { questionId: question.id })).question).toMatchObject({ status: 'withdrawn' });
  });

  it('disables question notifications while retaining questions, manager-selected work and other notification kinds', async () => {
    configure('question');
    const question = await ask();
    expect(question.status).toBe('pending');
    expect(requests).toEqual([]);
    expect((await readManagerTestDisplay(cwd)).events).toEqual([]);
    expect((await enqueue('export')).isError).not.toBe(true);
    expect(new TaskRunner(cwd).listPendingTaskItems()).toHaveLength(1);
    expect((await invoke('takt_get_goal_question', { questionId: question.id })).question).toMatchObject({ status: 'pending' });
    await invoke('takt_notify_goal', { kind: 'custom', body: '独立した通知', severity: 'info' });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.text).toContain('独立した通知');
  });

  async function produce(kind: NotificationKind): Promise<void> {
    if (kind === 'question') { await ask(); return; }
    if (kind === 'blocked' || kind === 'custom') {
      await invoke('takt_notify_goal', { kind, body: `${kind} fixture notice`, severity: 'info' });
      return;
    }
    const branch = goalRecord().branch;
    const blob = git(['hash-object', '-w', '--stdin'], 'validated output\n');
    const tree = git(['mktree'], `100644 blob ${blob}\toutput.txt\n`);
    const sha = git(['commit-tree', tree, '-p', branch, '-m', 'completed work fixture']);
    if (kind === 'progress') {
      const source = 'takt/question-fixture-work';
      git(['update-ref', `refs/heads/${source}`, sha]);
      const runner = new TaskRunner(cwd);
      const added = runner.addTask('validated work', { workflow: 'safe', worktree: false,
        goal_id: goalId, goal_purpose: '出力の検証', branch: source });
      const claimed = runner.claimNextTasks(1)[0]!;
      const task = runner.updateRunningTaskExecution(claimed.name, { runSlug: 'question-fixture-run', branch: source });
      const completion = { success: true, interrupted: false, branch: source, sha };
      runner.completeTask({ task, success: true, branch: source, completion, response: 'validated',
        executionLog: [], startedAt: '2026-10-08T00:00:00Z', completedAt: '2026-10-08T00:01:00Z' });
      expect(await invoke('takt_merge_goal_task', { taskName: added.name, expectedSha: sha })).toMatchObject({ status: 'merged' });
    } else {
      git(['update-ref', `refs/heads/${branch}`, sha]);
      expect(await invoke('takt_complete_goal', { expectedSha: sha, summary: '出力の検証が完了しました' })).toMatchObject({ status: 'awaiting_merge' });
      if (kind === 'completed') {
        git(['update-ref', 'refs/heads/main', sha]);
        expect(await invoke('takt_check_goal_completion')).toMatchObject({ included: true });
      }
    }
  }

  it.each(['progress', 'awaiting_merge', 'completed'] as const)('notifies Slack and the persisted TUI event after actual %s work', async (kind) => {
    configure(undefined, kind === 'completed' ? 'auto' : 'approve', kind === 'completed');
    await produce(kind);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.text).toContain(goalRecord().objective);
    expect(requests[0]!.text.split('\n')[0]).toContain(basename(cwd));
    expect(requests[0]!.text).not.toContain(goalId);
    expect(requests[0]!.text).not.toContain(goalId.slice(0, 8));
    const saved = await new GoalStore(cwd).get(goalId);
    expect(saved.notifications?.map((notification) => notification.kind)).toEqual([kind]);
    const display = await readManagerTestDisplay(cwd);
    expect(display.events).toHaveLength(1);
    expect(display.events).toContainEqual({
      id: JSON.stringify([cwd, goalId, 'notification', saved.notifications![0]!.id]),
      message: formatGoalNotification(saved, saved.notifications![0]!, 'en', basename(cwd), 'tui'),
    });
    if (kind === 'awaiting_merge') {
      expect(requests[0]!.text).toContain(getLabel('manager.slack.prPublished', 'en'));
      expect(requests[0]!.text).toContain(getLabel('manager.slack.prFinishingPending', 'en'));
      expect(saved.pullRequest).toBeDefined();
      expect(requests[0]!.text).toContain(saved.pullRequest!.url);
    }
    if (kind === 'progress') {
      expect(saved.workLog).toHaveLength(1);
      expect(saved.workLog[0]!.summary).toContain('Integrated');
      expect(requests[0]!.text).toContain('出力の検証');
    }
  });

  it.each(kinds)('disables only %s notification delivery while preserving the underlying operation', async (kind) => {
    configure(kind, kind === 'completed' ? 'auto' : 'approve', kind === 'completed');
    await produce(kind);
    expect(requests).toEqual([]);
    const saved = await new GoalStore(cwd).get(goalId);
    expect(saved.notifications).toBeUndefined();
    expect((await readManagerTestDisplay(cwd)).events).toEqual([]);
    const goal = (await invoke('takt_get_goal')).goal;
    if (kind === 'question') expect(goal).toMatchObject({ questions: [expect.objectContaining({ status: 'pending' })] });
    else if (kind === 'progress') {
      expect(saved.workLog).toHaveLength(1);
      const taskSha = git(['rev-parse', 'takt/question-fixture-work']);
      expect(git(['merge-base', '--is-ancestor', taskSha, goalRecord().branch])).toBe('');
    }
    else if (kind === 'completed' || kind === 'awaiting_merge') expect(goal).toMatchObject({ status: kind });
    await invoke('takt_notify_goal', { kind: kind === 'custom' ? 'blocked' : 'custom', body: '別種類の通知', severity: 'info' });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.text).toContain('別種類の通知');
  });

  it('notifies awaiting merge and then completion only after the human merge is included', async () => {
    await produce('awaiting_merge');
    expect(requests).toHaveLength(1);
    const check = await invoke('takt_check_goal_completion');
    expect(check.included).toBe(false);
    expect(requests).toHaveLength(1);
    git(['update-ref', 'refs/heads/main', git(['rev-parse', goalRecord().branch])]);
    await invoke('takt_check_goal_completion');
    expect((await new GoalStore(cwd).get(goalId)).status).toBe('completed');
    expect(requests).toHaveLength(2);
    const saved = z.object({ items: z.array(z.object({ kind: z.string() })) }).parse(await invoke('takt_get_goal', { path: 'notifications' }));
    expect(saved.items.map((notification) => notification.kind)).toEqual(['awaiting_merge', 'completed']);
  });

  it('does not send a success notification when the reviewed SHA changed', async () => {
    const oldSha = git(['rev-parse', goalRecord().branch]);
    const nextSha = git(['commit-tree', `${oldSha}^{tree}`, '-p', oldSha, '-m', 'changed goal']);
    git(['update-ref', `refs/heads/${goalRecord().branch}`, nextSha]);
    const result = await client.callTool({ name: 'takt_complete_goal', arguments: { cwd, goalId,
      expectedSha: oldSha, summary: 'obsolete review' } });
    expect(result.isError).toBe(true);
    expect((await new GoalStore(cwd).get(goalId)).status).toBe('created');
    expect(requests).toEqual([]);
    expect((await readManagerTestDisplay(cwd)).events).toEqual([]);
  });

  it('publishes a conflicting goal as a PR under auto and waits for the merge task', async () => {
    configure(undefined, 'auto');
    const base = git(['rev-parse', 'main']);
    for (const branch of ['main', goalRecord().branch]) {
      const blob = git(['hash-object', '-w', '--stdin'], `content for ${branch}\n`);
      const tree = git(['mktree'], `100644 blob ${blob}\toutput.txt\n`);
      const sha = git(['commit-tree', tree, '-p', base, '-m', `conflicting ${branch}`]);
      git(['update-ref', `refs/heads/${branch}`, sha]);
    }

    const result = await invoke('takt_complete_goal', {
      expectedSha: git(['rev-parse', goalRecord().branch]), summary: 'reviewed conflicting work',
    });

    expect(result).toMatchObject({ status: 'awaiting_merge' });
    expect((await new GoalStore(cwd).get(goalId)).status).toBe('awaiting_merge');
    expect(requests).toHaveLength(1);
    expect((await readManagerTestDisplay(cwd)).events).toHaveLength(1);
  });

  it('records a free-text TUI answer without treating an AI self-report as a human operation', async () => {
    const question = await ask({ body: '出力先のパスを教えてください' });
    const answer = '/tmp/customer export';
    setMockScenario([{ persona: 'manager', status: 'done', content: JSON.stringify({ message: `回答済み: ${question.id} ${answer}`, summary: null }) }]);
    await mountManager();
    await send('質問の内容を確認してください');
    await vi.waitFor(() => expect(app!.lastFrame()).toContain('回答済み:'), { timeout: 30_000 });
    expect((await invoke('takt_get_goal_question', { questionId: question.id })).question).toMatchObject({ status: 'pending' });
    expect(new TaskRunner(cwd).listTaskStateItems()).toEqual([]);
    expect(ensureDaemon).not.toHaveBeenCalled();
    let finishAutoRun!: () => void;
    const autoRunCompletion = new Promise<void>((resolve) => { finishAutoRun = resolve; });
    const ensureRun = vi.spyOn(autoRun, 'ensureManagerRun').mockImplementationOnce(() => autoRunCompletion);
    try {
      await vi.waitFor(() => expect(app!.lastFrame()).not.toContain('Working'));
      app!.stdin.write('\x12');
      await vi.waitFor(() => {
        const lists = app!.lastFrame()?.match(/╭[^\n]*\n[\s\S]*?╰[^\n]*/gu) ?? [];
        expect(lists.some((box) => box.includes(question.body) && /↑|↓/u.test(box) && /Enter/u.test(box) && /Esc/u.test(box))).toBe(true);
      });
      app!.stdin.write('\r');
      await vi.waitFor(() => expect(app!.lastFrame()).toContain('Enter your answer'));
      await send(answer);
      await vi.waitFor(async () => {
        expect((await invoke('takt_get_goal_question', { questionId: question.id })).question)
          .toMatchObject({ status: 'answered', answer: { text: answer, source: 'tui' } });
      }, { timeout: 30_000 });
      expect(ensureRun).toHaveBeenCalledExactlyOnceWith(cwd);
      expect(ensureDaemon).not.toHaveBeenCalled();
      expect(app!.lastFrame()).not.toContain('Answer saved');
      expect(readManagerEvents(cwd).map(({ event }) => event)).toEqual([expect.objectContaining({
        kind: 'answer', goalId, questionId: question.id, answer: { text: answer, source: 'tui', answeredBy: 'human', answeredAt: expect.any(String) },
      })]);
    } finally { finishAutoRun(); }
    await vi.waitFor(() => expect(app!.lastFrame()).toContain('Answer saved'));
    expect(new TaskRunner(cwd).listTaskStateItems()).toEqual([]);
    const pending = await ask({ body: '通知の宛先はどこですか' });
    const withdrawn = await ask({ body: '不要になった確認' });
    await invoke('takt_withdraw_goal_question', { questionId: withdrawn.id });
    const list = z.object({ questions: z.array(questionSchema) }).parse(await invoke('takt_list_goal_questions'));
    expect(list.questions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: question.id, status: 'answered', answer: { text: answer, source: 'tui', answeredAt: expect.any(String) } }),
      expect.objectContaining({ id: pending.id, status: 'pending' }),
      expect.objectContaining({ id: withdrawn.id, status: 'withdrawn' }),
    ]));
  });

  it('shows new notifications in the same mounted TUI without replaying saved notifications on reopening', async () => {
    const first = ['保存済みの進捗', '保存済みの確認事項', '保存済みの次の作業', '保存済みの詳細末尾'];
    const second = ['新着の停止理由', '新着の確認事項', '新着の次の作業', '新着の詳細末尾'];
    const project = basename(cwd);
    const status = [getLabel('manager.assignmentHeading', 'en', { name: project }),
      getLabel('manager.counts', 'en', { goals: '1', awaiting: '0', questions: '0' })].join(' | ');
    const customHeading = getLabel('manager.notificationHeadings.custom', 'en', { project });
    const blockedHeading = getLabel('manager.notificationHeadings.blocked', 'en', { project });
    const goalLine = getLabel('manager.notificationGoal', 'en', { objective: goalRecord().objective, id: goalId.slice(0, 8) });
    await invoke('takt_notify_goal', { kind: 'custom', body: first.join('\n'), severity: 'info' });
    const saved = await new GoalStore(cwd).get(goalId);
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(Date.parse(saved.notifications![0]!.recordedAt)));
    await mountManager();
    await vi.waitFor(() => {
      const frame = app!.lastFrame()!;
      expect(frame.split('\n').at(-1)).toBe(status);
      expect(frame).not.toContain('Working');
      for (const line of first) expect(frame).not.toContain(line);
      expect(frame).not.toContain(customHeading);
    });
    await invoke('takt_notify_goal', { kind: 'blocked', body: second.join('\n'), severity: 'warning' });
    setMockScenario([{ persona: 'manager', status: 'done', content: JSON.stringify({ message: '状況を確認しました', summary: null }) }]);
    await send('状況を教えてください');
    await vi.waitFor(() => {
      const frame = app!.lastFrame()!;
      const text = frame.replace(/\s+/gu, ' ');
      expect(text).toContain(blockedHeading);
      expect(text).toContain(goalLine);
      expect(text).toContain(getLabel('manager.notificationSeverity', 'en', {
        severity: getLabel('manager.notificationSeverities.warning', 'en'),
      }));
      for (const line of second.slice(0, 3)) expect(frame).toContain(line);
      expect(frame).not.toContain(second[3]);
      expect(text).toContain(getLabel('manager.notificationDigestHint', 'en'));
      expect(text).toContain(getLabel('manager.notificationBlockedAction', 'en', { project }));
      for (const line of first) expect(frame).not.toContain(line);
      expect(frame).not.toContain(customHeading);
      expect(frame).toContain('状況を確認しました');
      expect(frame).not.toContain('Working');
    }, { timeout: 10000 });
    app!.unmount();
    const options = session!.options;
    await session!.dispose();
    session = new ManagerServiceClient(options);
    await session.ready;
    app = render(createElement(ManagerView, { cwd, lang: 'en', client: session!, assignment: { kind: 'repository', repositoryDirectory: cwd, repositoryDirectories: [cwd] }, initialDiagnostics: [], onExit: vi.fn() }));
    await vi.waitFor(() => {
      const frame = app!.lastFrame()!;
      expect(frame.split('\n').at(-1)).toBe(status);
      expect(frame).not.toContain('Working');
      for (const line of [...first, ...second]) expect(frame).not.toContain(line);
      expect(frame).not.toContain(customHeading);
      expect(frame).not.toContain(blockedHeading);
    });
  }, 30_000);
});

describe('default stdio manager runtime assignment candidates', () => {
  let root: string;
  let cwd: string;
  let originalCwd: string;
  let originalArgv: string[];
  let client: Client | undefined;
  let transport: { close: () => Promise<void> } | undefined;

  function git(args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  }

  function writeProjectRuntimeAssignments(candidates: string[]): void {
    writeFileSync(join(cwd, '.takt', 'config.yaml'), [
      'language: en', 'branch_name_strategy: romaji', 'base_branch: main',
      'manager:', '  auto_run: false', '  workflows: [safe]', '  runtime_assignments:',
      ...candidates.map((name) => `    - ${name}`),
    ].join('\n'));
    writeFileSync(join(cwd, '.takt', 'runtime.yaml'), stringifyYaml({
      version: 1,
      provider: {
        defaults: { profile: 'base' },
        profiles: {
          base: { provider: 'mock', model: 'base-model' },
          localFast: { provider: 'mock', model: 'local-fast-model' },
          localSlow: { provider: 'mock', model: 'local-slow-model' },
        },
        targets: { internal_agents: { selector: { profile: 'base' } } },
        assignments: {
          'local-fast': { defaults: { profile: 'localFast' } },
          'local-slow': { defaults: { profile: 'localSlow' } },
        },
      },
    }));
    invalidateResolvedConfigCache(cwd);
  }

  async function connectThroughDefaultStdio(): Promise<Client> {
    const reader = new Client({ name: 'default-stdio-runtime-assignment-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    stdioTransport.mockImplementationOnce(function StdioServerTransport() {
      return serverTransport;
    });
    await connectTaktMcpServerToStdio();
    await reader.connect(clientTransport);
    client = reader;
    transport = serverTransport;
    return reader;
  }

  async function enqueue(reader: Client, extra: Record<string, unknown> = {}) {
    return reader.callTool({ name: 'takt_enqueue_goal_task', arguments: {
      cwd, goalId, purpose: '入力検証を追加する', task: 'input-validation', workflow: 'safe', ...extra,
    } });
  }

  function pendingTaskNames(): string[] {
    return new TaskRunner(cwd).listPendingTaskItems().map(({ name }) => name);
  }

  beforeEach(async () => {
    originalCwd = process.cwd();
    originalArgv = [...process.argv];
    vi.mocked(ensureDaemon).mockReset().mockResolvedValue(undefined);
    vi.spyOn(autoRun, 'ensureManagerRun').mockResolvedValue(undefined);
    root = realpathSync(mkdtempSync(join(process.cwd(), '.tmp', 'default-stdio-runtime-')));
    cwd = join(root, 'project');
    mkdirSync(cwd, { recursive: true });
    initializeGitFixture(cwd, []);
    mkdirSync(join(cwd, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(cwd, '.takt', 'workflows', 'safe.yaml'), [
      'name: safe', 'description: stdio runtime fixture', 'max_steps: 2', 'initial_step: work', 'steps:',
      '  - name: work', '    instruction: "{task}"', '    rules:',
      '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'));
    const sha = git(['-c', 'user.name=TAKT test', '-c', 'user.email=takt-test@example.invalid', 'commit-tree', 'HEAD^{tree}', '-m', 'stdio runtime fixture base']);
    git(['branch', '-f', goalRecord().branch, sha]);
    await new GoalStore(cwd).create(goalRecord());
  });

  afterEach(async () => {
    try { await client?.close(); }
    finally {
      await transport?.close();
      client = undefined;
      transport = undefined;
      process.chdir(originalCwd);
      process.argv = originalArgv;
      stdioTransport.mockReset();
      vi.restoreAllMocks();
      invalidateResolvedConfigCache(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('lists the intersection of manager and runtime assignments through the default stdio launch', async () => {
    writeProjectRuntimeAssignments(['local-fast']);
    process.chdir(cwd);
    process.argv = originalArgv.slice(0, 2);
    const reader = await connectThroughDefaultStdio();
    const result = await reader.callTool({ name: 'takt_list_runtime_assignments', arguments: { cwd } });
    expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    expect(JSON.parse(firstTextContent(result.content)).runtimeAssignments).toEqual([{ name: 'local-fast' }]);
    expect(pendingTaskNames()).toEqual([]);
  });

  it('rejects a runtime assignment outside the resolved candidates through the default stdio launch', async () => {
    writeProjectRuntimeAssignments(['local-fast']);
    process.chdir(cwd);
    process.argv = originalArgv.slice(0, 2);
    const reader = await connectThroughDefaultStdio();
    const result = await enqueue(reader, { workKey: 'outside-default-stdio', runtimeAssignment: 'local-slow' });
    expect(result.isError).toBe(true);
    const reason = firstTextContent(result.content);
    expect(reason).toContain('is not allowed for manager tasks');
    expect(reason).toContain('local-fast');
    expect(pendingTaskNames()).toEqual([]);
  });

  it('rejects an out-of-candidate runtime assignment resubmitted with an existing work key', async () => {
    writeProjectRuntimeAssignments(['local-fast']);
    process.chdir(cwd);
    process.argv = originalArgv.slice(0, 2);
    const reader = await connectThroughDefaultStdio();
    const created = await enqueue(reader, { workKey: 'repeated', runtimeAssignment: 'local-fast' });
    expect(created.isError, firstTextContent(created.content)).toBeUndefined();
    const createdName = (JSON.parse(firstTextContent(created.content)) as { taskName: string }).taskName;
    expect(pendingTaskNames()).toEqual([createdName]);

    const repeated = await enqueue(reader, { workKey: 'repeated', runtimeAssignment: 'local-slow' });
    expect(repeated.isError).toBe(true);
    const reason = firstTextContent(repeated.content);
    expect(reason).toContain('is not allowed for manager tasks');
    expect(reason).toContain('local-fast');
    expect(pendingTaskNames()).toEqual([createdName]);
  });

  it('returns the existing task on a resubmission with an allowed runtime assignment without creating a duplicate', async () => {
    writeProjectRuntimeAssignments(['local-fast']);
    process.chdir(cwd);
    process.argv = originalArgv.slice(0, 2);
    const reader = await connectThroughDefaultStdio();
    const created = await enqueue(reader, { workKey: 'allowed-repeated', runtimeAssignment: 'local-fast' });
    expect(created.isError, firstTextContent(created.content)).toBeUndefined();
    const createdName = (JSON.parse(firstTextContent(created.content)) as { taskName: string }).taskName;

    const repeated = await enqueue(reader, { workKey: 'allowed-repeated', runtimeAssignment: 'local-fast' });

    expect(repeated.isError, firstTextContent(repeated.content)).toBeUndefined();
    expect(JSON.parse(firstTextContent(repeated.content))).toMatchObject({ taskName: createdName, workflow: 'safe' });
    expect(pendingTaskNames()).toEqual([createdName]);
  });

  it('lists workflows through the default stdio launch even when runtime.yaml is malformed', async () => {
    writeProjectRuntimeAssignments(['local-fast']);
    writeFileSync(join(cwd, '.takt', 'runtime.yaml'), 'provider: [unterminated\n');
    invalidateResolvedConfigCache(cwd);
    process.chdir(cwd);
    process.argv = originalArgv.slice(0, 2);
    const reader = await connectThroughDefaultStdio();
    const result = await reader.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
    expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    expect(JSON.parse(firstTextContent(result.content)).workflows.map((workflow: { name: string }) => workflow.name)).toContain('safe');
    expect(pendingTaskNames()).toEqual([]);
  });
});

describe('standalone inquiries through a shared non-manager MCP server', () => {
  let root: string;
  let projectA: string;
  let projectB: string;
  let configDirectory: string;
  let client: Client;
  let server: ReturnType<typeof createTaktMcpServer>;

  beforeEach(() => {
    vi.spyOn(autoRun, 'ensureManagerRun').mockResolvedValue(undefined);
    configDirectory = process.env.TAKT_CONFIG_DIR!;
    const temporaryRoot = join(process.cwd(), '.tmp');
    mkdirSync(temporaryRoot, { recursive: true });
    root = realpathSync(mkdtempSync(join(temporaryRoot, 'standalone-shared-mcp-')));
    projectA = join(root, 'project-a');
    projectB = join(root, 'project-b');
    for (const directory of [projectA, projectB]) {
      mkdirSync(directory);
      initializeGitFixture(directory, []);
    }
  });

  afterEach(async () => {
    try { await client?.close(); }
    finally {
      try { await server?.close(); }
      finally {
        vi.restoreAllMocks();
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  async function connect() {
    server = createTaktMcpServer({}, { toolSet: 'all', allowedProjectRoot: root });
    client = new Client({ name: 'standalone-inquiry-shared-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
  }

  async function listInquiries(cwd: string) {
    const result = await client.callTool({ name: 'takt_list_standalone_inquiries', arguments: { cwd } });
    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    const value: Record<string, unknown> = JSON.parse(firstTextContent(result.content));
    return z.array(standaloneItemSchema).parse(value.inquiries);
  }

  it('lists, creates and withdraws the inquiries of the project given by cwd, not of the server root', async () => {
    const ownerB: InquiryOwner = { kind: 'repository', repositoryDirectory: projectB };
    const seeded = await new StandaloneInquiryStore(configDirectory, ownerB).create({ body: 'プロジェクトBの相談' }, projectB);
    await connect();

    expect((await listInquiries(projectB)).map(({ id }) => id)).toEqual([seeded.id]);
    expect(await listInquiries(projectA)).toEqual([]);

    const askResult = await client.callTool({ name: 'takt_ask_standalone_question',
      arguments: { cwd: projectA, body: 'プロジェクトAの相談' } });
    expect(askResult.isError, firstTextContent(askResult.content)).not.toBe(true);
    const questionId = z.object({ questionId: z.uuid() }).parse(JSON.parse(firstTextContent(askResult.content))).questionId;
    const ownerA: InquiryOwner = { kind: 'repository', repositoryDirectory: projectA };
    expect(await new StandaloneInquiryStore(configDirectory, ownerA).get(questionId))
      .toMatchObject({ id: questionId, status: 'pending', body: 'プロジェクトAの相談' });
    expect((await listInquiries(projectA)).map(({ id }) => id)).toEqual([questionId]);
    expect((await listInquiries(projectB)).map(({ id }) => id)).toEqual([seeded.id]);

    const withdrawResult = await client.callTool({ name: 'takt_withdraw_standalone_inquiry',
      arguments: { cwd: projectB, id: seeded.id, reason: '解決済み' } });
    expect(withdrawResult.isError, firstTextContent(withdrawResult.content)).not.toBe(true);
    expect(await listInquiries(projectB)).toEqual([]);
  });

  async function connectServer(options: NonNullable<Parameters<typeof createTaktMcpServer>[1]>) {
    server = createTaktMcpServer({}, options);
    client = new Client({ name: 'standalone-inquiry-scope-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
  }

  const connectAllowing = (allowedProjectRoot: string) => connectServer({ toolSet: 'all', allowedProjectRoot });

  function createRepository(directory: string): string {
    mkdirSync(directory, { recursive: true });
    initializeGitFixture(directory, []);
    return directory;
  }

  /** A temporary directory beside the shared parent folder, so outside every allowed root used here. */
  function createOutsideDirectory(): string {
    const directory = realpathSync(mkdtempSync(join(process.cwd(), '.tmp', 'standalone-outside-')));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    return directory;
  }

  const registeredFrom = (cwd: string) => ({ operation: { toolName: 'takt_ask_standalone_question', args: '{}', cwd } });

  const repositoryStore = (repositoryDirectory: string) =>
    new StandaloneInquiryStore(configDirectory, { kind: 'repository', repositoryDirectory });

  async function createWorkspaceStore(repositoryDirectories: readonly string[]) {
    const workspace = await createWorkspace({ globalConfigDirectory: configDirectory, name: '共有 workspace', repositoryDirectories });
    return { workspace, store: new StandaloneInquiryStore(configDirectory, { kind: 'workspace', workspaceId: workspace.id }) };
  }

  async function callStandaloneTool(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: firstTextContent(result.content) };
  }

  /** Lists, withdraws and asks with the same cwd, and expects every one of them to be refused with the message. */
  async function expectEveryStandaloneToolRefused(cwd: string, id: string, message: string) {
    const responses = {
      list: await callStandaloneTool('takt_list_standalone_inquiries', { cwd }),
      withdraw: await callStandaloneTool('takt_withdraw_standalone_inquiry', { cwd, id, reason: '不要です' }),
      ask: await callStandaloneTool('takt_ask_standalone_question', { cwd, body: '範囲の外への相談' }),
    };
    const refused = { isError: true, text: expect.stringContaining(message) };
    expect(responses).toEqual({ list: refused, withdraw: refused, ask: refused });
    return Object.values(responses);
  }

  async function askForId(cwd: string, body: string) {
    const response = await callStandaloneTool('takt_ask_standalone_question', { cwd, body });
    expect(response.isError, response.text).toBe(false);
    return z.object({ questionId: z.uuid() }).parse(JSON.parse(response.text)).questionId;
  }

  function writeGlobalConfig(content: string) {
    mkdirSync(configDirectory, { recursive: true });
    writeFileSync(join(configDirectory, 'config.yaml'), content);
    invalidateGlobalConfigCache();
    onTestFinished(() => invalidateGlobalConfigCache());
  }

  function writeProjectConfig(repositoryDirectory: string, content: string) {
    mkdirSync(join(repositoryDirectory, '.takt'), { recursive: true });
    writeFileSync(join(repositoryDirectory, '.takt', 'config.yaml'), content);
    invalidateResolvedConfigCache(repositoryDirectory);
    onTestFinished(() => invalidateResolvedConfigCache(repositoryDirectory));
  }

  // The shared test setup removes TAKT_* variables again after each test.
  const useUnusedWebhook = () => vi.stubEnv('TAKT_NOTIFY_WEBHOOK', 'https://example.invalid/unused');

  it('rejects listing, withdrawing and asking when the repository of cwd lies above the allowed root', async () => {
    const allowed = join(projectA, 'packages', 'x');
    mkdirSync(allowed, { recursive: true });
    const store = repositoryStore(projectA);
    const seeded = await store.create({ body: 'プロジェクトAの相談' });
    const before = await store.list();
    await connectAllowing(allowed);

    const responses = await expectEveryStandaloneToolRefused(allowed, seeded.id, OUTSIDE_ROOT_ERROR);

    for (const { text } of responses) expect(text).not.toContain(projectA);
    expect(await store.list()).toEqual(before);
  });

  it.each([
    'a config file link to a broken file',
    'a config file link to a valid file',
    'a .takt directory link to a valid file',
  ] as const)('rejects asking when the project configuration links outside the allowed root: %s', async (shape) => {
    const outside = createOutsideDirectory();
    const target = join(outside, 'config.yaml');
    writeFileSync(target, shape === 'a config file link to a broken file'
      ? DUPLICATE_KEY_CONFIG : 'manager:\n  notifications:\n    question: false\n');
    if (shape === 'a .takt directory link to a valid file') symlinkSync(outside, join(projectA, '.takt'));
    else {
      mkdirSync(join(projectA, '.takt'));
      symlinkSync(target, join(projectA, '.takt', 'config.yaml'));
    }
    onTestFinished(() => invalidateResolvedConfigCache(projectA));
    await connectAllowing(projectA);
    const load = vi.spyOn(projectConfig, 'loadProjectConfig');

    const response = await callStandaloneTool('takt_ask_standalone_question', { cwd: projectA, body: '設定のリンクの相談' });

    expect(response).toEqual({ isError: true, text: expect.stringContaining(OUTSIDE_CONFIG_ERROR) });
    expect(response.text).not.toContain('Configuration error');
    expect(response.text).not.toContain(CONFIG_LINE_MARKER);
    expect(await repositoryStore(projectA).list()).toEqual([]);
    expect(load.mock.calls.map(([directory]) => directory)).not.toContain(projectA);
  });

  it.each(['manager', 'all'] as const)('saves nothing when the project configuration cannot be read with %s tools', async (toolSet) => {
    writeProjectConfig(projectA, DUPLICATE_KEY_CONFIG);
    await connectServer({ toolSet, allowedProjectRoot: projectA,
      ...(toolSet === 'manager' ? { managerAssignment: { kind: 'repository' as const, repositoryDirectory: projectA } } : {}) });

    const responses = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      responses.push(await callStandaloneTool('takt_ask_standalone_question', { cwd: projectA, body: '同じ相談' }));
    }

    for (const response of responses) {
      expect(response.isError, response.text).toBe(true);
      expect(response.text).toContain('Configuration error: failed to parse');
      expect(response.text).toContain('DUPLICATE_KEY');
      expect(response.text).toContain('line 2, column 1');
      expect(response.text).not.toContain(CONFIG_LINE_MARKER);
    }
    expect(await repositoryStore(projectA).list()).toEqual([]);
  });

  it('rejects the workspace of the repository above the allowed root', async () => {
    const allowed = join(projectA, 'packages', 'x');
    mkdirSync(allowed, { recursive: true });
    const { store } = await createWorkspaceStore([projectA, projectB]);
    const seeded = await store.create({ body: 'workspace の相談', ...registeredFrom(projectA) });
    const before = await store.list();
    await connectAllowing(allowed);

    await expectEveryStandaloneToolRefused(allowed, seeded.id, OUTSIDE_ROOT_ERROR);

    expect(await store.list()).toEqual(before);
  });

  it('scopes a workspace with repositories outside the allowed root to in-root origins from a server started above its repositories', async () => {
    const outside = createRepository(createOutsideDirectory());
    const { store } = await createWorkspaceStore([projectA, outside]);
    const fromProject = await store.create({ body: 'workspace の相談', ...registeredFrom(projectA) }, projectA);
    const fromOutside = await store.create({ body: '範囲の外のメンバーからの相談', ...registeredFrom(outside) }, outside);
    await connect();

    expect((await listInquiries(projectA)).map(({ id }) => id)).toEqual([fromProject.id]);

    const unknown = await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: projectA, id: crypto.webcrypto.randomUUID(), reason: '不要です',
    });
    expect(unknown.isError, unknown.text).toBe(true);
    expect(await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: projectA, id: fromOutside.id, reason: '不要です',
    })).toEqual(unknown);

    const askedId = await askForId(projectA, 'projectA からの追加相談');
    expect((await listInquiries(projectA)).map(({ id }) => id).sort()).toEqual([fromProject.id, askedId].sort());

    const withdrawn = await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: projectA, id: fromProject.id, reason: '解決済み',
    });
    expect(withdrawn.isError, withdrawn.text).toBe(false);
    expect(await store.get(fromProject.id)).toMatchObject({ status: 'withdrawn' });
    expect(await store.get(fromOutside.id)).toEqual(fromOutside);
  });

  it('ignores inquiries registered outside the allowed root by a former workspace member', async () => {
    const outside = createRepository(createOutsideDirectory());
    const { workspace, store } = await createWorkspaceStore([projectA, outside]);
    const fromOutside = await store.create({ body: '範囲の外からの相談', ...registeredFrom(outside) }, outside);
    const fromProject = await store.create({ body: 'projectA からの相談', ...registeredFrom(projectA) }, projectA);
    const withoutOrigin = await store.create({ body: '登録元の無い相談' });
    const toAnswer = await store.create({ body: '回答済みの相談', ...registeredFrom(projectA) }, projectA);
    const answered = await store.answer(toAnswer.id, 'JSON');
    writeFileSync(join(configDirectory, 'workspaces', workspace.id, 'inquiries', `${crypto.webcrypto.randomUUID()}.json`), '{');
    await removeWorkspaceRepository(configDirectory, workspace.id, outside);
    await connect();

    for (const page of [{}, { limit: 1 }]) {
      const response = await callStandaloneTool('takt_list_standalone_inquiries', { cwd: projectA, ...page });
      expect(response.isError, response.text).toBe(false);
      const value: Record<string, unknown> = JSON.parse(response.text);
      expect(z.array(standaloneItemSchema).parse(value.inquiries).map(({ id }) => id)).toEqual([fromProject.id]);
      expect(value).toMatchObject({ totalCount: 1, nextOffset: null });
      expect(value).not.toHaveProperty('skippedInquiryFiles');
    }

    const beforeRefusals = await store.list();
    const withdraw = (id: string) => callStandaloneTool('takt_withdraw_standalone_inquiry', { cwd: projectA, id, reason: '不要です' });
    const unknown = await withdraw(crypto.webcrypto.randomUUID());
    expect(unknown.isError, unknown.text).toBe(true);
    expect(await withdraw(fromOutside.id)).toEqual(unknown);
    expect(await withdraw(withoutOrigin.id)).toEqual(unknown);
    expect(await store.list()).toEqual(beforeRefusals);

    const terminal = await withdraw(answered.id);
    expect(terminal.isError, terminal.text).toBe(false);
    expect(JSON.parse(terminal.text)).toMatchObject({ inquiry: { id: answered.id, status: 'answered' } });
    expect(await store.list()).toEqual(beforeRefusals);

    const withdrawn = await withdraw(fromProject.id);
    expect(withdrawn.isError, withdrawn.text).toBe(false);
    expect(await store.get(fromProject.id)).toMatchObject({ status: 'withdrawn' });
    expect(await store.get(fromOutside.id)).toEqual(fromOutside);
    expect(await store.get(withoutOrigin.id)).toEqual(withoutOrigin);
  });

  it('treats a sibling directory with the same prefix as outside the allowed root', async () => {
    const allowed = join(root, 'ws');
    const inside = createRepository(join(allowed, 'project-a'));
    const sibling = createRepository(join(root, 'ws-other', 'repo'));
    const { store } = await createWorkspaceStore([inside, sibling]);
    const fromInside = await store.create({ body: 'workspace の相談', ...registeredFrom(inside) }, inside);
    const fromSibling = await store.create({ body: '同じ接頭辞の兄弟ディレクトリからの相談', ...registeredFrom(sibling) }, sibling);
    await connectAllowing(allowed);

    expect((await listInquiries(inside)).map(({ id }) => id)).toEqual([fromInside.id]);
    const unknown = await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: inside, id: crypto.webcrypto.randomUUID(), reason: '不要です',
    });
    expect(unknown.isError, unknown.text).toBe(true);
    expect(await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: inside, id: fromSibling.id, reason: '不要です',
    })).toEqual(unknown);
    expect(await store.get(fromSibling.id)).toEqual(fromSibling);
  });

  it('judges workspace members by their current real path', async () => {
    const member = createRepository(join(root, 'project-c'));
    const { store } = await createWorkspaceStore([projectA, member]);
    const outside = createRepository(createOutsideDirectory());
    const fromProject = await store.create({ body: 'workspace の相談', ...registeredFrom(projectA) }, projectA);
    const fromMember = await store.create({ body: '付け替え前の相談', ...registeredFrom(member) }, member);
    const fromOutside = await store.create({ body: '範囲の外からの相談', ...registeredFrom(outside) }, outside);
    rmSync(member, { recursive: true, force: true });
    symlinkSync(outside, member);
    await connect();

    expect((await listInquiries(projectA)).map(({ id }) => id)).toEqual([fromProject.id]);
    const unknown = await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: projectA, id: crypto.webcrypto.randomUUID(), reason: '不要です',
    });
    expect(unknown.isError, unknown.text).toBe(true);
    expect(await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: projectA, id: fromMember.id, reason: '不要です',
    })).toEqual(unknown);
    expect(await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: projectA, id: fromOutside.id, reason: '不要です',
    })).toEqual(unknown);
    expect(await store.get(fromMember.id)).toEqual(fromMember);
    expect(await store.get(fromOutside.id)).toEqual(fromOutside);
  });

  it('hands the repository root to asking from a subdirectory cwd', async () => {
    const subdirectory = join(projectA, 'sub');
    mkdirSync(subdirectory);
    const store = repositoryStore(projectA);
    const seeded = await store.create({ body: 'プロジェクトAの相談' }, projectA);
    await connectAllowing(projectA);
    expect((await listInquiries(subdirectory)).map(({ id }) => id)).toEqual([seeded.id]);
    const resolveRoot = vi.spyOn(gitRepositoryDirectory, 'resolveGitRepositoryDirectory');
    const resolveWorkTree = vi.spyOn(gitWorkTreeModule, 'resolveGitWorkTree');
    const resolveConfig = vi.spyOn(managerConfig, 'resolveManagerConfig');

    const questionId = await askForId(subdirectory, '下の階層からの相談');

    expect(await store.get(questionId)).toMatchObject({ status: 'pending', operation: { cwd: projectA } });
    expect(resolveRoot).toHaveBeenCalledTimes(1);
    expect([...new Set(resolveConfig.mock.calls.map(([directory]) => directory))]).toEqual([projectA]);
    expect(resolveWorkTree).not.toHaveBeenCalled();
  });

  it('keeps serving a workspace whose repositories are all inside the allowed root', async () => {
    const { store } = await createWorkspaceStore([projectA, projectB]);
    const fromA = await store.create({ body: 'A からの相談', ...registeredFrom(projectA) }, projectA);
    const fromB = await store.create({ body: 'B からの相談', ...registeredFrom(projectB) }, projectB);
    await connect();

    for (const directory of [projectA, projectB]) {
      expect((await listInquiries(directory)).map(({ id }) => id).sort()).toEqual([fromA.id, fromB.id].sort());
    }
    const questionId = await askForId(projectB, 'B からの新しい相談');
    expect(await store.get(questionId)).toMatchObject({ status: 'pending', operation: { cwd: projectB } });
  });

  it('lists only in-root inquiries from a server started at one of a workspace\'s repositories', async () => {
    const outside = createRepository(createOutsideDirectory());
    const { store } = await createWorkspaceStore([projectA, outside]);
    const fromA = await store.create({ body: 'projectA からの相談', ...registeredFrom(projectA) }, projectA);
    const fromOutside = await store.create({ body: '範囲の外のメンバーからの相談', ...registeredFrom(outside) }, outside);
    await connectAllowing(projectA);

    expect((await listInquiries(projectA)).map(({ id }) => id)).toEqual([fromA.id]);
    const unknown = await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: projectA, id: crypto.webcrypto.randomUUID(), reason: '不要です',
    });
    expect(unknown.isError, unknown.text).toBe(true);
    expect(await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: projectA, id: fromOutside.id, reason: '不要です',
    })).toEqual(unknown);
    expect(await store.get(fromOutside.id)).toEqual(fromOutside);
  });

  it.runIf(caseInsensitiveFileSystem)('accepts a case-variant allowed root on a case-insensitive file system', async () => {
    const variant = join(root, 'PROJECT-A');
    const store = repositoryStore(projectA);
    const seeded = await store.create({ body: 'プロジェクトAの相談' }, projectA);
    await connectAllowing(variant);

    expect((await listInquiries(variant)).map(({ id }) => id)).toEqual([seeded.id]);
    const questionId = await askForId(variant, '表記を変えた cwd からの相談');
    expect(await store.get(questionId)).toMatchObject({ status: 'pending', operation: { cwd: projectA } });
  });

  it('keeps serving a workspace after a member directory is removed', async () => {
    const gone = createRepository(join(root, 'project-gone'));
    const { store } = await createWorkspaceStore([projectA, gone]);
    rmSync(gone, { recursive: true, force: true });
    const fromProject = await store.create({ body: 'workspace の相談', ...registeredFrom(projectA) }, projectA);
    await connect();

    expect((await listInquiries(projectA)).map(({ id }) => id)).toEqual([fromProject.id]);
  });

  it('accepts a project configuration linked inside the allowed root', async () => {
    const target = join(root, 'shared', 'config.yaml');
    mkdirSync(join(root, 'shared'));
    writeFileSync(target, 'manager:\n  notifications:\n    question: false\n');
    mkdirSync(join(projectA, '.takt'));
    symlinkSync(target, join(projectA, '.takt', 'config.yaml'));
    onTestFinished(() => invalidateResolvedConfigCache(projectA));
    useUnusedWebhook();
    const send = vi.spyOn(slackWebhook, 'sendSlackNotification').mockResolvedValue(undefined);
    await connect();

    const questionId = await askForId(projectA, 'リンクした設定の相談');

    expect(await repositoryStore(projectA).get(questionId)).toMatchObject({ status: 'pending' });
    expect(send).not.toHaveBeenCalled();
  });

  it('saves the inquiry before sending its notification and answers only after the delivery finished', async () => {
    useUnusedWebhook();
    const directory = join(configDirectory, 'projects', projectIdForCanonicalDirectory(projectA), 'inquiries');
    const savedAtSend: string[][] = [];
    let deliver!: () => void;
    const delivery = new Promise<void>((resolve) => { deliver = resolve; });
    const send = vi.spyOn(slackWebhook, 'sendSlackNotification').mockImplementation(() => {
      savedAtSend.push(existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith('.json')) : []);
      return delivery;
    });
    await connect();
    const answered = vi.fn();
    const asking = askForId(projectA, '通知を待つ相談').then((id) => { answered(); return id; });

    try {
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      // Give a response that did not wait for the delivery the time to arrive.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(answered).not.toHaveBeenCalled();
    } finally { deliver(); }

    const questionId = await asking;
    expect(savedAtSend).toEqual([[`${questionId}.json`]]);
  });

  it('does not echo lines of a broken global configuration when asking', async () => {
    await connectAllowing(projectA);
    writeGlobalConfig(DUPLICATE_KEY_CONFIG);

    const response = await callStandaloneTool('takt_ask_standalone_question', { cwd: projectA, body: '壊れた全体の設定' });

    expect(response.isError, response.text).toBe(true);
    expect(response.text).toContain('Configuration error: failed to parse global configuration');
    expect(response.text).toContain('DUPLICATE_KEY');
    expect(response.text).toContain('line 2, column 1');
    expect(response.text).not.toContain(CONFIG_LINE_MARKER);
    expect(await repositoryStore(projectA).list()).toEqual([]);
  });

  it('does not echo configuration lines through other tools', async () => {
    await connectAllowing(projectA);
    writeGlobalConfig(DUPLICATE_KEY_CONFIG);

    const response = await callStandaloneTool('takt_list_workflows', { cwd: projectA });

    expect(response.isError, response.text).toBe(true);
    expect(response.text).toContain('DUPLICATE_KEY');
    expect(response.text).not.toContain(CONFIG_LINE_MARKER);
  });

  const listResult = (cwd: string) => client.callTool({ name: 'takt_list_standalone_inquiries', arguments: { cwd } });
  const withdrawResult = (cwd: string, id: string) => client.callTool({
    name: 'takt_withdraw_standalone_inquiry', arguments: { cwd, id, reason: '不要です' },
  });

  /**
   * A workspace of two repositories in a folder that is not a member, so a server started there filters by origin.
   * It holds one readable inquiry registered from repoA.
   */
  async function createParentFolderWorkspace() {
    const parent = join(root, 'parent');
    const repoA = createRepository(join(parent, 'repo-a'));
    const repoC = createRepository(join(parent, 'repo-c'));
    const { workspace, store } = await createWorkspaceStore([repoA, repoC]);
    const inquiries = join(configDirectory, 'workspaces', workspace.id, 'inquiries');
    const readable = await store.create({ body: 'repoA からの相談', ...registeredFrom(repoA) }, repoA);
    return { parent, repoA, store, readable, inquiryPath: (id: string) => join(inquiries, `${id}.json`) };
  }

  /** Saves one inquiry file that cannot be read, without reading it from this process. */
  async function placeUnreadableInquiry(
    shape: (typeof UNREADABLE_INQUIRY_SHAPES)[number],
    { repoA, store, inquiryPath }: Awaited<ReturnType<typeof createParentFolderWorkspace>>,
  ) {
    let id: string = crypto.webcrypto.randomUUID();
    const saveRecord = () => store.create({ body: '読めない相談', ...registeredFrom(repoA) }, repoA);
    if (shape === 'JSON with a wrong separator') {
      writeFileSync(inquiryPath(id), `{"body":"${UNREADABLE_INQUIRY_MARKER}" "status":"pending"}`);
    } else if (shape === 'JSON with the marker at a value position') {
      writeFileSync(inquiryPath(id), `{"id":"${id}","body":${UNREADABLE_INQUIRY_MARKER}}`);
    } else if (shape === 'short content that is not JSON') {
      writeFileSync(inquiryPath(id), `pw: ${UNREADABLE_INQUIRY_MARKER}`);
    } else if (shape === 'JSON with the marker as a key name') {
      const record = await saveRecord();
      id = record.id;
      writeFileSync(inquiryPath(id), JSON.stringify({ ...record, [UNREADABLE_INQUIRY_MARKER]: true }));
    } else if (shape === 'a record whose ID differs from its filename') {
      renameSync(inquiryPath((await saveRecord()).id), inquiryPath(id));
    } else {
      id = (await saveRecord()).id;
    }
    const path = inquiryPath(id);
    const bytes = readFileSync(path);
    if (shape === 'a record without read permission') chmodSync(path, 0o000);
    return { id, path, bytes, restoreReadPermission: () => chmodSync(path, 0o600) };
  }

  /** Turns on verbose console logging and collects everything written to stderr from then on. */
  function watchVerboseStderr() {
    setVerboseConsole(true);
    onTestFinished(() => setVerboseConsole(false));
    const writes: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { writes.push(String(chunk)); return true; });
    return {
      text: () => writes.join(''),
      skippedInquiryLines: () => writes.join('').split('\n').filter((line) => line.includes('Skipped invalid inquiry file')),
    };
  }

  it.for(UNREADABLE_INQUIRY_SHAPES)('withdraws unreadable inquiries with the same response as an unknown ID when filtering by origin: %s', async (shape, { skip }) => {
    skip(shape === 'a record without read permission' && process.getuid?.() === 0, 'root reads files without read permission');
    const layout = await createParentFolderWorkspace();
    const unreadable = await placeUnreadableInquiry(shape, layout);
    try {
      const before = await layout.store.list();
      await connectAllowing(layout.parent);
      const unknown = await withdrawResult(layout.repoA, crypto.webcrypto.randomUUID());
      expect(unknown.isError).toBe(true);

      expect(await withdrawResult(layout.repoA, unreadable.id)).toEqual(unknown);

      expect(await layout.store.list()).toEqual(before);
    } finally { unreadable.restoreReadPermission(); }
    expect(readFileSync(unreadable.path)).toEqual(unreadable.bytes);
  });

  it('hides unreadable inquiries from scoped withdrawal and listing without echoing them', async () => {
    const layout = await createParentFolderWorkspace();
    const unindexed = await placeUnreadableInquiry('JSON with the marker at a value position', layout);
    const indexed = await placeUnreadableInquiry('JSON with the marker as a key name', layout);
    await connectAllowing(layout.parent);
    const stderr = watchVerboseStderr();
    const unknown = await withdrawResult(layout.repoA, crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);

    expect(await withdrawResult(layout.repoA, unindexed.id)).toEqual(unknown);
    expect(await withdrawResult(layout.repoA, indexed.id)).toEqual(unknown);
    const listed = await listResult(layout.repoA);
    expect(listed.isError).not.toBe(true);
    expect(firstTextContent(listed.content)).not.toContain(UNREADABLE_INQUIRY_MARKER);
    expect(stderr.skippedInquiryLines()).toEqual([]);
    expect(stderr.text()).not.toContain(UNREADABLE_INQUIRY_MARKER);
  });

  it('skips unreadable inquiries silently in an origin-scoped list', async () => {
    const layout = await createParentFolderWorkspace();
    await connectAllowing(layout.parent);
    const stderr = watchVerboseStderr();
    const before = await listResult(layout.repoA);
    expect(before.isError).not.toBe(true);
    const page: Record<string, unknown> = JSON.parse(firstTextContent(before.content));
    expect(page).toMatchObject({ totalCount: 1, nextOffset: null });
    expect(z.array(standaloneItemSchema).parse(page.inquiries).map(({ id }) => id)).toEqual([layout.readable.id]);
    expect(page).not.toHaveProperty('skippedInquiryFiles');
    expect(stderr.skippedInquiryLines()).toEqual([]);
    await placeUnreadableInquiry('JSON with the marker at a value position', layout);
    await placeUnreadableInquiry('JSON with the marker as a key name', layout);

    expect(await listResult(layout.repoA)).toEqual(before);

    expect(stderr.skippedInquiryLines()).toEqual([]);
    expect(stderr.text()).not.toContain(UNREADABLE_INQUIRY_MARKER);
  });

  it('keeps the refusal and the list intact when unreadable inquiry files are present', async () => {
    const layout = await createParentFolderWorkspace();
    await connectAllowing(layout.parent);
    const before = await listResult(layout.repoA);
    expect(before.isError).not.toBe(true);
    expect(firstTextContent(before.content)).toContain(layout.readable.id);
    const unknown = await withdrawResult(layout.repoA, crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);
    const first = await placeUnreadableInquiry('JSON with the marker at a value position', layout);
    const second = await placeUnreadableInquiry('JSON with the marker as a key name', layout);

    expect(await withdrawResult(layout.repoA, first.id)).toEqual(unknown);
    expect(await withdrawResult(layout.repoA, second.id)).toEqual(unknown);
    expect(await listResult(layout.repoA)).toEqual(before);

    expect(readFileSync(first.path)).toEqual(first.bytes);
    expect(readFileSync(second.path)).toEqual(second.bytes);
  });

  const runGit = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' },
  }).trim();

  /** A fresh directory under the system temporary directory, for repository paths that contain a line break. */
  function createTemporaryDirectory(): string {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'takt-line-break-')));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    return directory;
  }

  /** A repository whose Git directory is stored outside every allowed root used here. */
  function createRepositoryWithSeparateGitDirectory(directory: string): string {
    const gitDirectory = join(createOutsideDirectory(), 'store.git');
    mkdirSync(directory);
    runGit(directory, 'init', '--quiet', `--separate-git-dir=${gitDirectory}`);
    return gitDirectory;
  }

  /** Makes a repository below the directory whose core.worktree names the directory, so its cwd resolves that root. */
  function createForeignWorkTree(directory: string): string {
    const nested = join(directory, 'x');
    mkdirSync(nested);
    runGit(nested, 'init', '--quiet');
    runGit(nested, 'config', 'core.worktree', directory);
    expect(runGit(nested, 'rev-parse', '--show-toplevel')).toBe(directory);
    return nested;
  }

  /** A workspace of the given repositories and one outside every allowed root here, with an inquiry from the latter. */
  async function createWorkspaceWithOutsideMember(members: readonly string[]) {
    const outside = createRepository(createOutsideDirectory());
    const { workspace, store } = await createWorkspaceStore([...members, outside]);
    expect(workspace.repositoryDirectories).toEqual([...members, outside]);
    const fromOutside = await store.create({ body: '範囲の外のメンバーからの相談', ...registeredFrom(outside) }, outside);
    return { outside, workspace, store, fromOutside };
  }

  /** A member repository with another member repository nested in it. */
  function createNestedMembers() {
    const memberRoot = createRepository(join(root, 'member-root'));
    return { memberRoot, repoA: createRepository(join(memberRoot, 'repo-a')) };
  }

  /** A workspace whose third member lies under a parent of its own outside the member root. */
  async function createWorkspaceWithMemberUnderAnotherParent() {
    const { memberRoot, repoA } = createNestedMembers();
    const otherParent = createOutsideDirectory();
    const other = createRepository(join(otherParent, 'repo'));
    const { store } = await createWorkspaceStore([memberRoot, repoA, other]);
    const fromOther = await store.create({ body: '別の親のメンバーからの相談', ...registeredFrom(other) }, other);
    return { memberRoot, repoA, otherParent, store, fromOther };
  }

  async function withoutPermission(directory: string, action: () => Promise<void>) {
    chmodSync(directory, 0o000);
    try { await action(); }
    finally { chmodSync(directory, 0o700); }
  }

  async function listPage(cwd: string) {
    const result = await listResult(cwd);
    expect(result.isError, firstTextContent(result.content)).not.toBe(true);
    const value: Record<string, unknown> = JSON.parse(firstTextContent(result.content));
    return { ids: z.array(standaloneItemSchema).parse(value.inquiries).map(({ id }) => id), totalCount: value.totalCount };
  }

  async function expectNestedListAndWithdrawalDenied(cwd: string, id: string) {
    const denied = { isError: true, text: expect.stringContaining('permission denied') };
    expect(await callStandaloneTool('takt_list_standalone_inquiries', { cwd })).toEqual(denied);
    expect(await callStandaloneTool('takt_withdraw_standalone_inquiry', { cwd, id, reason: '不要です' })).toEqual(denied);
  }

  it('hides outside-member inquiries when a member path at the allowed root is no longer a Git repository', async () => {
    const { memberRoot, repoA } = createNestedMembers();
    const { store, fromOutside } = await createWorkspaceWithOutsideMember([memberRoot, repoA]);
    const fromRepoA = await store.create({ body: 'repoA からの相談', ...registeredFrom(repoA) }, repoA);
    rmSync(join(memberRoot, '.git'), { recursive: true });
    await connectAllowing(memberRoot);

    expect(await listPage(repoA)).toEqual({ ids: [fromRepoA.id], totalCount: 1 });
    const unknown = await withdrawResult(repoA, crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);
    expect(await withdrawResult(repoA, fromOutside.id)).toEqual(unknown);
    expect(await store.get(fromOutside.id)).toEqual(fromOutside);
  });

  it('hides outside-member inquiries for another member nested under the allowed root', async () => {
    const { memberRoot, repoA } = createNestedMembers();
    const { store, fromOutside } = await createWorkspaceWithOutsideMember([memberRoot, repoA]);
    const fromMemberRoot = await store.create({ body: 'memberRoot からの相談', ...registeredFrom(memberRoot) }, memberRoot);
    const fromRepoA = await store.create({ body: 'repoA からの相談', ...registeredFrom(repoA) }, repoA);
    await connectAllowing(memberRoot);

    expect(await listPage(repoA)).toEqual({ ids: [fromMemberRoot.id, fromRepoA.id].sort(), totalCount: 2 });
    const unknown = await withdrawResult(repoA, crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);
    expect(await withdrawResult(repoA, fromOutside.id)).toEqual(unknown);
    expect(await store.get(fromOutside.id)).toEqual(fromOutside);
  });

  it('filters by origin when the allowed root is a former Git member path', async () => {
    const { memberRoot, repoA } = createNestedMembers();
    const { outside, workspace, store, fromOutside } = await createWorkspaceWithOutsideMember([memberRoot, repoA]);
    const fromRepoA = await store.create({ body: 'repoA からの相談', ...registeredFrom(repoA) }, repoA);
    await removeWorkspaceRepository(configDirectory, workspace.id, outside);
    rmSync(join(memberRoot, '.git'), { recursive: true });
    await connectAllowing(memberRoot);

    expect(await listPage(repoA)).toEqual({ ids: [fromRepoA.id], totalCount: 1 });

    const unknown = await withdrawResult(repoA, crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);
    expect(await withdrawResult(repoA, fromOutside.id)).toEqual(unknown);
    expect(await store.get(fromOutside.id)).toEqual(fromOutside);
  });

  it.skipIf(process.getuid?.() === 0)('refuses the member root cwd too when a member outside the allowed root cannot be resolved', async () => {
    const { memberRoot, otherParent, store, fromOther } = await createWorkspaceWithMemberUnderAnotherParent();
    const before = await store.list();
    await connectAllowing(memberRoot);

    await withoutPermission(otherParent, () => expectNestedListAndWithdrawalDenied(memberRoot, fromOther.id));

    expect(await store.list()).toEqual(before);
  });

  it.skipIf(process.getuid?.() === 0)('refuses a nested cwd when a member outside the allowed root cannot be resolved', async () => {
    const { memberRoot, repoA, otherParent, store, fromOther } = await createWorkspaceWithMemberUnderAnotherParent();
    const before = await store.list();
    await connectAllowing(memberRoot);

    await withoutPermission(otherParent, () => expectNestedListAndWithdrawalDenied(repoA, fromOther.id));

    expect(await store.list()).toEqual(before);
  });

  it.skipIf(process.getuid?.() === 0)('refuses both nested and member root cwds when a member registered inside the allowed root cannot be resolved', async () => {
    const { memberRoot, repoA } = createNestedMembers();
    const lockedParent = join(memberRoot, 'locked');
    const locked = createRepository(join(lockedParent, 'repo-l'));
    const { store } = await createWorkspaceStore([memberRoot, repoA, locked]);
    const fromLocked = await store.create({ body: 'repoL からの相談', ...registeredFrom(locked) }, locked);
    const before = await store.list();
    await connectAllowing(memberRoot);

    await withoutPermission(lockedParent, async () => {
      await expect(realpath(locked)).rejects.toMatchObject({ code: 'EACCES' });
      await expectNestedListAndWithdrawalDenied(repoA, fromLocked.id);
      await expectNestedListAndWithdrawalDenied(memberRoot, fromLocked.id);
      expect(await store.list()).toEqual(before);
    });
  });

  it('hides outside-member inquiries when the allowed root is only the work tree of another Git directory', async () => {
    const memberRoot = createRepository(join(root, 'member-root'));
    const { store, fromOutside } = await createWorkspaceWithOutsideMember([memberRoot]);
    rmSync(join(memberRoot, '.git'), { recursive: true });
    const nested = createForeignWorkTree(memberRoot);
    // Git run in the member root finds the enclosing repository instead.
    expect(runGit(memberRoot, 'rev-parse', '--show-toplevel')).not.toBe(memberRoot);
    const before = await store.list();
    await connectAllowing(memberRoot);

    expect(await listPage(nested)).toEqual({ ids: [], totalCount: 0 });
    const unknown = await withdrawResult(nested, crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);
    expect(await withdrawResult(nested, fromOutside.id)).toEqual(unknown);

    expect(await store.list()).toEqual(before);
  });

  it('hides outside-member inquiries when the allowed root holds a different Git directory', async () => {
    const memberRoot = createRepository(join(root, 'member-root'));
    const { store, fromOutside } = await createWorkspaceWithOutsideMember([memberRoot]);
    const nested = createForeignWorkTree(memberRoot);
    expect(runGit(memberRoot, 'rev-parse', '--show-toplevel')).toBe(memberRoot);
    expect(runGit(memberRoot, 'rev-parse', '--absolute-git-dir')).toBe(join(memberRoot, '.git'));
    expect(runGit(nested, 'rev-parse', '--absolute-git-dir')).toBe(join(nested, '.git'));
    const before = await store.list();
    await connectAllowing(memberRoot);

    expect(await listPage(nested)).toEqual({ ids: [], totalCount: 0 });
    const unknown = await withdrawResult(nested, crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);
    expect(await withdrawResult(nested, fromOutside.id)).toEqual(unknown);

    expect(await store.list()).toEqual(before);
  });

  it('filters by origin when Git cannot run in the allowed root', async () => {
    const { memberRoot, repoA } = createNestedMembers();
    const { store } = await createWorkspaceStore([memberRoot, repoA]);
    const fromRepoA = await store.create({ body: 'repoA からの相談', ...registeredFrom(repoA) }, repoA);
    const withoutOrigin = await store.create({ body: '登録元の無い相談' });
    const nested = createForeignWorkTree(memberRoot);
    rmSync(join(memberRoot, '.git'), { recursive: true });
    writeFileSync(join(memberRoot, '.git'), `gitdir: ${join(root, 'missing.git')}\n`);
    expect(() => runGit(memberRoot, 'rev-parse', '--show-toplevel')).toThrow();
    await connectAllowing(memberRoot);

    expect(await listPage(nested)).toEqual({ ids: [fromRepoA.id], totalCount: 1 });

    const unknown = await withdrawResult(nested, crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);
    expect(await withdrawResult(nested, withoutOrigin.id)).toEqual(unknown);
    expect(await store.get(withoutOrigin.id)).toEqual(withoutOrigin);
  });

  it('describes the launch-root standalone inquiry scope and hides outside members without leaking paths', async () => {
    const { memberRoot, repoA } = createNestedMembers();
    const { outside, store, fromOutside } = await createWorkspaceWithOutsideMember([memberRoot, repoA]);
    const fromRepoA = await store.create({ body: 'repoA からの相談', ...registeredFrom(repoA) }, repoA);
    const foreignRoot = createRepository(join(root, 'foreign-root'));
    const { outside: otherOutside, fromOutside: fromOtherOutside } = await createWorkspaceWithOutsideMember([foreignRoot]);
    rmSync(join(foreignRoot, '.git'), { recursive: true });
    const nested = createForeignWorkTree(foreignRoot);

    await connectAllowing(memberRoot);
    const tools = (await client.listTools()).tools;
    for (const name of ['takt_ask_standalone_question', 'takt_list_standalone_inquiries', 'takt_withdraw_standalone_inquiry']) {
      const description = tools.find((tool) => tool.name === name)?.description ?? '';
      expect(description).toContain('A server that is not a manager handles only inquiries registered from repositories inside the allowed project root');
      expect(description).toContain('a workspace assigned to a manager explicitly handles all of its inquiries');
    }
    expect(await listPage(repoA)).toEqual({ ids: [fromRepoA.id], totalCount: 1 });
    const rootDiffers = await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: repoA, id: fromOutside.id, reason: '不要です',
    });
    await client.close();
    await server.close();
    await connectAllowing(foreignRoot);
    expect(await listPage(nested)).toEqual({ ids: [], totalCount: 0 });
    const rootMatches = await callStandaloneTool('takt_withdraw_standalone_inquiry', {
      cwd: nested, id: fromOtherOutside.id, reason: '不要です',
    });

    for (const response of [rootDiffers, rootMatches]) {
      expect(response).toEqual({ isError: true, text: expect.stringContaining('not found') });
      expect(response.text).not.toContain('[path]');
      for (const directory of [memberRoot, repoA, foreignRoot, outside, otherOutside]) {
        expect(response.text).not.toContain(directory);
      }
    }
  });

  it.skipIf(process.platform === 'win32')('hides outside-member inquiries for a repository path that contains a line break', async () => {
    const memberRoot = createRepository(join(createTemporaryDirectory(), 'line\nbreak'));
    const { store, fromOutside } = await createWorkspaceWithOutsideMember([memberRoot]);
    const fromMemberRoot = await store.create({ body: '改行パスからの相談', ...registeredFrom(memberRoot) }, memberRoot);
    await connectAllowing(memberRoot);

    expect(await listPage(memberRoot)).toEqual({ ids: [fromMemberRoot.id], totalCount: 1 });
    const unknown = await withdrawResult(memberRoot, crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);
    expect(await withdrawResult(memberRoot, fromOutside.id)).toEqual(unknown);
    expect(await store.get(fromOutside.id)).toEqual(fromOutside);
  });

  it('resolves only the cwd repository without querying work-tree equality for the retired root exception', async () => {
    const memberRoot = createRepository(join(root, 'member-root'));
    const subdirectory = join(memberRoot, 'sub');
    mkdirSync(subdirectory);
    const { store } = await createWorkspaceWithOutsideMember([memberRoot]);
    const fromMemberRoot = await store.create({ body: 'memberRoot からの相談', ...registeredFrom(memberRoot) }, memberRoot);
    await connectAllowing(memberRoot);
    expect(await listPage(subdirectory)).toEqual({ ids: [fromMemberRoot.id], totalCount: 1 });
    const resolveRoot = vi.spyOn(gitRepositoryDirectory, 'resolveGitRepositoryDirectory');
    const resolveWorkTree = vi.spyOn(gitWorkTreeModule, 'resolveGitWorkTree');

    expect(await listPage(subdirectory)).toEqual({ ids: [fromMemberRoot.id], totalCount: 1 });

    expect(resolveRoot).toHaveBeenCalledTimes(1);
    expect(resolveWorkTree).not.toHaveBeenCalled();
  });

  it('reads the work tree and Git directory from separate Git queries', async () => {
    const ordinary = createRepository(join(root, 'ordinary'));
    mkdirSync(join(ordinary, 'sub'));
    const separated = join(root, 'separated');
    const storedElsewhere = createRepositoryWithSeparateGitDirectory(separated);
    mkdirSync(join(separated, 'sub'));

    expect(await gitWorkTreeModule.resolveGitWorkTree(join(ordinary, 'sub')))
      .toEqual({ root: ordinary, gitDirectory: join(ordinary, '.git') });
    expect(await gitWorkTreeModule.resolveGitWorkTree(join(separated, 'sub')))
      .toEqual({ root: separated, gitDirectory: storedElsewhere });

    if (process.platform === 'win32') return;
    const temporary = createTemporaryDirectory();
    const lineBreak = createRepository(join(temporary, 'line\nbreak'));
    expect(await gitWorkTreeModule.resolveGitWorkTree(lineBreak)).toBeUndefined();
    // The part before the line break now exists as a directory of its own.
    mkdirSync(join(temporary, 'line'));
    expect(await gitWorkTreeModule.resolveGitWorkTree(lineBreak)).toBeUndefined();
  });

  it('scopes inquiries to the allowed root for a cwd below the root that is not a repository', async () => {
    const memberRoot = createRepository(join(root, 'member-root'));
    const subdirectory = join(memberRoot, 'sub');
    mkdirSync(subdirectory);
    const { store, fromOutside } = await createWorkspaceWithOutsideMember([memberRoot]);
    const fromMemberRoot = await store.create({ body: 'memberRoot からの相談', ...registeredFrom(memberRoot) }, memberRoot);
    await connectAllowing(memberRoot);

    expect(await listPage(subdirectory)).toEqual({ ids: [fromMemberRoot.id], totalCount: 1 });
    const unknown = await withdrawResult(subdirectory, crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);
    expect(await withdrawResult(subdirectory, fromOutside.id)).toEqual(unknown);
  });

  it('scopes inquiries to the allowed root for a linked worktree', async () => {
    const main = createRepository(createOutsideDirectory());
    const linked = join(root, 'linked');
    runGit(main, 'worktree', 'add', '--quiet', linked);
    mkdirSync(join(linked, 'sub'));
    const { store, fromOutside } = await createWorkspaceWithOutsideMember([linked]);
    const fromLinked = await store.create({ body: 'linked からの相談', ...registeredFrom(linked) }, linked);
    await connectAllowing(linked);

    expect(await listPage(join(linked, 'sub'))).toEqual({ ids: [fromLinked.id], totalCount: 1 });
    const unknown = await withdrawResult(join(linked, 'sub'), crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);
    expect(await withdrawResult(join(linked, 'sub'), fromOutside.id)).toEqual(unknown);
  });

  it('scopes inquiries to the allowed root for a repository whose Git directory is stored elsewhere', async () => {
    const separated = join(root, 'separated');
    createRepositoryWithSeparateGitDirectory(separated);
    mkdirSync(join(separated, 'sub'));
    const { store, fromOutside } = await createWorkspaceWithOutsideMember([separated]);
    const fromSeparated = await store.create({ body: 'separated からの相談', ...registeredFrom(separated) }, separated);
    await connectAllowing(separated);

    expect(await listPage(join(separated, 'sub'))).toEqual({ ids: [fromSeparated.id], totalCount: 1 });
    const unknown = await withdrawResult(join(separated, 'sub'), crypto.webcrypto.randomUUID());
    expect(unknown.isError).toBe(true);
    expect(await withdrawResult(join(separated, 'sub'), fromOutside.id)).toEqual(unknown);
  });

  it.skipIf(process.platform === 'win32')('keeps the repository root of a cwd whose path contains a line break', async () => {
    const memberRoot = createRepository(join(createTemporaryDirectory(), 'line\nbreak'));
    const repoA = createRepository(join(memberRoot, 'repo-a'));
    const { store } = await createWorkspaceStore([memberRoot, repoA]);
    await connectAllowing(memberRoot);

    const questionId = await askForId(memberRoot, '改行を含むパスからの相談');

    expect((await store.get(questionId)).operation?.cwd).toBe(memberRoot);
    expect(await listPage(memberRoot)).toEqual({ ids: [questionId], totalCount: 1 });
  });
});
