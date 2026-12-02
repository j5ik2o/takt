import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIRECTOR_TOOL_NAMES, type DirectorStateActions } from '../features/director/mcp.js';
import { startLocalMcpConnection } from '../features/mcp/localConnection.js';
import { createTaktMcpServer } from '../features/mcp/server.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { conversationId } from '../infra/conversations/identity.js';
import { addGoalQuestion } from '../infra/goals/questions.js';
import { GoalSchema } from '../infra/goals/schema.js';
import { resolveGitRepositoryDirectory } from '../infra/task/gitRepositoryDirectory.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { fsListeners } from './helpers/mcp-scope-fs-probe.js';
import {
  APPROVAL_KINDS, connectInMemory, createObservedDirectorServer, createScopeSandbox, git, listToolNames, loadScopeModule,
  resultText, saveGoal, SCOPE_MODULES, type ObservedApproval, type ScopeSandbox, type ToolRegistration,
} from './helpers/mcp-scope-fixtures.js';

vi.mock('node:fs', async (original) => {
  const { recordingFs } = await import('./helpers/mcp-scope-fs-probe.js');
  return recordingFs(await original<Record<string, unknown>>(), false);
});
vi.mock('node:fs/promises', async (original) => {
  const { recordingFs } = await import('./helpers/mcp-scope-fs-probe.js');
  return recordingFs(await original<Record<string, unknown>>(), true);
});
vi.mock('../features/daemon/lifecycle.js', async (original) => ({
  ...await original<typeof import('../features/daemon/lifecycle.js')>(), ensureDaemon: vi.fn(async () => {}),
}));
vi.mock('../infra/task/gitRepositoryDirectory.js', async (original) => {
  const actual = await original<typeof import('../infra/task/gitRepositoryDirectory.js')>();
  return { ...actual, resolveGitRepositoryDirectory: vi.fn(actual.resolveGitRepositoryDirectory) };
});

let sandbox: ScopeSandbox;
let project: string;
let managerId: string;
let questions: [string, string];

beforeEach(async () => {
  sandbox = createScopeSandbox();
  project = sandbox.repository('project');
  git(project, 'remote', 'add', 'origin', 'https://github.com/scope-fixture/project.git');
  await registerProject({
    globalConfigDirectory: getGlobalConfigDir(), projectDirectory: project, command: 'manager', managerUsed: true,
  });
  managerId = conversationId({ kind: 'repository', repositoryDirectory: project });
  const first = addGoalQuestion(GoalSchema.parse({ ...goalRecord(), questionRoute: 'director' }),
    { questionType: 'routine', body: 'first question', kind: 'question' });
  const second = addGoalQuestion(first.goal, { questionType: 'routine', body: 'second question', kind: 'question' });
  questions = [first.questionId, second.questionId];
  await saveGoal(project, second.goal);
});
afterEach(() => { fsListeners.clear(); sandbox.dispose(); });

function directorActions(): DirectorStateActions {
  return {
    setQuestionRoute: vi.fn(async () => ({})), authorizeAddManager: vi.fn<() => void>(),
    addManager: vi.fn(async () => ({ managerId })), fireManager: vi.fn(async () => ({ managerId })),
    tellManager: vi.fn(async () => ({ managerId })),
    withdrawManagerInquiry: vi.fn(async () => ({ status: 'withdrawn' as const })),
    notifyHuman: vi.fn(async (message: string) => ({ id: 'notice', message })),
  };
}

async function withDirector(
  actions: DirectorStateActions,
  action: (client: Client, events: ObservedApproval[]) => Promise<void>,
): Promise<void> {
  const events: ObservedApproval[] = [];
  const connection = await startLocalMcpConnection((_request, _connection, resources) => createObservedDirectorServer(
    getGlobalConfigDir(), actions, new AbortController().signal, resources, undefined,
    (event) => { events.push(event); },
  ));
  const client = new Client({ name: 'mcp-scope-director', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(connection.config.url), {
      requestInit: { headers: connection.config.headers },
    }));
    await action(client, events);
  } finally {
    await client.close();
    await connection.dispose();
  }
}

function directorCalls(): Record<(typeof DIRECTOR_TOOL_NAMES)[number], Record<string, unknown>> {
  const goal = { managerId, cwd: project, goalId };
  return {
    takt_list_managers: {},
    takt_list_goals: { managerId, cwd: project },
    takt_get_goal: goal,
    takt_list_manager_inquiries: { managerId },
    takt_list_goal_questions: goal,
    takt_get_goal_question: { ...goal, questionId: questions[0] },
    takt_notify_human: { message: 'notice', target: goal },
    takt_tell_manager: { managerId, text: 'message', origin: 'director' },
    takt_set_goal_question_route: { ...goal, questionRoute: 'human', origin: 'human' },
    takt_answer_goal_question: { ...goal, questionId: questions[0], answer: { text: 'answer' } },
    takt_escalate_goal_question: { ...goal, questionId: questions[1] },
    takt_add_manager: { repositoryDirectory: project },
    takt_fire_manager: { managerId },
    takt_withdraw_manager_inquiry: { operationId: '00000000-0000-4000-8000-000000000001',
      target: { managerId, inquiryId: '00000000-0000-4000-8000-000000000002' } },
    takt_get_github_item: { url: 'https://github.com/scope-fixture/project/issues/1' },
    takt_list_director_history: { kind: 'notifications' },
    // takt_notify_human が同じ試験の中で id が notice の通知を保存する（登録の順でそれより後に呼ぶ）。
    takt_get_director_history: { kind: 'notification', id: 'notice' },
  };
}

