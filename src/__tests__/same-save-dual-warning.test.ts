/**
 * Red test for j5ik2o/takt#188
 * (docs/design/same-save-dual-warning.md).
 *
 * One saved claim setup failure can lose two follow-ups at once: the manager notification
 * (#170, `publishSetupFailure`) and the task finish hook (#171, `runTaskFinishHooksForStates`).
 * The decision is one warning per saved task state, with the breakdown naming both.
 *
 * The current code writes the manager notice to stdout and the hook notice to stderr as two
 * separate warnings, so the original test is expected to fail until the implementation lands.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const events = vi.hoisted(() => ({ saveManagerEvent: vi.fn() }));
vi.mock('../infra/goals/events.js', () => ({ saveManagerEvent: events.saveManagerEvent }));

const bounded = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../shared/utils/bounded-command-runner.js', async (original) => ({
  ...(await original<typeof import('../shared/utils/bounded-command-runner.js')>()),
  runBoundedCommand: bounded.run,
}));

import { GoalStore } from '../infra/goals/store.js';
import { TaskRunner } from '../infra/task/index.js';
import { invalidateAllResolvedConfigCache } from '../infra/config/index.js';
import { claimTasksWithGoalCompletions, showSetupFailureWarning } from '../features/tasks/execute/claimTasks.js';
import { PendingSetupFailures } from '../features/tasks/execute/pendingSetupFailures.js';
import { runTaskFinishHooksForStates } from '../features/tasks/execute/taskFinishHook.js';
import type { BoundedCommandResult } from '../shared/utils/bounded-command-runner.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';

const VANISHED = 'vanished';

let root: string;
let projectDir: string;
let previousConfigDir: string | undefined;
let stdoutChunks: string[] = [];
let stderrChunks: string[] = [];

/** The project has a finish hook configured. It is never started here: see `bounded.run`. */
function writeConfig(): void {
  writeFileSync(join(projectDir, '.takt', 'config.yaml'), stringifyYaml({
    language: 'en',
    provider: 'mock',
    task_finish_hook: { command: ['never-started-finish-hook'], timeout_ms: 100 },
  }), 'utf-8');
}

/** A runtime assignment that no longer exists makes the claim save the goal task as failed. */
function writeRuntime(): void {
  writeFileSync(join(projectDir, '.takt', 'runtime.yaml'), stringifyYaml({
    version: 1,
    companion: { enabled: false },
    provider: {
      defaults: { profile: 'base' },
      profiles: { base: { provider: 'mock', model: 'base-model' } },
      targets: { internal_agents: { selector: { profile: 'base' } } },
      assignments: { keep: { defaults: { profile: 'base' } } },
    },
  }), 'utf-8');
}

function writeWorkflow(): void {
  mkdirSync(join(projectDir, '.takt', 'workflows', 'personas'), { recursive: true });
  writeFileSync(join(projectDir, '.takt', 'workflows', 'dual-warning.yaml'), [
    'name: dual-warning',
    'description: #188 fixture',
    'max_steps: 1',
    'initial_step: plan',
    'steps:',
    '  - name: plan',
    '    persona: ./personas/planner.md',
    '    instruction: "{task}"',
    '    rules:',
    '      - condition: when(true)',
    '        next: COMPLETE',
  ].join('\n'), 'utf-8');
  writeFileSync(join(projectDir, '.takt', 'workflows', 'personas', 'planner.md'), 'You are planner.', 'utf-8');
}

/** One warning line from one stream, in the order the current code writes it. */
function warningLines(chunks: readonly string[]): string[] {
  return chunks.join('').split('\n')
    .map((line) => line.trim())
    .filter((line) => /manager/i.test(line) || /task finish hook was not run/i.test(line));
}

/** Claims with the same calls `claimAvailableTasks` makes, without the rest of the loop. */
async function claimAndRunFinishHooks(runner: TaskRunner, count: number): Promise<Awaited<ReturnType<typeof claimTasksWithGoalCompletions>>> {
  // The save side records each failed manager notification before the claim, and the finish hook of
  // the same save receives the batch. What no hook side answers keeps the usual manager warning.
  const pending = new PendingSetupFailures();
  let claim: Awaited<ReturnType<typeof claimTasksWithGoalCompletions>>;
  try {
    claim = await claimTasksWithGoalCompletions(
      runner, count, projectDir, new AbortController().signal, false, pending,
    );
    await runTaskFinishHooksForStates(projectDir, claim.setupFailedTasks, undefined, pending);
  } finally {
    for (const failure of pending.releaseAll()) showSetupFailureWarning(failure);
  }
  return claim;
}

/** The runner's result for a child the OS never started, as the real runner reports a pre-start error. */
function notStartedResult(): BoundedCommandResult {
  return {
    exitCode: null,
    stdout: '',
    stderr: 'finish hook command could not be started',
    timedOut: false,
    aborted: false,
    outputLimitExceeded: false,
    error: new Error('finish hook command could not be started'),
    startFailed: true,
  };
}

function addVanishedGoalTask(runner: TaskRunner, content: string): string {
  return runner.addTask(content, {
    workflow: 'dual-warning',
    goal_id: goalId,
    runtime_assignment: VANISHED,
  }).name;
}

