/**
 * Task finish hook: one external command per saved terminal task state.
 *
 * The command runs after the terminal state is on disk and only observes it. Nothing the command
 * does (exit code, timeout, spawn failure) changes the saved state, the resume point, or the value
 * the execution returns to its caller.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { TaskRunner, TaskState } from '../../../infra/task/index.js';
import type { TaskFinishHookConfig } from '../../../core/models/task-finish-hook.js';
import { loadProjectConfig } from '../../../infra/config/project/projectConfig.js';
import { isFileLockTimeoutError } from '../../../infra/fs/file-lock.js';
import { buildCommandEnv, runBoundedCommand } from '../../../shared/utils/bounded-command-runner.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitive-text.js';
import { sanitizeTerminalText } from '../../../shared/utils/text.js';
import {
  formatDualWarning, HOOK_COULD_NOT_READ_CONFIG, HOOK_COULD_NOT_START, type PendingSetupFailures,
} from './pendingSetupFailures.js';

const log = createLogger('task-finish-hook');

const TERMINAL_STATUSES = ['completed', 'failed', 'exceeded', 'pr_failed'] as const;
type TerminalStatus = (typeof TERMINAL_STATUSES)[number];

/** Keeps one oversized failure message from making the child's environment unspawnable. */
const MAX_FAILURE_REASON_CHARS = 4096;

const TASK_FINISH_HOOK_READ_MAX_ATTEMPTS = 2;
const TASK_FINISH_HOOK_READ_RETRY_INTERVAL_MS = 250;
const MAX_NOTICE_TASK_NAMES = 10;

export interface TaskFinishHookOptions {
  emitStatusLog?: boolean;
  /**
   * Show the existing standalone notice of a hook that ran and failed. The worker pool turns the
   * normal status log off for its silent run but keeps this failure visible in the child's stderr.
   */
  emitFailureNotice?: boolean;
  /**
   * Where an aggregated warning goes (#188/#200). A local run writes it to stderr; the worker pool
   * child sends it once to the daemon's diagnostic so the line is not repeated in its own stderr.
   */
  onAggregatedWarning?: (message: string) => void;
}

/**
 * How one task's finish hook ended. `ran` is the only state in which the configured hook was confirmed to finish;
 * `not-configured` means there was nothing to run; the rest are unknowns a caller must not treat as completed.
 */
export type TaskFinishHookOutcome =
  | 'ran'
  | 'not-configured'
  | 'not-run'
  | 'failed'
  | 'unconfirmed';

/** Receives the hook outcome of this execution; only a proven completion may be recorded as such. */
export type TaskFinishHookOutcomeSink = (outcome: TaskFinishHookOutcome) => void;

type LostHookPhase = 'config-read' | 'named-read' | 'execution-read' | 'hook-call';

function isTerminal(state: TaskState | undefined): state is TaskState & { status: TerminalStatus } {
  return state !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(state.status);
}

function readTaskState(taskRunner: TaskRunner, taskName: string): TaskState | undefined {
  return taskRunner.listTaskStateItems().find((item) => item.name === taskName);
}

function formatTaskNames(taskNames: readonly string[]): string {
  const unique = [...new Set(taskNames.map((name) => sanitizeTerminalText(name)))];
  const shown = unique.slice(0, MAX_NOTICE_TASK_NAMES).map((name) => `"${name}"`);
  const suffix = unique.length > MAX_NOTICE_TASK_NAMES ? ` and ${unique.length - MAX_NOTICE_TASK_NAMES} more` : '';
  return shown.join(', ') + suffix;
}

function writeNoticeToStderr(message: string): void {
  const sanitized = sanitizeTerminalText(sanitizeSensitiveText(message));
  process.stderr.write(`${sanitized}\n`);
}

/** The existing standalone notice of one hook that ran and failed, or one that could not start. */
function emitHookFailureNotice(
  taskName: string, reason: string, options: TaskFinishHookOptions | undefined, allowed = true,
): void {
  // A silent worker pool still shows this failure; only an explicit opt-out hides it.
  if (!allowed || options?.emitFailureNotice === false) return;
  if (options?.emitStatusLog === false && options.emitFailureNotice !== true) return;
  try {
    writeNoticeToStderr(`Task finish hook for "${taskName}" ${reason}; the task state is unchanged`);
  } catch {
    // A failed notice must never reach the caller.
  }
}

