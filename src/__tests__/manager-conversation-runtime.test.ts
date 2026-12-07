import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConversationRuntime } from '../features/manager/conversationRuntime.js';
import { deferred } from './helpers/daemon-turn.js';
import { makeProvider } from './test-helpers.js';
import type { ManagerConversationPlan } from '../features/manager/conversationPlan.js';
import { createHash } from 'node:crypto';
import { conversationId } from '../infra/conversations/identity.js';
import type { DirectorRegistrationContext } from '../core/daemon/goalRegistration.js';

const doubles = vi.hoisted(() => ({ plan: vi.fn(), connect: vi.fn(), preflight: vi.fn(), dispose: vi.fn(), execute: vi.fn(), closeWorkspace: vi.fn() }));
vi.mock('../infra/opencode/server-pool.js', () => ({ closeOpenCodeWorkspaceServers: doubles.closeWorkspace }));
vi.mock('../features/manager/conversationPlan.js', () => ({ createManagerConversationPlan: doubles.plan }));
vi.mock('../features/manager/managerMcp.js', () => ({ TAKT_MANAGER_MCP_SERVER_NAME: 'takt', connectManagerMcp: doubles.connect }));
vi.mock('../features/manager/turnExecutor.js', () => ({ createManagerTurnExecutor: () => ({ execute: doubles.execute }) }));
let plan: ManagerConversationPlan;
let runtime: ReturnType<typeof createConversationRuntime>;
const assignment = { kind: 'repository' as const, repositoryDirectory: '/repository', repositoryDirectories: ['/repository'] };
const signal = new AbortController().signal;
beforeEach(() => {
  vi.resetAllMocks();
  plan = { ctx: { providerType: 'mock', model: 'model-A', lang: 'en', provider: makeProvider({ preflight: doubles.preflight }) }, strategy: { systemPrompt: 'manager-A' } };
  doubles.plan.mockImplementation(() => plan);
  doubles.connect.mockResolvedValue({ servers: {}, dispose: doubles.dispose });
  runtime = createConversationRuntime('/config');
});
afterEach(async () => { vi.restoreAllMocks(); await runtime.close().catch(() => {}); });

it('exposes the approved proposal only during its own turn on a reused runtime', async () => {
  const prepared = await runtime.resolve(assignment, signal);
  const { conversationTurn } = doubles.connect.mock.calls[0]![3] as {
    conversationTurn(): { patrol: boolean; directorRegistration?: DirectorRegistrationContext } | undefined;
  };
  const context: DirectorRegistrationContext = { operationId: 'registration', proposal: {
    directorConversationId: conversationId({ kind: 'daemon' }), revision: 4, managerId: conversationId(assignment),
    repositoryDirectory: '/repository', summary: { objective: 'Approved', acceptanceCriteria: ['Works'], outOfScope: [], constraints: [] },
  } };
  const observed: Array<DirectorRegistrationContext | undefined> = [];
  doubles.execute.mockImplementation(async () => {
    observed.push(conversationTurn()?.directorRegistration);
    return { message: 'done', summary: null };
  });
  const input = { prompt: 'message', sessionId: undefined, assignment, abortSignal: signal };
  await prepared.executor.execute({ ...input, directorRegistration: context });
  expect(conversationTurn()).toBeUndefined();
  await prepared.executor.execute(input);
  expect(observed).toEqual([context, undefined]);
  expect(conversationTurn()).toBeUndefined();
});

it('reuses compatible setup while resolving the current plan for every turn', async () => {
  const first = await runtime.resolve(assignment, signal);
  expect(await runtime.resolve(assignment, signal)).toBe(first);
  expect(doubles.plan).toHaveBeenCalledTimes(2); expect(doubles.connect).toHaveBeenCalledOnce(); expect(doubles.preflight).toHaveBeenCalledOnce();
});

it('closes owned OpenCode servers on runtime replacement and shutdown', async () => {
  plan.ctx.providerType = 'opencode';
  await runtime.resolve(assignment, signal);
  plan.ctx.model = 'model-B';
  await runtime.resolve(assignment, signal);
  expect(doubles.closeWorkspace).toHaveBeenCalledExactlyOnceWith(conversationId(assignment));
  await runtime.close();
  expect(doubles.closeWorkspace.mock.calls).toEqual([[conversationId(assignment)], [conversationId(assignment)]]);
});

