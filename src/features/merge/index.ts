import { DEFAULT_PR_MERGE_WORKFLOW, resolveMergeSettings } from './settings.js';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { MergeSettings } from '../../core/models/config-types.js';
import type { WorkflowPrListWhere } from '../../core/models/workflow-system-input-types.js';
import { matchesPrWhere } from '../../core/workflow/system/pr-matcher.js';
import { createPullRequestContext } from '../../core/workflow/pr-context.js';
import { getGitProvider } from '../../infra/git/index.js';
import { detectVcsProvider } from '../../infra/git/detect.js';
import { GitHubProvider } from '../../infra/github/GitHubProvider.js';
import { parseGitHubPullRequestTarget, type GitHubPullRequestTarget } from '../../infra/github/pull-request-target.js';
import type { PrListItem } from '../../infra/git/types.js';
import { isWorkflowPath, resolveConfigValue } from '../../infra/config/index.js';
import { cloneAndIsolateAbortable, runGitCommandAbortable } from '../../infra/task/clone-exec.js';
import { buildSafeGitEnvironment } from '../../infra/task/git-environment.js';
import { createPrCloneGitOperations } from '../../infra/workflow/system/pr-clone-git.js';
import { assertPrMergeCloneIdentity, assertSavedPrMergeIdentity, resolvePrMergeBaseRepositoryUrl } from './pr-merge-identity.js';
import { checkForkThreats, toPublicThreatCheckComment } from './threat-check.js';
import { selectPullRequest, type PrSelectionResult } from './selection.js';
import { toLocalBranchRef, toPullRequestBaseRef } from '../../shared/utils/gitBranchValidation.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import { runWorkflowExecution } from '../tasks/execute/workflowExecutionApi.js';
import type { WorkflowExecutionOptions } from '../tasks/execute/types.js';
import { TaskRunner, resolveCloneBaseDir, retireClone } from '../../infra/task/index.js';
import { getLabel } from '../../shared/i18n/index.js';
import { info } from '../../shared/ui/index.js';
import { keptCloneFirstLine } from '../tasks/list/keptCloneNotice.js';
import { createTaskClonePath } from '../../infra/task/clone-path.js';
import type { TaskInfo } from '../../infra/task/index.js';
import { withTaskFinishHook } from '../tasks/execute/taskFinishHook.js';
import { assertReusableWorktreePath } from '../tasks/execute/reusedWorktree.js';
import { generateExecutionReportDir } from '../../core/workflow/run/run-slug.js';
import { buildRunPaths } from '../../core/workflow/run/run-paths.js';
import { resolveTaskSpecForExecution } from '../tasks/execute/taskSpecContext.js';
import {
  GoalAbortMonitor, GoalAbortedError, GoalPausedError, GoalNotAwaitingMergeError,
} from '../tasks/execute/goalAbortMonitor.js';
import type { GoalBranchSync, GoalTaskResult } from '../../infra/goals/schema.js';
import { TaskStoppedError } from '../../infra/task/taskStop.js';
import { GoalBranchSyncError, synchronizeGoalBranch } from '../../infra/goals/branch-sync.js';
import { GoalStore } from '../../infra/goals/store.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { synchronizeRetryPrHead } from './retry-sync.js';
import {
  acquireCloneGateForPath, acquirePlannedCloneGateKey, withCloneGate, type CloneGateLease,
} from './clone-swap-gate.js';
import { preparePrMergeCloneReplacement } from './pr-merge-clone-preparation.js';
import { createPrMergeCloneSiblingNames, prMergeClonePreparationInput } from './prepare-clone-swap.js';

const log = createLogger('merge');

export { resolveMergeSettings } from './settings.js';

type MergeDisplayOptions = Pick<WorkflowExecutionOptions,
  'outputMode' | 'taskPrefix' | 'taskColorIndex' | 'taskDisplayLabel' | 'eventSink'>;

interface MergeOptions {
  readonly projectCwd: string;
  readonly settings: MergeSettings;
  readonly concurrency: number;
  readonly prNumber?: number;
  readonly pullRequest?: GitHubPullRequestTarget;
  readonly selectionText?: string;
  readonly onSelectionResult?: (results: readonly PrSelectionResult[]) => void;
  readonly workflow?: string;
  readonly where?: WorkflowPrListWhere;
  readonly includeDraft?: boolean;
  readonly includeForks?: boolean;
  readonly abortSignal?: AbortSignal;
  readonly display?: MergeDisplayOptions;
  readonly parentTaskName?: string;
}

interface PrWorkflowRequest {
  readonly until?: 'prepare' | 'merge';
  readonly projectCwd: string;
  readonly prNumber: number;
  readonly pullRequest?: GitHubPullRequestTarget;
  readonly workflow: string;
  readonly settings: MergeSettings;
  readonly abortSignal?: AbortSignal;
  readonly display?: MergeDisplayOptions;
  readonly parentTaskName?: string;
}

interface PrMergeResult {
  success: boolean;
  merged: boolean;
  outcome: 'prepared' | 'merged' | 'unresolved';
  completion?: GoalTaskResult;
  runSlug?: string;
}

interface MergeDependencies {
  readonly listOpenPrNumbers: (cwd: string) => number[];
  readonly fetchPrListItem: (prNumber: number, cwd: string) => PrListItem | undefined;
  readonly executePrWorkflow: (request: PrWorkflowRequest) => Promise<PrMergeResult>;
}

/**
 * #294: the direct `takt merge` entry. It creates its task as before, then claims the clone gate
 * of the planned path and holds it for the execution that follows.
 */