function emitNotice(message: string, taskNames: readonly string[], reason: unknown): void {
  try {
    writeNoticeToStderr(message);
  } catch (warnError) {
    try {
      log.error('Task finish hook notice could not be shown', {
        taskNames, error: getErrorMessage(reason), warnError: getErrorMessage(warnError),
      });
    } catch {
      // A failed notice must never reach the caller.
    }
    return;
  }
  log.error('Task finish hook could not run', { taskNames, error: getErrorMessage(reason) });
}

function reportLostHook(
  taskNames: readonly string[],
  reason: unknown,
  phase: LostHookPhase,
): void {
  const names = formatTaskNames(taskNames);
  const reasonText = sanitizeSensitiveText(getErrorMessage(reason));
  let detail: string;
  if (phase === 'config-read') {
    detail = `reading .takt/config.yaml failed: ${reasonText}`;
  } else if (phase === 'named-read' || phase === 'execution-read') {
    detail = isFileLockTimeoutError(reason)
      ? `reading .takt/tasks.yaml timed out after ${TASK_FINISH_HOOK_READ_MAX_ATTEMPTS} attempts: ${reasonText}`
      : `reading .takt/tasks.yaml failed: ${reasonText}`;
  } else {
    detail = `the hook command could not be started: ${reasonText}`;
  }
  const message = `Task finish hook was not run for ${names}: ${detail}. The saved task state is unchanged; the hook is not retried later.`;
  emitNotice(message, taskNames, reason);
}

function reportUnconfirmedPreRead(taskName: string, reason: unknown): void {
  const names = formatTaskNames([taskName]);
  const reasonText = sanitizeSensitiveText(getErrorMessage(reason));
  const message = `Task finish hook for ${names} ran without a confirmed previous state: the state before execution could not be read (${reasonText}), so the hook may run for a state that this execution did not save.`;
  emitNotice(message, [taskName], reason);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function readTaskStateItemsWithRetry(taskRunner: TaskRunner): Promise<TaskState[]> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return taskRunner.listTaskStateItems();
    } catch (error) {
      if (!isFileLockTimeoutError(error) || attempt >= TASK_FINISH_HOOK_READ_MAX_ATTEMPTS) {
        throw error;
      }
      await delay(TASK_FINISH_HOOK_READ_RETRY_INTERVAL_MS);
    }
  }
}

/** Identifies one saved terminal state, so a state that was already saved before is not reported again. */
function terminalStamp(state: TaskState | undefined): string | undefined {
  return isTerminal(state) ? `${state.status}\n${state.completedAt ?? ''}` : undefined;
}

function resolveRunDir(projectCwd: string, state: TaskState): string | undefined {
  if (state.runSlug === undefined) return undefined;
  const roots = state.worktreePath === undefined ? [projectCwd] : [state.worktreePath, projectCwd];
  return roots
    .map((root) => join(root, '.takt', 'runs', state.runSlug!))
    .find((dir) => existsSync(dir));
}