it('reports OpenCode server cleanup failure while still disposing MCP', async () => {
  plan.ctx.providerType = 'opencode';
  await runtime.resolve(assignment, signal);
  doubles.closeWorkspace.mockRejectedValueOnce(new Error('server did not stop'));
  await expect(runtime.close()).rejects.toBeInstanceOf(AggregateError);
  expect(doubles.dispose).toHaveBeenCalledOnce();
});

it('changes the Codex context key so a stored manager session from the prior contract is not resumed', async () => {
  plan.ctx.providerType = 'codex';
  const oldContextKey = createHash('sha256').update(JSON.stringify({
    provider: plan.ctx.providerType, model: plan.ctx.model, options: plan.ctx.providerOptions,
    mcp: plan.ctx.mcpServers, prompt: plan.strategy.systemPrompt, assignment,
    language: plan.ctx.lang, aiReviewPermissions: plan.ctx.aiReviewPermissions,
  })).digest('hex');

  const current = await runtime.resolve(assignment, signal);

  expect(current.contextKey).not.toBe(oldContextKey);
});

it('passes the current attachment provider and model overrides to plan resolution for each turn', async () => {
  const first = { provider: 'mock' as const, model: 'chosen-A' };
  const second = { provider: 'codex' as const, model: 'chosen-B' };
  await runtime.resolve(assignment, signal, first);
  expect(doubles.plan).toHaveBeenLastCalledWith('/repository', first);
  plan = { ...plan, ctx: { ...plan.ctx, providerType: 'codex', model: 'chosen-B' } };
  const resolved = await runtime.resolve(assignment, signal, second);
  expect(doubles.plan).toHaveBeenLastCalledWith('/repository', second);
  expect(resolved).toMatchObject({ provider: 'codex', model: 'chosen-B' });
  expect(doubles.dispose).toHaveBeenCalledOnce();
});

it.each(['model', 'prompt', 'mcp', 'language', 'permission'] as const)('replaces setup and invalidates its context key when %s changes', async (change) => {
  const first = await runtime.resolve(assignment, signal);
  if (change === 'model') plan.ctx.model = 'model-B';
  if (change === 'prompt') plan.strategy.systemPrompt = 'manager-B';
  if (change === 'mcp') plan.ctx.mcpServers = { extra: { command: 'node', args: ['server.js'] } };
  if (change === 'language') plan.ctx.lang = 'ja';
  if (change === 'permission') plan.ctx.aiReviewPermissions = true;
  const second = await runtime.resolve(assignment, signal);
  expect(second.contextKey).not.toBe(first.contextKey); expect(second.executor).not.toBe(first.executor);
  expect(doubles.dispose).toHaveBeenCalledOnce();
  expect(doubles.dispose.mock.invocationCallOrder[0]).toBeLessThan(doubles.connect.mock.invocationCallOrder[1]!);
});

it.each([true, false])('passes resolved AI permission review to preflight (%s)', async (aiReviewPermissions) => {
  plan.ctx.aiReviewPermissions = aiReviewPermissions;
  await runtime.resolve(assignment, signal);
  expect(doubles.preflight).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'full', aiReviewPermissions }));
});

it.each([
  { repositories: ['/first', '/second'], cwd: '/first' },
  { repositories: [], cwd: '/config/workspaces/workspace-1' },
])('uses the workspace manager cwd for configuration: %j', async ({ repositories, cwd }) => {
  await runtime.resolve({ kind: 'workspace', workspaceId: 'workspace-1', name: 'workspace', repositoryDirectories: repositories }, signal);
  expect(doubles.plan).toHaveBeenCalledWith(cwd, { repositoryDirectories: repositories });
});

it('disposes MCP after failed preflight and permits another preparation', async () => {
  doubles.preflight.mockRejectedValueOnce(new Error('preflight failed'));
  await expect(runtime.resolve(assignment, signal)).rejects.toThrow('preflight failed');
  expect(doubles.dispose).toHaveBeenCalledOnce();
  await runtime.resolve(assignment, signal); expect(doubles.connect).toHaveBeenCalledTimes(2);
});