export async function executePrWorkflow(request: PrWorkflowRequest): Promise<PrMergeResult> {
  const runner = new TaskRunner(request.projectCwd);
  // #294: reading the PR and allocating the planned name has no side effect on the tree; the
  // gate of that name is taken before the task exists.
  const plan = await planPrMergeTask(request);
  const gate = await acquirePlannedCloneGate(request.projectCwd, plan);
  try {
    const task = await createPrMergeTask(request, runner, undefined, plan);
    // `takt merge` runs the saved merge task without the queue's completion path, so it attaches the hook itself.
    let failure: unknown;
    // #294: this entry's gate covers the task by construction. The execution re-enters that gate
    // with this lease, so the outermost release stays this entry's.
    const result = await withTaskFinishHook(request.projectCwd, runner, task.name,
      () => executePersistedPrMergeTask(task, runner, request.projectCwd, request.abortSignal, request.display,
        undefined, gate.lease).catch((error: unknown) => {
        failure = error;
        throw error;
      }),
      { emitStatusLog: request.display?.outputMode !== 'silent' });
    if (failure !== undefined) await saveDirectPrMergeFailure(task, runner, failure);
    return result;
  } finally {
    await gate.release();
  }
}

/**
 * #294: the clone gate of a planned clone path. The planned path belongs to this entry and is
 * inside the managed boundary by construction, so the gate only has to order the first store
 * write; a gate file whose directory cannot be created stops the entry instead of leaving the
 * clone unprotected.
 */
async function acquirePlannedCloneGate(
  projectCwd: string, plan: PlannedPrMergeTask,
): Promise<{ readonly lease: CloneGateLease; readonly release: () => Promise<void> }> {
  const gate = await acquirePlannedCloneGateKey(projectCwd, plan.worktreePath);
  if (gate.outcome !== 'acquired') {
    log.warn('PR merge clone gate is unavailable; the merge task is not created', { reason: gate.reason });
    throw new Error(`PR merge clone gate is unavailable: ${gate.reason}`);
  }
  return { lease: gate.lease, release: gate.release };
}

/**
 * #294: the direct entry saves the failure of its own running task when the execution failed before
 * the task's own failure path, so the finish hook and the saved record still show it.
 */
async function saveDirectPrMergeFailure(task: TaskInfo, runner: TaskRunner, failure: unknown): Promise<void> {
  if (task.executionId === undefined) return;
  const reason = sanitizeSensitiveText(getErrorMessage(failure));
  try {
    // The same store update compares status and execution ID, so a failure is never saved onto
    // an attempt that already ended or was replaced.
    runner.failRunningTaskExecution(task.name, task.executionId, reason);
  } catch (saveError) {
    try {
      log.error('Direct PR merge failure could not be saved', { taskName: task.name, error: getErrorMessage(saveError) });
    } catch {
      // A logger must not hide the attempt that is already saved as failed.
    }
  }
}

/**
 * #294: save the failure of the attempt this execution owns when its clone gate cannot be proven.
 * The save is the existing attempt-scoped failure (`failRunningTaskExecution`), which writes only
 * while the saved task is still running under the same execution ID; the clone is not read,
 * created, moved or deleted here.
 */
function saveRefusedAttemptFailure(runner: TaskRunner, task: TaskInfo, reason: string): void {
  try {
    runner.failRunningTaskExecution(task.name, task.executionId, sanitizeSensitiveText(reason));
  } catch (saveError) {
    try {
      log.error('PR merge clone gate refusal could not be saved', {
        taskName: task.name, error: getErrorMessage(saveError),
      });
    } catch {
      // A logger must not hide the refusal that is already reported to the caller.
    }
  }
}

/**
 * #294: the manager goal merge. The task is queued under the goal execution lock while this call
 * holds the clone gate of its planned path; the gate is released after the queue write and the
 * execution takes the gate again before it claims the task.
 */
export async function enqueuePrMergeTask(request: PrWorkflowRequest, goal: {
  id: string; branch: string; integrationBranch: string;
}): Promise<TaskInfo> {
  const runner = new TaskRunner(request.projectCwd);
  const plan = await planPrMergeTask(request, goal);
  // The planned path is separate from any existing clone; the gate only orders the queue write,
  // and the creation re-checks that the path and its journal are still unused under it.
  const gate = await acquirePlannedCloneGate(request.projectCwd, plan);
  try {
    return await createPrMergeTask(request, runner, goal, plan);
  } finally {
    await gate.release();
  }
}

interface PlannedPrMergeTask {
  readonly details: Awaited<ReturnType<NonNullable<ReturnType<typeof getGitProvider>['fetchPrDetails']>>>;
  readonly worktreePath: string;
  readonly plannedJournalPath: string;
}

/** Read the PR and allocate the planned clone path; no task record and no clone is created. */
async function planPrMergeTask(request: PrWorkflowRequest, goal?: {
  id: string; branch: string; integrationBranch: string;
}): Promise<PlannedPrMergeTask> {
  const provider = request.pullRequest === undefined ? getGitProvider() : new GitHubProvider(request.pullRequest);
  const cli = provider.checkCliStatus(request.projectCwd);
  if (!cli.available) throw new Error(cli.error);
  if (!provider.fetchPrDetails || !provider.fetchPrStatus) {
    throw new Error('The VCS provider does not support PR merge workflow execution');
  }
  const details = await provider.fetchPrDetails(request.prNumber, request.projectCwd, request.abortSignal);
  if (details.number !== request.prNumber) throw new Error('PR metadata refers to a different PR');
  if (goal !== undefined && (!details.sameRepository || details.headBranch !== goal.branch
    || details.baseBranch !== goal.integrationBranch)) {
    throw new Error('PR does not match the goal head and integration branch');
  }
  const cloneBase = resolveCloneBaseDir(request.projectCwd);
  const worktreePath = createTaskClonePath(cloneBase, new Date().toISOString().replace(/[-:.]/gu, '').slice(0, 13),
    undefined, `merge-pr-${request.prNumber}`);
  // #294: the secret of the planned name is kept, so the creation checks the journal that a real
  // swap of this clone would have next to it.
  const plannedJournalPath = createPrMergeCloneSiblingNames(worktreePath).journalBare;
  return { details, worktreePath, plannedJournalPath };
}

