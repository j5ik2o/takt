// #292 task-level idempotence after a confirmed workflow terminal: a same-request retry must not re-fire the
// task post-processing (result save, finish hook, commit/push) even though the workflow itself already returned
// its saved terminal result. The first attempt keeps the existing post-processing, and an attempt interrupted
// after the workflow terminal but before post-processing was confirmed must not be reported as completed until
// that post-processing succeeds. Clone resolution, auto-commit/push and the finish-hook command are stubs; the
// no-op workflow engine runs no provider, Git, GitHub or external effect.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskInfo, TaskResult, TaskRunner, TaskState } from '../infra/task/index.js';
import type { WorkflowResumePoint } from '../core/models/types.js';

const doubles = vi.hoisted(() => ({
  resolveTaskExecution: vi.fn(),
  autoCommitAndPush: vi.fn(),
  pushBranch: vi.fn(),
  runBoundedCommand: vi.fn(),
}));

vi.mock('../features/tasks/execute/resolveTask.js', async (original) => ({
  ...(await original<typeof import('../features/tasks/execute/resolveTask.js')>()),
  resolveTaskExecution: doubles.resolveTaskExecution,
}));
vi.mock('../infra/task/index.js', async (original) => ({
  ...(await original<typeof import('../infra/task/index.js')>()),
  autoCommitAndPush: doubles.autoCommitAndPush,
}));
vi.mock('../infra/task/git.js', async (original) => ({
  ...(await original<typeof import('../infra/task/git.js')>()),
  pushBranch: doubles.pushBranch,
}));
vi.mock('../shared/utils/bounded-command-runner.js', async (original) => ({
  ...(await original<typeof import('../shared/utils/bounded-command-runner.js')>()),
  runBoundedCommand: doubles.runBoundedCommand,
}));

import { invalidateAllResolvedConfigCache } from '../infra/config/index.js';
import { beginCiRecoveryRun, readCiRecoveryLedgerForResume } from '../infra/workflow/system/ci-recovery-ledger.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { TaskStoppedError } from '../infra/task/taskStop.js';
import { executeTaskAndCompleteWithDetails, executeTaskWithResult } from '../features/tasks/execute/taskExecution.js';

const point = (iteration: number): WorkflowResumePoint => ({
  version: 2,
  stack: [{ workflow: 'noop', workflow_ref: 'noop', step: 'noop', kind: 'system', occurrence: 1,
    step_iterations: { noop: 1 } }],
  iteration,
  elapsed_ms: 0,
  workflow_call_invocations: {},
  workflow_step_participations: {},
});

const okCommandResult = {
  exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false, outputLimitExceeded: false,
};

const tempDirs = new Set<string>();
function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'takt-292-task-postprocess-'));
  tempDirs.add(dir);
  mkdirSync(join(dir, '.takt'), { recursive: true });
  writeFileSync(join(dir, '.takt', 'config.yaml'), stringifyYaml({
    language: 'en', provider: 'mock',
    task_finish_hook: { command: ['stub-hook'], timeout_ms: 100 },
  }), 'utf8');
  invalidateAllResolvedConfigCache();
  return dir;
}

function makeTask(project: string): TaskInfo {
  return {
    filePath: join(project, '.takt', 'tasks', 'task.yaml'),
    name: 'requeue-the-ci-recovery',
    content: 'Requeue the CI recovery',
    createdAt: '2026-12-01T00:00:00.000Z',
    status: 'running',
    data: {} as never,
  };
}

/** A task-state double that keeps the terminal stamp and accepts the result the real runner would save. */
function fakeRunner(task: TaskInfo) {
  let state: TaskState = {
    name: task.name, kind: 'running', status: 'running',
    createdAt: task.createdAt, filePath: task.filePath,
  };
  const completeTask = vi.fn((result: TaskResult) => {
    state = { ...state, ...(result as unknown as Partial<TaskState>),
      kind: 'completed', status: 'completed' };
  });
  const failTask = vi.fn((result: TaskResult) => {
    state = { ...state, ...(result as unknown as Partial<TaskState>),
      kind: 'failed', status: 'failed', failure: { error: result.response } };
  });
  const updateRunningTaskExecution = vi.fn(
    (_name: string, update: Partial<TaskState>) => ({ ...task, ...update }),
  );
  const listTaskStateItems = vi.fn(() => [state]);
  const runner = { completeTask, failTask, updateRunningTaskExecution,
    listTaskStateItems } as unknown as TaskRunner;
  return { runner, completeTask, failTask };
}

function stubResolution(project: string): void {
  doubles.resolveTaskExecution.mockResolvedValue({
    execCwd: project,
    workflowIdentifier: join(project, 'noop.yaml'),
    isWorktree: true,
    reportDirName: 'target-b',
    taskSpec: { runSlug: 'target-b', sourceTaskDir: project, attachmentManifest: [],
      taskPrompt: 'Requeue the CI recovery', orderContent: '', stagedOrderContent: '' },
    branch: 'takt/task',
    worktreePath: project,
    baseBranch: 'main',
    resumeSource: { sourceRunSlug: 'source', resumeMode: 'requeue' },
    resumePoint: point(1),
    prContext: { source: 'pr_review', prNumber: 123, baseBranch: 'main',
      headBranch: 'feature/pr', baseBranchSource: 'pull_request' },
    autoPr: false,
    draftPr: false,
    managedPr: false,
    shouldPublishBranchToOrigin: false,
  });
}