it.each(['connection', 'preflight'] as const)('disposes MCP when close finishes while %s is still being prepared', async (stage) => {
  const gate = deferred<void>();
  const pending = stage === 'connection' ? doubles.connect : doubles.preflight;
  pending.mockImplementationOnce(async () => { await gate.promise; return { servers: {}, dispose: doubles.dispose }; });
  const resolving = runtime.resolve(assignment, signal);
  await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
  await runtime.close();
  gate.resolve();
  await expect(resolving).rejects.toThrow('Conversation runtime is closed');
  expect(doubles.dispose).toHaveBeenCalledOnce();
});

it('waits for MCP disposal during close and reports its failure', async () => {
  await runtime.resolve(assignment, signal);
  doubles.dispose.mockRejectedValueOnce(new Error('cleanup failed'));
  await expect(runtime.close()).rejects.toBeInstanceOf(AggregateError);
  expect(doubles.dispose).toHaveBeenCalledOnce();
});

it.each([false, true])('keeps the tool scope and patrol metadata active only during the current non-aborted turn (patrol: %s)', async (patrol) => {
  const prepared = await runtime.resolve(assignment, signal);
  const { turnScope, conversationTurn } = doubles.connect.mock.calls[0]![3] as {
    turnScope: import('../features/daemonTurn/toolScope.js').TurnToolScope;
    conversationTurn(): { patrol: boolean } | undefined;
  };
  expect(conversationTurn()).toBeUndefined();
  await expect(turnScope.run(async () => 'outside')).rejects.toThrow('No active tool turn');
  const controller = new AbortController(); const gate = deferred<void>(); const started = deferred<void>();
  doubles.execute.mockImplementation(async () => { started.resolve(); await gate.promise; return { message: 'done', summary: null }; });
  const execution = prepared.executor.execute({ prompt: 'message',
    sessionId: 'session', assignment: { kind: 'repository', repositoryDirectory: '/repository' }, abortSignal: controller.signal, patrol });
  await started.promise;
  await expect(turnScope.run(async () => 'inside')).resolves.toBe('inside');
  expect(conversationTurn()).toEqual({ patrol });
  controller.abort();
  expect(conversationTurn()).toBeUndefined();
  await expect(turnScope.run(async () => 'outside')).rejects.toThrow();
  gate.resolve(); await execution;
  expect(conversationTurn()).toBeUndefined();
  await expect(turnScope.run(async () => 'outside')).rejects.toThrow();
});

it('routes MCP requests to the current turn and releases the request route when the turn ends', async () => {
  const prepared = await runtime.resolve(assignment, signal);
  const { requestDaemon } = doubles.connect.mock.calls[0]![3] as {
    requestDaemon: NonNullable<import('../features/manager/turnExecutor.js').ManagerTurnInput['requestDaemon']>;
  };
  const request = { kind: 'wait_command' as const, command: 'gh run watch 1 --exit-status',
    description: 'CI', cwd: '/repository', timeoutSeconds: 3600 };
  expect(() => requestDaemon(request)).toThrow();
  const first = vi.fn().mockResolvedValue({ kind: 'wait_command_registered', id: 'first' });
  const second = vi.fn().mockResolvedValue({ kind: 'wait_command_registered', id: 'second' });
  doubles.execute.mockImplementation(async () => {
    await requestDaemon(request);
    return { message: 'registered', summary: null };
  });
  for (const route of [first, second]) {
    await prepared.executor.execute({ prompt: 'wait', sessionId: undefined, assignment: undefined,
      abortSignal: signal, requestDaemon: route });
    expect(route).toHaveBeenCalledExactlyOnceWith(request);
    expect(() => requestDaemon(request)).toThrow();
  }
});

it.each([
  ['the same', 'model-A'],
  ['a different', 'model-B'],
])('disposes every MCP connection after concurrent resolves with %s context key for one conversation', async (_label, secondModel) => {
  const gate = deferred<void>();
  const disposals: Array<ReturnType<typeof vi.fn>> = [];
  doubles.connect.mockImplementation(async () => {
    const dispose = vi.fn().mockResolvedValue(undefined);
    disposals.push(dispose);
    if (disposals.length === 1) await gate.promise;
    return { servers: {}, dispose };
  });

  const first = runtime.resolve(assignment, signal);
  await vi.waitFor(() => expect(doubles.connect).toHaveBeenCalledOnce());
  plan = { ...plan, ctx: { ...plan.ctx, model: secondModel } };
  const second = runtime.resolve(assignment, signal);
  gate.resolve();
  await Promise.allSettled([first, second]);
  await runtime.close();

  expect(disposals.length).toBeGreaterThan(0);
  for (const dispose of disposals) expect(dispose).toHaveBeenCalledOnce();
});

