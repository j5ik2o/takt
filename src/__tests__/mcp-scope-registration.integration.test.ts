import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDirectorMcpServer, DIRECTOR_TOOL_NAMES } from '../features/director/mcp.js';
import { TAKT_MCP_READ_ONLY_TOOL_NAMES, type TaktMcpServerOptions } from '../features/mcp/server.js';
import { MANAGER_ASSIGNMENT_ENV } from '../features/manager/assignment.js';
import type { ConversationCommand, PortOutput } from '../features/manager/conversationPort.js';
import type { ManagerMcpConnection } from '../features/manager/managerMcpConnection.js';
import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ConversationRecordSchema } from '../infra/conversations/schema.js';
import { goalId, goalInput } from './helpers/goal-fixtures.js';
import { DIRECTOR_REGISTRATION_TOOL } from '../features/mcp/directorGoalRegistration.js';
import type { ManagerAssignmentIdentity } from '../features/manager/assignment.js';
import type { DirectorRegistrationContext } from '../core/daemon/goalRegistration.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { conversationRecord } from './helpers/conversation-fixtures.js';
import {
  APPROVAL_KINDS, connectInMemory, createObservedTaktServer, createScopeSandbox, listStdioToolNames, listToolNames,
  loadScopeModule, resultText, saveGoal, SCOPE_MODULES,
  type ObservedApproval, type ScopeSandbox, type ToolRegistration,
} from './helpers/mcp-scope-fixtures.js';

// 呼出しを成功させるために、daemon に届く3つの境界だけを差し替える。
vi.mock('../features/manager/autoRun.js', () => ({ ensureManagerRun: vi.fn(async () => {}) }));
vi.mock('../features/daemon/lifecycle.js', async (original) => ({
  ...await original<typeof import('../features/daemon/lifecycle.js')>(), ensureDaemon: vi.fn(async () => {}),
}));
vi.mock('../features/manager/conversationIpcClient.js', async () => {
  const { goalRecord } = await import('./helpers/goal-fixtures.js');
  return {
    ConversationIpcClient: class {
      private listener: ((output: PortOutput) => void) | undefined;
      async connect(): Promise<void> {}
      onOutput(listener: (output: PortOutput) => void): () => void { this.listener = listener; return () => {}; }
      subscribe(): () => void { return () => {}; }
      async refresh(): Promise<void> {}
      close(): void {}
      async submit(command: ConversationCommand, accepted: (operationId: string) => void) {
        const operationId = '750e8400-e29b-41d4-a716-446655440077';
        accepted(operationId);
        const result = command.kind === 'approve_summary'
          ? { kind: 'goal_registered' as const, goal: goalRecord() }
          : { kind: 'notice' as const, message: 'dismissed' };
        queueMicrotask(() => this.listener?.({ kind: 'result', operationId, result }));
        return { kind: 'accepted' as const, operationId };
      }
    },
  };
});

let sandbox: ScopeSandbox;
beforeEach(() => { sandbox = createScopeSandbox(); });
afterEach(() => { sandbox.dispose(); });

const requestDaemon: NonNullable<TaktMcpServerOptions['requestDaemon']> = async (request) => {
  if (request.kind === 'wait_command') return { kind: 'wait_command_registered', id: randomUUID() };
  if (request.kind === 'publish_epic_events') return { kind: 'epic_events_published' };
  throw new Error(`Unexpected daemon request: ${request.kind}`);
};
const goalExecutionConnection = { assertConnected: async () => {} } as unknown as ManagerMcpConnection;

interface Call { name: string; arguments: Record<string, unknown> }
interface Entry {
  options: TaktMcpServerOptions;
  calls: (client: Client) => AsyncGenerator<Call, void, string>;
}

async function managerEntry(calls: (repository: string) => Entry['calls']): Promise<Entry> {
  const repository = sandbox.repository('project');
  await saveGoal(repository);
  const workspace = await createWorkspace({
    globalConfigDirectory: getGlobalConfigDir(), name: 'scope', repositoryDirectories: [repository],
  });
  return {
    options: {
      toolSet: 'manager', allowedProjectRoot: repository, requestDaemon, goalExecutionConnection,
      managerAssignment: { kind: 'workspace', workspaceId: workspace.id },
    },
    calls: calls(repository),
  };
}

