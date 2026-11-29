import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTaktMcpServer, type TaktMcpToolSet } from '../features/mcp/server.js';
import { ensureManagerRun } from '../features/manager/autoRun.js';
import { loadGlobalConfig } from '../infra/config/global/globalConfig.js';
import { loadGlobalConfigTraceState } from '../infra/config/global/globalConfigCore.js';
import { resolveManagerConfig } from '../infra/config/managerConfig.js';
import { loadProjectConfig, loadProjectConfigTraceState } from '../infra/config/project/projectConfig.js';
import { saveCloneMeta } from '../infra/task/clone-meta.js';
import { goalId } from './helpers/goal-fixtures.js';
import { connectInMemory, createScopeSandbox, resultText, saveGoal, type ScopeSandbox } from './helpers/mcp-scope-fixtures.js';

// finally の起動と config reader の呼出しは、本物を呼ぶ差し替えで数える。
vi.mock('../features/manager/autoRun.js', () => ({ ensureManagerRun: vi.fn(async () => {}) }));
vi.mock('../infra/config/project/projectConfig.js', async (original) => {
  const actual = await original<typeof import('../infra/config/project/projectConfig.js')>();
  return { ...actual, loadProjectConfig: vi.fn(actual.loadProjectConfig),
    loadProjectConfigTraceState: vi.fn(actual.loadProjectConfigTraceState) };
});
vi.mock('../infra/config/global/globalConfig.js', async (original) => {
  const actual = await original<typeof import('../infra/config/global/globalConfig.js')>();
  return { ...actual, loadGlobalConfig: vi.fn(actual.loadGlobalConfig) };
});
vi.mock('../infra/config/global/globalConfigCore.js', async (original) => {
  const actual = await original<typeof import('../infra/config/global/globalConfigCore.js')>();
  return { ...actual, loadGlobalConfigTraceState: vi.fn(actual.loadGlobalConfigTraceState) };
});
vi.mock('../infra/config/managerConfig.js', async (original) => {
  const actual = await original<typeof import('../infra/config/managerConfig.js')>();
  return { ...actual, resolveManagerConfig: vi.fn(actual.resolveManagerConfig) };
});

const runSlug = '20261130-000000-scope-run';
const branch = 'takt/scope-run';

let sandbox: ScopeSandbox;
let project: string;
let worktree: string;

beforeEach(async () => {
  sandbox = createScopeSandbox();
  project = sandbox.repository('project');
  await saveGoal(project);
  // 起動中のタスク1件と、既定の clone の置き場所（project の隣の takt-worktrees）に置いた run を作る。
  worktree = join(sandbox.root, 'takt-worktrees', 'clone');
  const runDirectory = join(worktree, '.takt', 'runs', runSlug);
  mkdirSync(runDirectory, { recursive: true });
  writeFileSync(join(runDirectory, 'meta.json'), JSON.stringify({
    task: 'work', workflow: 'default', runSlug, runRoot: `.takt/runs/${runSlug}`,
    reportDirectory: `.takt/runs/${runSlug}/reports`, contextDirectory: `.takt/runs/${runSlug}/context`,
    logsDirectory: `.takt/runs/${runSlug}/logs`, status: 'running', startTime: '2026-11-30T00:00:00.000Z',
  }));
  mkdirSync(join(project, '.takt'), { recursive: true });
  writeFileSync(join(project, '.takt', 'tasks.yaml'), JSON.stringify({ tasks: [{
    name: 'scope-task', status: 'running', content: 'work', branch, worktree: true, worktree_path: worktree,
    run_slug: runSlug, created_at: '2026-11-30T00:00:00.000Z', started_at: '2026-11-30T00:00:00.000Z',
    completed_at: null, owner_pid: process.pid,
  }] }));
});
afterEach(() => { sandbox.dispose(); });

const configReaders = {
  loadProjectConfig, loadGlobalConfig, loadProjectConfigTraceState, loadGlobalConfigTraceState, resolveManagerConfig,
};

function configReaderCalls(): Record<string, number> {
  return Object.fromEntries(Object.entries(configReaders).map(([name, reader]) => [name, vi.mocked(reader).mock.calls.length]));
}