async function createPrMergeTask(request: PrWorkflowRequest, runner: TaskRunner, goal: {
  id: string; branch: string; integrationBranch: string;
} | undefined, plan: PlannedPrMergeTask): Promise<TaskInfo> {
  const { details, worktreePath } = plan;
  const input = {
    ...(request.pullRequest === undefined ? {} : { prUrl: request.pullRequest.url }),
    prNumber: request.prNumber, headBranch: details.headBranch, baseBranch: details.baseBranch,
    headSha: details.headSha, headRepositoryUrl: details.headRepositoryUrl,
    headRepositoryPushUrls: details.headRepositoryPushUrls,
    until: request.until ?? 'merge',
    workflow: request.workflow, method: request.settings.method, worktreePath,
    plannedJournalPath: plan.plannedJournalPath,
    threatCheckMaxDiffBytes: request.settings.threatCheckMaxDiffBytes,
    concurrency: request.settings.concurrency,
  };
  request.abortSignal?.throwIfAborted();
  return goal === undefined
    ? runner.startPrMergeTask({ ...input, parentTaskName: request.parentTaskName })
    : runner.enqueuePrMergeTask({ ...input, goalId: goal.id });
}

/**
 * #294: run one saved PR merge task. Without a lease this is a direct call: it takes the clone gate
 * of the saved path. A caller that already holds the gate hands its lease in and the execution
 * re-enters the same gate, so no claim or save happens before the clone is checked.
 */
export async function executePersistedPrMergeTask(
  task: TaskInfo, runner: TaskRunner, projectCwd: string,
  abortSignal?: AbortSignal, display?: MergeDisplayOptions,
  publishesGoalCompletion?: true,
  cloneGateLease?: CloneGateLease,
): Promise<PrMergeResult> {
  const data = task.data;
  if (data?.merge_task !== true || data.pr_number === undefined || data.workflow === undefined
    || data.merge_method === undefined || task.worktreePath === undefined) {
    throw new Error(`Task ${task.name} is not a saved PR merge task`);
  }
  if (cloneGateLease !== undefined) {
    return withCloneGate({ projectCwd, key: cloneGateLease.key, held: cloneGateLease }, () =>
      executePersistedPrMergeTaskInScope(task, runner, projectCwd, abortSignal, display,
        publishesGoalCompletion, cloneGateLease));
  }
  // #294: a saved clone always runs under its gate; the claim already checked the clone just
  // before it, so a gate another execution holds is not waited for here.
  const gate = await acquireCloneGateForPath(projectCwd, task.worktreePath, { nonBlocking: true });
  if (gate.outcome !== 'acquired') {
    const reason = `PR merge clone gate is unavailable: ${gate.reason}`;
    // #294: a gate that is busy has a legitimate holder (possibly this attempt's own execution),
    // so the state is left to that holder: nothing is saved and the finish hook does not run, with
    // or without an execution ID. Only a clone whose gate cannot be proven (unmanaged or outside
    // the base, a place that cannot hold a gate file) ends this attempt through the existing
    // failure save, compared with the execution ID it names and only while that attempt is still
    // running; a competing execution's or a newer attempt's state is never replaced. The clone is
    // not read, created, moved or deleted here in either case.
    if (gate.outcome === 'unavailable') {
      saveRefusedAttemptFailure(runner, task, reason);
    }
    throw new Error(reason);
  }
  try {
    return await executePersistedPrMergeTaskInScope(task, runner, projectCwd, abortSignal, display,
      publishesGoalCompletion, gate.lease);
  } finally {
    await gate.release();
  }
}