it('shares a single in-flight preparation for concurrent resolves with the same context key', async () => {
  const gate = deferred<void>();
  const dispose = vi.fn().mockResolvedValue(undefined);
  doubles.connect.mockImplementationOnce(async () => {
    await gate.promise;
    return { servers: {}, dispose };
  });

  const first = runtime.resolve(assignment, signal);
  await vi.waitFor(() => expect(doubles.connect).toHaveBeenCalledOnce());
  const second = runtime.resolve(assignment, signal);

  gate.resolve();
  const [resolvedFirst, resolvedSecond] = await Promise.all([first, second]);

  expect(resolvedSecond).toBe(resolvedFirst);
  expect(doubles.connect).toHaveBeenCalledOnce();
  expect(doubles.preflight).toHaveBeenCalledOnce();
  await runtime.close();
  expect(dispose).toHaveBeenCalledOnce();
});

it('waits for an in-flight preparation and disposes it before creating a replacement for a different context key', async () => {
  const firstGate = deferred<void>();
  const disposeA = vi.fn().mockResolvedValue(undefined);
  const disposeB = vi.fn().mockResolvedValue(undefined);
  doubles.connect
    .mockImplementationOnce(async () => {
      await firstGate.promise;
      return { servers: {}, dispose: disposeA };
    })
    .mockResolvedValueOnce({ servers: {}, dispose: disposeB });

  const first = runtime.resolve(assignment, signal);
  await vi.waitFor(() => expect(doubles.connect).toHaveBeenCalledOnce());

  plan = { ...plan, ctx: { ...plan.ctx, model: 'model-B' } };
  const second = runtime.resolve(assignment, signal);

  expect(doubles.connect).toHaveBeenCalledOnce();
  firstGate.resolve();
  const [resolvedFirst, resolvedSecond] = await Promise.all([first, second]);

  expect(resolvedFirst.model).toBe('model-A');
  expect(resolvedSecond.model).toBe('model-B');
  expect(doubles.connect).toHaveBeenCalledTimes(2);
  expect(disposeA).toHaveBeenCalledOnce();
  expect(disposeA.mock.invocationCallOrder[0]).toBeLessThan(doubles.connect.mock.invocationCallOrder[1]!);
  expect(disposeB).not.toHaveBeenCalled();

  await runtime.close();
  expect(disposeA).toHaveBeenCalledOnce();
  expect(disposeB).toHaveBeenCalledOnce();
});

it('serializes three or more concurrent resolves with distinct context keys without leaking MCP connections', async () => {
  const gateA = deferred<void>();
  const gateB = deferred<void>();
  const disposeA = vi.fn().mockResolvedValue(undefined);
  const disposeB = vi.fn().mockResolvedValue(undefined);
  const disposeC = vi.fn().mockResolvedValue(undefined);
  doubles.connect
    .mockImplementationOnce(async () => {
      await gateA.promise;
      return { servers: {}, dispose: disposeA };
    })
    .mockImplementationOnce(async () => {
      await gateB.promise;
      return { servers: {}, dispose: disposeB };
    })
    .mockResolvedValueOnce({ servers: {}, dispose: disposeC });

  const first = runtime.resolve(assignment, signal);
  await vi.waitFor(() => expect(doubles.connect).toHaveBeenCalledOnce());

  plan = { ...plan, ctx: { ...plan.ctx, model: 'model-B' } };
  const second = runtime.resolve(assignment, signal);

  plan = { ...plan, ctx: { ...plan.ctx, model: 'model-C' } };
  const third = runtime.resolve(assignment, signal);

  expect(doubles.connect).toHaveBeenCalledOnce();
  gateA.resolve();
  await vi.waitFor(() => expect(doubles.connect).toHaveBeenCalledTimes(2));
  expect(disposeA).toHaveBeenCalledOnce();

  gateB.resolve();
  const [resolvedA, resolvedB, resolvedC] = await Promise.all([first, second, third]);

  expect(resolvedA.model).toBe('model-A');
  expect(resolvedB.model).toBe('model-B');
  expect(resolvedC.model).toBe('model-C');
  expect(doubles.connect).toHaveBeenCalledTimes(3);
  expect(disposeA).toHaveBeenCalledOnce();
  expect(disposeB).toHaveBeenCalledOnce();
  expect(disposeC).not.toHaveBeenCalled();
  expect(await runtime.resolve(assignment, signal)).toBe(resolvedC);
  expect(doubles.connect).toHaveBeenCalledTimes(3);

  await runtime.close();
  expect(disposeC).toHaveBeenCalledOnce();
});