function warningsSeen(stdout: readonly string[], stderr: readonly string[]): string {
  return `stdout warnings:\n${stdout.join('\n') || '(none)'}\nstderr warnings:\n${stderr.join('\n') || '(none)'}`;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'takt-188-'));
  projectDir = join(root, 'project');
  mkdirSync(join(projectDir, '.takt'), { recursive: true });
  previousConfigDir = process.env.TAKT_CONFIG_DIR;
  // The test owns its global config directory instead of depending on the runner's setup.
  process.env.TAKT_CONFIG_DIR = join(root, 'global');
  mkdirSync(process.env.TAKT_CONFIG_DIR, { recursive: true });
  writeFileSync(join(process.env.TAKT_CONFIG_DIR, 'config.yaml'), 'language: en\n', 'utf-8');
  writeRuntime();
  writeWorkflow();
  writeConfig();
  invalidateAllResolvedConfigCache();
  await new GoalStore(projectDir).create(goalRecord());

  events.saveManagerEvent.mockReset();
  // The manager notification fails.
  events.saveManagerEvent.mockImplementation(() => {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  });
  bounded.run.mockReset();
  // The finish hook is configured, but the runner reports that its command never started.
  bounded.run.mockImplementation(async () => notStartedResult());

  stdoutChunks = [];
  stderrChunks = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdoutChunks.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderrChunks.push(String(chunk));
    return true;
  });
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    // Keep one console.log call on its own line, like the real console.
    stdoutChunks.push(`${args.map((arg) => String(arg)).join(' ')}\n`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateAllResolvedConfigCache();
  if (previousConfigDir === undefined) delete process.env.TAKT_CONFIG_DIR;
  else process.env.TAKT_CONFIG_DIR = previousConfigDir;
  rmSync(root, { recursive: true, force: true });
});

describe('same save, manager notice and finish hook both lost (#188)', () => {
  it('reports one warning whose breakdown names both the manager notice and the finish hook', async () => {
    const runner = new TaskRunner(projectDir);
    const task = addVanishedGoalTask(runner, 'goal task');

    const { tasks, setupFailedTasks } = await claimAndRunFinishHooks(runner, 1);

    // The same claim saved the task as failed and returned it for the finish hook.
    expect(tasks).toEqual([]);
    expect(setupFailedTasks.map((state) => state.name)).toEqual([task]);
    expect(events.saveManagerEvent).toHaveBeenCalledTimes(1);

    const stdout = warningLines(stdoutChunks);
    const stderr = warningLines(stderrChunks);
    const all = [...stdout, ...stderr];
    const message = warningsSeen(stdout, stderr);
    expect(all, message).toHaveLength(1);
    expect(stdout, message).toHaveLength(0);
    expect(stderr, message).toHaveLength(1);
    // The same sentence is not written twice.
    expect(new Set(all).size, message).toBe(all.length);

    const merged = all[0]!;
    expect(merged).toContain(task);
    expect(merged).toMatch(/manager/i);
    expect(merged).toMatch(/task finish hook/i);
    // The manager's failure reason is part of the merged warning.
    expect(merged).toContain('ENOSPC');
    // The saved task is named once, not once in each half.
    expect(merged.split(task)).toHaveLength(2);
  });

  it('keeps two both-lost tasks as two warnings instead of folding them into one', async () => {
    const runner = new TaskRunner(projectDir);
    const first = addVanishedGoalTask(runner, 'first goal task');
    const second = addVanishedGoalTask(runner, 'second goal task');

    const { setupFailedTasks } = await claimAndRunFinishHooks(runner, 2);
    expect(setupFailedTasks.map((state) => state.name)).toEqual([first, second]);

    const stdout = warningLines(stdoutChunks);
    const stderr = warningLines(stderrChunks);
    const message = warningsSeen(stdout, stderr);
    expect(stdout, message).toHaveLength(0);
    expect(stderr, message).toHaveLength(2);

    for (const [name, other] of [[first, second], [second, first]] as const) {
      const own = stderr.filter((line) => line.includes(name));
      expect(own, message).toHaveLength(1);
      expect(own[0]).toMatch(/manager/i);
      expect(own[0]).toMatch(/task finish hook/i);
      // The other save's task is not folded into this save's warning.
      expect(own[0]).not.toContain(other);
    }
  });

  it('merges only the both-lost save and leaves a manager-only save on stdout as before', async () => {
    const runner = new TaskRunner(projectDir);
    const bothLost = addVanishedGoalTask(runner, 'both lost goal task');
    const managerOnly = addVanishedGoalTask(runner, 'manager only goal task');
    // The finish hook runs for the manager-only task, so only its manager notice is lost.
    bounded.run.mockImplementation(async (request: { env?: NodeJS.ProcessEnv }) => {
      if (request.env?.TAKT_FINISH_TASK_NAME === managerOnly) {
        return {
          exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false, outputLimitExceeded: false,
        };
      }
      return notStartedResult();
    });

    const { setupFailedTasks } = await claimAndRunFinishHooks(runner, 2);
    expect(setupFailedTasks.map((state) => state.name)).toEqual([bothLost, managerOnly]);

    const stdout = warningLines(stdoutChunks);
    const stderr = warningLines(stderrChunks);
    const message = warningsSeen(stdout, stderr);

    // The manager-only save keeps its old single stdout warning, without the hook.
    expect(stdout, message).toHaveLength(1);
    expect(stdout[0]).toContain(managerOnly);
    expect(stdout[0]).toMatch(/manager was not notified/i);
    expect(stdout[0]).not.toMatch(/task finish hook/i);
    expect(stdout[0]).not.toContain(bothLost);

    // The both-lost save is the only merged warning, on stderr.
    expect(stderr, message).toHaveLength(1);
    expect(stderr[0]).toContain(bothLost);
    expect(stderr[0]).toMatch(/manager/i);
    expect(stderr[0]).toMatch(/task finish hook/i);
    expect(stderr[0]).not.toContain(managerOnly);
  });
});
