/**
 * Fixed regression suite (red -> green) for unified goal completion publication (#287):
 * - #222 (T1, T2, T3): pre-workflow pause shares executionId across persistence, return value,
 *   first notification, fallback, daemon resend, and inbox deduplication.
 * - #223 (T4, T5, T6, review-r1 #1/#4): typed delivery results distinguish `published`,
 *   `not_applicable` (`goal_aborted` / `goal_completed` / `goal_deleted`), and `retry_needed`
 *   (transient errors / corrupt `goal.json`), aligned across caller and daemon resend.
 * - #227 (T7, T8, T9, T10, review-r1 #3/#5): immutable `pending_completion_publications` outbox
 *   survives requeue/retry/claim/`completePublishedTask`, supports late clears and multi-attempt
 *   delivery, promotes legacy `completion_publication_pending: true`, preserves J6 unmarked records,
 *   and normalizes invalid entries without rejecting `tasks.yaml`.
 * - #287 (T12a): `reconcileLostRun` follows the same outbox and typed delivery contract.
 * - Normal controls: baseline goal completion publish, resend, non-goal task, and active/paused
 *   inbox write stay green on the unmodified codebase.
 *
 * Design: state/issue287-design/design.md (T1-T12)
 * Review: state/issue287-design/review-r1.md (#1, #3, #4, #5)
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { parse as parseYaml, parseDocument, stringify as stringifyYaml } from 'yaml';
import type { ManagerEventInput } from '../infra/goals/events.js';

const hooks = vi.hoisted(() => ({
  saveOverride: undefined as ((cwd: string, input: ManagerEventInput) => unknown) | undefined,
  resolve: vi.fn(),
  post: vi.fn(),
  ensureManagerRun: vi.fn(async () => undefined),
}));

vi.mock('../infra/goals/events.js', async (original) => {
  const actual = await original<typeof import('../infra/goals/events.js')>();
  return {
    ...actual,
    saveManagerEvent: vi.fn((cwd: string, input: ManagerEventInput) => (
      hooks.saveOverride ? hooks.saveOverride(cwd, input) : actual.saveManagerEvent(cwd, input)
    )),
  };
});
vi.mock('../features/tasks/execute/resolveTask.js', async (original) => ({
  ...await original<typeof import('../features/tasks/execute/resolveTask.js')>(),
  resolveTaskExecution: hooks.resolve,
}));
vi.mock('../features/tasks/execute/postExecution.js', () => ({ postExecutionFlow: hooks.post }));
vi.mock('../features/tasks/execute/providerPreflight.js', () => ({
  checkPendingTaskProviders: vi.fn(async () => undefined),
  checkTaskNameProvider: vi.fn(async () => undefined),
  checkQueuedTaskProviders: vi.fn(async () => undefined),
  terminalProviderConfirmation: vi.fn(() => undefined),
}));
vi.mock('../features/tasks/execute/inputWait.js', () => ({ isInputWaiting: vi.fn(() => false) }));
vi.mock('../features/manager/autoRun.js', () => ({ ensureManagerRun: hooks.ensureManagerRun }));

import { executeTaskAndCompleteWithDetails } from '../features/tasks/execute/taskExecution.js';
import { GoalPausedError } from '../features/tasks/execute/goalAbortMonitor.js';
import type { ExecuteTaskOptions, TaskExecutionParallelOptions, WorkflowExecutionResult } from '../features/tasks/execute/types.js';
import { publishTaskCompletion } from '../features/tasks/execute/claimTasks.js';
import { publishPendingGoalTaskCompletions } from '../features/daemon/pendingGoalTaskCompletions.js';
import { receiveInboxChange } from '../features/daemon/inbox.js';
import { FileDaemonWatchSource } from '../features/daemon/watchSource.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import type { WatchFileChange } from '../features/daemon/watchers/directories.js';
import { listWatchEntries } from '../features/daemon/watchers/files.js';
import { reconcileLostRun } from '../features/daemonTurn/reconcileLostRun.js';
import { requeueTaktGoalTask, retryTaktGoalTask } from '../features/mcp/goalTaskRetryOperations.js';
import type { EventInput } from '../core/daemon/events.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { invalidateAllResolvedConfigCache } from '../infra/config/index.js';
import { readManagerEvents, saveManagerEvent } from '../infra/goals/events.js';
import { GoalSchema, type Goal, type GoalTaskResult } from '../infra/goals/schema.js';
import { GoalStore } from '../infra/goals/store.js';
import { publishAndClearPendingMark } from '../infra/task/goalCompletionPublication.js';
import { TaskRunner, type TaskInfo, type TaskResult } from '../infra/task/index.js';
import { TaskStore } from '../infra/task/store.js';
import { TaskRecordSchema } from '../infra/task/taskRecordSchemas.js';
import { readPendingGoalTaskCompletions, type PendingCompletionReports } from '../infra/task/taskStateReader.js';
import { PrivateFileLockAcquisitionError } from '../shared/utils/private-file-lock.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';

type Row = Record<string, unknown>;

const STARTED = '2026-12-01T00:00:00.000Z';
const FINISHED = '2026-12-01T00:01:00.000Z';
const RUN_SLUG_1 = 'run-attempt-1';
const RUN_SLUG_2 = 'run-attempt-2';
const ENOSPC = (): PrivateFileLockAcquisitionError => (
  new PrivateFileLockAcquisitionError('ENOSPC: no space left on device', 'ENOSPC', -28, { cause: new Error('ENOSPC') })
);

interface ProjectFixture {
  root: string;
  project: string;
  globalDir: string;
}

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function completedGoalRecord(): Goal {
  const base = goalRecord();
  return GoalSchema.parse({
    ...base,
    status: 'completed',
    executionStatus: 'active',
    completion: {
      goalBranch: base.branch,
      goalSha: 'a'.repeat(40),
      targetBranch: base.integrationBranch,
      targetSha: 'b'.repeat(40),
      summary: 'Completed goal summary',
      changeSummary: {
        filesChanged: 1,
        additions: 10,
        deletions: 0,
        files: [{ path: 'src/index.ts', additions: 10, deletions: 0 }],
        truncated: false,
        totalsTruncated: false,
      },
      instructions: [],
    },
  });
}

function createProject(goalOverrides: Partial<Goal> = {}): ProjectFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-goal-completion-contract-')));
  roots.push(root);
  const project = join(root, 'project');
  const globalDir = join(root, 'global');
  mkdirSync(join(project, '.takt', 'goals', goalId), { recursive: true });
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(
    join(project, '.takt', 'config.yaml'),
    'language: en\nprovider: mock\nmanager:\n  auto_run: false\n',
    'utf-8',
  );
  writeFileSync(
    join(project, '.takt', 'goals', goalId, 'goal.json'),
    JSON.stringify({ ...goalRecord(), ...goalOverrides }),
    'utf-8',
  );
  vi.stubEnv('TAKT_CONFIG_DIR', globalDir);
  invalidateAllResolvedConfigCache();
  return { root, project, globalDir };
}

function tasksPath(project: string): string {
  return join(project, '.takt', 'tasks.yaml');
}

function goalPath(project: string, id = goalId): string {
  return join(project, '.takt', 'goals', id, 'goal.json');
}

function rawRecord(project: string, name: string): Row {
  const parsed = parseYaml(readFileSync(tasksPath(project), 'utf8')) as { tasks: Row[] };
  const record = parsed.tasks.find((task) => task.name === name);
  if (record === undefined) throw new Error(`no record named ${name} in tasks.yaml`);
  return record;
}

function writeRawTasks(project: string, tasks: readonly Row[]): void {
  writeFileSync(tasksPath(project), stringifyYaml({ tasks }), 'utf8');
}

function completionResult(success: boolean, failureReason = 'review rejected the change'): GoalTaskResult {
  return success
    ? { success: true, interrupted: false, workflowResult: 'completed' }
    : { success: false, interrupted: false, workflowResult: 'error', failureReason };
}

function makeTaskResult(task: TaskInfo, success: boolean, pendingMark = true, failureReason?: string): TaskResult {
  return {
    task,
    success,
    response: success ? 'done' : (failureReason ?? 'review rejected the change'),
    executionLog: [],
    startedAt: STARTED,
    completedAt: FINISHED,
    completion: completionResult(success, failureReason),
    ...(pendingMark ? { completionPublicationPending: true as const } : {}),
  };
}

function warnings(): string[] {
  return vi.mocked(console.log).mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.includes('[WARN]'));
}

async function readPending(project: string) {
  const invalid: Array<{ key: string; error: unknown }> = [];
  const reports: PendingCompletionReports = {
    invalid: (key, error) => { invalid.push({ key, error }); },
    valid: () => {},
  };
  const items = await readPendingGoalTaskCompletions(project, reports);
  return { items, invalid };
}

async function inboxFiles(project: string): Promise<string[]> {
  const files = new DaemonPersistedFiles(getGlobalConfigDir());
  const directory = await files.inboxDirectory(project);
  return (await listWatchEntries(directory))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => join(directory, entry.name))
    .sort();
}

function completionEventId(
  inboxDirectory: string,
  taskName: string,
  tag: 'run' | 'execution',
  attemptId: string,
): string {
  return `goal-completion-${createHash('sha256').update(JSON.stringify([inboxDirectory, goalId, taskName, tag, attemptId])).digest('hex')}`;
}

async function consumeInboxWithEventStore(
  project: string,
  globalDir: string,
  store: FileEventStore = new FileEventStore(globalDir),
): Promise<{ accepted: EventInput[]; duplicates: number; seenEventIds: string[] }> {
  const files = new DaemonPersistedFiles(globalDir);
  const directory = await files.inboxDirectory(project);
  const conversations = {
    routing: { async resolve() { return { kind: 'repository', repositoryDirectory: project }; } },
    async ensure() {},
  } as unknown as DaemonConversations;
  const accepted: EventInput[] = [];
  const seenEventIds: string[] = [];
  let duplicates = 0;

  for (const path of await inboxFiles(project)) {
    const change: WatchFileChange = {
      path,
      generation: 'g',
      value: undefined,
      removed: false,
      target: { kind: 'inbox', targetId: project, generation: 'g', directory, conversationId: 'c' },
    };
    await receiveInboxChange(change, files, conversations, {
      async accept(input) {
        seenEventIds.push(input.eventId);
        const admission = await store.accept({
          ...input,
          operationId: input.eventId,
          acceptedSequence: accepted.length + 1,
          lane: 'other',
        });
        if (admission.kind === 'duplicate') {
          duplicates += 1;
          return {
            kind: 'accepted',
            eventId: admission.event.eventId,
            operationId: admission.event.operationId,
            acceptedSequence: admission.event.acceptedSequence,
          };
        }
        accepted.push(input);
        return {
          kind: 'accepted',
          eventId: input.eventId,
          operationId: input.eventId,
          acceptedSequence: accepted.length,
        };
      },
    });
  }
  return { accepted, duplicates, seenEventIds };
}

async function openWatchSource(project: string, globalDir: string): Promise<{
  source: FileDaemonWatchSource;
  files: DaemonPersistedFiles;
  errors: unknown[];
}> {
  await registerProject({
    globalConfigDirectory: globalDir,
    projectDirectory: project,
    command: 'manager',
    managerUsed: true,
  });
  const errors: unknown[] = [];
  const conversations = new DaemonConversations(
    new ConversationStateStore(globalDir),
    new DaemonRouting(globalDir),
    new DaemonNotifications(globalDir),
    async () => {},
    (error) => { errors.push(error); },
    { readTurns: async () => [] },
  );
  const source = new FileDaemonWatchSource(conversations, async () => {}, (error) => { errors.push(error); });
  cleanups.push(async () => {
    await source.close();
    await conversations.close();
  });
  return { source, files: new DaemonPersistedFiles(globalDir), errors };
}

function createWorktreeDir(project: string, name: string): string {
  const dir = join(project, '.takt', 'worktrees', name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function runPreWorkflowPause(project: string): Promise<{
  runner: TaskRunner;
  claimed: TaskInfo;
  result: Awaited<ReturnType<typeof executeTaskAndCompleteWithDetails>>;
}> {
  const runner = new TaskRunner(project);
  runner.addTask('Paused before workflow', { workflow: 'default', goal_id: goalId, worktree: false });
  const [claimed] = runner.claimNextTasks(1);
  expect(claimed).toBeDefined();
  expect(claimed!.executionId).toBeDefined();

  // Pause the goal during checkout resolution, strictly before `workflowStarted = true`.
  hooks.resolve.mockImplementationOnce(async () => {
    writeFileSync(goalPath(project), JSON.stringify({ ...goalRecord(), executionStatus: 'paused' }), 'utf-8');
    throw new GoalPausedError(goalId);
  });
  const executor = vi.fn(async (_options: ExecuteTaskOptions): Promise<WorkflowExecutionResult> => ({ success: true }));
  const parallel: TaskExecutionParallelOptions = { outputMode: 'silent', publishesGoalCompletion: true };

  const result = await executeTaskAndCompleteWithDetails(claimed!, runner, project, executor, undefined, parallel);
  expect(executor).not.toHaveBeenCalled();
  return { runner, claimed: claimed!, result };
}

beforeEach(() => {
  hooks.saveOverride = undefined;
  hooks.resolve.mockReset();
  hooks.post.mockReset();
  hooks.ensureManagerRun.mockClear();
  vi.mocked(saveManagerEvent).mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// ============================================================================
// Normal Controls (must stay GREEN on unmodified ecd3edc05)
// ============================================================================

describe('Normal controls: baseline goal completion publication and daemon resend', () => {
  it('Control-1: publishes a normal goal completion on first attempt and clears its pending state', async () => {
    const { project } = createProject();
    const runner = new TaskRunner(project);
    runner.addTask('Normal completion', { workflow: 'default', goal_id: goalId });
    const [claimed] = runner.claimNextTasks(1);
    const started = runner.updateRunningTaskExecution(claimed!.name, { runSlug: RUN_SLUG_1 });
    const savedResult = makeTaskResult(started, true, true);
    runner.completeTask(savedResult);

    publishTaskCompletion(runner, project, {
      name: started.name,
      goalId,
      executionId: started.executionId,
    }, {
      runSlug: RUN_SLUG_1,
      completion: savedResult.completion,
    });

    const events = readManagerEvents(project);
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toMatchObject({
      kind: 'completion',
      goalId,
      taskName: started.name,
      runSlug: RUN_SLUG_1,
      result: { success: true, workflowResult: 'completed' },
    });
    expect((await readPending(project)).items).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it('Control-2: resends a normal goal completion via daemon after transient notification failure', async () => {
    const { project, globalDir } = createProject();
    const runner = new TaskRunner(project);
    runner.addTask('Resend normal completion', { workflow: 'default', goal_id: goalId });
    const [claimed] = runner.claimNextTasks(1);
    const started = runner.updateRunningTaskExecution(claimed!.name, { runSlug: RUN_SLUG_1 });
    const savedResult = makeTaskResult(started, true, true);
    runner.completeTask(savedResult);

    hooks.saveOverride = () => { throw ENOSPC(); };
    publishTaskCompletion(runner, project, {
      name: started.name,
      goalId,
      executionId: started.executionId,
    }, {
      runSlug: RUN_SLUG_1,
      completion: savedResult.completion,
    });
    expect(readManagerEvents(project)).toEqual([]);

    const { items, invalid } = await readPending(project);
    expect(invalid).toEqual([]);
    expect(items).toHaveLength(1);

    const resendErrors: unknown[] = [];
    await publishPendingGoalTaskCompletions(
      globalDir,
      items.map((item) => ({ ...item, repositoryDirectory: project })),
      async (repoDir, id) => new GoalStore(repoDir).getSync(id),
      (error) => { resendErrors.push(error); },
    );

    expect(resendErrors).toEqual([]);
    expect((await readPending(project)).items).toEqual([]);
    const consumed = await consumeInboxWithEventStore(project, globalDir);
    expect(consumed.accepted).toHaveLength(1);
    expect(consumed.accepted[0]!.event).toMatchObject({
      kind: 'task_completed',
      task: { goalId, taskName: started.name, runSlug: RUN_SLUG_1 },
    });
  });

  it('Control-3: does not record pending completion or notify for non-goal tasks', async () => {
    const { project } = createProject();
    const runner = new TaskRunner(project);
    runner.addTask('Non-goal task', { workflow: 'default' });
    const [claimed] = runner.claimNextTasks(1);
    const started = runner.updateRunningTaskExecution(claimed!.name, { runSlug: RUN_SLUG_1 });
    runner.completeTask(makeTaskResult(started, true, true));

    const saved = rawRecord(project, started.name);
    expect(saved.goal_id).toBeUndefined();
    expect(saved.completion_publication_pending).toBeUndefined();
    expect(saved.pending_completion_publications).toBeUndefined();
    expect((await readPending(project)).items).toEqual([]);
    expect(readManagerEvents(project)).toEqual([]);
  });

  it.each(['active', 'paused'] as const)(
    'Control-4: writes a completion event into the manager inbox when the goal is %s',
    (executionStatus) => {
      const { project } = createProject({ executionStatus });
      saveManagerEvent(project, {
        kind: 'completion',
        goalId,
        taskName: 'task-control',
        runSlug: RUN_SLUG_1,
        result: completionResult(true),
      });

      const events = readManagerEvents(project);
      expect(events).toHaveLength(1);
      expect(events[0]!.event).toMatchObject({
        kind: 'completion',
        goalId,
        taskName: 'task-control',
        runSlug: RUN_SLUG_1,
      });
    },
  );
});

// ============================================================================
// #222: Pre-workflow pause shared executionId & durable resend (T1, T2, T3)
// ============================================================================

describe('#222: pre-workflow pause shares executionId across persistence, return value, and resend', () => {
  it('T1: records execution_id outbox entry without run_slug and returns matching executionId on pre-workflow GoalPausedError', async () => {
    const { project } = createProject();
    const { claimed, result } = await runPreWorkflowPause(project);

    const saved = rawRecord(project, claimed.name);
    expect(saved.status).toBe('failed');
    expect(saved.run_slug).toBeUndefined();
    expect(saved.execution_id).toBe(claimed.executionId);
    // Outbox must hold the pre-workflow pause attempt identified by execution_id (no setup-* run_slug).
    expect(saved.pending_completion_publications).toEqual([
      expect.objectContaining({
        goal_id: goalId,
        status: 'failed',
        execution_id: claimed.executionId,
        completion: expect.objectContaining({ success: false, interrupted: true }),
      }),
    ]);
    const entry = (saved.pending_completion_publications as Row[])[0]!;
    expect(entry.run_slug).toBeUndefined();

    // Return value must agree with persisted record: no setup-* runSlug, same executionId.
    expect(result.success).toBe(false);
    expect(result.runSlug).toBeUndefined();
    expect((result as { executionId?: string }).executionId).toBe(claimed.executionId);
  });

  it('T2: resends a pre-workflow paused completion via daemon after ENOSPC and delivers once with execution-keyed eventId', async () => {
    const { project, globalDir } = createProject();
    const { runner, claimed, result } = await runPreWorkflowPause(project);

    hooks.saveOverride = () => { throw ENOSPC(); };
    publishTaskCompletion(runner, project, {
      name: claimed.name,
      goalId,
      executionId: claimed.executionId,
    }, result);
    expect(readManagerEvents(project)).toEqual([]);

    // Daemon must discover the pending completion identified by executionId.
    const { items, invalid } = await readPending(project);
    expect(invalid).toEqual([]);
    expect(items).toEqual([
      expect.objectContaining({
        name: claimed.name,
        goalId,
        status: 'failed',
        executionId: claimed.executionId,
      }),
    ]);
    expect(items[0]!.runSlug).toBeUndefined();

    // Daemon resends while goal is paused (still not finished) and clears the outbox entry.
    const resendErrors: unknown[] = [];
    await publishPendingGoalTaskCompletions(
      globalDir,
      items.map((item) => ({ ...item, repositoryDirectory: project })),
      async (repoDir, id) => new GoalStore(repoDir).getSync(id),
      (error) => { resendErrors.push(error); },
    );
    expect(resendErrors).toEqual([]);
    expect((await readPending(project)).items).toEqual([]);
    expect(await inboxFiles(project)).toHaveLength(1);

    // Goal resumes and daemon consumes inbox -> delivered once with execution-based deterministic eventId.
    writeFileSync(goalPath(project), JSON.stringify({ ...goalRecord(), executionStatus: 'active' }), 'utf-8');
    const inboxDir = await new DaemonPersistedFiles(globalDir).inboxDirectory(project);
    const consumed = await consumeInboxWithEventStore(project, globalDir);
    expect(consumed.accepted).toHaveLength(1);
    expect(consumed.duplicates).toBe(0);
    expect(consumed.seenEventIds).toEqual([
      completionEventId(inboxDir, claimed.name, 'execution', claimed.executionId!),
    ]);
    expect(consumed.accepted[0]!.event).toMatchObject({
      kind: 'task_failed',
      task: { goalId, taskName: claimed.name, executionId: claimed.executionId },
    });
  });

  it('T3: folds read-back fallback and daemon resend of a pre-workflow pause into one execution-keyed eventId and one manager turn', async () => {
    const { project, globalDir } = createProject();
    const { runner, claimed, result } = await runPreWorkflowPause(project);

    // 1. Daemon resends from tasks.yaml before caller notifies.
    const { items, invalid } = await readPending(project);
    expect(invalid).toEqual([]);
    expect(items).toHaveLength(1);
    const resendErrors: unknown[] = [];
    await publishPendingGoalTaskCompletions(
      globalDir,
      items.map((item) => ({ ...item, repositoryDirectory: project })),
      async (repoDir, id) => new GoalStore(repoDir).getSync(id),
      (error) => { resendErrors.push(error); },
    );
    expect(resendErrors).toEqual([]);
    expect(await inboxFiles(project)).toHaveLength(1);

    // 2. Caller read-back fails with ENOSPC, forcing fallback publication from execution result.
    vi.spyOn(runner, 'listTaskStateItems').mockImplementationOnce(() => { throw ENOSPC(); });
    publishTaskCompletion(runner, project, {
      name: claimed.name,
      goalId,
      executionId: claimed.executionId,
    }, result);

    // Both copies are present in the inbox, but must collapse to the exact same execution-keyed eventId.
    expect(await inboxFiles(project)).toHaveLength(2);
    const inboxDir = await new DaemonPersistedFiles(globalDir).inboxDirectory(project);
    const consumed = await consumeInboxWithEventStore(project, globalDir);
    expect([...new Set(consumed.seenEventIds)]).toEqual([
      completionEventId(inboxDir, claimed.name, 'execution', claimed.executionId!),
    ]);
    expect(consumed.accepted).toHaveLength(1);
    expect(consumed.duplicates).toBe(1);
  });
});

// ============================================================================
// #223: Typed delivery results & inactive/corrupt goals (T4, T5, T6, review-r1 #1/#4)
// ============================================================================

describe('#223: typed delivery results distinguish published, not_applicable, and retry_needed', () => {
  it('T4: saveManagerEvent returns typed published / not_applicable results for active, aborted, completed, and deleted goals', () => {
    // Active goal -> published
    const active = createProject({ executionStatus: 'active' });
    const activeResult = saveManagerEvent(active.project, {
      kind: 'completion',
      goalId,
      taskName: 'task-active',
      runSlug: RUN_SLUG_1,
      result: completionResult(true),
    }) as unknown;
    expect(activeResult).toEqual({
      kind: 'published',
      filePath: expect.any(String),
    });
    expect(readManagerEvents(active.project)).toHaveLength(1);

    // Aborted goal -> not_applicable (goal_aborted), 0 inbox writes
    const aborted = createProject({ executionStatus: 'aborted' });
    const abortedResult = saveManagerEvent(aborted.project, {
      kind: 'completion',
      goalId,
      taskName: 'task-aborted',
      runSlug: RUN_SLUG_1,
      result: completionResult(false),
    }) as unknown;
    expect(abortedResult).toEqual({ kind: 'not_applicable', reason: 'goal_aborted' });
    expect(readManagerEvents(aborted.project)).toEqual([]);

    // Completed goal -> not_applicable (goal_completed), 0 inbox writes
    const completed = createProject(completedGoalRecord());
    const completedResult = saveManagerEvent(completed.project, {
      kind: 'completion',
      goalId,
      taskName: 'task-completed',
      runSlug: RUN_SLUG_1,
      result: completionResult(true),
    }) as unknown;
    expect(completedResult).toEqual({ kind: 'not_applicable', reason: 'goal_completed' });
    expect(readManagerEvents(completed.project)).toEqual([]);

    // Deleted goal -> not_applicable (goal_deleted), no throw, 0 inbox writes
    const deleted = createProject();
    rmSync(join(deleted.project, '.takt', 'goals', goalId), { recursive: true, force: true });
    let deletedResult: unknown;
    expect(() => {
      deletedResult = saveManagerEvent(deleted.project, {
        kind: 'completion',
        goalId,
        taskName: 'task-deleted',
        runSlug: RUN_SLUG_1,
        result: completionResult(true),
      });
    }).not.toThrow();
    expect(deletedResult).toEqual({ kind: 'not_applicable', reason: 'goal_deleted' });
    expect(readManagerEvents(deleted.project)).toEqual([]);
  });

  it('T5: clears outbox for aborted goal without false "manager was notified" warning on clear failure', async () => {
    // Subcase A: normal clear succeeds with no inbox write and no warning.
    const ok = createProject();
    const okRunner = new TaskRunner(ok.project);
    okRunner.addTask('Aborted task clear ok', { workflow: 'default', goal_id: goalId });
    const [okClaimed] = okRunner.claimNextTasks(1);
    const okStarted = okRunner.updateRunningTaskExecution(okClaimed!.name, { runSlug: RUN_SLUG_1 });
    const okSaved = makeTaskResult(okStarted, false, true);
    okRunner.failTask(okSaved);
    // Goal is aborted before notification runs.
    writeFileSync(goalPath(ok.project), JSON.stringify({ ...goalRecord(), executionStatus: 'aborted' }), 'utf-8');

    const okOutcome = publishTaskCompletion(okRunner, ok.project, {
      name: okStarted.name,
      goalId,
      executionId: okStarted.executionId,
    }, {
      runSlug: RUN_SLUG_1,
      completion: okSaved.completion,
    }) as unknown;

    expect(okOutcome).toMatchObject({
      kind: 'not_applicable',
      reason: 'goal_aborted',
      pendingCleared: true,
    });
    expect(readManagerEvents(ok.project)).toEqual([]);
    expect((await readPending(ok.project)).items).toEqual([]);
    expect(warnings()).toEqual([]);

    // Subcase B: clear fails (ENOSPC) on aborted goal -> warning must NOT falsely claim "manager was notified".
    const failClear = createProject();
    const runner = new TaskRunner(failClear.project);
    runner.addTask('Aborted task clear fail', { workflow: 'default', goal_id: goalId });
    const [claimed] = runner.claimNextTasks(1);
    const started = runner.updateRunningTaskExecution(claimed!.name, { runSlug: RUN_SLUG_1 });
    const saved = makeTaskResult(started, false, true);
    runner.failTask(saved);
    writeFileSync(goalPath(failClear.project), JSON.stringify({ ...goalRecord(), executionStatus: 'aborted' }), 'utf-8');

    vi.spyOn(runner, 'clearCompletionPublicationPending').mockImplementation(() => { throw ENOSPC(); });
    vi.mocked(console.log).mockClear();

    const failOutcome = publishTaskCompletion(runner, failClear.project, {
      name: started.name,
      goalId,
      executionId: started.executionId,
    }, {
      runSlug: RUN_SLUG_1,
      completion: saved.completion,
    }) as unknown;

    expect(failOutcome).toMatchObject({
      kind: 'not_applicable',
      reason: 'goal_aborted',
      pendingCleared: false,
    });
    expect(readManagerEvents(failClear.project)).toEqual([]);
    const emitted = warnings();
    expect(emitted.length).toBeGreaterThanOrEqual(1);
    for (const line of emitted) {
      expect(line).not.toContain('manager was notified');
    }

    // Subcase C: direct `publishAndClearPendingMark` on aborted goal with failing clear also never claims notified.
    vi.mocked(console.log).mockClear();
    const [state] = runner.listTaskStateItems();
    publishAndClearPendingMark(() => { throw ENOSPC(); }, failClear.project, state!);
    for (const line of warnings()) {
      expect(line).not.toContain('manager was notified');
    }
  });

  it('T6a (review-r1 #1/#4): classifies corrupt goal.json (InvalidGoalFileError) as retry_needed and preserves outbox across caller and daemon', async () => {
    const corrupt = createProject();
    const runner = new TaskRunner(corrupt.project);
    runner.addTask('Corrupt goal task', { workflow: 'default', goal_id: goalId });
    const [claimed] = runner.claimNextTasks(1);
    const started = runner.updateRunningTaskExecution(claimed!.name, { runSlug: RUN_SLUG_1 });
    const saved = makeTaskResult(started, true, true);
    runner.completeTask(saved);

    writeFileSync(goalPath(corrupt.project), '{corrupt-json', 'utf-8');

    // review-r1 #4: InvalidGoalFileError must be exported so callers/tests can match it explicitly.
    const storeModule = await import('../infra/goals/store.js') as Record<string, unknown>;
    expect(storeModule.InvalidGoalFileError).toBeTypeOf('function');
    const InvalidGoalFileErrorCtor = storeModule.InvalidGoalFileError as new (...args: never[]) => Error;
    expect(() => saveManagerEvent(corrupt.project, {
      kind: 'completion',
      goalId,
      taskName: started.name,
      runSlug: RUN_SLUG_1,
      result: saved.completion!,
    })).toThrow(InvalidGoalFileErrorCtor);

    const corruptOutcome = publishTaskCompletion(runner, corrupt.project, {
      name: started.name,
      goalId,
      executionId: started.executionId,
    }, {
      runSlug: RUN_SLUG_1,
      completion: saved.completion,
    }) as unknown;

    expect(corruptOutcome).toMatchObject({
      kind: 'retry_needed',
      attempt: { kind: 'run', runSlug: RUN_SLUG_1 },
      hasDurablePending: true,
    });
    // Outbox must NOT be cleared on corrupt goal.json.
    expect((await readPending(corrupt.project)).items).toHaveLength(1);

    // Daemon resend must also treat corrupt goal.json as retry_needed (onError + keep outbox, review-r1 #1).
    const daemonErrors: unknown[] = [];
    const pendingBeforeDaemon = (await readPending(corrupt.project)).items;
    await publishPendingGoalTaskCompletions(
      corrupt.globalDir,
      pendingBeforeDaemon.map((item) => ({ ...item, repositoryDirectory: corrupt.project })),
      async (repoDir, id) => new GoalStore(repoDir).getSync(id),
      (error) => { daemonErrors.push(error); },
    );
    expect(daemonErrors).toHaveLength(1);
    expect((await readPending(corrupt.project)).items).toHaveLength(1);
  });

  it('T6b: classifies transient ENOSPC as retry_needed and keeps outbox intact', async () => {
    const enospc = createProject();
    const enospcRunner = new TaskRunner(enospc.project);
    enospcRunner.addTask('Enospc task', { workflow: 'default', goal_id: goalId });
    const [eClaimed] = enospcRunner.claimNextTasks(1);
    const eStarted = enospcRunner.updateRunningTaskExecution(eClaimed!.name, { runSlug: RUN_SLUG_1 });
    const eSaved = makeTaskResult(eStarted, true, true);
    enospcRunner.completeTask(eSaved);

    hooks.saveOverride = () => { throw ENOSPC(); };
    const enospcOutcome = publishTaskCompletion(enospcRunner, enospc.project, {
      name: eStarted.name,
      goalId,
      executionId: eStarted.executionId,
    }, {
      runSlug: RUN_SLUG_1,
      completion: eSaved.completion,
    }) as unknown;

    expect(enospcOutcome).toMatchObject({
      kind: 'retry_needed',
      attempt: { kind: 'run', runSlug: RUN_SLUG_1 },
      hasDurablePending: true,
    });
    expect((await readPending(enospc.project)).items).toHaveLength(1);
  });

  it('T6c (review-r1 #1): daemon resend returns typed published / not_applicable / retry_needed outcomes consistently with saveManagerEvent', async () => {
    const readGoalLikeWatcher = async (repoDir: string, id: string) => {
      const found = new GoalStore(repoDir).find(id);
      if (found === undefined) {
        throw Object.assign(new Error(`Goal does not exist: ${id}`), { code: 'ENOENT' });
      }
      return found;
    };

    const cases = [
      { scenario: 'active', expectedKind: 'published', expectedReason: undefined, expectInbox: 1, expectPendingAfter: 0, expectErrors: 0 },
      { scenario: 'aborted', expectedKind: 'not_applicable', expectedReason: 'goal_aborted', expectInbox: 0, expectPendingAfter: 0, expectErrors: 0 },
      { scenario: 'completed', expectedKind: 'not_applicable', expectedReason: 'goal_completed', expectInbox: 0, expectPendingAfter: 0, expectErrors: 0 },
      { scenario: 'deleted', expectedKind: 'not_applicable', expectedReason: 'goal_deleted', expectInbox: 0, expectPendingAfter: 0, expectErrors: 0 },
      { scenario: 'corrupt', expectedKind: 'retry_needed', expectedReason: undefined, expectInbox: 0, expectPendingAfter: 1, expectErrors: 1 },
    ] as const;

    for (const c of cases) {
      const fixture = createProject();
      const runner = new TaskRunner(fixture.project);
      runner.addTask(`Daemon ${c.scenario}`, { workflow: 'default', goal_id: goalId });
      const [claimed] = runner.claimNextTasks(1);
      const started = runner.updateRunningTaskExecution(claimed!.name, { runSlug: RUN_SLUG_1 });
      runner.failTask(makeTaskResult(started, false, true));

      if (c.scenario === 'aborted') {
        writeFileSync(goalPath(fixture.project), JSON.stringify({ ...goalRecord(), executionStatus: 'aborted' }), 'utf-8');
      } else if (c.scenario === 'completed') {
        writeFileSync(goalPath(fixture.project), JSON.stringify(completedGoalRecord()), 'utf-8');
      } else if (c.scenario === 'deleted') {
        rmSync(join(fixture.project, '.takt', 'goals', goalId), { recursive: true, force: true });
      } else if (c.scenario === 'corrupt') {
        writeFileSync(goalPath(fixture.project), '{corrupt-json', 'utf-8');
      }

      const { items } = await readPending(fixture.project);
      expect(items).toHaveLength(1);

      const daemonErrors: unknown[] = [];
      const outcomes = await publishPendingGoalTaskCompletions(
        fixture.globalDir,
        items.map((item) => ({ ...item, repositoryDirectory: fixture.project })),
        readGoalLikeWatcher,
        (error) => { daemonErrors.push(error); },
      ) as unknown;

      expect(daemonErrors, `scenario=${c.scenario}`).toHaveLength(c.expectErrors);
      expect(readManagerEvents(fixture.project), `scenario=${c.scenario}`).toHaveLength(c.expectInbox);
      expect((await readPending(fixture.project)).items, `scenario=${c.scenario}`).toHaveLength(c.expectPendingAfter);
      expect(outcomes, `scenario=${c.scenario}`).toEqual([
        expect.objectContaining({
          kind: c.expectedKind,
          ...(c.expectedReason === undefined ? {} : { reason: c.expectedReason }),
          ...(c.expectedKind === 'retry_needed' ? { hasDurablePending: true } : { pendingCleared: true }),
        }),
      ]);
    }
  });
});

// ============================================================================
// #227: Outbox preservation across re-execution, completePublishedTask, late clear, compat
// ============================================================================

describe('#227: pending_completion_publications survives re-execution, publish recovery, and late clears', () => {
  it('T7a: preserves unpublished attempt 1 outbox across MCP requeueTaktGoalTask and retryTaktGoalTask on failed tasks', async () => {
    for (const operation of ['requeue', 'retry'] as const) {
      const { project, globalDir } = createProject();
      const runner = new TaskRunner(project);
      const wt = createWorktreeDir(project, `wt-${operation}`);
      runner.addTask(`Goal task ${operation}`, { workflow: 'default', goal_id: goalId });
      const [claimed] = runner.claimNextTasks(1);
      const started = runner.updateRunningTaskExecution(claimed!.name, { runSlug: RUN_SLUG_1, worktreePath: wt });
      const saved = makeTaskResult(started, false, true);
      runner.failTask(saved);

      hooks.saveOverride = () => { throw ENOSPC(); };
      publishTaskCompletion(runner, project, {
        name: started.name,
        goalId,
        executionId: started.executionId,
      }, { runSlug: RUN_SLUG_1, completion: saved.completion });

      const signal = new AbortController().signal;
      const mcpResult = operation === 'requeue'
        ? await requeueTaktGoalTask({ cwd: project, goalId, taskName: started.name }, {}, signal)
        : await retryTaktGoalTask({ cwd: project, goalId, taskName: started.name, task: 'Revised order' }, {}, signal);
      expect(mcpResult.isError, JSON.stringify(mcpResult)).toBeUndefined();

      const afterRetry = rawRecord(project, started.name);
      expect(afterRetry.status).toBe('pending');
      expect(afterRetry.pending_completion_publications).toEqual([
        expect.objectContaining({
          goal_id: goalId,
          status: 'failed',
          run_slug: RUN_SLUG_1,
          execution_id: started.executionId,
        }),
      ]);

      const { items, invalid } = await readPending(project);
      expect(invalid).toEqual([]);
      expect(items).toEqual([
        expect.objectContaining({
          name: started.name,
          goalId,
          status: 'failed',
          runSlug: RUN_SLUG_1,
          executionId: started.executionId,
        }),
      ]);

      // Even if goal finishes, non-empty outbox keeps daemon hasWork() true until drained.
      writeFileSync(goalPath(project), JSON.stringify({ ...goalRecord(), executionStatus: 'aborted' }), 'utf-8');
      const watch = await openWatchSource(project, globalDir);
      expect(await watch.source.hasWork(watch.files)).toBe(true);
    }
  });

  it('T7b: preserves unpublished attempt 1 outbox across requeueExceededTask, startReExecution, and claimNextTasks', async () => {
    // 1. exceeded -> requeueExceededTask -> claimNextTasks
    const exceeded = createProject();
    const exRunner = new TaskRunner(exceeded.project);
    exRunner.addTask('Exceeded goal task', { workflow: 'default', goal_id: goalId });
    const [exClaimed] = exRunner.claimNextTasks(1);
    const exStarted = exRunner.updateRunningTaskExecution(exClaimed!.name, { runSlug: RUN_SLUG_1 });
    exRunner.exceedTask(exStarted.name, {
      completionPublicationPending: true,
      completion: { success: false, interrupted: false, workflowResult: 'exceeded' },
      currentStep: 'implement',
      newMaxSteps: 20,
      currentIteration: 10,
    });

    exRunner.requeueExceededTask(exStarted.name);
    expect(rawRecord(exceeded.project, exStarted.name).status).toBe('pending');
    expect((await readPending(exceeded.project)).items).toEqual([
      expect.objectContaining({
        name: exStarted.name,
        goalId,
        status: 'exceeded',
        runSlug: RUN_SLUG_1,
        executionId: exStarted.executionId,
      }),
    ]);

    // Claiming for attempt 2 must still preserve attempt 1 in outbox!
    const [reclaimed] = exRunner.claimNextTasks(1);
    expect(reclaimed?.name).toBe(exStarted.name);
    expect(reclaimed!.executionId).not.toBe(exStarted.executionId);
    expect(rawRecord(exceeded.project, exStarted.name).status).toBe('running');
    expect((await readPending(exceeded.project)).items).toEqual([
      expect.objectContaining({
        name: exStarted.name,
        goalId,
        status: 'exceeded',
        runSlug: RUN_SLUG_1,
        executionId: exStarted.executionId,
      }),
    ]);

    // 2. completed -> startReExecution (status: running)
    const instruct = createProject();
    const inRunner = new TaskRunner(instruct.project);
    inRunner.addTask('Instruct reexec task', { workflow: 'default', goal_id: goalId });
    const [inClaimed] = inRunner.claimNextTasks(1);
    const inStarted = inRunner.updateRunningTaskExecution(inClaimed!.name, { runSlug: RUN_SLUG_1 });
    inRunner.completeTask(makeTaskResult(inStarted, true, true));

    const reStarted = inRunner.startReExecution(inStarted.name, ['completed', 'pr_failed'], 'instruct', {
      sourceRunSlug: RUN_SLUG_1,
    });
    expect(reStarted.status).toBe('running');
    expect(reStarted.executionId).not.toBe(inStarted.executionId);
    expect((await readPending(instruct.project)).items).toEqual([
      expect.objectContaining({
        name: inStarted.name,
        goalId,
        status: 'completed',
        runSlug: RUN_SLUG_1,
        executionId: inStarted.executionId,
      }),
    ]);
  });

  it('T7c (review-r1 #3): completePublishedTask (pr_failed -> completed) preserves unpublished pr_failed outbox entry unmodified', async () => {
    const { project } = createProject();
    const runner = new TaskRunner(project);
    runner.addTask('PR failed goal task', { workflow: 'default', goal_id: goalId });
    const [claimed] = runner.claimNextTasks(1);
    const started = runner.updateRunningTaskExecution(claimed!.name, { runSlug: RUN_SLUG_1 });
    const prFailedCompletion: GoalTaskResult = {
      success: false,
      interrupted: false,
      workflowResult: 'completed',
      failureReason: 'gh pr create failed',
    };
    runner.prFailTask({
      ...makeTaskResult(started, false, true, 'gh pr create failed'),
      completion: prFailedCompletion,
    }, 'gh pr create failed');

    // Initial notification for pr_failed fails -> remains in outbox.
    hooks.saveOverride = () => { throw ENOSPC(); };
    publishTaskCompletion(runner, project, {
      name: started.name,
      goalId,
      executionId: started.executionId,
    }, { runSlug: RUN_SLUG_1, completion: prFailedCompletion });

    // Publish recovery transitions top-level status pr_failed -> completed with published SHA.
    runner.completePublishedTask(started.name, 'https://example.test/pr/42', 'a'.repeat(40));

    const saved = rawRecord(project, started.name);
    expect(saved.status).toBe('completed');
    expect(saved.pr_url).toBe('https://example.test/pr/42');
    // The immutable outbox entry must remain status: 'pr_failed' with its original completion snapshot.
    expect(saved.pending_completion_publications).toEqual([
      expect.objectContaining({
        goal_id: goalId,
        status: 'pr_failed',
        run_slug: RUN_SLUG_1,
        execution_id: started.executionId,
        completion: prFailedCompletion,
      }),
    ]);
    const { items, invalid } = await readPending(project);
    expect(invalid).toEqual([]);
    expect(items).toEqual([
      expect.objectContaining({
        name: started.name,
        goalId,
        status: 'pr_failed',
        runSlug: RUN_SLUG_1,
        executionId: started.executionId,
        completion: prFailedCompletion,
      }),
    ]);
  });

  it('T8: attempt 2 publish clears only attempt 2 while daemon resends preserved attempt 1, delivering both once', async () => {
    const { project, globalDir } = createProject();
    const runner = new TaskRunner(project);
    runner.addTask('Multi attempt task', { workflow: 'default', goal_id: goalId });

    // Attempt 1: fails and notification fails with ENOSPC.
    const [claimed1] = runner.claimNextTasks(1);
    const started1 = runner.updateRunningTaskExecution(claimed1!.name, { runSlug: RUN_SLUG_1 });
    const result1 = makeTaskResult(started1, false, true, 'attempt 1 failed');
    runner.failTask(result1);
    hooks.saveOverride = () => { throw ENOSPC(); };
    publishTaskCompletion(runner, project, {
      name: started1.name,
      goalId,
      executionId: started1.executionId,
    }, { runSlug: RUN_SLUG_1, completion: result1.completion });

    // Requeue & run Attempt 2: completes and notification succeeds.
    runner.requeueTask(started1.name, ['failed'], { sourceRunSlug: RUN_SLUG_1 });
    const [claimed2] = runner.claimNextTasks(1);
    expect(claimed2!.executionId).not.toBe(started1.executionId);
    const started2 = runner.updateRunningTaskExecution(claimed2!.name, { runSlug: RUN_SLUG_2 });
    const result2 = makeTaskResult(started2, true, true);
    runner.completeTask(result2);

    hooks.saveOverride = undefined;
    publishTaskCompletion(runner, project, {
      name: started2.name,
      goalId,
      executionId: started2.executionId,
    }, { runSlug: RUN_SLUG_2, completion: result2.completion });

    // Attempt 2 was cleared, while Attempt 1 MUST still sit in pending_completion_publications.
    const afterAttempt2 = await readPending(project);
    expect(afterAttempt2.invalid).toEqual([]);
    expect(afterAttempt2.items).toEqual([
      expect.objectContaining({
        name: started1.name,
        goalId,
        status: 'failed',
        runSlug: RUN_SLUG_1,
        executionId: started1.executionId,
      }),
    ]);

    // Daemon resends Attempt 1 and clears outbox completely.
    const resendErrors: unknown[] = [];
    await publishPendingGoalTaskCompletions(
      globalDir,
      afterAttempt2.items.map((item) => ({ ...item, repositoryDirectory: project })),
      async (repoDir, id) => new GoalStore(repoDir).getSync(id),
      (error) => { resendErrors.push(error); },
    );
    expect(resendErrors).toEqual([]);
    expect((await readPending(project)).items).toEqual([]);
    expect(rawRecord(project, started1.name).pending_completion_publications).toBeUndefined();

    // Both Attempt 1 and Attempt 2 reach manager once each with distinct eventIds.
    const consumed = await consumeInboxWithEventStore(project, globalDir);
    expect(consumed.accepted).toHaveLength(2);
    expect(consumed.duplicates).toBe(0);
    expect(new Set(consumed.seenEventIds).size).toBe(2);
    expect(consumed.accepted.map((item) => item.event)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'task_failed', task: expect.objectContaining({ runSlug: RUN_SLUG_1 }) }),
      expect.objectContaining({ kind: 'task_completed', task: expect.objectContaining({ runSlug: RUN_SLUG_2 }) }),
    ]));
  });

  it('T9: late clear after requeue removes only attempt 1 outbox entry without corrupting the pending task', async () => {
    // Subcase A: TaskRunner.clearCompletionPublicationPending after requeue
    const { project } = createProject();
    const runner = new TaskRunner(project);
    runner.addTask('Late clear task', { workflow: 'default', goal_id: goalId });
    const [claimed] = runner.claimNextTasks(1);
    const started = runner.updateRunningTaskExecution(claimed!.name, { runSlug: RUN_SLUG_1 });
    runner.failTask(makeTaskResult(started, false, true));

    // Requeue interleaves before attempt 1's clear runs; attempt 1 must still be in outbox!
    runner.requeueTask(started.name, ['failed'], { sourceRunSlug: RUN_SLUG_1, retryNote: 'keep me' });
    expect(rawRecord(project, started.name).status).toBe('pending');
    expect(rawRecord(project, started.name).pending_completion_publications).toHaveLength(1);
    expect((await readPending(project)).items).toHaveLength(1);

    const clearResult = runner.clearCompletionPublicationPending(started.name, {
      goalId,
      status: 'failed',
      runSlug: RUN_SLUG_1,
      executionId: started.executionId,
    });
    expect(clearResult).toBeDefined();

    const afterClear = rawRecord(project, started.name);
    expect(afterClear.status).toBe('pending');
    expect(afterClear.retry_note).toBe('keep me');
    expect(afterClear.pending_completion_publications).toBeUndefined();
    expect((await readPending(project)).items).toEqual([]);

    // Subcase B: DaemonPersistedFiles.markGoalTaskCompletionPublished deletes only target element when sibling remains
    const daemonFixture = createProject();
    const sourceYaml = [
      '# keep header comment',
      'tasks:',
      '  - name: two-outbox-entries',
      '    status: pending',
      '    content: task content',
      `    goal_id: ${goalId}`,
      `    created_at: "${STARTED}"`,
      '    started_at: null',
      '    completed_at: null',
      '    pending_completion_publications:',
      `      - goal_id: ${goalId}`,
      '        status: failed',
      '        run_slug: run-1',
      '        execution_id: exec-1',
      '        completion:',
      '          success: false',
      '          interrupted: false',
      '          workflowResult: error',
      `      - goal_id: ${goalId}`,
      '        status: failed',
      '        run_slug: run-2',
      '        execution_id: exec-2',
      '        completion:',
      '          success: false',
      '          interrupted: false',
      '          workflowResult: error',
      '',
    ].join('\n');
    writeFileSync(tasksPath(daemonFixture.project), sourceYaml, 'utf8');

    const files = new DaemonPersistedFiles(daemonFixture.globalDir);
    const cleared = await files.markGoalTaskCompletionPublished(daemonFixture.project, {
      goalId,
      taskName: 'two-outbox-entries',
      status: 'failed',
      runSlug: 'run-1',
      executionId: 'exec-1',
    });
    expect(cleared).toBe(true);
    const afterText = readFileSync(tasksPath(daemonFixture.project), 'utf8');
    expect(afterText).toContain('# keep header comment');
    expect(parseDocument(afterText).errors).toEqual([]);
    const updated = rawRecord(daemonFixture.project, 'two-outbox-entries');
    expect(updated.status).toBe('pending');
    expect(updated.pending_completion_publications).toEqual([
      expect.objectContaining({ run_slug: 'run-2', execution_id: 'exec-2' }),
    ]);
  });

  it('Control-T10a: legacy completion_publication_pending: true record still resends and clears via daemon', async () => {
    const legacyResend = createProject();
    writeRawTasks(legacyResend.project, [{
      name: 'legacy-resend',
      status: 'failed',
      content: 'legacy work',
      goal_id: goalId,
      created_at: STARTED,
      started_at: STARTED,
      completed_at: FINISHED,
      owner_pid: null,
      failure: { error: 'boom' },
      run_slug: 'run-legacy-1',
      execution_id: 'exec-legacy-1',
      completion: completionResult(false),
      completion_publication_pending: true,
    }]);
    const legacyPending = await readPending(legacyResend.project);
    expect(legacyPending.invalid).toEqual([]);
    expect(legacyPending.items).toHaveLength(1);
    const legacyErrors: unknown[] = [];
    await publishPendingGoalTaskCompletions(
      legacyResend.globalDir,
      legacyPending.items.map((item) => ({ ...item, repositoryDirectory: legacyResend.project })),
      async (repoDir, id) => new GoalStore(repoDir).getSync(id),
      (error) => { legacyErrors.push(error); },
    );
    expect(legacyErrors).toEqual([]);
    expect(readManagerEvents(legacyResend.project)).toHaveLength(1);
    expect(rawRecord(legacyResend.project, 'legacy-resend').completion_publication_pending).toBeUndefined();
  });

  it('T10b: promotes legacy completion_publication_pending: true into pending_completion_publications on requeueTask and requeueExceededTask', async () => {
    const legacyPromote = createProject();
    writeRawTasks(legacyPromote.project, [
      {
        name: 'legacy-failed',
        status: 'failed',
        content: 'legacy failed work',
        goal_id: goalId,
        created_at: STARTED,
        started_at: STARTED,
        completed_at: FINISHED,
        owner_pid: null,
        failure: { error: 'boom' },
        run_slug: 'run-legacy-failed',
        execution_id: 'exec-legacy-failed',
        completion: completionResult(false),
        completion_publication_pending: true,
      },
      {
        name: 'legacy-exceeded',
        status: 'exceeded',
        content: 'legacy exceeded work',
        goal_id: goalId,
        created_at: STARTED,
        started_at: STARTED,
        completed_at: FINISHED,
        owner_pid: null,
        start_step: 'implement',
        exceeded_max_steps: 20,
        exceeded_current_iteration: 10,
        run_slug: 'run-legacy-exceeded',
        execution_id: 'exec-legacy-exceeded',
        completion: { success: false, interrupted: false, workflowResult: 'exceeded' },
        completion_publication_pending: true,
      },
    ]);
    const promoteRunner = new TaskRunner(legacyPromote.project);
    promoteRunner.requeueTask('legacy-failed', ['failed']);
    promoteRunner.requeueExceededTask('legacy-exceeded');

    for (const [name, status, runSlug, executionId] of [
      ['legacy-failed', 'failed', 'run-legacy-failed', 'exec-legacy-failed'],
      ['legacy-exceeded', 'exceeded', 'run-legacy-exceeded', 'exec-legacy-exceeded'],
    ] as const) {
      const rec = rawRecord(legacyPromote.project, name);
      expect(rec.status).toBe('pending');
      expect(rec.completion_publication_pending).toBeUndefined();
      expect(rec.pending_completion_publications).toEqual([
        expect.objectContaining({
          goal_id: goalId,
          status,
          run_slug: runSlug,
          execution_id: executionId,
        }),
      ]);
    }
    expect((await readPending(legacyPromote.project)).items).toHaveLength(2);
  });

  it('Control-T10c (J6): unmarked legacy completed goal task is never resent and file stays byte-identical', async () => {
    const unmarked = createProject();
    writeRawTasks(unmarked.project, [{
      name: 'legacy-unmarked',
      status: 'completed',
      content: 'already notified before #170',
      goal_id: goalId,
      created_at: STARTED,
      started_at: STARTED,
      completed_at: FINISHED,
      owner_pid: null,
      run_slug: 'run-old',
      completion: completionResult(true),
    }]);
    const bytesBefore = readFileSync(tasksPath(unmarked.project));
    expect((await readPending(unmarked.project)).items).toEqual([]);
    expect(readFileSync(tasksPath(unmarked.project)).equals(bytesBefore)).toBe(true);
  });

  it('T10d (review-r1 #5): normalizes malformed pending_completion_publications without rejecting tasks.yaml, deduplicates by attempt ref, and yields valid sibling entries', async () => {
    const validEntry = {
      goal_id: goalId,
      status: 'failed' as const,
      run_slug: 'run-valid',
      execution_id: 'exec-valid',
      completion: completionResult(false),
    };
    const badEntries = [
      null,
      'not-an-object',
      { goal_id: '550e8400-e29b-41d4-a716-446655440099', status: 'failed', run_slug: 'wrong-goal', completion: completionResult(false) },
      { goal_id: goalId, status: 'failed', completion: completionResult(false) }, // missing both run_slug & execution_id
      { goal_id: goalId, status: 'pending', run_slug: 'non-terminal', completion: completionResult(false) },
    ];
    const parsedMixed = TaskRecordSchema.safeParse({
      name: 'mixed-outbox',
      status: 'pending',
      content: 'work',
      goal_id: goalId,
      created_at: STARTED,
      started_at: null,
      completed_at: null,
      pending_completion_publications: [validEntry, ...badEntries, { ...validEntry, execution_id: 'exec-dup' }],
    });
    expect(parsedMixed.success).toBe(true);
    const normalizedOutbox = (parsedMixed.success
      ? (parsedMixed.data as Record<string, unknown>).pending_completion_publications
      : undefined) as Row[] | undefined;
    expect(normalizedOutbox).toEqual([validEntry]);

    // Property check: arbitrary junk in pending_completion_publications never throws or rejects TaskRecordSchema
    const junk = fc.constantFrom(null, true, false, 42, 'bad', {}, [{ bad: true }], [validEntry, { bad: true }]);
    fc.assert(fc.property(fc.boolean(), junk, (hasGoal, value) => {
      const parsed = TaskRecordSchema.safeParse({
        name: 'pbt-outbox',
        status: 'pending',
        content: 'work',
        ...(hasGoal ? { goal_id: goalId } : {}),
        created_at: STARTED,
        started_at: null,
        completed_at: null,
        pending_completion_publications: value,
      });
      expect(parsed.success).toBe(true);
      const outbox = (parsed.success ? (parsed.data as Record<string, unknown>).pending_completion_publications : undefined);
      if (!hasGoal) expect(outbox).toBeUndefined();
    }), { numRuns: 50 });

    // readPendingGoalTaskCompletions reports invalid element once and still yields valid sibling element
    const partialCorrupt = createProject();
    writeRawTasks(partialCorrupt.project, [{
      name: 'partial-corrupt-outbox',
      status: 'pending',
      content: 'work',
      goal_id: goalId,
      created_at: STARTED,
      started_at: null,
      completed_at: null,
      pending_completion_publications: [
        { goal_id: goalId, status: 'failed', completion: completionResult(false) }, // invalid: no attempt ref
        validEntry,
      ],
    }]);
    const partial = await readPending(partialCorrupt.project);
    expect(partial.invalid).toHaveLength(1);
    expect(partial.items).toEqual([
      expect.objectContaining({
        name: 'partial-corrupt-outbox',
        goalId,
        status: 'failed',
        runSlug: 'run-valid',
        executionId: 'exec-valid',
      }),
    ]);
  });
});

// ============================================================================
// #287: reconcileLostRun unified outbox & typed delivery contract (T12a)
// ============================================================================

describe('#287 (T12a): reconcileLostRun uses shared outbox and typed delivery results', () => {
  it('T12a-1: records lost-run failure in pending_completion_publications so requeue does not lose it after ENOSPC', async () => {
    const { project, globalDir } = createProject();
    const recordedStartTime = 'darwin-start-v2:1';
    writeRawTasks(project, [{
      name: 'lost-run-task',
      status: 'running',
      content: 'work for lost run',
      goal_id: goalId,
      created_at: STARTED,
      started_at: STARTED,
      completed_at: null,
      run_slug: RUN_SLUG_1,
      execution_id: 'exec-lost-1',
      owner_pid: process.pid,
      owner_start_time: recordedStartTime,
    }]);

    hooks.saveOverride = () => { throw ENOSPC(); };
    const recovered = reconcileLostRun({
      kind: 'run_process_lost',
      targetId: 't',
      generation: 'g',
      observedAt: FINISHED,
      task: {
        repositoryDirectory: project,
        goalId,
        taskName: 'lost-run-task',
        runSlug: RUN_SLUG_1,
        executionId: 'exec-lost-1',
      },
      pid: process.pid,
      startTime: recordedStartTime,
    }, new AbortController().signal);

    expect(recovered).toBe(true);
    expect(rawRecord(project, 'lost-run-task').pending_completion_publications).toEqual([
      expect.objectContaining({
        goal_id: goalId,
        status: 'failed',
        run_slug: RUN_SLUG_1,
        execution_id: 'exec-lost-1',
      }),
    ]);

    // Requeueing the failed task must keep the lost-run completion in outbox for daemon resend.
    new TaskRunner(project).requeueTask('lost-run-task', ['failed']);
    const pendingAfterRequeue = await readPending(project);
    expect(pendingAfterRequeue.invalid).toEqual([]);
    expect(pendingAfterRequeue.items).toEqual([
      expect.objectContaining({
        name: 'lost-run-task',
        goalId,
        status: 'failed',
        runSlug: RUN_SLUG_1,
        executionId: 'exec-lost-1',
      }),
    ]);

    const resendErrors: unknown[] = [];
    await publishPendingGoalTaskCompletions(
      globalDir,
      pendingAfterRequeue.items.map((item) => ({ ...item, repositoryDirectory: project })),
      async (repoDir, id) => new GoalStore(repoDir).getSync(id),
      (error) => { resendErrors.push(error); },
    );
    expect(resendErrors).toEqual([]);
    expect((await readPending(project)).items).toEqual([]);
    expect(readManagerEvents(project)).toHaveLength(1);
  });

  it('T12a-2: clears lost-run outbox entry as not_applicable when goal is aborted without false notification warning', async () => {
    const { project } = createProject({ executionStatus: 'aborted' });
    const recordedStartTime = 'darwin-start-v2:1';
    writeRawTasks(project, [{
      name: 'lost-aborted-task',
      status: 'running',
      content: 'work for aborted lost run',
      goal_id: goalId,
      created_at: STARTED,
      started_at: STARTED,
      completed_at: null,
      run_slug: RUN_SLUG_1,
      execution_id: 'exec-lost-aborted',
      owner_pid: process.pid,
      owner_start_time: recordedStartTime,
    }]);

    // Fail the second TaskStore.update (clear step) after saving the failure to check warning wording.
    const originalUpdate = TaskStore.prototype.update;
    let updateCalls = 0;
    vi.spyOn(TaskStore.prototype, 'update').mockImplementation(function (this: TaskStore, ...args) {
      updateCalls += 1;
      if (updateCalls === 2) throw ENOSPC();
      return originalUpdate.apply(this, args);
    });

    const recovered = reconcileLostRun({
      kind: 'run_process_lost',
      targetId: 't',
      generation: 'g',
      observedAt: FINISHED,
      task: {
        repositoryDirectory: project,
        goalId,
        taskName: 'lost-aborted-task',
        runSlug: RUN_SLUG_1,
        executionId: 'exec-lost-aborted',
      },
      pid: process.pid,
      startTime: recordedStartTime,
    }, new AbortController().signal);

    expect(recovered).toBe(true);
    expect(readManagerEvents(project)).toEqual([]);
    expect(rawRecord(project, 'lost-aborted-task').pending_completion_publications).toEqual([
      expect.objectContaining({
        goal_id: goalId,
        status: 'failed',
        run_slug: RUN_SLUG_1,
        execution_id: 'exec-lost-aborted',
      }),
    ]);
    for (const line of warnings()) {
      expect(line).not.toContain('manager was notified');
    }
  });
});