async function call(toolSet: TaktMcpToolSet | undefined, name: string, input: Record<string, unknown>) {
  const connection = await connectInMemory(createTaktMcpServer({}, { toolSet, allowedProjectRoot: project }));
  try {
    for (const reader of [...Object.values(configReaders), ensureManagerRun]) vi.mocked(reader).mockClear();
    const result = await connection.client.callTool({ name, arguments: input });
    return { isError: result.isError ?? false, text: resultText(result),
      autoRuns: vi.mocked(ensureManagerRun).mock.calls.length, reads: configReaderCalls() };
  } finally { await connection.close(); }
}

const inputs: Record<string, (cwd: string) => Record<string, unknown>> = {
  takt_get_run: (cwd) => ({ cwd, runSlug }),
  takt_tell_run: (cwd) => ({ cwd, runSlug, content: 'instruction' }),
  takt_list_goals: (cwd) => ({ cwd }),
  takt_list_goal_questions: (cwd) => ({ cwd, goalId }),
  takt_list_workflows: (cwd) => ({ cwd }),
  takt_list_runtime_assignments: (cwd) => ({ cwd }),
  takt_enqueue_goal_task: (cwd) => ({ cwd, goalId, purpose: 'purpose', task: 'task', workflow: 'default' }),
};

describe('承認前の snapshot と拒否時の autoRun を止める', () => {
  it.each([
    ['all', 'takt_get_run'], [undefined, 'takt_get_run'], ['manager', 'takt_get_run'],
    ['all', 'takt_tell_run'], [undefined, 'takt_tell_run'],
  ] as const)('worktree の所有確認で拒否した呼出しは autoRun を起動しない: %s %s', async (toolSet, name) => {
    // clone の持ち主の記録を置かないので、所有確認が拒否する。同じ足場に記録を足すと成功する（下の成功の試験）。
    const result = await call(toolSet, name, inputs[name]!(project));
    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain(name === 'takt_get_run'
      ? 'Task worktree ownership validation failed: ownership metadata is missing'
      : `Tell target run is not a valid worktree clone: ${runSlug}`);
    expect(result.autoRuns).toBe(0);
  });

  it.each([
    ['manager', 'takt_list_workflows'], ['manager', 'takt_list_runtime_assignments'],
    ['manager', 'takt_enqueue_goal_task'], ['all', 'takt_list_goals'], ['all', 'takt_get_run'], ['all', 'takt_tell_run'],
  ] as const)('起動根の外の cwd の拒否は config reader も autoRun も起動しない: %s %s', async (toolSet, name) => {
    const outside = sandbox.repository('outside');
    const result = await call(toolSet, name, inputs[name]!(outside));
    expect(result.isError, result.text).toBe(true);
    expect(result.text).toMatch(/outside the allowed project root|not assigned to this manager/);
    expect(result.reads).toEqual(Object.fromEntries(Object.keys(configReaders).map((reader) => [reader, 0])));
    expect(result.autoRuns).toBe(0);
  });

  it.each([
    ['manager', 'takt_list_workflows', 1, 1], ['manager', 'takt_list_runtime_assignments', 1, 1],
    ['manager', 'takt_get_run', 1, 0], ['all', 'takt_get_run', 1, 0], [undefined, 'takt_get_run', 1, 0],
    ['read-only', 'takt_get_run', 0, 0], ['all', 'takt_tell_run', 1, 0], [undefined, 'takt_tell_run', 1, 0],
    ['all', 'takt_list_goals', 1, 0], ['read-only', 'takt_list_goals', 0, 0], ['all', 'takt_list_goal_questions', 0, 0],
  ] as const)('成功した呼出しは従来の回数だけ autoRun と snapshot を起動する: %s %s', async (toolSet, name, autoRuns, snapshots) => {
    saveCloneMeta(project, branch, worktree);
    const result = await call(toolSet, name, inputs[name]!(project));
    expect(result.isError, result.text).toBe(false);
    expect(result.autoRuns).toBe(autoRuns);
    expect(result.reads.loadProjectConfigTraceState).toBe(snapshots);
    expect(result.reads.loadGlobalConfigTraceState).toBe(snapshots);
    if (snapshots > 0) {
      expect(result.reads.loadProjectConfig).toBeGreaterThan(0);
      expect(result.reads.loadGlobalConfig).toBeGreaterThan(0);
    }
  });
});
