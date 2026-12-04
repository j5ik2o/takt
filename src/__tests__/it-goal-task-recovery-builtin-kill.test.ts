import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { createTaktMcpServer } from '../features/mcp/server.js';
import { GoalStore } from '../infra/goals/store.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TaskStore } from '../infra/task/store.js';
import { acquireProjectExecutionLock } from '../infra/task/project-execution-lock.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { connectInMemory } from './helpers/mcp-scope-fixtures.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { TSX_ESM_LOADER } from './helpers/typescript-source.js';
import { ensureManagerRun } from '../features/manager/autoRun.js';

vi.mock('../features/manager/autoRun.js', () => ({ ensureManagerRun: vi.fn() }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

it.skipIf(process.platform === 'win32')('recovers a killed builtin attempt through MCP and preserves its clone, run, and project lock', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-recovery-builtin-')));
  const cwd = join(root, 'project');
  const scenario = join(root, 'scenario.json');
  const mockCalls = join(root, 'calls.jsonl');
  const ready = join(root, 'ready.json');
  const workflows = join(cwd, '.takt', 'workflows');
  let close: (() => Promise<void>) | undefined;
  try {
    mkdirSync(workflows, { recursive: true });
    vi.stubEnv('HOME', join(root, 'home'));
    vi.stubEnv('TAKT_CONFIG_DIR', join(root, 'config'));
    invalidateGlobalConfigCache();
    cpSync(fileURLToPath(new URL('../../e2e/fixtures/workflows/mock-single-step.yaml', import.meta.url)), join(workflows, 'hold.yaml'));
    writeFileSync(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: true\n');
    writeFileSync(scenario, JSON.stringify([{ status: 'done', content: 'Done', delay_ms: 60_000 }]));
    git(cwd, 'init', '-b', 'main');
    git(cwd, 'config', 'user.name', 'Test');
    git(cwd, 'config', 'user.email', 'test@example.invalid');
    git(cwd, 'commit', '--allow-empty', '-m', 'base');
    const goal = goalRecord();
    git(cwd, 'branch', goal.branch);
    await new GoalStore(cwd).create(goal);
    const runner = new TaskRunner(cwd);
    const target = runner.addTask('work', {
      goal_id: goalId, workflow: 'hold', worktree: true, base_branch: goal.branch, slug: 'target',
    });
    const sibling = runner.addTask('pending', { goal_id: goalId, workflow: 'hold', slug: 'sibling' });
    const store = new TaskStore(cwd);
    const saved = (name: string) => store.read().tasks.find((task) => task.name === name);
    const fixture = fileURLToPath(new URL('./fixtures/builtin-goal-task-hold.ts', import.meta.url));
    const child = spawn(process.execPath, ['--import', TSX_ESM_LOADER, fixture, cwd, target.name, ready, mockCalls], {
      env: { ...process.env, TAKT_MOCK_SCENARIO: scenario, TAKT_MOCK_CALL_LOG: mockCalls },
      stdio: 'ignore',
    });
    const exited = once(child, 'exit');
    let runPath: string;
    let ownerPath: string;
    try {
      await vi.waitFor(() => {
        if (child.exitCode !== null) throw new Error(`Builtin fixture exited with code ${child.exitCode}`);
        expect(existsSync(ready)).toBe(true);
      }, { timeout: 20_000, interval: 100 });
      expect(JSON.parse(readFileSync(ready, 'utf8'))).toEqual({ kind: 'started', pid: child.pid });
      const running = saved(target.name)!;
      expect(running).toMatchObject({ status: 'running', owner_pid: child.pid });
      expect(running.run_slug).toBeDefined();
      expect(running.worktree_path).toBeDefined();
      runPath = join(running.worktree_path!, '.takt', 'runs', running.run_slug!, 'meta.json');
      expect(existsSync(runPath)).toBe(true);
      const lock = join(cwd, '.takt', 'execution.lock');
      const owners = readdirSync(lock).filter((name) => name.startsWith('owner-'));
      expect(owners).toHaveLength(1);
      ownerPath = join(lock, owners[0]!);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }

    const before = saved(target.name)!;
    expect(before.status).toBe('running');
    const siblingBefore = saved(sibling.name);
    const owner = readFileSync(ownerPath);
    const connection = await connectInMemory(createTaktMcpServer({}, { toolSet: 'manager', allowedProjectRoot: cwd }));
    close = connection.close;
    const request = {
      name: 'takt_recover_goal_task', arguments: { cwd, goalId, taskName: target.name, executionId: before.execution_id },
    };
    const recovered = await connection.client.callTool(request);
    expect(recovered.isError, firstTextContent(recovered.content)).not.toBe(true);
    expect(JSON.parse(firstTextContent(recovered.content))).toMatchObject({
      result: 'recovered',
      reconcile: { local: { currentHead: git(before.worktree_path!, 'rev-parse', '--verify', 'HEAD') } },
    });
    const repeated = await connection.client.callTool(request);
    expect(JSON.parse(firstTextContent(repeated.content))).toMatchObject({ result: 'already_settled' });
    expect(saved(target.name)).toMatchObject({
      status: 'failed', run_slug: before.run_slug, execution_id: before.execution_id, worktree_path: before.worktree_path,
    });
    expect(readdirSync(join(before.worktree_path!, '.takt', 'runs'))).toEqual([before.run_slug]);
    expect(existsSync(runPath)).toBe(true);
    expect(saved(sibling.name)).toEqual(siblingBefore);
    expect(readFileSync(ownerPath)).toEqual(owner);
    expect(ensureManagerRun).not.toHaveBeenCalled();
    acquireProjectExecutionLock(cwd, 'run').release();
  } finally {
    await close?.();
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
