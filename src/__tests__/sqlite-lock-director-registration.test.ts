import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDaemonStateRequests } from '../features/daemon/stateRequests.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { FileLockBusyError } from '../infra/daemon/lock.js';
import { conversationId } from '../infra/conversations/identity.js';
import { acquireSqliteLocks } from '../infra/locks/acquireAsync.js';
import { initializeLockRoot, repositoryManagerKeys } from '../infra/locks/registry.js';
import { enableSqliteLocksForTests } from '../shared/utils/sqlite-lock-activation.js';
import type { DaemonIngress } from '../core/daemon/ports.js';
import { directorConversationRecord } from './helpers/conversation-fixtures.js';
import { turnStart } from './helpers/daemon-turn.js';

const doubles = vi.hoisted(() => ({ add: vi.fn(), fire: vi.fn() }));
vi.mock('../features/director/managerLifecycle.js', () => ({ addDirectorManager: doubles.add, fireDirectorManager: doubles.fire }));

let base: string;
let config: string;
let repository: string;
const signal = () => new AbortController().signal;

beforeEach(() => {
  vi.resetAllMocks();
  base = realpathSync(mkdtempSync(join(tmpdir(), 'takt-sqlite-director-')));
  config = join(base, 'config');
  repository = join(base, 'repository');
  execFileSync('git', ['init', '-q', '-b', 'main', repository]);
  mkdirSync(config);
  enableSqliteLocksForTests(true);
});
afterEach(() => {
  enableSqliteLocksForTests(false);
  rmSync(base, { recursive: true, force: true });
});

function fixture() {
  const director = directorConversationRecord();
  const store = new ConversationStateStore(config);
  vi.spyOn(store, 'read').mockImplementation(async (id) => id === director.id
    ? { record: director, state: { ...turnStart().state, assignment: director.assignment } } : undefined);
  const routing = new DaemonRouting(config);
  const conversations = new DaemonConversations(store, routing, new DaemonNotifications(config),
    async () => {}, (error) => { throw error; }, { readTurns: async () => [] });
  const accept = vi.fn<DaemonIngress['accept']>();
  const owner = createDaemonStateRequests({ conversations, ingress: { accept }, connectedPorts: () => [] });
  return { owner, turn: { ...turnStart().turn, conversationId: director.id } };
}

const assignmentKey = () => ({ kind: 'repository-assignment' as const,
  repositoryManagerId: conversationId({ kind: 'repository', repositoryDirectory: repository }) });

it('reserves the repository keys and holds its assignment lock in the daemon until the registration has saved', async () => {
  await initializeLockRoot('repository', repository, []);
  await initializeLockRoot('config', config, []);
  const f = fixture();
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
  let heldDuringSave: unknown;
  doubles.add.mockImplementation(async () => {
    heldDuringSave = await acquireSqliteLocks(config, [assignmentKey()], { signal: signal(), timeoutMs: 100, failIfLocked: true })
      .then(async (release) => { await release(); return 'free'; }, (error: unknown) => error);
    return { managerId };
  });
  expect(await f.owner.handle(f.turn, { kind: 'add_director_manager', repositoryDirectories: [repository] }, signal()))
    .toEqual({ kind: 'director_manager_added', managerId });
  expect(heldDuringSave).toBeInstanceOf(FileLockBusyError);
  const release = await acquireSqliteLocks(config, repositoryManagerKeys(repository), { signal: signal(), timeoutMs: 100 });
  await release();
});

it('refuses a registration for a repository whose lock storage is not initialized, before saving anything', async () => {
  await initializeLockRoot('config', config, []);
  const f = fixture();
  const reply = await f.owner.handle(f.turn, { kind: 'add_director_manager', repositoryDirectories: [repository] }, signal());
  expect(reply).toMatchObject({ kind: 'error', code: 'forbidden', message: expect.stringContaining('not initialized') });
  expect(doubles.add).not.toHaveBeenCalled();
});
