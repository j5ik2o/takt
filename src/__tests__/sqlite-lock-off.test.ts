import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sqliteLocksEnabled } from '../shared/utils/sqlite-lock-activation.js';
import { initLocks } from '../features/locks/initLocks.js';
import { addWorkspaceRepository, createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { GoalStore } from '../infra/goals/store.js';
import { TaskStore } from '../infra/task/store.js';
import { withWorkspaceEpicLock } from '../infra/epics/lock.js';
import { withManagerLifecycleLock } from '../infra/conversations/managerLifecycleLock.js';
import { withRepositoryAssignmentLocks } from '../infra/conversations/assignmentLock.js';
import { createDaemonStateRequests } from '../features/daemon/stateRequests.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { conversationId } from '../infra/conversations/identity.js';
import type { DaemonIngress } from '../core/daemon/ports.js';
import { directorConversationRecord } from './helpers/conversation-fixtures.js';
import { turnStart } from './helpers/daemon-turn.js';
import { goalRecord } from './helpers/goal-fixtures.js';

/**
 * With the build constant off, no new SQLite entry point runs: every registry and acquisition function throws
 * here if anything reaches it, and no lock storage directory appears in either root.
 */
const doubles = vi.hoisted(() => ({
  add: vi.fn(), fire: vi.fn(),
  reached: (name: string) => () => { throw new Error(`SQLite lock entry reached while off: ${name}`); },
}));
vi.mock('../infra/locks/registry.js', () => Object.fromEntries([
  'issueLockKeys', 'initializeLockRoot', 'recoverLockRoot', 'reserveRepositoryLockKeys', 'issueWorkspaceLockKeys',
  'issueGoalLockKey', 'repositoryManagerKeys', 'workspaceKeys',
].map((name) => [name, vi.fn(doubles.reached(name))])));
vi.mock('../infra/locks/acquireAsync.js', () => ({ acquireSqliteLocks: vi.fn(doubles.reached('acquireSqliteLocks')), withSqliteLocks: vi.fn(doubles.reached('withSqliteLocks')) }));
vi.mock('../infra/locks/acquireSync.js', () => ({ withSqliteLockSync: vi.fn(doubles.reached('withSqliteLockSync')) }));
vi.mock('../features/director/managerLifecycle.js', () => ({ addDirectorManager: doubles.add, fireDirectorManager: doubles.fire }));

let base: string;
let config: string;
const signal = () => new AbortController().signal;
const lockStorages = () => [join(config, 'locks-v3'), ...readdirSync(base).map((name) => join(base, name, '.takt', 'locks-v3'))].filter(existsSync);

function gitRepository(name: string): string {
  const directory = join(base, name);
  execFileSync('git', ['init', '-q', '-b', 'main', directory]);
  return realpathSync(directory);
}

beforeEach(() => {
  doubles.add.mockReset();
  base = realpathSync(mkdtempSync(join(tmpdir(), 'takt-sqlite-off-')));
  config = join(base, 'config');
  mkdirSync(config);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

it('keeps takt locks init and its recovery from preparing any lock storage', async () => {
  expect(sqliteLocksEnabled()).toBe(false);
  const repository = gitRepository('repository');
  for (const recover of [false, true]) {
    await expect(initLocks({ repositoryDirectory: repository, configDirectory: config, recover }))
      .rejects.toThrow('This TAKT build does not use the SQLite lock storage');
  }
  expect(lockStorages()).toEqual([]);
});

it('runs workspace creation, member addition, goal creation and every lock entry on the record-file locks', async () => {
  const first = gitRepository('first');
  const second = gitRepository('second');
  const workspace = await createWorkspace({ globalConfigDirectory: config, name: 'apps', repositoryDirectories: [first] });
  await addWorkspaceRepository(config, workspace.id, second);
  const goal = goalRecord();
  await new GoalStore(first).create(goal);
  await new GoalStore(first).update(goal.id, (current) => ({ ...current, objective: 'off' }));
  new TaskStore(first).update(() => ({ tasks: [] }));
  expect(await withWorkspaceEpicLock(config, workspace.id, async () => 1)).toBe(1);
  expect(await withManagerLifecycleLock(config, conversationId({ kind: 'workspace', workspaceId: workspace.id }), signal(), async () => 2)).toBe(2);
  expect(await withRepositoryAssignmentLocks(config, [first, second], signal(), async () => 3)).toBe(3);
  expect(lockStorages()).toEqual([]);
});

it('keeps the daemon registration on the queue without reserving keys or taking SQLite locks', async () => {
  const repository = gitRepository('repository');
  const director = directorConversationRecord();
  const store = new ConversationStateStore(config);
  vi.spyOn(store, 'read').mockImplementation(async (id) => id === director.id
    ? { record: director, state: { ...turnStart().state, assignment: director.assignment } } : undefined);
  const conversations = new DaemonConversations(store, new DaemonRouting(config), new DaemonNotifications(config),
    async () => {}, (error) => { throw error; }, { readTurns: async () => [] });
  const owner = createDaemonStateRequests({ conversations, ingress: { accept: vi.fn<DaemonIngress['accept']>() }, connectedPorts: () => [] });
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
  doubles.add.mockResolvedValue({ managerId });
  expect(await owner.handle({ ...turnStart().turn, conversationId: director.id },
    { kind: 'add_director_manager', repositoryDirectories: [repository] }, signal()))
    .toEqual({ kind: 'director_manager_added', managerId });
  expect(doubles.add).toHaveBeenCalledOnce();
  expect(lockStorages()).toEqual([]);
});