/** daemon が人の承認を受けて manager に渡した Director の登録案を、受け付け済みの実行中イベントとして置く。 */
async function saveApprovedDirectorProposal(owner: ManagerAssignmentIdentity, repositoryDirectory: string): Promise<DirectorRegistrationContext> {
  const directory = getGlobalConfigDir();
  const managerId = conversationId(owner);
  await new ConversationStateStore(directory).create({ ...conversationRecord(repositoryDirectory), id: managerId, assignment: owner, revision: 0, pending: null });
  const context: DirectorRegistrationContext = { operationId: randomUUID(), proposal: {
    directorConversationId: conversationId({ kind: 'daemon' }), revision: 1, managerId, repositoryDirectory,
    summary: { objective: 'objective', acceptanceCriteria: ['criterion'], constraints: [], outOfScope: [],
      specifications: { gherkin: 'Feature: scope\n  Scenario: register\n    Then it is approved' },
      startBranch: 'main', integrationBranch: 'main' },
  } };
  const eventId = `approved-${randomUUID()}`;
  const events = new FileEventStore(directory);
  await events.accept({ eventId, requestId: `request-${randomUUID()}`, operationId: context.operationId, acceptedSequence: 1,
    lane: 'other', source: 'director', conversationId: managerId, occurredAt: new Date().toISOString(),
    event: { kind: 'director_message', directorConversationId: context.proposal.directorConversationId, text: 'approved',
      origin: 'human', repositoryDirectory, registration: context.proposal } });
  await events.markStarted(eventId, { conversationId: managerId, operationId: context.operationId, generation: 1 });
  return context;
}

/** 登録案の4つの別名が成功するように、起動元の会話に保留中の案を1件置く。 */
function savePendingProposal(repositoryDirectory: string): string {
  const assignment = { kind: 'repository' as const, repositoryDirectory };
  const id = conversationId(assignment);
  const directory = join(getGlobalConfigDir(), 'conversations');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, `${id}.json`), JSON.stringify(ConversationRecordSchema.parse({
    schemaVersion: 1, id, agent: 'manager', assignment, counterpart: { namespace: 'local', id: 'operator' },
    lastSpeaker: null, provider: 'mock', model: null, sessionId: null, bindings: [], revision: 3,
    pending: { revision: 3, repositoryDirectory, summary: goalInput() }, approval: null, running: null,
  })), { mode: 0o600 });
  return id;
}