function buildHookEnv(projectCwd: string, state: TaskState & { status: TerminalStatus }): NodeJS.ProcessEnv {
  const runDir = resolveRunDir(projectCwd, state);
  const failureReason = state.failure?.error ?? state.completion?.failureReason;
  const optional: Record<string, string | undefined> = {
    TAKT_FINISH_COMPLETED_AT: state.completedAt,
    TAKT_FINISH_RUN_SLUG: state.runSlug,
    TAKT_FINISH_RUN_DIR: runDir,
    TAKT_FINISH_BRANCH: state.branch,
    TAKT_FINISH_WORKTREE_PATH: state.worktreePath,
    TAKT_FINISH_PR_URL: state.prUrl,
    TAKT_FINISH_GOAL_ID: state.goalId,
    TAKT_FINISH_FAILURE_REASON: failureReason?.slice(0, MAX_FAILURE_REASON_CHARS),
  };
  // The same allowlist as the other bounded commands: credentials in TAKT's environment are not passed on.
  const env = buildCommandEnv(process.env);
  env.TAKT_FINISH_TASK_NAME = state.name;
  env.TAKT_FINISH_STATUS = state.status;
  env.TAKT_FINISH_PROJECT_DIR = projectCwd;
  env.TAKT_FINISH_INTERRUPTED = state.completion?.interrupted === true ? 'true' : 'false';
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Whether the hook side of this save reported that the hook did not start. A runner rejection is
 * the existing `hook-call` notice (config and read failures included), so a save with one keeps
 * both notices as before; only the runner's explicit "not started" result becomes the fixed reason.
 */
type HookOutcome =
  | { readonly kind: 'ran'; readonly succeeded: boolean }
  /** The runner reports the child did not start; `detail` is the reason its standalone notice shows. */
  | { readonly kind: 'not-started'; readonly detail?: string };

async function callHook(
  projectCwd: string,
  hook: TaskFinishHookConfig,
  state: TaskState & { status: TerminalStatus },
  options: TaskFinishHookOptions | undefined,
): Promise<HookOutcome> {
  const taskName = state.name;
  const [file, ...args] = hook.command;
  const result = await runBoundedCommand({
    command: file,
    args,
    cwd: projectCwd,
    timeoutMs: hook.timeoutMs,
    env: buildHookEnv(projectCwd, state),
    startFailureInResult: true,
  });
  if (result.exitCode === 0 && !result.timedOut && result.error === undefined) {
    log.debug('Task finish hook completed', { taskName, status: state.status });
    return { kind: 'ran', succeeded: true };
  }
  const reason = result.timedOut ? `timed out after ${hook.timeoutMs} ms`
    : result.error !== undefined ? result.error.message
      : `exited with code ${String(result.exitCode)}`;
  if (result.startFailed === true) {
    // The executable never started. The runner's reason may name the executable or its arguments, so
    // the aggregated warning uses the fixed reason. The existing standalone notice groups the left
    // saves of this call with the first reason, as the hook-call notice does, and shows its detail.
    log.error('Task finish hook could not start; the saved task state is unchanged', {
      taskName, status: state.status, reason,
    });
    return { kind: 'not-started', detail: reason };
  }
  log.error('Task finish hook failed; the saved task state is unchanged', {
    taskName, status: state.status, reason, stderr: result.stderr,
  });
  emitHookFailureNotice(taskName, reason, options);
  return { kind: 'ran', succeeded: false };
}

async function runHook(
  projectCwd: string,
  taskRunner: TaskRunner,
  taskName: string,
  stampBefore: string | undefined,
  options: TaskFinishHookOptions | undefined,
  beforeReadFailed = false,
  beforeReadError?: unknown,
): Promise<TaskFinishHookOutcome> {
  let items: TaskState[];
  try {
    items = await readTaskStateItemsWithRetry(taskRunner);
  } catch (error) {
    try {
      const existingHook = loadProjectConfig(projectCwd).taskFinishHook;
      if (existingHook === undefined) return 'not-configured';
    } catch {
      // Hook presence is unknown, so the lost hook is reported below.
    }
    reportLostHook([taskName], error, 'execution-read');
    return 'unconfirmed';
  }
  const state = items.find((item) => item.name === taskName);
  if (!isTerminal(state) || terminalStamp(state) === stampBefore) return 'not-configured';
  let hook: TaskFinishHookConfig | undefined;
  try {
    hook = loadProjectConfig(projectCwd).taskFinishHook;
  } catch (error) {
    reportLostHook([taskName], error, 'config-read');
    return 'unconfirmed';
  }
  if (hook === undefined) return 'not-configured';
  try {
    // callHook reports a failed hook itself and never throws; the outcome is taken from its result instead.
    const outcome = await callHook(projectCwd, hook, state, options);
    if (outcome.kind === 'not-started') {
      // The normal completion path had its own notice before the aggregated warning split the
      // runner's pre-start result out of `callHook`; restore it with the same options.
      emitHookFailureNotice(taskName, outcome.detail ?? HOOK_COULD_NOT_START, options);
      return 'failed';
    }
    if (!outcome.succeeded) return 'failed';
  } catch (error) {
    reportLostHook([taskName], error, 'hook-call');
    return 'unconfirmed';
  }
  if (beforeReadFailed) reportUnconfirmedPreRead(taskName, beforeReadError);
  return beforeReadFailed ? 'unconfirmed' : 'ran';
}

/**
 * Call the hook for tasks whose terminal state was just saved without an execution: a published
 * `pr_failed` task, a goal task that failed while it was claimed, a pending task of an aborted goal.
 * The caller names only tasks it has just saved. Never throws.
 */
export async function runTaskFinishHooks(
  projectCwd: string,
  taskRunner: TaskRunner,
  taskNames: readonly string[],
  options?: TaskFinishHookOptions,
): Promise<void> {
  if (taskNames.length === 0) return;
  let hook: TaskFinishHookConfig | undefined;
  try {
    hook = loadProjectConfig(projectCwd).taskFinishHook;
  } catch (error) {
    reportLostHook(taskNames, error, 'config-read');
    return;
  }
  if (hook === undefined) return;
  let states: (TaskState & { status: TerminalStatus })[];
  try {
    const items = await readTaskStateItemsWithRetry(taskRunner);
    const names = new Set(taskNames);
    states = items.filter((item) => names.has(item.name)).filter(isTerminal);
  } catch (error) {
    reportLostHook(taskNames, error, 'named-read');
    return;
  }
  // Side by side: aborting a goal with many pending tasks waits for one timeout, not one per task.
  const results = await Promise.allSettled(states.map((state) => callHook(projectCwd, hook, state, options)));
  reportResults(states, results);
  reportNotStartedResults(states, results, options);
}

/** Restore the per-save pre-start notice of the named hook entry points (normal completion, PR publication). */
function reportNotStartedResults(
  states: readonly (TaskState & { status: TerminalStatus })[],
  results: readonly PromiseSettledResult<HookOutcome>[],
  options: TaskFinishHookOptions | undefined,
): void {
  results.forEach((result, index) => {
    if (result.status !== 'fulfilled' || result.value.kind !== 'not-started') return;
    emitHookFailureNotice(states[index]!.name, result.value.detail ?? HOOK_COULD_NOT_START, options);
  });
}

/** Collects rejected hook calls and hooks that never started into the existing notices. */
function reportResults(
  states: readonly (TaskState & { status: TerminalStatus })[],
  results: readonly PromiseSettledResult<HookOutcome>[],
  /** Saves that become the aggregated line: they are not part of this standalone notice. */
  answered: ReadonlySet<string> = new Set(),
): void {
  const rejectedNames: string[] = [];
  let firstReason: unknown;
  results.forEach((result, index) => {
    if (result.status === 'rejected' && !answered.has(states[index]!.name)) {
      rejectedNames.push(states[index]!.name);
      if (firstReason === undefined) firstReason = result.reason;
    }
  });
  if (rejectedNames.length > 0) {
    reportLostHook(rejectedNames, firstReason, 'hook-call');
  }
}

/**
 * Call the hook for saved terminal states handed over directly, without re-reading tasks.yaml.
 *
 * A `PendingSetupFailures` batch names the failed manager notification of each save. A state it
 * claims is saved as failed without an execution, so the hook side is the end of that save: a hook
 * that did not start makes the two failures one warning, and every other outcome keeps both
 * existing notices. What this side does not answer stays in the batch for the save side's
 * `finally`. A local run writes the aggregated line to stderr; the worker pool child sends it to
 * the daemon's diagnostic through `onAggregatedWarning`. Never throws.
 */
export async function runTaskFinishHooksForStates(
  projectCwd: string,
  states: readonly TaskState[],
  options?: TaskFinishHookOptions,
  pending?: PendingSetupFailures,
): Promise<void> {
  if (states.length === 0) return;
  const terminal = states.filter(isTerminal);
  if (terminal.length === 0) return;
  let hook: TaskFinishHookConfig | undefined;
  try {
    hook = loadProjectConfig(projectCwd).taskFinishHook;
  } catch (error) {
    // Determine the aggregated saves before the standalone notice: a save the hook side answers
    // must not also be named by the ordinary configuration-read warning.
    const answered = aggregatedAnswerNames(terminal, pending, undefined);
    const separate = terminal.map((state) => state.name).filter((name) => !answered.has(name));
    if (separate.length > 0) reportLostHook(separate, error, 'config-read');
    // The configuration could not be read, so no hook ran; each held save becomes the aggregated line.
    answerReceivedSaves(answered, pending, options, HOOK_COULD_NOT_READ_CONFIG);
    return;
  }
  if (hook === undefined) {
    // An unconfigured hook is not a lost hook: the save keeps the usual manager warning.
    return;
  }
  const results = await Promise.allSettled(terminal.map((state) => callHook(projectCwd, hook, state, options)));
  const notStarted = new Map<string, unknown>();
  results.forEach((result, index) => {
    if (result.status !== 'fulfilled' || result.value.kind !== 'not-started') return;
    notStarted.set(terminal[index]!.name, result.value.detail);
  });
  const answered = aggregatedAnswerNames(terminal, pending, new Set(notStarted.keys()));
  reportResults(terminal, results, answered);
  // The saves this hook side does not answer keep the existing standalone notice, grouped per call
  // with the first left save's reason and at most ten names.
  const separate = [...notStarted.keys()].filter((name) => !answered.has(name));
  if (separate.length > 0) {
    reportLostHook(separate, notStarted.get(separate[0]!) ?? 'the hook command could not be started', 'hook-call');
  }
  answerReceivedSaves(answered, pending, options);
}

/**
 * The saves of this hook side that become the aggregated line: the batch holds the save and the
 * runner reports its hook as not started (or the configuration was unreadable). A runner rejection
 * such as the synchronous spawn exception keeps its other existing notice instead.
 */
function aggregatedAnswerNames(
  terminal: readonly (TaskState & { status: TerminalStatus })[],
  pending: PendingSetupFailures | undefined,
  hookNotStarted: ReadonlySet<string> | undefined,
): ReadonlySet<string> {
  const names = new Set<string>();
  if (pending === undefined) return names;
  for (const state of terminal) {
    if (!pending.has(state.name) || pending.claim(state) === undefined) continue;
    if (hookNotStarted === undefined || hookNotStarted.has(state.name)) names.add(state.name);
  }
  return names;
}

/** States the aggregated line of each save this hook side answers, and forgets those saves. Never throws. */
function answerReceivedSaves(
  answered: ReadonlySet<string>,
  pending: PendingSetupFailures | undefined,
  options: TaskFinishHookOptions | undefined,
  hookReason: string = HOOK_COULD_NOT_START,
): void {
  if (pending === undefined) return;
  for (const taskName of answered) pending.markAnswered(taskName);
  for (const failure of pending.takeAnswered()) {
    try {
      const line = formatDualWarning(failure.taskName, failure.reason, hookReason);
      if (options?.onAggregatedWarning === undefined) process.stderr.write(`${line}\n`);
      else options.onAggregatedWarning(line);
    } catch {
      // A failed notice must never reach the caller.
    }
    try {
      log.error('Task setup failed and its finish hook was not run', { taskName: failure.taskName });
    } catch {
      // Logging must not lose the notice above.
    }
  }
}

/** Fail the pending tasks of an aborted goal, then call the hook for each task this saved as failed. */
export async function invalidatePendingGoalTasksWithFinishHook(
  projectCwd: string,
  taskRunner: TaskRunner,
  goalId: string,
): Promise<void> {
  const invalidated: TaskState[] = [];
  try {
    taskRunner.invalidatePendingGoalTasks(goalId, (state) => { invalidated.push(state); });
  } finally {
    await runTaskFinishHooksForStates(projectCwd, invalidated);
  }
}

/**
 * Run `execute`, then call the project's `task_finish_hook` once if `execute` left a newly saved
 * terminal state for the task. The result or error of `execute` is passed through untouched.
 *
 * The hook is awaited, so the caller's execution slot stays occupied until the command exits or its
 * timeout (at most 60 s, plus about a second to kill the process group) expires.
 */
export async function withTaskFinishHook<T>(
  projectCwd: string,
  taskRunner: TaskRunner,
  taskName: string,
  execute: (
    hookOutcome: (sink: (outcome: TaskFinishHookOutcome) => void) => void,
  ) => Promise<T>,
  options?: TaskFinishHookOptions,
): Promise<T> {
  let stampBefore: string | undefined;
  let beforeReadFailed = false;
  let beforeReadError: unknown;
  try {
    stampBefore = terminalStamp(readTaskState(taskRunner, taskName));
  } catch (error) {
    // An execution starts from a running task, so an unreadable state is taken as "nothing saved yet".
    beforeReadFailed = true;
    beforeReadError = error;
    log.error('Task state was unreadable before execution', { taskName, error: getErrorMessage(error) });
  }
  // The hook runs only after the execution returns, so its outcome is delivered to a callback the execution installs
  // and that is invoked here, before this function returns. A caller may only record a completed hook from it.
  let outcomeSink: ((outcome: TaskFinishHookOutcome) => void) | undefined;
  try {
    return await execute((sink) => { outcomeSink = sink; });
  } finally {
    let outcome: TaskFinishHookOutcome = 'unconfirmed';
    try {
      outcome = await runHook(projectCwd, taskRunner, taskName, stampBefore, options, beforeReadFailed, beforeReadError);
    } catch (error) {
      reportLostHook([taskName], error, 'hook-call');
    }
    try {
      outcomeSink?.(outcome);
    } catch {
      // Reporting the outcome must never change the execution's result.
    }
  }
}