async function executePersistedPrMergeTaskInScope(
  task: TaskInfo, runner: TaskRunner, projectCwd: string,
  abortSignal: AbortSignal | undefined, display: MergeDisplayOptions | undefined,
  publishesGoalCompletion: true | undefined, cloneGateLease: CloneGateLease | undefined,
): Promise<PrMergeResult> {
  const data = task.data!;
  const saved = data as typeof data & { pr_number: number; workflow: string;
    merge_method: NonNullable<typeof data.merge_method> };
  const worktreePath = task.worktreePath!;
  const startedAt = new Date().toISOString();
  const runSlug = generateExecutionReportDir(projectCwd, task.name);
  // #294: a saved task with an occupied clone and no swap record is the earlier attempt that this
  // run continues: it keeps its execution ID, so the replacement has a proven owner. Every other
  // run (a new task, or a prepared retry) keeps its ID and can only run, never replace.
  const isNewAttempt = !data.merge_clone_prepared && data.merge_clone_prepared_operation_id === undefined
    && !existsSync(worktreePath);
  const savedExecutionId = !isNewAttempt ? task.executionId : undefined;
  const runningTask = runner.updateRunningTaskExecution(task.name, {
    runSlug, worktreePath: task.worktreePath, branch: data.branch,
    ...(savedExecutionId === undefined ? {} : { executionId: savedExecutionId }),
  });
  const controller = new AbortController();
  const signal = runningTask.executionId === undefined ? abortSignal
    : abortSignal === undefined ? controller.signal : AbortSignal.any([abortSignal, controller.signal]);
  // #294: when this scope stops an attempt before the workflow's own failure path, the failure
  // is saved against the same execution and the reset signal must not turn it into an abort.
  let attemptSaved = false;
  const saveAttemptFailure = (failure: unknown): void => {
    if (attemptSaved || runningTask.executionId === undefined) return;
    runner.failRunningTaskExecution(task.name, runningTask.executionId,
      sanitizeSensitiveText(getErrorMessage(failure)));
    attemptSaved = true;
    controller.abort(new Error('PR merge attempt already saved as failed'));
  };
  const monitor = runningTask.executionId === undefined ? undefined
    : new GoalAbortMonitor(projectCwd, data.goal_id, controller, {
      taskName: task.name, executionId: runningTask.executionId,
    }, { requireAwaitingMerge: true });
  let branchSynchronization: GoalBranchSync | undefined;
  let mergeOutcome: PrMergeResult['outcome'] = 'unresolved';
  let workflowFailure: string | undefined;
  try {
    signal?.throwIfAborted();
    if (data.goal_id !== undefined) {
      const goal = await new GoalStore(projectCwd).get(data.goal_id);
      if (goal.status !== 'awaiting_merge' || goal.executionStatus !== 'active'
        || goal.branch !== data.branch || goal.integrationBranch !== data.base_branch
        || goal.pullRequest?.number !== saved.pr_number || task.prUrl === undefined
        || parseGitHubPullRequestTarget(goal.pullRequest.url).url !== parseGitHubPullRequestTarget(task.prUrl).url) {
        throw new Error('Goal is no longer available for this PR merge task');
      }
    }
    const settings = resolveMergeSettings(resolveConfigValue(projectCwd, 'merge'));
    const execution = await runPrMergeWorkflow({
      projectCwd, prNumber: saved.pr_number, workflow: saved.workflow,
      ...(task.prUrl === undefined ? {} : { pullRequest: parseGitHubPullRequestTarget(task.prUrl) }),
      settings: { ...settings, method: saved.merge_method,
        concurrency: data.merge_concurrency ?? settings.concurrency,
        threatCheckMaxDiffBytes: data.merge_threat_check_max_diff_bytes ?? settings.threatCheckMaxDiffBytes },
      abortSignal: signal, display,
    }, runningTask, runner, runSlug, { ...(cloneGateLease === undefined ? {} : { gateLease: cloneGateLease }),
      // #294: only the saved, unprepared attempt may replace; its execution is carried into the run.
    ...(runningTask.executionId === undefined ? {} : { runningExecutionId: runningTask.executionId }),
    ...(savedExecutionId === undefined ? {} : { savedExecutionId }), isNewAttempt, saveAttemptFailure }).then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (execution.ok) mergeOutcome = execution.result.outcome;
    workflowFailure = !execution.ok ? getErrorMessage(execution.error)
      : execution.result.success ? undefined : execution.result.failureReason
        ?? `PR #${saved.pr_number} has unresolved work; inspect ${task.name} with takt list`;
    if (data.goal_id !== undefined) {
      const goal = await new GoalStore(projectCwd).get(data.goal_id);
      if (goal.branch !== data.branch) throw new Error('Goal branch changed during PR merge execution');
      if (!(execution.ok && execution.result.cacciaGitHubTimedOut)) {
        branchSynchronization = await synchronizeGoalBranch(projectCwd, goal.branch, undefined,
          execution.ok && execution.result.merged && execution.result.headSha !== undefined
            ? { cwd: worktreePath, sha: execution.result.headSha } : undefined);
      }
    }
    if (!execution.ok) throw execution.error;
    const result = { ...execution.result };
    delete result.cacciaGitHubTimedOut;
    monitor?.check();
    signal?.throwIfAborted();
    const completion: GoalTaskResult = {
      success: result.success, interrupted: false,
      workflowResult: result.success ? 'completed' : 'aborted', mergeOutcome: result.outcome,
      ...(result.preparedPrHeadSha === undefined ? {} : { preparedPrHeadSha: result.preparedPrHeadSha }),
      ...(branchSynchronization === undefined ? {} : { branchSynchronization }),
      ...(workflowFailure === undefined ? {} : { failureReason: sanitizeSensitiveText(workflowFailure) }),
    };
    const terminal = { task: runningTask, success: result.success,
      response: completion.failureReason ?? (result.merged ? 'PR merged' : 'PR prepared'), completion,
      ...(publishesGoalCompletion === undefined ? {} : { completionPublicationPending: publishesGoalCompletion }),
      executionLog: [], startedAt, completedAt: new Date().toISOString(),
      branch: data.branch, worktreePath: task.worktreePath };
    if (!result.success) {
      runner.failTask(terminal);
      return { ...result, completion, runSlug };
    }
    runner.completeTask(terminal);
    try {
      const completed = runner.listAllTaskItems().find((item) => item.name === task.name);
      const retirement = retireClone({
        projectDir: projectCwd,
        task: completed ?? { name: task.name, branch: data.branch, worktreePath: task.worktreePath },
      });
      const language = resolveConfigValue(projectCwd, 'language');
      if (display?.outputMode !== 'silent') {
        if (retirement.outcome === 'kept' && retirement.location.verified) {
          info(getLabel('merge.prClonePreserved', language, { path: worktreePath }));
        } else {
          const line = keptCloneFirstLine(retirement, language);
          if (line !== undefined) info(line);
        }
      }
    } catch (cleanupError) {
      log.error('PR workflow clone retirement failed; the completed task retains its clone path', {
        prNumber: saved.pr_number, taskName: task.name, error: getErrorMessage(cleanupError),
      });
    }
    return { ...result, completion, runSlug };
  } catch (caught) {
    if (attemptSaved) return { success: false, merged: false, outcome: 'unresolved' };
    const error = caught instanceof TaskStoppedError ? caught
      : controller.signal.aborted ? controller.signal.reason : caught;
    const current = runner.listAllTaskItems().find((item) => item.name === task.name);
    if (current?.kind === 'running') {
      const saveFailure = (failure: unknown): GoalTaskResult => {
        const failureMessage = getErrorMessage(failure);
        const reason = sanitizeSensitiveText(workflowFailure !== undefined && workflowFailure !== failureMessage
          ? `${workflowFailure}; ${failureMessage}` : failureMessage);
        const completion: GoalTaskResult = {
          success: false,
          interrupted: failure instanceof TaskStoppedError || failure instanceof GoalPausedError,
          workflowResult: failure instanceof TaskStoppedError || failure instanceof GoalPausedError || failure instanceof GoalAbortedError
            || failure instanceof GoalNotAwaitingMergeError || mergeOutcome === 'unresolved' ? 'aborted' : 'completed', failureReason: reason, mergeOutcome,
          ...(failure instanceof GoalBranchSyncError ? { branchSynchronization: failure.result }
            : branchSynchronization === undefined ? {} : { branchSynchronization }),
        };
        runner.failTask({ task: runningTask, success: false, response: reason,
          ...(failure instanceof GoalAbortedError ? { failureRetryable: false } : {}),
          ...(publishesGoalCompletion === undefined ? {} : { completionPublicationPending: publishesGoalCompletion }),
          executionLog: [], startedAt, completedAt: new Date().toISOString(),
          branch: data.branch, worktreePath: task.worktreePath,
          completion });
        return completion;
      };
      try {
        const completion = saveFailure(error);
        if (error instanceof GoalPausedError && data.goal_id !== undefined) {
          return { success: false, merged: false, outcome: 'unresolved', completion, runSlug };
        }
      } catch (terminalError) {
        if (!(terminalError instanceof TaskStoppedError)) throw terminalError;
        saveFailure(terminalError);
        throw terminalError;
      }
    }
    throw error;
  } finally {
    monitor?.stop();
  }
}