const DIRECTOR_ONLY_TOOL_NAMES = [
  'takt_add_manager', 'takt_fire_manager', 'takt_list_managers', 'takt_list_manager_inquiries', 'takt_tell_manager',
  'takt_notify_human', 'takt_set_goal_question_route', 'takt_escalate_goal_question',
];

describe('director の全登録は director の要求を通る', () => {
  it('全登録の呼出しが、呼出し時の要求 ID を持つ承認イベントを、登録表の director の用途で出す', async () => {
    const calls = Object.entries(directorCalls());
    expect(calls.map(([name]) => name).sort()).toEqual([...DIRECTOR_TOOL_NAMES].sort());
    const observed: { tool: string; events: ObservedApproval[] }[] = [];
    await withDirector(directorActions(), async (client, events) => {
      for (const [name, input] of calls) {
        const before = events.length;
        const result = await client.callTool({ name, arguments: input });
        // 保存した記録が無いだけで失敗する取得だけは、失敗を許す（承認は照合の後に発行済み）。
        // それ以外で落ちるのは試験の足場の誤り。
        const idleMissingRecord = name === 'takt_get_director_history' && resultText(result).includes('No saved director notification');
        expect(result.isError ?? false, `${name}: ${resultText(result)}`).toBe(idleMissingRecord);
        observed.push({ tool: name, events: events.slice(before) });
      }
    });

    expect(observed.map(({ tool, events }) => ({
      tool,
      reportedTools: [...new Set(events.map((event) => event.tool))],
      requestIds: new Set(events.map((event) => event.requestId)).size,
    }))).toEqual(observed.map(({ tool }) => ({ tool, reportedTools: [tool], requestIds: 1 })));
    expect(new Set(observed.map(({ events }) => events[0]!.requestId)).size).toBe(observed.length);

    const registry = await loadScopeModule(SCOPE_MODULES.registry);
    expect(registry).toMatchObject({ MCP_TOOL_REGISTRATIONS: expect.any(Array) });
    const registrations = registry.MCP_TOOL_REGISTRATIONS as readonly ToolRegistration[];
    const directorServer = registrations.find((entry) => entry.name === 'takt_add_manager')!.server;
    for (const { tool, events } of observed) {
      const purpose = registrations.find((entry) => entry.server === directorServer && entry.name === tool)?.purpose;
      expect(events.map((event) => event.purpose), tool).toContain(purpose);
      for (const event of events) {
        expect(APPROVAL_KINDS, tool).toContain(event.kind);
        expect(event.target, tool).toBeTypeOf('object');
      }
    }
  });

  it.each(['all', 'read-only', 'manager', undefined] as const)(
    '通常サーバーは全件の担当を扱う director の道具を持たない: %s', async (toolSet) => {
      const connection = await connectInMemory(createTaktMcpServer({}, { toolSet, allowedProjectRoot: project }));
      try {
        const names = await listToolNames(connection.client);
        expect(names.filter((name) => DIRECTOR_ONLY_TOOL_NAMES.includes(name))).toEqual([]);
        const result = await connection.client.callTool({ name: 'takt_list_managers', arguments: {} });
        expect(result.isError).toBe(true);
        expect(resultText(result)).toContain('Tool takt_list_managers not found');
      } finally { await connection.close(); }
    });

  it.each(['takt_list_goals', 'takt_get_goal', 'takt_list_goal_questions', 'takt_get_goal_question'] as const)(
    '個別の読取りは担当外の cwd を、その goal を開かずに拒む: %s', async (name) => {
      const outside = sandbox.repository('outside');
      await saveGoal(outside);
      const input = { ...directorCalls()[name], cwd: outside };
      const touched: string[] = [];
      await withDirector(directorActions(), async (client) => {
        fsListeners.add((operation, target) => {
          if (typeof target === 'string' && target.startsWith(join(outside, '.takt'))) touched.push(`${operation} ${target}`);
        });
        const result = await client.callTool({ name, arguments: input });
        expect(result.isError).toBe(true);
        expect(resultText(result)).toContain('Repository is outside manager assignment');
      });
      expect(touched).toEqual([]);
    });

  it('add_manager の準備は、委任の照合に失敗したら repository を調べず、承認も出さない', async () => {
    const actions = directorActions();
    vi.mocked(actions.authorizeAddManager).mockImplementation(() => { throw new Error('No human instruction'); });
    await withDirector(actions, async (client, events) => {
      vi.mocked(resolveGitRepositoryDirectory).mockClear();
      const result = await client.callTool({ name: 'takt_add_manager', arguments: { repositoryDirectory: project } });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('No human instruction');
      expect(actions.authorizeAddManager).toHaveBeenCalledOnce();
      expect(resolveGitRepositoryDirectory).not.toHaveBeenCalled();
      expect(actions.addManager).not.toHaveBeenCalled();
      expect(events).toEqual([]);
    });
  });
});
