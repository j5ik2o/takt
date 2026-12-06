import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FormalSpecVerificationResult } from '../infra/formal-spec/formalSpecVerifier.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import {
  addWorkspaceRepository,
  createWorkspace,
} from '../infra/config/global/workspaceRegistry.js';
import { conversationId } from '../infra/conversations/identity.js';
import type { ConversationAssignment, ConversationRecord } from '../infra/conversations/schema.js';
import { DirectorManagerStateStore } from '../infra/director/managerState.js';
import { readManagerEvents, saveManagerEvent } from '../infra/goals/events.js';
import { GoalStore } from '../infra/goals/store.js';
import type { GoalCreateInput } from '../infra/goals/schema.js';
import { appendGoalWorkLog } from '../infra/goals/workLog.js';
import { createConversationTurnService } from '../features/manager/conversationService.js';
import { fireDirectorManager } from '../features/director/managerLifecycle.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { createTaktGoal } from '../features/mcp/goalOperations.js';
import type { TurnIo } from '../features/daemonTurn/processRuntime.js';
import { deferred, turnStart } from './helpers/daemon-turn.js';
import { goalInput, goalRecord } from './helpers/goal-fixtures.js';
import { firstTextContent } from './helpers/mcp-content.js';

const doubles = vi.hoisted(() => ({
  runFormalSpecVerification: vi.fn<typeof import('../infra/formal-spec/formalSpecVerifier.js')['runFormalSpecVerification']>(),
  goalGitText: vi.fn<typeof import('../infra/goals/git-command.js')['goalGitText']>(),
  actualGoalGitText: undefined as undefined | typeof import('../infra/goals/git-command.js')['goalGitText'],
  prepareGoalBranch: vi.fn<typeof import('../infra/goals/git.js')['prepareGoalBranch']>(),
  actualPrepareGoalBranch: undefined as undefined | typeof import('../infra/goals/git.js')['prepareGoalBranch'],
  withRepositoryAssignmentLocks: vi.fn<typeof import('../infra/conversations/assignmentLock.js')['withRepositoryAssignmentLocks']>(),
  actualWithRepositoryAssignmentLocks: undefined as undefined | typeof import('../infra/conversations/assignmentLock.js')['withRepositoryAssignmentLocks'],
  withManagerLifecycleLock: vi.fn<typeof import('../infra/conversations/managerLifecycleLock.js')['withManagerLifecycleLock']>(),
  actualWithManagerLifecycleLock: undefined as undefined | typeof import('../infra/conversations/managerLifecycleLock.js')['withManagerLifecycleLock'],
  withManagerLifecycleLocks: vi.fn<typeof import('../infra/conversations/managerLifecycleLock.js')['withManagerLifecycleLocks']>(),
  actualWithManagerLifecycleLocks: undefined as undefined | typeof import('../infra/conversations/managerLifecycleLock.js')['withManagerLifecycleLocks'],
}));

vi.mock('../infra/formal-spec/formalSpecVerifier.js', async (original) => {
  const actual = await original<typeof import('../infra/formal-spec/formalSpecVerifier.js')>();
  return {
    ...actual,
    runFormalSpecVerification: doubles.runFormalSpecVerification,
    cleanupFormalSpecVerificationArtifacts: vi.fn(),
  };
});

vi.mock('../infra/goals/git-command.js', async (original) => {
  const actual = await original<typeof import('../infra/goals/git-command.js')>();
  doubles.actualGoalGitText = actual.goalGitText;
  return {
    ...actual,
    goalGitText: doubles.goalGitText,
  };
});

vi.mock('../infra/goals/git.js', async (original) => {
  const actual = await original<typeof import('../infra/goals/git.js')>();
  doubles.actualPrepareGoalBranch = actual.prepareGoalBranch;
  return {
    ...actual,
    prepareGoalBranch: doubles.prepareGoalBranch,
  };
});