async function runPrMergeWorkflow(
  request: PrWorkflowRequest, task: TaskInfo, runner: TaskRunner, runSlug: string,
  context: {
    readonly gateLease?: CloneGateLease; readonly runningExecutionId?: string; readonly savedExecutionId?: string;
    readonly isNewAttempt?: boolean;
    readonly saveAttemptFailure?: (failure: unknown) => void;
  } = {},
): Promise<PrMergeResult & { headSha?: string; failureReason?: string; cacciaGitHubTimedOut?: true; preparedPrHeadSha?: string }> {
  const { gateLease, runningExecutionId, savedExecutionId, isNewAttempt = false } = context;
  const saveAttemptFailure = context.saveAttemptFailure ?? (() => undefined);
  const provider = request.pullRequest === undefined ? getGitProvider() : new GitHubProvider(request.pullRequest);
  if (!provider.fetchPrDetails || !provider.fetchPrStatus) throw new Error('The VCS provider does not support PR merge workflow execution');
  const details = await provider.fetchPrDetails(request.prNumber, request.projectCwd, request.abortSignal);
  const data = task.data;
  if (data === null) throw new Error('Saved PR merge task has no data');
  assertSavedPrMergeIdentity(data, details, request.prNumber);
  const prContext = createPullRequestContext({
    source: 'pr_review', prNumber: request.prNumber, baseBranch: details.baseBranch,
    headBranch: details.headBranch, baseBranchSource: 'pull_request',
    baseDiffRef: toPullRequestBaseRef(details.baseBranch), headDiffRef: toLocalBranchRef(details.headBranch),
  });
  const cwd = task.worktreePath!;
  const isRetry = data.merge_clone_prepared === true;
  const baseUrl = await resolvePrMergeBaseRepositoryUrl(request.projectCwd, request.abortSignal, request.pullRequest);
  let replaced = false;
  if (isRetry) {
    assertReusableWorktreePath(request.projectCwd, cwd);
  } else if (existsSync(cwd)) {
    // #294: a new task, direct or manager, never replaces an occupied clone. Its creation proved
    // the planned path unused under the gate, so an occupied path is another execution's clone
    // or was left by an unknown one; both are kept and this attempt is saved as failed.
    if (savedExecutionId === undefined) {
      const occupied = new Error(`Planned PR merge clone path is occupied by another execution: ${cwd};`
        + ' the saved clone is kept for a manual check');
      saveAttemptFailure(occupied);
      return { success: false, merged: false, outcome: 'unresolved', failureReason: sanitizeSensitiveText(occupied.message) };
    }
    if (gateLease === undefined) {
      const ungated = new Error('PR merge clone replacement needs a clone gate; the saved clone is kept');
      saveAttemptFailure(ungated);
      return { success: false, merged: false, outcome: 'unresolved', failureReason: sanitizeSensitiveText(ungated.message) };
    }
    assertReusableWorktreePath(request.projectCwd, cwd);
    const prepared = await preparePrMergeCloneReplacement(prMergeClonePreparationInput(task, {
      projectCwd: request.projectCwd, abortSignal: request.abortSignal, prNumber: request.prNumber,
      cwd, headBranch: details.headBranch, baseBranch: details.baseBranch, headSha: details.headSha,
      ...(task.data?.merge_initial_head_sha === undefined ? {} : { initialHeadSha: task.data.merge_initial_head_sha }),
      headRepositoryUrl: details.headRepositoryUrl, headRepositoryPushUrls: details.headRepositoryPushUrls,
      baseRepositoryUrl: baseUrl, baseDiffRef: prContext.baseDiffRef!,
      ...(gateLease === undefined ? {} : { gateLease }),
      ...(runningExecutionId === undefined ? {} : { recordExecutionId: runningExecutionId }),
      // #294: a new task was created with no swap record, so only that empty record stands in for
      // "no swap saved yet"; the swap it performs then writes its own operation ID.
      ...(isNewAttempt ? { freshOperationId: '' } : {}),
      // #294: only a saved task that continues its earlier attempt may replace its clone. A new
      // direct or manager run never does; its gate-checked creation proved the planned path unused.
      allowReplacement: isRetry || savedExecutionId !== undefined,
      readPreparedRecord: () => {
        const savedSwap = runner.readPrMergeCloneSwapRecord(task.name);
        return { prepared: savedSwap?.prepared, operationId: savedSwap?.operationId };
      },
      recordPreparedForOperation: (operationId: string) => {
        // #294: a new run may replace only the empty record it was created with; a prepared value
        // of another attempt is never overwritten, and its own running attempt is required either way.
        const ownFreshId = isNewAttempt;
        return runner.recordPrMergeClonePreparedForOperation(task.name, {
          operationId, prNumber: request.prNumber, cwd,
          ...(runningExecutionId === undefined ? {} : { executionId: runningExecutionId }),
          ...(ownFreshId ? { swapIntentOperationId: '' } : {}),
        });
      },
      // The prepared write and its read-back are durable only after the store file and its parent
      // are synced; a place that cannot sync them keeps the old clone.
      syncPreparedRecord: () => runner.syncTaskStoreFile(),
    }));
    if (prepared.outcome === 'unfinished') {
      return { success: false, merged: false, outcome: 'unresolved', failureReason: sanitizeSensitiveText(prepared.report) };
    }
    if (prepared.outcome === 'held') {
      log.info('PR merge clone kept without replacement', { prNumber: request.prNumber, reason: prepared.reason });
      throw new Error(prepared.reason);
    }
    replaced = true;
  }
  if (!replaced && !isRetry) {
    mkdirSync(dirname(cwd), { recursive: true });
    await cloneAndIsolateAbortable(request.projectCwd, cwd, undefined, request.abortSignal);
  }
  const gitSafety = resolveConfigValue(request.projectCwd, 'allowGitHooks');
  const allowGitFilters = resolveConfigValue(request.projectCwd, 'allowGitFilters');
  const env = await buildSafeGitEnvironment(cwd, {
    allowGitHooks: gitSafety, allowGitFilters: false,
  });
  const git = (args: string[]) => runGitCommandAbortable(cwd, args, request.abortSignal, env);
  const cloneGit = await createPrCloneGitOperations({
    cwd,
    headRepositoryUrl: details.headRepositoryUrl, headRepositoryPushUrls: details.headRepositoryPushUrls,
    baseRepositoryUrl: baseUrl, allowGitHooks: gitSafety,
    allowGitFilters, abortSignal: request.abortSignal,
  });
  const headRef = toLocalBranchRef(details.headBranch);
  if (!isRetry) {
    // A replaced clone already carries the remotes, fetch and checkout of its verified candidate.
    if (!replaced) {
      await git(['remote', 'add', 'origin', cloneGit.headRepositoryUrl]);
      for (const url of cloneGit.headRepositoryPushUrls) {
        await git(['remote', 'set-url', '--add', '--push', 'origin', url]);
      }
      await cloneGit.operations.fetch('origin', headRef);
      await git(['checkout', '-B', details.headBranch, 'FETCH_HEAD']);
      await git(['remote', 'add', 'base', cloneGit.baseRepositoryUrl]);
      await cloneGit.operations.fetch('base', `${toLocalBranchRef(details.baseBranch)}:${prContext.baseDiffRef}`);
    }
  } else {
    const branch = (await git(['symbolic-ref', '--short', 'HEAD'])).stdout.trim();
    // Compare the configured identities before Git applies transport URL rewrites.
    const originUrl = (await git(['config', '--get', 'remote.origin.url'])).stdout.trim();
    const baseRemoteUrl = (await git(['config', '--get', 'remote.base.url'])).stdout.trim();
    assertPrMergeCloneIdentity(
      { branch, originUrl, baseUrl: baseRemoteUrl },
      { branch: details.headBranch, originUrl: cloneGit.headRepositoryUrl, baseUrl: cloneGit.baseRepositoryUrl },
    );
  }
  const headSha = isRetry
    ? await synchronizeRetryPrHead({
      projectCwd: request.projectCwd, cwd, headSha: details.headSha, headRef,
      knownRemoteHeadSha: data.merge_known_remote_head_sha ?? data.merge_pushed_head_sha ?? data.merge_initial_head_sha!,
      isFork: !details.sameRepository,
      operations: cloneGit.operations, environment: env, abortSignal: request.abortSignal,
    })
    : (await git(['rev-parse', 'HEAD'])).stdout.trim();
  if (!isRetry && headSha !== details.headSha) throw new Error('PR head changed since clone preparation');
  if (!isRetry && !replaced) {
    // #294: the first clone is prepared only after the fetch and checkout it depends on, recorded
    // against this running attempt under the gate this entry holds.
    if (gateLease === undefined) throw new Error('PR merge clone preparation needs a clone gate');
    runner.recordPrMergeClonePrepared(task.name);
  } else if (isRetry) runner.recordPrMergeKnownRemoteHead(task.name, details.headSha);
  if (!details.sameRepository) {
    const check = await checkForkThreats({
      cwd, projectCwd: request.projectCwd, baseRef: prContext.baseDiffRef!,
      maxDiffBytes: request.settings.threatCheckMaxDiffBytes, abortSignal: request.abortSignal,
    });
    request.abortSignal?.throwIfAborted();
    if (!check.passed) {
      const comment = provider.commentOnPr(request.prNumber, toPublicThreatCheckComment(check.comment), request.projectCwd);
      if (!comment.success) throw new Error(comment.error);
      return { success: false, merged: false, outcome: 'unresolved' };
    }
  }
  if (task.taskDir === undefined) throw new Error('PR merge task is missing taskDir');
  const taskSpec = resolveTaskSpecForExecution(
    request.projectCwd, cwd, task.taskDir, runSlug, buildRunPaths(request.projectCwd, runSlug),
  );
  if (isRetry) {
    const latest = await provider.fetchPrDetails(request.prNumber, request.projectCwd, request.abortSignal);
    assertSavedPrMergeIdentity(data, latest, request.prNumber);
    if (latest.headSha !== details.headSha) throw new Error('PR head changed during retry synchronization');
  }
  const reusePreparedHead = data.goal_id !== undefined && data.merge_until === 'merge'
    && request.workflow === DEFAULT_PR_MERGE_WORKFLOW && request.pullRequest !== undefined
    && headSha === details.headSha && runner.hasPreparedPrHead({
      goalId: data.goal_id, prNumber: request.prNumber, prUrl: request.pullRequest.url,
      headBranch: details.headBranch, baseBranch: details.baseBranch, headSha,
    }) && (!isRetry || (await git(['status', '--porcelain=v1', '--untracked-files=all'])).stdout === '');
  const result = await runWorkflowExecution({
    ...request.display,
    eventSink: (event) => {
      if (event.type === 'progress' && event.level === 'warn') {
        return request.display?.eventSink?.(event);
      }
    },
    cwd, projectCwd: request.projectCwd,
    workflowIdentifier: isWorkflowPath(request.workflow)
      ? request.workflow.startsWith('~')
        ? resolve(homedir(), request.workflow.slice(1).replace(/^\//u, ''))
        : resolve(request.projectCwd, request.workflow)
      : request.workflow,
    task: taskSpec.taskPrompt,
    ...(data.goal_id === undefined ? {} : { goalId: data.goal_id }),
    taskSpec,
    reportDirName: runSlug,
    ...(data.start_step === undefined ? {} : { startStep: data.start_step }),
    ...(data.retry_note === undefined ? {} : { retryNote: data.retry_note }),
    ...(data.resume_point === undefined ? {} : { resumePoint: data.resume_point }),
    ...(data.restart_point === undefined ? {} : { restartPoint: data.restart_point }),
    ...(data.source_resume_point === undefined ? {} : { sourceResumePoint: data.source_resume_point }),
    ...(task.resumeMode === undefined ? {} : { resumeSource: {
      ...(task.sourceRunSlug === undefined ? {} : { sourceRunSlug: task.sourceRunSlug }),
      resumeMode: task.resumeMode,
    } }),
    prContext, prExecutionContext: {
      prNumber: request.prNumber, headBranch: details.headBranch, baseBranch: details.baseBranch,
      ...(request.pullRequest === undefined ? {} : { prUrl: request.pullRequest.url }),
      headSha,
      headRepositoryUrl: cloneGit.headRepositoryUrl, headRepositoryPushUrls: cloneGit.headRepositoryPushUrls,
      ...(reusePreparedHead ? { preparedHeadSha: headSha } : {}),
      preserveConflictState: true,
      preserveHeadBranch: data.goal_id !== undefined,
      mergeConcurrency: request.settings.concurrency,
      threatCheckMaxDiffBytes: request.settings.threatCheckMaxDiffBytes,
    },
    prGitOperations: cloneGit.operations,
    cacciaExecutionSource: 'merge',
    prMergePushRecorder: {
      record: (pushedHeadSha, previousRemoteHeadSha) =>
        runner.recordPrMergePushedHead(task.name, pushedHeadSha, previousRemoteHeadSha, 'caccia'),
    },
    mergeMethod: request.settings.method, abortSignal: request.abortSignal,
    runPathsDirectory: join(request.projectCwd, '.takt', 'runs'),
    skipWorktreeRuntimeProtection: true,
  }, ...(request.pullRequest === undefined ? [] : [{ gitProvider: provider }]));
  if (!result.success) log.error('PR workflow failed', { prNumber: request.prNumber });
  if (!result.success && result.cacciaGitHubTimedOut) {
    return { success: false, merged: false, outcome: 'unresolved', cacciaGitHubTimedOut: true,
      ...(result.reason === undefined ? {} : { failureReason: sanitizeSensitiveText(result.reason) }) };
  }
  const { merged, headSha: publishedHeadSha } = await provider.fetchPrStatus(request.prNumber, request.projectCwd,
    { signal: request.abortSignal });
  const preparedPrHeadSha = data.goal_id !== undefined && data.merge_until === 'prepare' && result.success && !merged
    && result.preparedPrHeadSha === publishedHeadSha ? result.preparedPrHeadSha : undefined;
  return { success: result.success, merged, headSha: publishedHeadSha,
    ...(preparedPrHeadSha === undefined ? {} : { preparedPrHeadSha }),
    ...(!result.success && result.reason !== undefined ? { failureReason: sanitizeSensitiveText(result.reason) } : {}),
    outcome: result.success ? (merged ? 'merged' : 'prepared') : 'unresolved' };
}

export async function runMerge(
  options: MergeOptions,
  dependencies: MergeDependencies = {
    listOpenPrNumbers: (cwd) => {
      const provider = getGitProvider();
      if (!provider.listOpenPrNumbers || !provider.fetchPrListItem) {
        throw new Error('The VCS provider does not support bulk PR merge workflow execution');
      }
      return provider.listOpenPrNumbers(cwd);
    },
    fetchPrListItem: (prNumber, cwd) => {
      const provider = getGitProvider();
      if (!provider.fetchPrListItem) {
        throw new Error('The VCS provider does not support bulk PR merge workflow execution');
      }
      return provider.fetchPrListItem(prNumber, cwd);
    },
    executePrWorkflow,
  },
): Promise<{ processedCount: number; mergedCount: number; preparedCount: number; exitCode: number }> {
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error('Merge concurrency must be a positive integer');
  }
  if (options.prNumber !== undefined && (!Number.isSafeInteger(options.prNumber) || options.prNumber < 1)) {
    throw new Error('PR number must be a positive safe integer');
  }
  const cliConditions = options.where !== undefined || options.includeDraft !== undefined || options.includeForks !== undefined;
  const where = { ...(cliConditions ? options.where : options.settings.where) };
  const includeDraft = cliConditions ? options.includeDraft === true : options.settings.includeDraft;
  const includeForks = cliConditions ? options.includeForks === true : options.settings.includeForks;
  let numbers = options.prNumber !== undefined ? [options.prNumber]
    : dependencies.listOpenPrNumbers(options.projectCwd);
  const matchesSelectionConditions = (pr: PrListItem): boolean => (includeDraft || !pr.draft)
    && (includeForks || pr.same_repository === true) && matchesPrWhere(pr, where);
  const selectionText = options.prNumber === undefined ? options.selectionText : undefined;
  if (selectionText !== undefined) {
    const results: PrSelectionResult[] = [];
    for (const prNumber of numbers) {
      options.abortSignal?.throwIfAborted();
      const pr = dependencies.fetchPrListItem(prNumber, options.projectCwd);
      if (pr === undefined || !matchesSelectionConditions(pr)) continue;
      results.push(await selectPullRequest(pr, selectionText, options.projectCwd,
        getGitProvider(), options.abortSignal));
    }
    numbers = results.filter((result) => result.selected).map((result) => result.number);

    const eligibleNumbers: number[] = [];
    for (const prNumber of numbers) {
      options.abortSignal?.throwIfAborted();
      const pr = dependencies.fetchPrListItem(prNumber, options.projectCwd);
      if (pr !== undefined && matchesSelectionConditions(pr)) eligibleNumbers.push(prNumber);
    }
    numbers = eligibleNumbers;
    const eligibleNumberSet = new Set(eligibleNumbers);
    options.onSelectionResult?.(results.map((result) => ({
      ...result,
      selected: result.selected && eligibleNumberSet.has(result.number),
    })));
  }
  const workflow = options.workflow ?? options.settings.workflow;
  const running = new Set<Promise<void>>();
  let notifyCompletion: (() => void) | undefined;
  let processedCount = 0;
  let mergedCount = 0;
  let successCount = 0;
  let preparedCount = 0;

  const execute = async (prNumber: number): Promise<void> => {
    try {
      const result = await dependencies.executePrWorkflow({
        projectCwd: options.projectCwd, prNumber,
        settings: { ...options.settings, concurrency: options.concurrency },
        ...(options.pullRequest === undefined ? {} : { pullRequest: options.pullRequest }),
        workflow, abortSignal: options.abortSignal,
        display: options.display,
        parentTaskName: options.parentTaskName,
      });
      if (result.merged) mergedCount += 1;
      if (result.success) successCount += 1;
      if (result.outcome === 'prepared') preparedCount += 1;
    } catch (error) {
      log.error('PR merge workflow failed', { prNumber, error: getErrorMessage(error) });
    }
    processedCount += 1;
  };

  try {
    for (const prNumber of numbers) {
      if (options.prNumber === undefined && selectionText === undefined) {
        let pr: PrListItem | undefined;
        try {
          pr = dependencies.fetchPrListItem(prNumber, options.projectCwd);
        } catch (error) {
          log.error('PR details could not be fetched', { prNumber, error: getErrorMessage(error) });
          processedCount += 1;
          continue;
        }
        if (pr === undefined || !matchesSelectionConditions(pr)) continue;
      }
      const execution = execute(prNumber).finally(() => {
        running.delete(execution);
        notifyCompletion?.();
      });
      running.add(execution);
      if (running.size >= options.concurrency) {
        await new Promise<void>((resolve) => { notifyCompletion = resolve; });
        notifyCompletion = undefined;
      }
    }
  } finally {
    await Promise.all(running);
  }
  return { processedCount, mergedCount, preparedCount, exitCode: successCount === processedCount ? 0 : 1 };
}

export async function runLinkedMergeSafely(
  projectCwd: string,
  prUrl: string,
  abortSignal?: AbortSignal,
  display?: MergeDisplayOptions,
  parentTaskName?: string,
): Promise<void> {
  try {
    const settings = resolveMergeSettings(resolveConfigValue(projectCwd, 'merge'));
    if (!settings.autoStart) return;
    if ((resolveConfigValue(projectCwd, 'vcsProvider') ?? detectVcsProvider(projectCwd) ?? 'github') !== 'github') return;
    const pullRequest = parseGitHubPullRequestTarget(prUrl);
    const result = await runMerge({
      projectCwd, prNumber: pullRequest.number, pullRequest, settings, concurrency: settings.concurrency, abortSignal, display, parentTaskName,
    });
    if (result.exitCode !== 0) log.error('Linked merge workflow left the PR unmerged', { prUrl });
  } catch (error) {
    log.error('Linked merge workflow failed', { prUrl, error: getErrorMessage(error) });
  }
}