it('evicts failed shared connection preparation so a subsequent resolve succeeds', async () => {
  const gate = deferred<void>();
  doubles.connect.mockImplementationOnce(async () => {
    await gate.promise;
    throw new Error('connect failed');
  });

  const first = runtime.resolve(assignment, signal);
  await vi.waitFor(() => expect(doubles.connect).toHaveBeenCalledOnce());
  const second = runtime.resolve(assignment, signal);

  gate.resolve();
  await expect(first).rejects.toThrow('connect failed');
  await expect(second).rejects.toThrow('connect failed');
  expect(doubles.connect).toHaveBeenCalledOnce();
  expect(doubles.dispose).not.toHaveBeenCalled();

  const recovered = await runtime.resolve(assignment, signal);
  expect(recovered.model).toBe('model-A');
  expect(doubles.connect).toHaveBeenCalledTimes(2);
});

it('disposes MCP once and evicts failed shared preflight so a subsequent resolve succeeds', async () => {
  const gate = deferred<void>();
  const dispose = vi.fn().mockResolvedValue(undefined);
  doubles.connect.mockResolvedValueOnce({ servers: {}, dispose });
  doubles.preflight.mockImplementationOnce(async () => {
    await gate.promise;
    throw new Error('preflight boom');
  });

  const first = runtime.resolve(assignment, signal);
  await vi.waitFor(() => expect(doubles.preflight).toHaveBeenCalledOnce());
  const second = runtime.resolve(assignment, signal);

  gate.resolve();
  await expect(first).rejects.toThrow('preflight boom');
  await expect(second).rejects.toThrow('preflight boom');
  expect(doubles.connect).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();

  const recovered = await runtime.resolve(assignment, signal);
  expect(recovered.model).toBe('model-A');
  expect(doubles.connect).toHaveBeenCalledTimes(2);
});

it.each(['connection', 'preflight'] as const)('rejects concurrent same-key resolves and disposes MCP once when closed during %s', async (stage) => {
  const gate = deferred<void>();
  const dispose = vi.fn().mockResolvedValue(undefined);
  if (stage === 'connection') {
    doubles.connect.mockImplementationOnce(async () => {
      await gate.promise;
      return { servers: {}, dispose };
    });
  } else {
    doubles.connect.mockResolvedValueOnce({ servers: {}, dispose });
    doubles.preflight.mockImplementationOnce(async () => {
      await gate.promise;
    });
  }

  const first = runtime.resolve(assignment, signal);
  await vi.waitFor(() => expect(stage === 'connection' ? doubles.connect : doubles.preflight).toHaveBeenCalledOnce());
  const second = runtime.resolve(assignment, signal);

  await runtime.close();
  gate.resolve();

  await expect(first).rejects.toThrow('Conversation runtime is closed');
  await expect(second).rejects.toThrow('Conversation runtime is closed');
  expect(doubles.connect).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
});

it('rejects queued different-key resolve without connecting when runtime closes while prior preparation is in flight', async () => {
  const gate = deferred<void>();
  const disposeA = vi.fn().mockResolvedValue(undefined);
  doubles.connect.mockImplementationOnce(async () => {
    await gate.promise;
    return { servers: {}, dispose: disposeA };
  });

  const first = runtime.resolve(assignment, signal);
  await vi.waitFor(() => expect(doubles.connect).toHaveBeenCalledOnce());

  plan = { ...plan, ctx: { ...plan.ctx, model: 'model-B' } };
  const second = runtime.resolve(assignment, signal);

  await runtime.close();
  gate.resolve();

  await expect(first).rejects.toThrow('Conversation runtime is closed');
  await expect(second).rejects.toThrow('Conversation runtime is closed');
  expect(doubles.connect).toHaveBeenCalledOnce();
  expect(disposeA).toHaveBeenCalledOnce();
});