vi.mock('../infra/conversations/assignmentLock.js', async (original) => {
  const actual = await original<typeof import('../infra/conversations/assignmentLock.js')>();
  doubles.actualWithRepositoryAssignmentLocks = actual.withRepositoryAssignmentLocks;
  return {
    ...actual,
    withRepositoryAssignmentLocks: doubles.withRepositoryAssignmentLocks,
  };
});

vi.mock('../infra/conversations/managerLifecycleLock.js', async (original) => {
  const actual = await original<typeof import('../infra/conversations/managerLifecycleLock.js')>();
  doubles.actualWithManagerLifecycleLock = actual.withManagerLifecycleLock;
  doubles.actualWithManagerLifecycleLocks = actual.withManagerLifecycleLocks;
  return {
    ...actual,
    withManagerLifecycleLock: doubles.withManagerLifecycleLock,
    withManagerLifecycleLocks: doubles.withManagerLifecycleLocks,
  };
});

const passedVerification: FormalSpecVerificationResult = {
  verdict: 'passed',
  verificationStarted: true,
  quint: { status: 'passed' },
  alloy: { status: 'passed' },
  artifactRetention: { status: 'passed' },
};

let config: string;
let repository: string;
let cleanups: Array<() => Promise<void>> = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' },
  }).trim();
}

function createRepo(name: string, options?: { enableFormalSpec?: boolean }): string {
  const directory = join(realpathSync(config), name);
  mkdirSync(directory, { recursive: true });
  git(directory, 'init', '-b', 'main');
  git(directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'initial');
  if (options?.enableFormalSpec) {
    mkdirSync(join(directory, '.takt'), { recursive: true });
    writeFileSync(join(directory, '.takt', 'config.yaml'), [
      'language: en',
      'assistant:',
      '  formal_spec: true',
      'manager:',
      '  verify_on_register: true',
    ].join('\n'));
  }
  return realpathSync(directory);
}

function waitForGate(gate: Promise<void>, operation: Promise<unknown>, label: string): Promise<void> {
  return Promise.race([
    gate,
    operation.then((outcome) => {
      throw new Error(`Approval finished before reaching ${label}: ${JSON.stringify(outcome)}`);
    }),
  ]);
}

function listGoalBranches(cwd: string): string[] {
  const output = git(cwd, 'for-each-ref', '--format=%(refname)', 'refs/heads/takt/*');
  return output.length === 0 ? [] : output.split('\n');
}

function runApprovalTurn(options: {
  assignment: ConversationAssignment;
  repositoryDirectory: string;
  managerId?: string;
  summary?: Partial<ReturnType<typeof goalInput>> & {
    specifications?: GoalCreateInput['specifications'];
    startBranch?: string;
    integrationBranch?: string;
  };
  approval?: ConversationRecord['approval'];
  reverifyRegistration?: boolean;
  signal?: AbortSignal;
}) {
  const input = turnStart();
  const id = conversationId(options.assignment);
  input.turn.conversationId = id;
  input.event.conversationId = id;
  input.state.assignment = options.assignment;
  input.state.revision = 1;
  const summary = {
    ...goalInput(),
    ...options.summary,
  };
  input.state.pending = {
    revision: 1,
    repositoryDirectory: options.repositoryDirectory,
    ...(options.managerId === undefined ? {} : { managerId: options.managerId }),
    summary,
  };
  if (options.approval !== undefined) {
    input.state.approval = options.approval;
  }
  input.event.event = {
    kind: 'human_command',
    speaker: { namespace: 'human', id: 'test' },
    command: {
      kind: 'approve_summary',
      revision: 1,
      conversationId: id,
      ...(options.reverifyRegistration ? { reverifyRegistration: true } : {}),
    },
  };
  const savedChanges: Array<Record<string, unknown>> = [];
  const service = createConversationTurnService(config, {
    resolve: async () => { throw new Error('Approval must not execute a provider'); },
    close: async () => {},
  });
  const io: TurnIo = {
    signal: options.signal ?? new AbortController().signal,
    progress() {},
    request: async (request) => {
      if (request.kind !== 'save_conversation') throw new Error('Expected save_conversation request');
      savedChanges.push(request.change as Record<string, unknown>);
      return { kind: 'state_saved', version: request.change.expectedVersion + 1, duplicate: false };
    },
  };
  return {
    savedChanges,
    run: () => service.execute(input, io),
  };
}

