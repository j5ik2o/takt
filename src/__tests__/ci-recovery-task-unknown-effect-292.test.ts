// #292 task post-processing must distinguish "definitely not started" from "started, outcome unknown". A
// failure before `postExecutionFlow` is safe to retry; a `TaskStoppedError` thrown by `autoCommitAndPush`
// itself carries no proof that no commit/push happened, so a retry must not resend it and must not report
// success. The clone resolution, auto-commit/push and finish-hook command are stubs; the no-op workflow engine
// runs no provider, Git, GitHub or external effect.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskInfo, TaskResult, TaskRunner, TaskState } from '../infra/task/index.js';
import type { WorkflowResumePoint } from '../core/models/types.js';

const doubles = vi.hoisted(() => ({
  resolveTaskExecution: vi.fn(),
  resolveTaskIssue: vi.fn(),
  autoCommitAndPush: vi.fn(),
  pushBranch: vi.fn(),
  runBoundedCommand: vi.fn(),
}));

vi.mock('../features/tasks/execute/resolveTask.js', async (original) => ({
  ...(await original<typeof import('../features/tasks/execute/resolveTask.js')>()),
  resolveTaskExecution: doubles.resolveTaskExecution,
  resolveTaskIssue: doubles.resolveTaskIssue,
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
  const dir = mkdtempSync(join(tmpdir(), 'takt-292-task-unknown-effect-'));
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

function stubResolution(project: string, issueNumber?: number): void {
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
    ...(issueNumber === undefined ? {} : { issueNumber }),
  });
}

async function setup(options?: { issueNumber?: number }) {
  const project = makeProject();
  writeFileSync(join(project, 'noop.yaml'), ['name: noop', 'initial_step: noop', 'steps:',
    '  - name: noop', '    mode: system', '    rules:', '      - condition: when(true)',
    '        next: COMPLETE', ''].join('\n'));
  const source = buildRunPaths(project, 'source');
  mkdirSync(source.reportsAbs, { recursive: true });
  await beginCiRecoveryRun({ runPaths: source, recoveryRunId: 'source', repository: 'pr:123', prNumber: 123 });
  const task = makeTask(project);
  const fake = fakeRunner(task);
  stubResolution(project, options?.issueNumber);
  return { project, task, ...fake };
}

function terminalResultPath(project: string): string {
  return join(project, '.takt', 'runs', 'target-b', 'ci-recovery-terminal-result.json');
}

async function lineageClosed(project: string): Promise<boolean> {
  const record = (await readCiRecoveryLedgerForResume({
    runPaths: buildRunPaths(project, 'source'), recoveryRunId: 'source',
  }))!.record;
  return record.lineage?.[0]?.closed === true;
}

beforeEach(() => {
  vi.resetAllMocks();
  invalidateAllResolvedConfigCache();
  doubles.autoCommitAndPush.mockResolvedValue({ success: true, message: 'no changes' });
  doubles.pushBranch.mockImplementation(() => { throw new Error('push is a test double'); });
  doubles.runBoundedCommand.mockResolvedValue(okCommandResult);
  doubles.resolveTaskIssue.mockReturnValue(undefined);
});

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
  invalidateAllResolvedConfigCache();
});

describe('#292 task post-processing: not-started vs unknown', () => {
  it('post-processing前に失敗した確実な未着手は再試行してよい', async () => {
    const { project, task, runner, completeTask, failTask } = await setup({ issueNumber: 7 });
    doubles.resolveTaskIssue.mockImplementationOnce(() => {
      throw new Error('issue lookup failed before post-processing');
    });

    const first = await executeTaskAndCompleteWithDetails(
      task, runner, project, executeTaskWithResult, undefined, { outputMode: 'silent' },
    );

    // The workflow terminal is saved, but the failure is before `postExecutionFlow`; no commit/push started.
    expect(first.success).toBe(false);
    expect(first.failureReason).toMatch(/before post-processing/);
    expect(existsSync(terminalResultPath(project))).toBe(true);
    expect(doubles.autoCommitAndPush).toHaveBeenCalledTimes(0);
    expect(failTask).toHaveBeenCalledTimes(1);

    const second = await executeTaskAndCompleteWithDetails(
      task, runner, project, executeTaskWithResult, undefined, { outputMode: 'silent' },
    );

    expect(second.success).toBe(true);
    expect(doubles.autoCommitAndPush).toHaveBeenCalledTimes(1);
    expect(completeTask).toHaveBeenCalledTimes(1);
  });

  it('autoCommitAndPush が着手後に結果不明なら再送せず成功もしない', async () => {
    const { project, task, runner, completeTask, failTask } = await setup();
    let effectStarted = false;
    doubles.autoCommitAndPush.mockImplementationOnce(async () => {
      effectStarted = true;
      throw new TaskStoppedError(task.name, 'exec-1');
    });

    const first = await executeTaskAndCompleteWithDetails(
      task, runner, project, executeTaskWithResult, undefined, { outputMode: 'silent' },
    );

    // The workflow terminal is saved and released, but autoCommitAndPush may already have started an effect.
    expect(effectStarted).toBe(true);
    expect(existsSync(terminalResultPath(project))).toBe(true);
    await expect(lineageClosed(project)).resolves.toBe(true);
    expect(first.success).toBe(false);
    expect(doubles.autoCommitAndPush).toHaveBeenCalledTimes(1);
    expect(completeTask).toHaveBeenCalledTimes(0);
    expect(failTask).toHaveBeenCalledTimes(1);

    const second = await executeTaskAndCompleteWithDetails(
      task, runner, project, executeTaskWithResult, undefined, { outputMode: 'silent' },
    );

    // No proof of the push outcome: do not resend, and do not report the task completed.
    expect.soft(doubles.autoCommitAndPush).toHaveBeenCalledTimes(1);
    expect.soft(second.success).toBe(false);
    expect.soft(second.failureReason ?? '').toMatch(/unknown|confirm|manual/);
    expect.soft(completeTask).toHaveBeenCalledTimes(0);
  });
});
