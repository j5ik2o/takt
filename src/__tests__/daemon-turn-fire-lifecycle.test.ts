import { expect, it, vi } from 'vitest';
import { createTurnBusiness } from '../features/daemonTurn/turnBusiness.js';
import type { DirectorStateActions } from '../features/director/mcp.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ManagerLifecycleError } from '../core/daemon/managerLifecycleFailure.js';
import { turnStart } from './helpers/daemon-turn.js';

const directorTurn = vi.hoisted(() => ({ actions: undefined as unknown, run: undefined as (() => Promise<void>) | undefined }));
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

const managerId = `manager-${'a'.repeat(64)}`;

async function fireInDirectorTurn(reply: unknown): Promise<unknown> {
  const business = await createTurnBusiness(getGlobalConfigDir(), { kind: 'daemon' });
  const turn = turnStart();
  turn.state.assignment = { kind: 'daemon' };
  turn.turn.conversationId = conversationId(turn.state.assignment);
  turn.event.conversationId = turn.turn.conversationId;
  let outcome: unknown;
  directorTurn.run = async () => {
    outcome = await (directorTurn.actions as DirectorStateActions).fireManager(managerId, new AbortController().signal)
      .catch((error: unknown) => error);
  };
  await business.execute(turn, { signal: new AbortController().signal, request: async () => reply, progress: vi.fn() } as unknown as
    Parameters<typeof business.execute>[1]);
  return outcome;
}

it('turns a daemon lifecycle failure reply into the structured lifecycle error with its correlation ID', async () => {
  const lifecycle = { codes: ['MANAGER_LIFECYCLE_CLEANUP_FAILED'], saved: true, correlationId: '0f8fad5b-d9cb-469f-a165-70867728950e' };
  const error = await fireInDirectorTurn({ kind: 'error', code: 'forbidden', message: 'ignored', lifecycle });
  expect(error).toBeInstanceOf(ManagerLifecycleError);
  expect(error).toMatchObject(lifecycle);
  expect((error as Error).message).toBe('MANAGER_LIFECYCLE_CLEANUP_FAILED: Releasing a manager lifecycle lock failed. The manager was already fired.');
});

it('keeps an ordinary daemon refusal as its message', async () => {
  const error = await fireInDirectorTurn({ kind: 'error', code: 'forbidden', message: 'Manager is outside the daemon assignment' });
  expect(error).not.toBeInstanceOf(ManagerLifecycleError);
  expect((error as Error).message).toBe('Manager is outside the daemon assignment');
});