beforeEach(async () => {
  cleanups = [];
  config = realpathSync(getGlobalConfigDir());
  repository = createRepo('repository', { enableFormalSpec: true });
  await registerProject({ globalConfigDirectory: config, projectDirectory: repository, command: 'manager', managerUsed: true });

  doubles.runFormalSpecVerification.mockReset().mockResolvedValue(passedVerification);
  doubles.goalGitText.mockReset().mockImplementation((...args) => doubles.actualGoalGitText!(...args));
  doubles.prepareGoalBranch.mockReset().mockImplementation((...args) => doubles.actualPrepareGoalBranch!(...args));
  doubles.withRepositoryAssignmentLocks.mockReset().mockImplementation((...args) => doubles.actualWithRepositoryAssignmentLocks!(...args));
  doubles.withManagerLifecycleLock.mockReset().mockImplementation((...args) => doubles.actualWithManagerLifecycleLock!(...args));
  doubles.withManagerLifecycleLocks.mockReset().mockImplementation((...args) => doubles.actualWithManagerLifecycleLocks!(...args));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe('Issue #289 goal registration boundary regressions', () => {
  it('#249 does not hold repository lifecycle lock during formal verification so concurrent fireDirectorManager succeeds without 5s timeout and later commit rejects fired manager', async () => {
    const repoManagerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
    const verifyEntered = deferred<void>();
    const verifyRelease = deferred<void>();
    let activeLifecycleLocks = 0;
    let activeAssignmentLocks = 0;
    let locksObservedDuringVerify = { lifecycle: -1, assignment: -1 };

    doubles.withManagerLifecycleLock.mockImplementation(async (cfg, mgrId, sig, action, options) => {
      activeLifecycleLocks += 1;
      try {
        return await doubles.actualWithManagerLifecycleLock!(cfg, mgrId, sig, action, options);
      } finally {
        activeLifecycleLocks -= 1;
      }
    });
    doubles.withRepositoryAssignmentLocks.mockImplementation(async (cfg, repos, sig, action, options) => {
      activeAssignmentLocks += 1;
      try {
        return await doubles.actualWithRepositoryAssignmentLocks!(cfg, repos, sig, action, options);
      } finally {
        activeAssignmentLocks -= 1;
      }
    });
    doubles.runFormalSpecVerification.mockImplementation(async () => {
      locksObservedDuringVerify = { lifecycle: activeLifecycleLocks, assignment: activeAssignmentLocks };
      verifyEntered.resolve();
      await verifyRelease.promise;
      return passedVerification;
    });

    const approvalTurn = runApprovalTurn({
      assignment: { kind: 'repository', repositoryDirectory: repository },
      repositoryDirectory: repository,
      summary: {
        specifications: { quint: 'module spec {}' },
        startBranch: 'main',
        integrationBranch: 'main',
      },
    });

    const approvalPromise = approvalTurn.run();
    cleanups.push(async () => {
      verifyRelease.resolve();
      await approvalPromise.catch(() => {});
    });

    await waitForGate(verifyEntered.promise, approvalPromise, 'formal verification');
    expect(locksObservedDuringVerify).toEqual({ lifecycle: 0, assignment: 0 });

    const fireStart = Date.now();
    const fired = await fireDirectorManager(new DaemonRouting(config), repoManagerId, new AbortController().signal);
    const fireElapsedMs = Date.now() - fireStart;
    expect(fired).toEqual({ managerId: repoManagerId });
    expect(fireElapsedMs).toBeLessThan(4_000);
    expect(await new DirectorManagerStateStore(config).isFired(repoManagerId)).toBe(true);

    verifyRelease.resolve();
    const outcome = await approvalPromise;
    expect(outcome).toMatchObject({
      kind: 'completed',
      result: { kind: 'error', code: 'invalid_assignment' },
    });
    expect((await new GoalStore(repository).list()).goals).toEqual([]);
    expect(listGoalBranches(repository)).toEqual([]);
    expect(readManagerEvents(repository)).toEqual([]);
    expect(approvalTurn.savedChanges.at(-1)).toMatchObject({ approval: null });
  });

  it('#249 does not hold repository lifecycle lock during git fetch so concurrent public MCP createTaktGoal succeeds without 5s timeout', async () => {
    const fetchEntered = deferred<void>();
    const fetchRelease = deferred<void>();

    doubles.goalGitText.mockImplementation(async (cwd, args, signal) => {
      if (args[0] === 'fetch') {
        fetchEntered.resolve();
        await fetchRelease.promise;
        throw new Error('offline fixture fetch');
      }
      return doubles.actualGoalGitText!(cwd, args, signal);
    });

    const approvalTurn = runApprovalTurn({
      assignment: { kind: 'repository', repositoryDirectory: repository },
      repositoryDirectory: repository,
      summary: {
        // Omit startBranch so prepareGoalBranch executes `git fetch origin`.
        startBranch: undefined,
        integrationBranch: 'main',
      },
    });

    const approvalPromise = approvalTurn.run();
    cleanups.push(async () => {
      fetchRelease.resolve();
      await approvalPromise.catch(() => {});
    });

    await waitForGate(fetchEntered.promise, approvalPromise, 'git fetch');

    const mcpGoalId = randomUUID();
    const mcpStart = Date.now();
    const mcpResult = await createTaktGoal(
      {
        cwd: repository,
        id: mcpGoalId,
        ...goalInput(),
        startBranch: 'main',
        integrationBranch: 'main',
      },
      { allowedProjectRoot: repository },
      new AbortController().signal,
    );
    const mcpElapsedMs = Date.now() - mcpStart;

    expect(mcpResult.isError).toBeUndefined();
    expect(mcpElapsedMs).toBeLessThan(4_000);
    expect(new GoalStore(repository).find(mcpGoalId)).toBeDefined();

    fetchRelease.resolve();
    const outcome = await approvalPromise;
    expect(outcome).toMatchObject({
      kind: 'completed',
      result: { kind: 'goal_registered' },
    });
    expect((await new GoalStore(repository).list()).goals).toHaveLength(2);
  });

  it('#251 rejects commit with old manager ID when workspace assignment changes during preparation and enforces L_mgr(repo) -> L_assign lock order', async () => {
    const verifyEntered = deferred<void>();
    const verifyRelease = deferred<void>();
    const lockEvents: string[] = [];

    doubles.withRepositoryAssignmentLocks.mockImplementation(async (cfg, repos, sig, action, options) => {
      lockEvents.push('enter:assign');
      try {
        return await doubles.actualWithRepositoryAssignmentLocks!(cfg, repos, sig, action, options);
      } finally {
        lockEvents.push('exit:assign');
      }
    });
    doubles.withManagerLifecycleLock.mockImplementation(async (cfg, mgrId, sig, action, options) => {
      lockEvents.push('enter:mgr');
      try {
        return await doubles.actualWithManagerLifecycleLock!(cfg, mgrId, sig, action, options);
      } finally {
        lockEvents.push('exit:mgr');
      }
    });
    doubles.runFormalSpecVerification.mockImplementation(async () => {
      lockEvents.push('verify');
      verifyEntered.resolve();
      await verifyRelease.promise;
      return passedVerification;
    });

    const approvalTurn = runApprovalTurn({
      assignment: { kind: 'repository', repositoryDirectory: repository },
      repositoryDirectory: repository,
      summary: {
        specifications: { quint: 'module spec {}' },
        startBranch: 'main',
        integrationBranch: 'main',
      },
    });

    const approvalPromise = approvalTurn.run();
    cleanups.push(async () => {
      verifyRelease.resolve();
      await approvalPromise.catch(() => {});
    });

    await waitForGate(verifyEntered.promise, approvalPromise, 'formal verification');
    // Reassign repository to a new workspace while preparation is in flight.
    await createWorkspace({
      globalConfigDirectory: config,
      name: 'reassigned-workspace',
      repositoryDirectories: [repository],
    });
    // Record only lock events from the commit phase onwards.
    lockEvents.length = 0;

    verifyRelease.resolve();
    const outcome = await approvalPromise;

    expect(outcome).toMatchObject({
      kind: 'completed',
      result: { kind: 'error', code: 'invalid_assignment' },
    });
    // Commit takes L_mgr(repo) before L_assign, the rank order of src/infra/locks/keys.ts that goal deletion and inquiry withdrawal also follow.
    expect(lockEvents).toEqual(['enter:mgr', 'enter:assign', 'exit:assign', 'exit:mgr']);
    expect((await new GoalStore(repository).list()).goals).toEqual([]);
    expect(listGoalBranches(repository)).toEqual([]);
    expect(readManagerEvents(repository)).toEqual([]);
    expect(approvalTurn.savedChanges.at(-1)).toMatchObject({ approval: null });
  });

  it('#251 rejects director approval when repository is added to another workspace during git fetch', async () => {
    const repoManagerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
    const otherRepo = createRepo('other-repo');
    const workspace = await createWorkspace({
      globalConfigDirectory: config,
      name: 'existing-ws',
      repositoryDirectories: [otherRepo],
    });
    const fetchEntered = deferred<void>();
    const fetchRelease = deferred<void>();

    doubles.goalGitText.mockImplementation(async (cwd, args, signal) => {
      if (args[0] === 'fetch') {
        fetchEntered.resolve();
        await fetchRelease.promise;
        throw new Error('offline fixture fetch');
      }
      return doubles.actualGoalGitText!(cwd, args, signal);
    });

    const approvalTurn = runApprovalTurn({
      assignment: { kind: 'daemon' },
      repositoryDirectory: repository,
      managerId: repoManagerId,
      summary: {
        startBranch: undefined,
        integrationBranch: 'main',
      },
    });

    const approvalPromise = approvalTurn.run();
    cleanups.push(async () => {
      fetchRelease.resolve();
      await approvalPromise.catch(() => {});
    });

    await waitForGate(fetchEntered.promise, approvalPromise, 'git fetch');
    await addWorkspaceRepository(config, workspace.id, repository);

    fetchRelease.resolve();
    const outcome = await approvalPromise;

    expect(outcome).toMatchObject({
      kind: 'completed',
      result: { kind: 'error', code: 'invalid_assignment' },
    });
    expect((await new GoalStore(repository).list()).goals).toEqual([]);
    expect(listGoalBranches(repository)).toEqual([]);
    expect(readManagerEvents(repository)).toEqual([]);
    expect(approvalTurn.savedChanges.at(-1)).toMatchObject({ approval: null });
  });

  it('rejects commit and leaves no temporary state or garbage when target ref advances between preparation and commit', async () => {
    doubles.prepareGoalBranch.mockImplementation(async (...args) => {
      const prepared = await doubles.actualPrepareGoalBranch!(...args);
      // Advance refs/heads/main after preparation resolved startCommit C1, before commit runs.
      git(repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'concurrent-advance');
      return prepared;
    });

    const approvalTurn = runApprovalTurn({
      assignment: { kind: 'repository', repositoryDirectory: repository },
      repositoryDirectory: repository,
      summary: {
        startBranch: 'main',
        integrationBranch: 'main',
      },
    });

    const outcome = await approvalTurn.run();
    expect(outcome).toMatchObject({
      kind: 'completed',
      result: { kind: 'error', code: 'operation_failed' },
    });
    expect((await new GoalStore(repository).list()).goals).toEqual([]);
    expect(listGoalBranches(repository)).toEqual([]);
    expect(readManagerEvents(repository)).toEqual([]);
    expect(approvalTurn.savedChanges.at(-1)).toMatchObject({ approval: null });

    // Also verify MCP direct creation rejects on ref change and leaves no garbage.
    const mcpGoalId = randomUUID();
    const mcpResult = await createTaktGoal(
      {
        cwd: repository,
        id: mcpGoalId,
        ...goalInput(),
        startBranch: 'main',
        integrationBranch: 'main',
      },
      { allowedProjectRoot: repository },
      new AbortController().signal,
    );
    expect(mcpResult.isError).toBe(true);
    expect(new GoalStore(repository).find(mcpGoalId)).toBeUndefined();
    expect(listGoalBranches(repository)).toEqual([]);
    expect(readManagerEvents(repository)).toEqual([]);
  });

  it('rejects commit when only the configured integration ref advances between preparation and commit', async () => {
    git(repository, 'branch', 'release', 'main');
    const startCommit = git(repository, 'rev-parse', 'refs/heads/main');
    doubles.prepareGoalBranch.mockImplementation(async (...args) => {
      const prepared = await doubles.actualPrepareGoalBranch!(...args);
      const advanced = git(repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit-tree', 'refs/heads/release^{tree}', '-p', 'refs/heads/release', '-m', 'release-advance');
      git(repository, 'update-ref', 'refs/heads/release', advanced);
      return prepared;
    });

    const approvalTurn = runApprovalTurn({
      assignment: { kind: 'repository', repositoryDirectory: repository },
      repositoryDirectory: repository,
      summary: { startBranch: 'main', integrationBranch: 'release' },
    });
    expect(await approvalTurn.run()).toMatchObject({
      kind: 'completed',
      result: { kind: 'error', code: 'operation_failed', message: expect.stringContaining('refs/heads/release') },
    });
    expect(approvalTurn.savedChanges.at(-1)).toMatchObject({ approval: null });

    const mcpGoalId = randomUUID();
    const mcpResult = await createTaktGoal(
      { cwd: repository, id: mcpGoalId, ...goalInput(), startBranch: 'main', integrationBranch: 'release' },
      { allowedProjectRoot: repository },
      new AbortController().signal,
    );
    expect(mcpResult.isError).toBe(true);
    expect(firstTextContent(mcpResult.content)).toContain('refs/heads/release');

    expect(git(repository, 'rev-parse', 'refs/heads/main')).toBe(startCommit);
    expect((await new GoalStore(repository).list()).goals).toEqual([]);
    expect(listGoalBranches(repository)).toEqual([]);
    expect(readManagerEvents(repository)).toEqual([]);
  });

  it('rejects MCP direct creation when the current repository manager is already fired', async () => {
    const repoManagerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
    await fireDirectorManager(new DaemonRouting(config), repoManagerId, new AbortController().signal);
    expect(await new DirectorManagerStateStore(config).isFired(repoManagerId)).toBe(true);

    const mcpGoalId = randomUUID();
    const mcpResult = await createTaktGoal(
      {
        cwd: repository,
        id: mcpGoalId,
        ...goalInput(),
        startBranch: 'main',
        integrationBranch: 'main',
      },
      { allowedProjectRoot: repository },
      new AbortController().signal,
    );

    expect(mcpResult.isError).toBe(true);
    expect(new GoalStore(repository).find(mcpGoalId)).toBeUndefined();
    expect(listGoalBranches(repository)).toEqual([]);
    expect(readManagerEvents(repository)).toEqual([]);
  });

  it('resumes idempotently after a crash between goal persistence and approval receipt save without rerunning verification or fetch, while still rechecking under L_mgr(repo) -> L_assign', async () => {
    const existingGoalId = goalRecord().id;
    const branchName = `takt/20261201T0000-goal-${existingGoalId.slice(0, 8)}`;
    git(repository, 'branch', branchName, 'main');
    const withLog = appendGoalWorkLog(
      {
        ...goalRecord(),
        branch: branchName,
        startBranch: 'main',
        integrationBranch: 'main',
        specifications: { quint: 'module spec {}' },
      },
      { summary: 'Formal specification verification: passed' },
    );
    const savedGoal = {
      ...withLog,
      registrationVerification: { status: 'completed' as const, verdict: 'passed' as const, workLogId: withLog.workLog.at(-1)!.id },
    };
    await new GoalStore(repository).create(savedGoal);
    saveManagerEvent(repository, { kind: 'registered', goalId: existingGoalId });

    const lockEvents: string[] = [];
    doubles.withRepositoryAssignmentLocks.mockImplementation(async (cfg, repos, sig, action, options) => {
      lockEvents.push('enter:assign');
      try {
        return await doubles.actualWithRepositoryAssignmentLocks!(cfg, repos, sig, action, options);
      } finally {
        lockEvents.push('exit:assign');
      }
    });
    doubles.withManagerLifecycleLock.mockImplementation(async (cfg, mgrId, sig, action, options) => {
      lockEvents.push('enter:mgr');
      try {
        return await doubles.actualWithManagerLifecycleLock!(cfg, mgrId, sig, action, options);
      } finally {
        lockEvents.push('exit:mgr');
      }
    });

    const approvalTurn = runApprovalTurn({
      assignment: { kind: 'repository', repositoryDirectory: repository },
      repositoryDirectory: repository,
      summary: {
        specifications: { quint: 'module spec {}' },
        startBranch: 'main',
        integrationBranch: 'main',
      },
      approval: {
        state: 'reserved',
        revision: 1,
        goalId: existingGoalId,
        repositoryDirectory: repository,
      },
    });

    const outcome = await approvalTurn.run();
    expect(outcome).toMatchObject({
      kind: 'completed',
      result: { kind: 'goal_registered', goal: expect.objectContaining({ id: existingGoalId }) },
      change: expect.objectContaining({
        approval: expect.objectContaining({ state: 'registered', revision: 1, goalId: existingGoalId }),
      }),
    });
    expect(doubles.runFormalSpecVerification).not.toHaveBeenCalled();
    expect(doubles.prepareGoalBranch).not.toHaveBeenCalled();
    expect(lockEvents).toEqual(['enter:mgr', 'enter:assign', 'exit:assign', 'exit:mgr']);
    expect(readManagerEvents(repository)).toHaveLength(1);
  });

  it('fails closed with registration_recovery when an orphan goal branch exists without a saved goal', async () => {
    const reservedGoalId = randomUUID();
    const orphanBranch = `takt/20261201T0000-goal-${reservedGoalId.slice(0, 8)}`;
    git(repository, 'branch', orphanBranch, 'main');

    const approvalTurn = runApprovalTurn({
      assignment: { kind: 'repository', repositoryDirectory: repository },
      repositoryDirectory: repository,
      summary: {
        startBranch: 'main',
        integrationBranch: 'main',
      },
      approval: {
        state: 'reserved',
        revision: 1,
        goalId: reservedGoalId,
        repositoryDirectory: repository,
      },
    });

    const outcome = await approvalTurn.run();
    expect(outcome).toMatchObject({
      kind: 'completed',
      result: { kind: 'error', code: 'registration_recovery' },
    });
    expect(new GoalStore(repository).find(reservedGoalId)).toBeUndefined();
    expect(approvalTurn.savedChanges.some((change) => change.approval === null)).toBe(false);
  });

  it('runs reverifyRegistration outside repository lifecycle lock so concurrent MCP creation succeeds without 5s timeout', async () => {
    const existingGoalId = goalRecord().id;
    const branchName = `takt/20261201T0000-goal-${existingGoalId.slice(0, 8)}`;
    git(repository, 'branch', branchName, 'main');
    await new GoalStore(repository).create({
      ...goalRecord(),
      branch: branchName,
      startBranch: 'main',
      integrationBranch: 'main',
      specifications: { quint: 'module spec {}' },
      registrationVerification: { status: 'pending' },
    });
    saveManagerEvent(repository, { kind: 'registered', goalId: existingGoalId });

    const verifyEntered = deferred<void>();
    const verifyRelease = deferred<void>();
    doubles.runFormalSpecVerification.mockImplementation(async () => {
      verifyEntered.resolve();
      await verifyRelease.promise;
      return passedVerification;
    });

    const reverifyTurn = runApprovalTurn({
      assignment: { kind: 'repository', repositoryDirectory: repository },
      repositoryDirectory: repository,
      summary: {
        specifications: { quint: 'module spec {}' },
        startBranch: 'main',
        integrationBranch: 'main',
      },
      approval: {
        state: 'reserved',
        revision: 1,
        goalId: existingGoalId,
        repositoryDirectory: repository,
      },
      reverifyRegistration: true,
    });

    const reverifyPromise = reverifyTurn.run();
    cleanups.push(async () => {
      verifyRelease.resolve();
      await reverifyPromise.catch(() => {});
    });

    await waitForGate(verifyEntered.promise, reverifyPromise, 'reverify formal verification');

    const secondGoalId = randomUUID();
    const mcpStart = Date.now();
    const mcpResult = await createTaktGoal(
      {
        cwd: repository,
        id: secondGoalId,
        ...goalInput(),
        startBranch: 'main',
        integrationBranch: 'main',
      },
      { allowedProjectRoot: repository },
      new AbortController().signal,
    );
    expect(mcpResult.isError).toBeUndefined();
    expect(Date.now() - mcpStart).toBeLessThan(4_000);

    verifyRelease.resolve();
    const outcome = await reverifyPromise;
    expect(outcome).toMatchObject({
      kind: 'completed',
      result: {
        kind: 'goal_registered',
        goal: expect.objectContaining({
          id: existingGoalId,
          registrationVerification: expect.objectContaining({ status: 'completed', verdict: 'passed' }),
        }),
      },
    });
  });

  it('refuses reverifyRegistration with registration_recovery when the saved goal has no confirmed registration receipt', async () => {
    const existingGoalId = goalRecord().id;
    const branchName = `takt/20261201T0000-goal-${existingGoalId.slice(0, 8)}`;
    git(repository, 'branch', branchName, 'main');
    await new GoalStore(repository).create({
      ...goalRecord(),
      branch: branchName,
      startBranch: 'main',
      integrationBranch: 'main',
      specifications: { quint: 'module spec {}' },
      registrationVerification: { status: 'pending' },
    });

    const outcome = await runApprovalTurn({
      assignment: { kind: 'repository', repositoryDirectory: repository },
      repositoryDirectory: repository,
      summary: {
        specifications: { quint: 'module spec {}' },
        startBranch: 'main',
        integrationBranch: 'main',
      },
      approval: {
        state: 'reserved',
        revision: 1,
        goalId: existingGoalId,
        repositoryDirectory: repository,
      },
      reverifyRegistration: true,
    }).run();

    expect(outcome).toMatchObject({
      kind: 'completed',
      result: { kind: 'error', code: 'registration_recovery' },
    });
    expect(doubles.runFormalSpecVerification).not.toHaveBeenCalled();
    expect(new GoalStore(repository).find(existingGoalId)?.registrationVerification).toEqual({ status: 'pending' });
    expect(readManagerEvents(repository)).toEqual([]);
  });
});