const ENTRY_KINDS: Record<string, () => Promise<Entry>> = {
  '通常の登録（O）': () => managerEntry((cwd) => async function* () {
    yield { name: 'takt_list_goals', arguments: { cwd } };
    yield { name: 'takt_get_goal', arguments: { cwd, goalId } };
    yield { name: 'takt_list_tasks', arguments: { cwd } };
    yield { name: 'takt_list_goal_questions', arguments: { cwd, goalId } };
    yield { name: 'takt_list_goal_work_log', arguments: { cwd, goalId } };
  }),
  '担当の管理（W）': () => managerEntry(() => async function* () {
    const second = sandbox.repository('second');
    yield { name: 'takt_rename_workspace', arguments: { name: 'renamed' } };
    yield { name: 'takt_add_workspace_repository', arguments: { repositoryDirectory: second } };
    yield { name: 'takt_remove_workspace_repository', arguments: { repositoryDirectory: second } };
  }),
  'Epic（E）': () => managerEntry((cwd) => async function* () {
    const created = yield {
      name: 'takt_create_epic', arguments: {
        cwd, objective: 'objective', acceptanceCriteria: [{ id: 'c1', description: 'description' }],
        verificationProcedure: { version: 1, steps: ['run'] }, reason: 'create',
      },
    };
    const epicId = (JSON.parse(created) as { epic: { id: string } }).epic.id;
    yield { name: 'takt_get_epic', arguments: { cwd, epicId } };
    yield { name: 'takt_list_epics', arguments: { cwd } };
    yield { name: 'takt_update_epic_definition', arguments: { cwd, epicId, changes: { objective: 'updated' }, reason: 'update' } };
    yield { name: 'takt_abort_epic', arguments: { cwd, epicId, reason: 'abort' } };
  }),
  '接続条件付きのゴール実行（G）': () => managerEntry((cwd) => async function* () {
    yield { name: 'takt_pause_goal', arguments: { cwd, goalId } };
    yield { name: 'takt_resume_goal', arguments: { cwd, goalId } };
  }),
  'view=workspace': () => managerEntry((cwd) => async function* () {
    yield { name: 'takt_list_tasks', arguments: { cwd, view: 'workspace' } };
  }),
  '接続条件付きの wait_command': () => managerEntry((cwd) => async function* () {
    yield { name: 'takt_wait_command', arguments: { cwd, command: 'true', description: 'wait' } };
  }),
  'Director の登録案（D）': async () => {
    let repositoryDirectory = '';
    const entry = await managerEntry((repository) => {
      repositoryDirectory = repository;
      return async function* () {
        yield { name: DIRECTOR_REGISTRATION_TOOL, arguments: { decision: { kind: 'return', reason: 'scope' } } };
      };
    });
    const context = await saveApprovedDirectorProposal(entry.options.managerAssignment!, repositoryDirectory);
    return { ...entry, options: { ...entry.options, conversationTurn: () => ({ patrol: false, directorRegistration: context }) } };
  },
  '登録案の別名': async () => {
    const cwd = sandbox.repository('project');
    const owner = savePendingProposal(cwd);
    return {
      options: { toolSet: 'all', allowedProjectRoot: cwd },
      calls: async function* () {
        yield { name: 'takt_list_goal_registration_proposals', arguments: { cwd } };
        yield { name: 'takt_get_goal_registration_proposal', arguments: { cwd, conversationId: owner } };
        yield { name: 'takt_approve_goal_registration', arguments: { cwd, conversationId: owner, revision: 3 } };
        yield { name: 'takt_reject_goal_registration', arguments: { cwd, conversationId: owner, revision: 3 } };
      },
    };
  },
};

async function listDirectorToolNames(): Promise<string[]> {
  const unused = async (): Promise<never> => { throw new Error('tools/list must not call director actions'); };
  const server = createDirectorMcpServer(getGlobalConfigDir(), {
    setQuestionRoute: unused, authorizeAddManager: () => {}, authorizeFireManager: () => {}, addManager: unused, fireManager: unused,
    tellManager: unused, withdrawManagerInquiry: unused, notifyHuman: unused,
  }, new AbortController().signal, { bind: () => ({ run: (_id, action) => action(new AbortController().signal) }) });
  const connection = await connectInMemory(server);
  try { return await listToolNames(connection.client); }
  finally { await connection.close(); }
}

