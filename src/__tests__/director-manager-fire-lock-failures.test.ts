import { beforeEach, expect, it, vi } from 'vitest';
import { basename } from 'node:path';
import { fireDirectorManager } from '../features/director/managerLifecycle.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ManagerLifecycleError } from '../core/daemon/managerLifecycleFailure.js';

const doubles = vi.hoisted(() => ({ acquire: vi.fn(), setFired: vi.fn(), isFired: vi.fn(), goals: vi.fn() }));
vi.mock('../infra/daemon/lock.js', async (original) => ({
  ...await original<typeof import('../infra/daemon/lock.js')>(),
  FileAsyncLock: class { acquire = doubles.acquire; },
}));
vi.mock('../infra/task/gitRepositoryDirectory.js', () => ({ resolveGitRepositoryDirectory: async (path: string) => path }));
vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof import('node:fs/promises')>(),
  realpath: async (path: string) => path, stat: async () => ({ isDirectory: () => true }), access: vi.fn() }));
vi.mock('../infra/director/managerGoals.js', () => ({ readDirectorManagerGoals: async function* () {
  for (const goal of await doubles.goals()) yield goal;
} }));
vi.mock('../infra/director/managerState.js', () => ({ DirectorManagerStateStore: class { setFired = doubles.setFired; isFired = doubles.isFired; } }));

const { FileLockBusyError, FileLockReleaseError } = await import('../infra/daemon/lock.js');
const workspace = { kind: 'workspace' as const, workspaceId: '550e8400-e29b-41d4-a716-446655440000' };
const workspaceId = conversationId(workspace);
const memberIds = ['/a', '/b'].map((repositoryDirectory) => conversationId({ kind: 'repository', repositoryDirectory }));
const signal = () => new AbortController().signal;

function routing() {
  const value = new DaemonRouting('/config');
  vi.spyOn(value, 'assignments').mockResolvedValue([workspace]);
  vi.spyOn(value, 'display').mockResolvedValue({ ...workspace, name: 'apps', repositoryDirectories: ['/a', '/b'] });
  vi.spyOn(value, 'permits').mockResolvedValue(true);
  return value;
}

/** Each lock id maps to how its acquisition and release behave. */
function locks(behavior: Record<string, { busy?: true; releaseFails?: true }>) {
  doubles.acquire.mockImplementation(async (path: string) => {
    const lock = behavior[basename(path, '.lock')] ?? {};
    if (lock.busy) throw new FileLockBusyError();
    return async () => { if (lock.releaseFails) throw new Error(`release failed: ${path}`); };
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  doubles.isFired.mockResolvedValue(false);
  doubles.goals.mockResolvedValue([]);
});

it('reports a busy member lifecycle lock as busy only and saves nothing', async () => {
  locks({ [memberIds[1]!]: { busy: true } });
  const error = await fireDirectorManager(routing(), workspaceId, signal()).catch((value: unknown) => value);
  expect(error).toBeInstanceOf(ManagerLifecycleError);
  expect(error).toMatchObject({ codes: ['MANAGER_LIFECYCLE_BUSY'], saved: false });
  expect((error as Error).message).toMatch(/^MANAGER_LIFECYCLE_BUSY: .*Retry firing the manager once in a separate request/);
  expect(doubles.setFired).not.toHaveBeenCalled();
  expect(doubles.acquire.mock.calls.map(([, options]) => options)).toEqual(
    [workspaceId, ...memberIds.slice().sort()].map(() => expect.objectContaining({ busyOnDeadline: true })));
});

it('reports busy and cleanup failure together when an acquired lock cannot be released after the busy one', async () => {
  locks({ [workspaceId]: { releaseFails: true }, [memberIds[1]!]: { busy: true } });
  const error = await fireDirectorManager(routing(), workspaceId, signal()).catch((value: unknown) => value);
  expect(error).toMatchObject({ codes: ['MANAGER_LIFECYCLE_BUSY', 'MANAGER_LIFECYCLE_CLEANUP_FAILED'], saved: false });
  expect((error as Error).message).not.toContain('/config');
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('reports a release failure after the fired flag was saved as cleanup only and says it was saved', async () => {
  locks({ [memberIds[0]!]: { releaseFails: true } });
  const error = await fireDirectorManager(routing(), workspaceId, signal()).catch((value: unknown) => value);
  expect(error).toMatchObject({ codes: ['MANAGER_LIFECYCLE_CLEANUP_FAILED'], saved: true });
  expect((error as Error).message).toContain('The manager was already fired.');
  expect(doubles.setFired).toHaveBeenCalledExactlyOnceWith(workspaceId, true, expect.any(AbortSignal));
});

it('classifies a release failure inside acquisition after a cancellation as cleanup', async () => {
  doubles.acquire.mockRejectedValueOnce(new AggregateError([new DOMException('I/O deadline exceeded', 'TimeoutError'),
    new FileLockReleaseError([new Error('unlink failed')])], 'Lock acquisition and cleanup failed'));
  const error = await fireDirectorManager(routing(), workspaceId, signal()).catch((value: unknown) => value);
  expect(error).toMatchObject({ codes: ['MANAGER_LIFECYCLE_CLEANUP_FAILED'], saved: false });
});

it('keeps an ordinary refusal unclassified', async () => {
  locks({});
  doubles.goals.mockRejectedValue(new Error('Cannot fire manager: unfinished goal g'));
  const error = await fireDirectorManager(routing(), workspaceId, signal()).catch((value: unknown) => value);
  expect(error).not.toBeInstanceOf(ManagerLifecycleError);
  expect((error as Error).message).toBe('Cannot fire manager: unfinished goal g');
});
