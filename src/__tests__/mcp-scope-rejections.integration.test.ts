import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTurnBusiness } from '../features/daemonTurn/turnBusiness.js';
import type { DirectorStateActions } from '../features/director/mcp.js';
import type { ManagerAssignmentIdentity } from '../features/manager/assignment.js';
import { startLocalMcpConnection } from '../features/mcp/localConnection.js';
import type { TaktMcpToolSet } from '../features/mcp/server.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { conversationId } from '../infra/conversations/identity.js';
import { addGoalQuestion } from '../infra/goals/questions.js';
import { GoalSchema } from '../infra/goals/schema.js';
import { turnStart } from './helpers/daemon-turn.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import {
  connectInMemory, createObservedDirectorServer, createObservedTaktServer, createScopeSandbox, resultText, saveGoal,
  type ObservedApproval, type ScopeSandbox,
} from './helpers/mcp-scope-fixtures.js';

/**
 * docs/design/mcp-scope-family.md の「無条件に Approved を発行しない」の観測。
 * 拒まれた呼出しは承認イベントを1件も出さず、同じ道具の通る呼出しは出す。
 * 呼出しはどれも入力の検証を通る形にして、拒否の理由で照合まで届いたことを確かめる。
 */
vi.mock('../features/manager/autoRun.js', () => ({ ensureManagerRun: vi.fn(async () => {}) }));

