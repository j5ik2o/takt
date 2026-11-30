import { resolveMergeSettings } from './settings.js';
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
  acquireCloneGateForPath, outsideManagedCloneBoundary, withCloneGate, type CloneGateLease,
} from './clone-swap-gate.js';
import { preparePrMergeCloneReplacement } from './pr-merge-clone-preparation.js';
import { prMergeClonePreparationInput } from './prepare-clone-swap.js';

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
  const plan = await planPrMergeTask(request);
  // #294: a planned path has no saved clone yet; its gate serialises the claim of this entry with
  // every other execution of the same clone path.
  const gate = await acquirePlannedCloneGate(request.projectCwd, plan);
  try {
    const task = await createPrMergeTask(request, runner, undefined, plan);
    // `takt merge` runs the saved merge task without the queue's completion path, so it attaches the hook itself.
    let failure: unknown;
    // #294: the execution takes the gate again with the lease this entry holds; the outermost
    // release is this entry's.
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
  const gate = await acquireCloneGateForPath(projectCwd, plan.worktreePath);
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
  const current = runner.listAllTaskItems().find((item) => item.name === task.name);
  if (current?.kind !== 'running') return;
  const reason = sanitizeSensitiveText(getErrorMessage(failure));
  try {
    runner.failTask({ task, success: false, response: reason, executionLog: [],
      startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), branch: task.data?.branch,
      worktreePath: task.worktreePath });
  } catch (saveError) {
    try {
      log.error('Direct PR merge failure could not be saved', { taskName: task.name, error: getErrorMessage(saveError) });
    } catch {
      // A logger must not hide the attempt that is already saved as failed.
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
  // The planned path is separate from any existing clone; the gate only orders the queue write.
  const gate = await acquireCloneGateForPath(request.projectCwd, plan.worktreePath);
  if (gate.outcome !== 'acquired') throw new Error(`PR merge clone gate is unavailable: ${gate.reason}`);
  try {
    return await createPrMergeTask(request, runner, goal, plan);
  } finally {
    await gate.release();
  }
}

interface PlannedPrMergeTask {
  readonly details: Awaited<ReturnType<NonNullable<ReturnType<typeof getGitProvider>['fetchPrDetails']>>>;
  readonly worktreePath: string;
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
  mkdirSync(cloneBase, { recursive: true });
  const worktreePath = createTaskClonePath(cloneBase, new Date().toISOString().replace(/[-:.]/gu, '').slice(0, 13),
    undefined, `merge-pr-${request.prNumber}`);
  return { details, worktreePath };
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
  // #294: a saved swap keeps its operation ID only while the prepared flag stays true.
  if (data.merge_clone_prepared !== true && data.merge_clone_prepared_operation_id !== undefined) {
    throw new Error(`Task ${task.name} saves a clone swap operation without its prepared flag;`
      + ' the old and new clone copies are kept for a manual check');
  }
  if (cloneGateLease !== undefined) {
    return withCloneGate({ projectCwd, key: cloneGateLease.key, held: cloneGateLease }, () =>
      executePersistedPrMergeTaskInScope(task, runner, projectCwd, abortSignal, display,
        publishesGoalCompletion, cloneGateLease));
  }
  // Only a saved clone inside the managed boundary owns a gate; any other path keeps its checks.
  const gate = outsideManagedCloneBoundary(projectCwd, task.worktreePath)
    ? undefined : await acquireCloneGateForPath(projectCwd, task.worktreePath);
  if (gate !== undefined && gate.outcome !== 'acquired') {
    throw new Error(`PR merge clone gate is unavailable: ${gate.reason}`);
  }
  try {
    return await executePersistedPrMergeTaskInScope(task, runner, projectCwd, abortSignal, display,
      publishesGoalCompletion, gate?.outcome === 'acquired' ? gate.lease : undefined);
  } finally {
    if (gate?.outcome === 'acquired') await gate.release();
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
  const runningTask = runner.updateRunningTaskExecution(task.name, {
    runSlug, worktreePath: task.worktreePath, branch: data.branch,
  });
  const controller = new AbortController();
  const signal = runningTask.executionId === undefined ? abortSignal
    : abortSignal === undefined ? controller.signal : AbortSignal.any([abortSignal, controller.signal]);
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
      ...(runningTask.executionId === undefined ? {} : { runningExecutionId: runningTask.executionId }) }).then(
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
  context: { readonly gateLease?: CloneGateLease; readonly runningExecutionId?: string } = {},
): Promise<PrMergeResult & { headSha?: string; failureReason?: string; cacciaGitHubTimedOut?: true }> {
  const { gateLease, runningExecutionId } = context;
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
  let swap: { readonly git: Awaited<ReturnType<typeof createPrCloneGitOperations>> } | undefined;
  if (isRetry) {
    assertReusableWorktreePath(request.projectCwd, cwd);
  } else if (existsSync(cwd)) {
    assertReusableWorktreePath(request.projectCwd, cwd);
    const prepared = await preparePrMergeCloneReplacement(prMergeClonePreparationInput(task, {
      projectCwd: request.projectCwd, abortSignal: request.abortSignal, prNumber: request.prNumber,
      cwd, headBranch: details.headBranch, baseBranch: details.baseBranch, headSha: details.headSha,
      headRepositoryUrl: details.headRepositoryUrl, headRepositoryPushUrls: details.headRepositoryPushUrls,
      baseRepositoryUrl: baseUrl, baseDiffRef: prContext.baseDiffRef!,
      ...(gateLease === undefined ? {} : { gateLease }),
      ...(runningExecutionId === undefined ? {} : { recordExecutionId: runningExecutionId }),
      allowReplacement: isRetry || !data.merge_clone_prepared,
      readPreparedRecord: () => {
        const savedSwap = runner.readPrMergeCloneSwapRecord(task.name);
        return { prepared: savedSwap?.prepared, operationId: savedSwap?.operationId };
      },
      recordPreparedForOperation: (operationId: string) =>
        runner.recordPrMergeClonePreparedForOperation(task.name, {
          operationId, prNumber: request.prNumber, cwd,
          ...(runningExecutionId === undefined ? {} : { executionId: runningExecutionId }),
        }),
    }));
    if (prepared.outcome === 'unfinished') {
      return { success: false, merged: false, outcome: 'unresolved', failureReason: sanitizeSensitiveText(prepared.report) };
    }
    if (prepared.outcome === 'held') {
      log.info('PR merge clone kept without replacement', { prNumber: request.prNumber, reason: prepared.reason });
      throw new Error(prepared.reason);
    }
    swap = { git: prepared.git };
  }
  if (swap === undefined && !isRetry) {
    mkdirSync(dirname(cwd), { recursive: true });
    await cloneAndIsolateAbortable(request.projectCwd, cwd, undefined, request.abortSignal);
  }
  const gitSafety = resolveConfigValue(request.projectCwd, 'allowGitHooks');
  const allowGitFilters = resolveConfigValue(request.projectCwd, 'allowGitFilters');
  const env = await buildSafeGitEnvironment(cwd, {
    allowGitHooks: gitSafety, allowGitFilters: false,
  });
  const git = (args: string[]) => runGitCommandAbortable(cwd, args, request.abortSignal, env);
  const cloneGit = swap?.git ?? await createPrCloneGitOperations({
    cwd,
    headRepositoryUrl: details.headRepositoryUrl, headRepositoryPushUrls: details.headRepositoryPushUrls,
    baseRepositoryUrl: baseUrl, allowGitHooks: gitSafety,
    allowGitFilters, abortSignal: request.abortSignal,
  });
  const headRef = toLocalBranchRef(details.headBranch);
  if (!isRetry) {
    // A replaced clone already carries the remotes, fetch and checkout of its verified candidate.
    if (swap === undefined) {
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
  if (!isRetry && swap === undefined) runner.recordPrMergeClonePrepared(task.name);
  else if (isRetry) runner.recordPrMergeKnownRemoteHead(task.name, details.headSha);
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
  return { success: result.success, merged, headSha: publishedHeadSha,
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
