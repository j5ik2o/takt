import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTaktMcpServer } from '../features/mcp/server.js';
import { acquireSavedPrMergeCloneGate } from '../features/tasks/execute/prMergeCloneClaimGate.js';
import { setGoalExecutionStatus } from '../infra/goals/execution.js';
import * as autoRun from '../features/manager/autoRun.js';
import { AsyncCommand } from '../infra/daemon/command.js';
import { GoalStore } from '../infra/goals/store.js';
import * as events from '../infra/goals/events.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TaskStore } from '../infra/task/store.js';
import * as ownerIdentity from '../infra/task/taskProcessIdentity.js';
import * as privateFile from '../shared/utils/private-file.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';

vi.mock('../infra/task/repositoryDirectory.js', async (original) => ({
  ...await original<typeof import('../infra/task/repositoryDirectory.js')>(),
  resolveGitRepositoryDirectory: async (directory: string) => directory,
}));

vi.mock('../features/manager/autoRun.js', () => ({ ensureManagerRun: vi.fn() }));

const deadPid = 2147483647;
const name = 'takt_recover_goal_task';

describe('goal task recovery over MCP', () => {
  let root: string;
  let cwd: string;
  let runner: TaskRunner;
  let store: TaskStore;
  let client: Client;
  let server: ReturnType<typeof createTaktMcpServer>;
  let taskName: string;
  let executionId: string;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-recover-')));
    cwd = join(root, 'project');
    mkdirSync(join(cwd, '.takt'), { recursive: true });
    vi.stubEnv('HOME', join(root, 'home'));
    vi.stubEnv('TAKT_CONFIG_DIR', join(root, 'global'));
    writeFileSync(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
    invalidateGlobalConfigCache();
    await new GoalStore(cwd).create(goalRecord());
    runner = new TaskRunner(cwd);
    store = new TaskStore(cwd);
    runner.addTask('work', { goal_id: goalId, worktree: false, slug: 'target' });
    const [task] = runner.claimNextTasks(1);
    taskName = task!.name;
    executionId = task!.executionId!;
    server = createTaktMcpServer({}, { toolSet: 'manager', allowedProjectRoot: cwd });
    client = new Client({ name: 'recovery-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
  });

  afterEach(async () => {
    await client?.close();
    await server?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  const call = async () => {
    const reply = await client.callTool({ name, arguments: { cwd, goalId, taskName, executionId } });
    const content = firstTextContent(reply.content);
    expect(content).toMatch(/^\s*\{/);
    return { isError: reply.isError, result: JSON.parse(content) };
  };

  const target = () => store.read().tasks.find((task) => task.name === taskName)!;
  const setDead = () => store.update(({ tasks }) => ({
    tasks: tasks.map((task) => task.name === taskName ? { ...task, owner_pid: deadPid } : task),
  }));
  const identity = () => ({ goalId, executionId, runSlug: target().run_slug, status: 'failed' as const });

  it('refuses a live owner and leaves the file unchanged', async () => {
    const before = readFileSync(store.getTasksFilePath());
    expect(await call()).toMatchObject({ isError: true, result: { result: 'refused', reason: 'owner_alive' } });
    expect(readFileSync(store.getTasksFilePath())).toEqual(before);
  });

  it.each([
    [null, null, 'no_owner_pid'],
    [process.pid, null, 'no_start_time'],
    [process.pid, 'Mon Feb 30 00:00:00 2026', 'unrecognised_start_time'],
    [process.pid, 'Mon Jan  1 00:00:00 1970', 'unrecognised_start_time'],
  ])('refuses unverifiable owner %s with saved start %s', async (owner_pid, owner_start_time, reason) => {
    store.update(({ tasks }) => ({ tasks: tasks.map((task) => ({ ...task, owner_pid, owner_start_time })) }));
    const before = readFileSync(store.getTasksFilePath());
    expect(await call()).toMatchObject({
      isError: true, result: { result: 'refused', reason: 'owner_unknown', owner: { reason } },
    });
    expect(readFileSync(store.getTasksFilePath())).toEqual(before);
  });

  it('recovers once, preserves a sibling reservation across both writes, and does not publish on replay', async () => {
    runner.addTask('sibling', { goal_id: goalId, worktree: false, slug: 'sibling' });
    const timestamp = new Date().toISOString();
    store.update(({ tasks }) => ({ tasks: tasks.map((task) => task.name === taskName
      ? { ...task, owner_pid: deadPid }
      : { ...task, status: 'failed', started_at: timestamp, completed_at: timestamp,
        failure: { error: 'test failure' }, deletion: { id: randomUUID(), owner_pid: deadPid } }) }));
    const sibling = () => store.read().tasks.find((task) => task.name !== taskName);
    const before = sibling();
    const save = events.saveManagerEvent;
    const delivery = vi.spyOn(events, 'saveManagerEvent').mockImplementation((...args) => {
      expect(sibling()).toEqual(before);
      return save(...args);
    });
    expect((await call()).result).toMatchObject({
      result: 'recovered', persistence: 'confirmed', completionNotice: { delivery: 'published', mark: 'cleared' },
    });
    expect(sibling()).toEqual(before);
    expect(target()).toMatchObject({ status: 'failed', execution_id: executionId, completion: { interrupted: true } });
    const recovered = readFileSync(store.getTasksFilePath());
    expect((await call()).result).toMatchObject({
      result: 'already_settled', completionNotice: { delivery: 'skipped_replay', mark: 'absent' },
    });
    expect(readFileSync(store.getTasksFilePath())).toEqual(recovered);
    expect(delivery).toHaveBeenCalledOnce();
  });

  it('leaves a replacement execution with the same PID and start time alone after losing the CAS', async () => {
    store.update(({ tasks }) => ({ tasks: tasks.map((task) => ({ ...task, owner_start_time: 'Thu Jan  1 00:00:00 1970' })) }));
    let replacement: Buffer | undefined;
    vi.spyOn(ownerIdentity, 'getTaskProcessIdentity').mockImplementationOnce(() => {
      store.update(({ tasks }) => ({ tasks: tasks.map((task) => ({ ...task, execution_id: 'replacement' })) }));
      replacement = readFileSync(store.getTasksFilePath());
      return { startTime: 'Fri Jan  2 00:00:00 1970' };
    });
    expect((await call()).result).toMatchObject({ result: 'refused', reason: 'execution_replaced', currentExecutionId: 'replacement' });
    expect(readFileSync(store.getTasksFilePath())).toEqual(replacement);
  });

  it.each(['cas lost', 'save throws'] as const)('releases the real clone gate when %s', async (failure) => {
    const clone = join(cwd, '.takt', 'worktrees', 'merge-clone');
    mkdirSync(clone, { recursive: true });
    store.update(({ tasks }) => ({
      tasks: tasks.map((task) => ({
        ...task, owner_pid: deadPid, merge_task: true, worktree_path: clone, worktree: true,
        source: 'pr_review', pr_number: 1, branch: 'feature', base_branch: 'main', merge_method: 'squash',
        merge_head_repository_url: 'https://github.com/example/test.git',
        merge_head_repository_push_urls: ['https://github.com/example/test.git'],
        merge_initial_head_sha: 'a'.repeat(40), merge_threat_check_max_diff_bytes: 4096, merge_clone_prepared: false,
      })),
    }));
    const save = TaskRunner.prototype.saveInterruptedExecution;
    vi.spyOn(TaskRunner.prototype, 'saveInterruptedExecution').mockImplementationOnce(function (this: TaskRunner, ...args) {
      if (failure === 'save throws') throw new Error('injected save failure');
      store.update(({ tasks }) => ({ tasks: tasks.map((task) => ({ ...task, owner_start_time: 'changed' })) }));
      return save.apply(this, args);
    });
    if (failure === 'cas lost') {
      expect(await call()).toMatchObject({ isError: true, result: { reason: 'execution_changed' } });
    } else {
      const reply = await client.callTool({ name, arguments: { cwd, goalId, taskName, executionId } });
      expect(reply.isError).toBe(true);
      expect(firstTextContent(reply.content)).toContain('injected save failure');
    }
    const gate = await acquireSavedPrMergeCloneGate(cwd, target());
    expect(gate.outcome).toBe('acquired');
    if (gate.outcome === 'acquired') await gate.release();
    expect(target().status).toBe('running');
  });

  it('recovers an aborted goal without starting the manager or running Git reconciliation', async () => {
    setDead();
    runner.addTask('pending', { goal_id: goalId, worktree: false, slug: 'other' });
    writeFileSync(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: true\n');
    vi.mocked(autoRun.ensureManagerRun).mockClear();
    const command = vi.spyOn(AsyncCommand.prototype, 'run');
    await setGoalExecutionStatus(cwd, goalId, 'aborted', new AbortController().signal);
    expect((await call()).result).toMatchObject({
      result: 'recovered', completionNotice: { delivery: 'not_applicable', reason: 'goal_aborted', mark: 'cleared' },
    });
    expect(command).not.toHaveBeenCalled();
    expect(autoRun.ensureManagerRun).not.toHaveBeenCalled();
    expect((await new GoalStore(cwd).get(goalId)).executionStatus).toBe('aborted');
  });

  it('reports a visible recovery with unconfirmed persistence after publication fails', async () => {
    setDead();
    const write = privateFile.writePrivateFileWithMode;
    vi.spyOn(privateFile, 'writePrivateFileWithMode').mockImplementationOnce((...args) => {
      write(...args);
      throw new privateFile.PrivateArtifactPostPublicationError('directory fsync failed', new Error('fsync'));
    });
    expect((await call()).result).toMatchObject({ result: 'recovered', persistence: 'unconfirmed', warnings: [expect.stringContaining('fsync')] });
    expect(target().status).toBe('failed');
  });

  it.each(['already_absent', 'kept_reserved', 'record_missing', 'clear_failed', 'cleared_unconfirmed'] as const)(
    'reports the actual mark outcome %s through the real completion publisher', async (mark) => {
      setDead();
      const save = events.saveManagerEvent;
      const write = privateFile.writePrivateFileWithMode;
      vi.spyOn(events, 'saveManagerEvent').mockImplementationOnce((...args) => {
        const result = save(...args);
        if (mark === 'already_absent') runner.clearCompletionPublicationPending(taskName, identity());
        if (mark === 'kept_reserved') store.update(({ tasks }) => ({
          tasks: tasks.map((task) => ({ ...task, deletion: { id: randomUUID(), owner_pid: process.pid } })),
        }));
        if (mark === 'record_missing') store.update(() => ({ tasks: [] }));
        if (mark === 'clear_failed') vi.spyOn(privateFile, 'writePrivateFileWithMode').mockImplementationOnce(() => {
          throw new Error('write failed');
        });
        if (mark === 'cleared_unconfirmed') vi.spyOn(privateFile, 'writePrivateFileWithMode').mockImplementationOnce((...writeArgs) => {
          write(...writeArgs);
          throw new privateFile.PrivateArtifactPostPublicationError('directory fsync failed', new Error('fsync'));
        });
        return result;
      });
      const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect((await call()).result).toMatchObject({ result: 'recovered', completionNotice: { delivery: 'published', mark } });
      expect(stdout).not.toHaveBeenCalled();
    },
  );

  it('clears only the recovered attempt when another attempt finishes during delivery', async () => {
    setDead();
    const save = events.saveManagerEvent;
    vi.spyOn(events, 'saveManagerEvent').mockImplementationOnce((...args) => {
      const result = save(...args);
      store.update(({ tasks }) => ({ tasks: tasks.map((task) => {
        const pending = task.pending_completion_publications ?? [];
        const first = pending[0]!;
        return {
          ...task, run_slug: 'next-run', execution_id: 'next-execution',
          pending_completion_publications: [...pending, {
            ...first, run_slug: 'next-run', execution_id: 'next-execution',
          }],
        };
      }) }));
      return result;
    });
    expect((await call()).result).toMatchObject({
      result: 'recovered', completionNotice: { delivery: 'published', mark: 'cleared' },
      reconcile: { local: { state: 'superseded' } },
    });
    expect(target().pending_completion_publications).toEqual([
      expect.objectContaining({ run_slug: 'next-run', execution_id: 'next-execution' }),
    ]);
  });

  it('does not claim the mark remains when concurrent delivery clears it before a delivery error', async () => {
    setDead();
    vi.spyOn(events, 'saveManagerEvent').mockImplementationOnce(() => {
      runner.clearCompletionPublicationPending(taskName, identity());
      throw new Error('delivery failed');
    });
    expect((await call()).result).toMatchObject({
      result: 'recovered', completionNotice: { delivery: 'retry_needed', mark: 'not_attempted' },
      warnings: [expect.stringContaining('delivery failed')],
    });
    expect((await call()).result).toMatchObject({
      result: 'already_settled', completionNotice: { delivery: 'skipped_replay', mark: 'absent' },
    });
  });
});
