import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { createDaemonDispatcher, type DaemonDispatcher } from '../features/daemon/dispatcher.js';
import { createTurnProcessHost } from '../features/daemon/turnProcessHost.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import type { DaemonBus } from '../core/daemon/ports.js';
import type { ManagedProcess } from '../shared/utils/spawn.js';
import type { DaemonProcessMessage, TurnProcessMessage } from '../core/daemon/processProtocol.js';
import { harness, input } from './helpers/controlledDaemon.js';
import { deferred } from './helpers/daemon-turn.js';

const doubles = vi.hoisted(() => ({ spawn: vi.fn() }));
// ターン用プロセスだけを差し替える。イベントの保存先のロックは本物のプロセス照会を使う。
vi.mock('../shared/utils/spawn.js', async (original) => {
  const actual = await original<typeof import('../shared/utils/spawn.js')>();
  return { ...actual, spawnManagedProcess: (...args: Parameters<typeof actual.spawnManagedProcess>) =>
    /daemon-turn/.test(args[1][0] ?? '') ? doubles.spawn(...args) : actual.spawnManagedProcess(...args) };
});

function turnProcessDouble() {
  const child = Object.assign(new EventEmitter(), { connected: true }) as ChildProcess;
  child.kill = vi.fn(() => true);
  child.on('disconnect', () => { Object.defineProperty(child, 'connected', { value: false }); });
  const messages: DaemonProcessMessage[] = [];
  const started = deferred<void>();
  child.send = vi.fn((message: unknown, callback: unknown) => {
    const sent = message as DaemonProcessMessage;
    messages.push(sent);
    if (sent.kind === 'initialize') queueMicrotask(() => { receive({ kind: 'ready' }); });
    if (sent.kind === 'start_turn') started.resolve();
    (callback as (error: Error | null) => void)(null);
    return true;
  }) as typeof child.send;
  const exit = deferred<{ code: number | null; signal: NodeJS.Signals | null }>();
  const managed: ManagedProcess = { child, wait: () => exit.promise, waitForExit: () => exit.promise, terminate: async () => { await exit.promise; } };
  doubles.spawn.mockReturnValue(managed);
  const receive = (message: Omit<TurnProcessMessage, 'protocolVersion' | 'launchId'>): void => {
    const initialization = messages.find((item) => item.kind === 'initialize')!;
    child.emit('message', { protocolVersion: initialization.protocolVersion, launchId: initialization.launchId, ...message });
  };
  return { child, exit, started: started.promise };
}

// #353: ホストが生きたまま IPC だけが切れたとき、ターンの終わりの通知と終端の記録は、それぞれ1回だけになる。
it('settles a turn exactly once when its IPC is lost while the host stays alive', async () => {
  const h = await harness();
  const store = new FileEventStore(getGlobalConfigDir());
  const markSettled = vi.spyOn(store, 'markSettled');
  const turnProcess = turnProcessDouble();
  const finished: Parameters<DaemonBus['post']>[0][] = [];
  let dispatcher: DaemonDispatcher | undefined;
  const host = createTurnProcessHost({ configDirectory: getGlobalConfigDir(), onError: h.failures, bus: {
    post: async (message) => { if (message.kind === 'turn_finished') finished.push(message); await dispatcher!.post(message); },
    request: (turn, request, signal) => dispatcher!.request(turn, request, signal),
  } });
  dispatcher = await createDaemonDispatcher({ store, runner: host, conversations: h.owner, stateRequests: h.stateRequests,
    resources: h.resources, limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 }, onFailure: h.failures });
  try {
    await dispatcher.accept(input('ipc-loss'));
    await turnProcess.started;
    turnProcess.child.emit('disconnect');
    turnProcess.exit.resolve({ code: 1, signal: null });
    await vi.waitFor(() => { expect(markSettled).toHaveBeenCalled(); });
    await dispatcher.drain();
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ kind: 'turn_finished', outcome: { kind: 'failed' } });
    expect(markSettled.mock.calls.map(([eventId]) => eventId)).toEqual(['ipc-loss']);
    expect(markSettled.mock.calls[0]![1]).toMatchObject({ outcome: { kind: 'failed' } });
    expect(h.failures).not.toHaveBeenCalled();
  } finally {
    await dispatcher.control({ kind: 'stop' });
  }
});