// 状態の操作は daemon のターンが作る本物を使う。ターンの中で動かすために、実行環境と会話の処理だけを差し替える。
const directorTurn = vi.hoisted(() => ({
  actions: undefined as unknown,
  run: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('../features/director/conversationRuntime.js', async (original) => ({
  ...await original<typeof import('../features/director/conversationRuntime.js')>(),
  createDaemonConversationRuntime: (_configDirectory: string, actions: unknown) => {
    directorTurn.actions = actions;
    return { close: async () => {} };
  },
}));
vi.mock('../features/manager/conversationService.js', async (original) => ({
  ...await original<typeof import('../features/manager/conversationService.js')>(),
  createConversationTurnService: () => ({
    execute: async () => {
      await directorTurn.run!();
      return { kind: 'completed', result: { kind: 'notice', message: '' } };
    },
  }),
}));

let sandbox: ScopeSandbox;
let project: string;
let outside: string;
let managerId: string;
let unknownManagerId: string;
let questionId: string;

beforeEach(async () => {
  sandbox = createScopeSandbox();
  project = sandbox.repository('project');
  outside = sandbox.repository('outside');
  await registerProject({
    globalConfigDirectory: getGlobalConfigDir(), projectDirectory: project, command: 'manager', managerUsed: true,
  });
  managerId = conversationId({ kind: 'repository', repositoryDirectory: project });
  // 形は正しいが、daemon の担当に無い manager の ID。
  unknownManagerId = conversationId({ kind: 'repository', repositoryDirectory: outside });
  const asked = addGoalQuestion(GoalSchema.parse({ ...goalRecord(), questionRoute: 'director' }),
    { questionType: 'routine', body: 'question', kind: 'question' });
  questionId = asked.questionId;
  await saveGoal(project, asked.goal);
  await saveGoal(outside);
});
afterEach(() => { sandbox.dispose(); });

interface Observation {
  isError: boolean;
  text: string;
  events: ObservedApproval[];
}

async function callOnce(client: Client, name: string, input: Record<string, unknown>, events: ObservedApproval[]) {
  const result = await client.callTool({ name, arguments: input });
  return { isError: result.isError === true, text: resultText(result), events: [...events] };
}

/** 起動根を project にした通常サーバーで1回呼ぶ。manager の担当は、指定が無ければ project の repository 担当になる。 */
async function callTakt(
  toolSet: TaktMcpToolSet, name: string, input: Record<string, unknown>, managerAssignment?: ManagerAssignmentIdentity,
): Promise<Observation> {
  const events: ObservedApproval[] = [];
  const connection = await connectInMemory(createObservedTaktServer(
    { toolSet, allowedProjectRoot: project, managerAssignment }, (event) => { events.push(event); },
  ));
  try { return await callOnce(connection.client, name, input, events); }
  finally { await connection.close(); }
}

async function workspaceAssignment(...others: string[]): Promise<ManagerAssignmentIdentity> {
  const workspace = await createWorkspace({
    globalConfigDirectory: getGlobalConfigDir(), name: 'scope', repositoryDirectories: [project, ...others],
  });
  return { kind: 'workspace', workspaceId: workspace.id };
}

/**
 * daemon のターンの中で、本物の状態の操作を持つ director を1回呼ぶ。
 * daemon への fire の要求には、担当に含まれる manager なら成功を、それ以外は担当外の失敗を返す。
 */
async function callDirectorInTurn(
  name: string, input: Record<string, unknown>, turnKind: 'human' | 'patrol' = 'human',
): Promise<Observation> {
  const business = await createTurnBusiness(getGlobalConfigDir(), { kind: 'daemon' });
  const turn = turnStart();
  turn.state.assignment = { kind: 'daemon' };
  turn.turn.conversationId = conversationId(turn.state.assignment);
  turn.event.conversationId = turn.turn.conversationId;
  if (turnKind === 'patrol') turn.event = { ...turn.event, source: 'watcher', event: { kind: 'patrol', goalIds: [] } };
  const request = async (message: { kind: string; managerId?: string }) => {
    if (message.kind !== 'fire_director_manager') throw new Error(`Unexpected daemon request: ${message.kind}`);
    return message.managerId === managerId
      ? { kind: 'director_manager_fired', managerId }
      : { kind: 'error', message: UNKNOWN_MANAGER };
  };
  let observed: Observation | undefined;
  directorTurn.run = async () => {
    observed = await callDirector(name, input, directorTurn.actions as DirectorStateActions);
  };
  await business.execute(turn, {
    signal: new AbortController().signal, request, progress: vi.fn(),
  } as unknown as Parameters<typeof business.execute>[1]);
  return observed!;
}

/** 本番と同じ HTTP の接続で director を1回呼び、状態の操作が呼ばれた回数も返す。 */
async function callDirector(name: string, input: Record<string, unknown>, turnActions?: DirectorStateActions) {
  const events: ObservedApproval[] = [];
  const tellManager = vi.fn(async () => ({ managerId }));
  const unused = async (): Promise<never> => { throw new Error(`Unexpected director action for ${name}`); };
  const actions: DirectorStateActions = {
    setQuestionRoute: unused, authorizeAddManager: () => {}, authorizeFireManager: () => {}, addManager: unused, fireManager: unused, tellManager,
    withdrawManagerInquiry: unused, notifyHuman: unused,
  };
  const connection = await startLocalMcpConnection((_request, _connection, resources) => createObservedDirectorServer(
    getGlobalConfigDir(), turnActions ?? actions, new AbortController().signal, resources, undefined,
    (event) => { events.push(event); },
  ));
  const client = new Client({ name: 'mcp-scope-rejections', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(connection.config.url), {
      requestInit: { headers: connection.config.headers },
    }));
    return { ...await callOnce(client, name, input, events), tells: tellManager.mock.calls.length };
  } finally {
    await client.close();
    await connection.dispose();
  }
}

interface Pair {
  tool: string;
  /** rejected の呼出しを拒む条件。 */
  condition: string;
  reason: string;
  rejected: () => Promise<Observation>;
  accepted: () => Promise<Observation>;
}

const questionRoute = (origin: 'human' | 'director') => ({ managerId, cwd: project, goalId, questionRoute: 'human', origin });
const NOT_A_HUMAN_INSTRUCTION = 'A current human instruction is required to change the question route';
const NOT_IN_A_WORKSPACE = 'Manager does not belong to a workspace';

/** 通る呼出しの守りを、下の PAIRS の同じ道具と共有する拒否。 */
const REJECTIONS_SHARING_A_GUARD: Record<string, Omit<Pair, 'accepted'>> = {
  'director の takt_fire_manager': {
    tool: 'takt_fire_manager', condition: '担当の中の manager を指す、人の指示でない巡回のターン',
    reason: 'Manager changes require a human message turn',
    rejected: () => callDirectorInTurn('takt_fire_manager', { managerId }, 'patrol'),
  },
  'director の takt_set_goal_question_route': {
    tool: 'takt_set_goal_question_route', condition: '人の指示でない巡回のターン',
    reason: NOT_A_HUMAN_INSTRUCTION,
    rejected: () => callDirectorInTurn('takt_set_goal_question_route', questionRoute('human'), 'patrol'),
  },
  'manager の takt_remove_workspace_repository': {
    tool: 'takt_remove_workspace_repository', condition: '担当の外の削除対象',
    reason: 'Repository is not assigned to this manager',
    rejected: async () => callTakt('manager', 'takt_remove_workspace_repository',
      { repositoryDirectory: outside }, await workspaceAssignment()),
  },
};

const OUTSIDE_ROOT = 'MCP cwd is outside the allowed project root';
const UNKNOWN_MANAGER = 'Manager is outside the daemon assignment';

const PAIRS: Record<string, Pair> = {
  'all の takt_get_goal': {
    tool: 'takt_get_goal', condition: '起動根の外の cwd',
    reason: OUTSIDE_ROOT,
    rejected: () => callTakt('all', 'takt_get_goal', { cwd: outside, goalId }),
    accepted: () => callTakt('all', 'takt_get_goal', { cwd: project, goalId }),
  },
  'all の takt_list_goals': {
    tool: 'takt_list_goals', condition: '起動根の外の cwd',
    reason: OUTSIDE_ROOT,
    rejected: () => callTakt('all', 'takt_list_goals', { cwd: outside }),
    accepted: () => callTakt('all', 'takt_list_goals', { cwd: project }),
  },
  'manager の takt_list_goals': {
    tool: 'takt_list_goals', condition: '担当の外の repository',
    reason: 'Git repository is not assigned to this manager',
    rejected: () => callTakt('manager', 'takt_list_goals', { cwd: outside }),
    accepted: () => callTakt('manager', 'takt_list_goals', { cwd: project }),
  },
  'manager の takt_list_tasks view=workspace': {
    tool: 'takt_list_tasks', condition: 'workspace に属さない担当',
    reason: 'Manager does not belong to a workspace',
    rejected: () => callTakt('manager', 'takt_list_tasks', { cwd: project, view: 'workspace' }),
    accepted: async () => callTakt('manager', 'takt_list_tasks', { cwd: project, view: 'workspace' }, await workspaceAssignment()),
  },
  'manager の takt_list_epics': {
    tool: 'takt_list_epics', condition: 'workspace に属さない担当',
    reason: 'An assigned workspace is required for Epic operations',
    rejected: () => callTakt('manager', 'takt_list_epics', { cwd: project }),
    accepted: async () => callTakt('manager', 'takt_list_epics', { cwd: project }, await workspaceAssignment()),
  },
  'director の takt_list_goals': {
    tool: 'takt_list_goals', condition: '存在しない managerId',
    reason: UNKNOWN_MANAGER,
    rejected: () => callDirector('takt_list_goals', { managerId: unknownManagerId, cwd: project }),
    accepted: () => callDirector('takt_list_goals', { managerId, cwd: project }),
  },
  'director の takt_get_goal_question': {
    tool: 'takt_get_goal_question', condition: '存在しない managerId',
    reason: UNKNOWN_MANAGER,
    rejected: () => callDirector('takt_get_goal_question', { managerId: unknownManagerId, cwd: project, goalId, questionId }),
    accepted: () => callDirector('takt_get_goal_question', { managerId, cwd: project, goalId, questionId }),
  },
  'director の takt_tell_manager': {
    tool: 'takt_tell_manager', condition: '存在しない managerId',
    reason: UNKNOWN_MANAGER,
    rejected: async () => {
      const observed = await callDirector('takt_tell_manager', { managerId: unknownManagerId, text: 'message', origin: 'director' });
      expect(observed.tells).toBe(0);
      return observed;
    },
    accepted: () => callDirector('takt_tell_manager', { managerId, text: 'message', origin: 'director' }),
  },
  'director の takt_fire_manager': {
    tool: 'takt_fire_manager', condition: 'daemon の担当に含まれない managerId',
    reason: UNKNOWN_MANAGER,
    rejected: () => callDirectorInTurn('takt_fire_manager', { managerId: unknownManagerId }),
    accepted: () => callDirectorInTurn('takt_fire_manager', { managerId }),
  },
  'director の takt_set_goal_question_route': {
    tool: 'takt_set_goal_question_route', condition: 'director 自身を指示元にする入力',
    reason: NOT_A_HUMAN_INSTRUCTION,
    rejected: () => callDirectorInTurn('takt_set_goal_question_route', questionRoute('director')),
    accepted: () => callDirectorInTurn('takt_set_goal_question_route', questionRoute('human')),
  },
  'manager の takt_rename_workspace': {
    tool: 'takt_rename_workspace', condition: 'workspace に属さない担当',
    reason: NOT_IN_A_WORKSPACE,
    rejected: () => callTakt('manager', 'takt_rename_workspace', { name: 'renamed' }),
    accepted: async () => callTakt('manager', 'takt_rename_workspace', { name: 'renamed' }, await workspaceAssignment()),
  },
  'manager の takt_remove_workspace_repository': {
    tool: 'takt_remove_workspace_repository', condition: 'workspace に属さない担当',
    reason: NOT_IN_A_WORKSPACE,
    rejected: () => callTakt('manager', 'takt_remove_workspace_repository', { repositoryDirectory: outside }),
    accepted: async () => {
      const second = sandbox.repository('second');
      return callTakt('manager', 'takt_remove_workspace_repository',
        { repositoryDirectory: second }, await workspaceAssignment(second));
    },
  },
};

describe('拒まれた呼出しでは承認のイベントを出さない', () => {
  it.each([...Object.entries(PAIRS), ...Object.entries(REJECTIONS_SHARING_A_GUARD)]
    .map(([name, pair]) => [`${name}（${pair.condition}）`, pair] as const))(
    '拒まれた呼出しは承認イベントが0件: %s', async (_title, pair) => {
      const observed = await pair.rejected();
      expect(observed.isError, observed.text).toBe(true);
      expect(observed.text).toContain(pair.reason);
      expect(observed.events.map(({ tool, kind, purpose }) => ({ tool, kind, purpose }))).toEqual([]);
    });

  it.each(Object.entries(PAIRS))('同じ道具の通る呼出しは承認イベントを出す: %s', async (_name, pair) => {
    const observed = await pair.accepted();
    expect(observed.isError, observed.text).toBe(false);
    expect(observed.events.length).toBeGreaterThan(0);
    expect([...new Set(observed.events.map((event) => event.tool))]).toEqual([pair.tool]);
  });
});