describe('登録名と読取り用途がそろう', () => {
  it('toolSet 別の tools/list の実名と、条件付き登録と director を含めて、登録表が一致する', async () => {
    const repository = sandbox.repository('project');
    const assignment = { [MANAGER_ASSIGNMENT_ENV]: JSON.stringify({ kind: 'repository', repositoryDirectory: repository }) };
    const [all, readOnly, manager] = await Promise.all([
      listStdioToolNames('all'), listStdioToolNames('read-only'), listStdioToolNames('manager', assignment),
    ]);
    const connected = await connectInMemory(createObservedTaktServer({
      toolSet: 'manager', allowedProjectRoot: repository, requestDaemon, goalExecutionConnection,
    }, () => {}));
    const conditional = await listToolNames(connected.client);
    await connected.close();
    const director = await listDirectorToolNames();

    expect(readOnly).toEqual([...TAKT_MCP_READ_ONLY_TOOL_NAMES].sort());
    expect(director).toEqual([...DIRECTOR_TOOL_NAMES].sort());
    const conditionalOnly = ['takt_abort_goal', 'takt_finish_goal', 'takt_pause_goal', 'takt_resume_goal', 'takt_wait_command'];
    expect(conditional.filter((name) => !manager.includes(name))).toEqual(conditionalOnly);

    const registry = await loadScopeModule(SCOPE_MODULES.registry);
    expect(registry).toMatchObject({ MCP_TOOL_REGISTRATIONS: expect.any(Array) });
    const registrations = [...registry.MCP_TOOL_REGISTRATIONS as readonly ToolRegistration[]];
    const servers = [...new Set(registrations.map((entry) => entry.server))];
    // view と同名の tell を別の登録にするかは決まっていないので、同じ名前の複数の行は1つに数える。
    const namesByServer = servers.map((server) => [...new Set(registrations.filter((entry) => entry.server === server)
      .map((entry) => entry.name))].sort());
    const normal = [...new Set([...all, ...readOnly, ...manager, ...conditional])].sort();
    expect(namesByServer).toHaveLength(2);
    expect(namesByServer).toEqual(expect.arrayContaining([normal, director]));

    const normalServer = registrations.find((entry) => entry.name === 'takt_create_goal')!.server;
    const purposeOf = (name: string): string | undefined => registrations
      .find((entry) => entry.server === normalServer && entry.name === name)?.purpose;
    const representatives = ['takt_list_goals', 'takt_get_goal', 'takt_create_goal'].map(purposeOf);
    expect(new Set(representatives).size).toBe(3);
    expect([...new Set(registrations.map((entry) => entry.purpose))].sort()).toEqual([...representatives].sort());
    for (const name of ['takt_list_goals', 'takt_get_goal']) {
      expect(registrations.find((entry) => entry.server !== normalServer && entry.name === name)?.purpose, name)
        .toBe(purposeOf(name));
    }
  });

  it.each(Object.keys(ENTRY_KINDS))('呼出し時の要求 ID を持つ承認イベントが、登録表の用途で届く: %s', async (kind) => {
    const entry = await ENTRY_KINDS[kind]!();
    const events: ObservedApproval[] = [];
    const connection = await connectInMemory(createObservedTaktServer(entry.options, (event) => { events.push(event); }));
    const observed: { tool: string; events: ObservedApproval[] }[] = [];
    try {
      const calls = entry.calls(connection.client);
      for (let step = await calls.next(); !step.done;) {
        const before = events.length;
        const result = await connection.client.callTool(step.value);
        // 今の本番でも呼出し自体は成功する。ここで落ちるのは試験の足場の誤り。
        expect(result.isError ?? false, `${step.value.name}: ${resultText(result)}`).toBe(false);
        observed.push({ tool: step.value.name, events: events.slice(before) });
        step = await calls.next(resultText(result));
      }
    } finally { await connection.close(); }

    expect(observed.map(({ tool, events: emitted }) => ({
      tool,
      reportedTools: [...new Set(emitted.map((event) => event.tool))],
      requestIds: new Set(emitted.map((event) => event.requestId)).size,
    }))).toEqual(observed.map(({ tool }) => ({ tool, reportedTools: [tool], requestIds: 1 })));
    const requestIds = observed.map(({ events: emitted }) => emitted[0]!.requestId);
    expect(new Set(requestIds).size).toBe(observed.length);

    const registry = await loadScopeModule(SCOPE_MODULES.registry);
    expect(registry).toMatchObject({ MCP_TOOL_REGISTRATIONS: expect.any(Array) });
    const registrations = registry.MCP_TOOL_REGISTRATIONS as readonly ToolRegistration[];
    const normalServer = registrations.find((candidate) => candidate.name === 'takt_create_goal')!.server;
    for (const { tool, events: emitted } of observed) {
      const purposes = registrations.filter((candidate) => candidate.server === normalServer && candidate.name === tool)
        .map((candidate) => candidate.purpose);
      expect(emitted.filter((event) => purposes.includes(event.purpose)).length, `${tool}: ${purposes.join(', ')}`)
        .toBeGreaterThan(0);
      for (const event of emitted) {
        expect(APPROVAL_KINDS, tool).toContain(event.kind);
        expect(event.target, tool).toBeTypeOf('object');
        expect(event.requestId, tool).toBeTypeOf('string');
      }
    }
  });
});