async function setup() {
  const project = makeProject();
  writeFileSync(join(project, 'noop.yaml'), ['name: noop', 'initial_step: noop', 'steps:',
    '  - name: noop', '    mode: system', '    rules:', '      - condition: when(true)',
    '        next: COMPLETE', ''].join('\n'));
  const source = buildRunPaths(project, 'source');
  mkdirSync(source.reportsAbs, { recursive: true });
  await beginCiRecoveryRun({ runPaths: source, recoveryRunId: 'source', repository: 'pr:123', prNumber: 123 });
  const task = makeTask(project);
  const fake = fakeRunner(task);
  stubResolution(project);
  return { project, task, ...fake };
}

function logsSnapshot(project: string): Array<[string, number]> {
  const logsDir = join(project, '.takt', 'runs', 'target-b', 'logs');
  return readdirSync(logsDir).sort()
    .map((name) => [name, statSync(join(logsDir, name)).size]);
}

function terminalResultPath(project: string): string {
  return join(project, '.takt', 'runs', 'target-b', 'ci-recovery-terminal-result.json');
}

beforeEach(() => {
  vi.resetAllMocks();
  invalidateAllResolvedConfigCache();
  doubles.autoCommitAndPush.mockResolvedValue({ success: true, message: 'no changes' });
  doubles.pushBranch.mockImplementation(() => { throw new Error('push is a test double'); });
  doubles.runBoundedCommand.mockResolvedValue(okCommandResult);
});

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
  invalidateAllResolvedConfigCache();
});

describe('#292 task post-processing after a confirmed workflow terminal', () => {
  it('初回の通常実行は post-processing を一度ずつ行う', async () => {
    const { project, task, runner, completeTask } = await setup();

    const result = await executeTaskAndCompleteWithDetails(
      task, runner, project, executeTaskWithResult, undefined, { outputMode: 'silent' },
    );

    expect(result.success).toBe(true);
    expect(doubles.autoCommitAndPush).toHaveBeenCalledTimes(1);
    expect(completeTask).toHaveBeenCalledTimes(1);
    expect(doubles.runBoundedCommand).toHaveBeenCalledTimes(1);
    expect(existsSync(terminalResultPath(project))).toBe(true);
    expect(logsSnapshot(project)).toHaveLength(1);
  });

  it('完全完了後の同一要求再試行は engine を再起動せず、post-processing も再発火しない', async () => {
    const { project, task, runner, completeTask } = await setup();
    const first = await executeTaskAndCompleteWithDetails(
      task, runner, project, executeTaskWithResult, undefined, { outputMode: 'silent' },
    );
    expect(first.success).toBe(true);
    const resultMtime = statSync(terminalResultPath(project)).mtimeMs;
    const logs = logsSnapshot(project);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const second = await executeTaskAndCompleteWithDetails(
      task, runner, project, executeTaskWithResult, undefined, { outputMode: 'silent' },
    );

    expect(second.success).toBe(true);
    // The saved workflow result is reused: no new engine log and no terminal-result rewrite.
    expect(logsSnapshot(project)).toEqual(logs);
    expect(statSync(terminalResultPath(project)).mtimeMs).toBe(resultMtime);
    // The task-level post-processing must not run again.
    expect.soft(doubles.autoCommitAndPush).toHaveBeenCalledTimes(1);
    expect.soft(completeTask).toHaveBeenCalledTimes(1);
    expect.soft(doubles.runBoundedCommand).toHaveBeenCalledTimes(1);
  });

  it('workflow終端保存後・外側の後処理が結果不明の初回は成功扱いせず、再試行も再送・保存・hookを実行しない', async () => {
    const { project, task, runner, completeTask, failTask } = await setup();
    doubles.autoCommitAndPush.mockRejectedValueOnce(
      new TaskStoppedError(task.name, 'exec-1'),
    );

    const first = await executeTaskAndCompleteWithDetails(
      task, runner, project, executeTaskWithResult, undefined, { outputMode: 'silent' },
    );

    // The workflow terminal is saved and released, but the outer post-processing is not confirmed.
    expect(existsSync(terminalResultPath(project))).toBe(true);
    const ledger = (await readCiRecoveryLedgerForResume({
      runPaths: buildRunPaths(project, 'source'), recoveryRunId: 'source',
    }))!.record;
    expect(ledger.lineage?.[0]?.closed).toBe(true);
    expect(first.success).toBe(false);
    expect(first.failureReason).toMatch(/stopped by manager/);
    expect(completeTask).toHaveBeenCalledTimes(0);
    expect(failTask).toHaveBeenCalledTimes(1);
    expect(doubles.runBoundedCommand).toHaveBeenCalledTimes(1);

    const logs = logsSnapshot(project);
    const second = await executeTaskAndCompleteWithDetails(
      task, runner, project, executeTaskWithResult, undefined, { outputMode: 'silent' },
    );

    // autoCommitAndPush itself threw, so the push outcome is unknown. The retry reuses the saved workflow
    // result but must not resend, save again, run the hook again, or report success.
    expect(logsSnapshot(project)).toEqual(logs);
    expect.soft(second.success).toBe(false);
    expect.soft(doubles.autoCommitAndPush).toHaveBeenCalledTimes(1);
    expect.soft(completeTask).toHaveBeenCalledTimes(0);
    expect.soft(failTask).toHaveBeenCalledTimes(1);
    expect.soft(doubles.runBoundedCommand).toHaveBeenCalledTimes(1);
  });
});
