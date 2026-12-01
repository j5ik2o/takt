import { TaskRunner } from '../../task/index.js';
import { resolveCommandInput } from './system-command-input.js';
import { getGitProvider } from '../../git/index.js';
import { commitAndPushEffect } from './system-pr-code-effects.js';
import type {
  WorkflowEffect,
  WorkflowState,
  WorkflowSystemInput,
} from '../../../core/models/types.js';
import type {
  SystemStepInputResolutionContext,
  SystemStepServices,
  SystemStepServicesOptions,
} from '../../../core/workflow/system/system-step-services.js';
import { validateSystemEffectPayload } from '../../../core/workflow/system/system-step-effect-runner.js';
import { resolveWorkflowStateReference } from '../../../core/workflow/state/workflow-state-access.js';
import { CI_RECOVERY_STOPPED_MISSING_EVIDENCE } from '../../../core/workflow/engine/system-step-reference-guard.js';
import { hasCurrentEvidenceContract, hasInvestigationSummary } from './ci-recovery-resume.js';
import {
  withholdCiRecoveryAction,
  beginCiRecoveryRun,
  ciRecoveryOperationId,
  provenPushReceipt,
  readCiRecoveryLedgerForResume,
  recordCiRecoveryPushReceipt,
  reserveCiRecoveryOperation,
  settleCiRecoveryOperation,
} from './ci-recovery-ledger.js';
import {
  fetchExistingPr,
  fetchIssueContext,
  fetchPrContext,
  resolveCurrentBranch,
} from './system-git-context.js';
import {
  commentPrEffect,
  closePrEffect,
  mergePrEffect,
} from './system-pr-effects.js';
import { enqueueTaskEffect } from './system-enqueue-effect.js';
import { resolveConflictsWithAiEffect, syncWithRootEffect } from './system-sync-effects.js';
import { resolveIssueListInput, resolveIssueSelectionInput } from './system-issue-input-resolver.js';
import { resolvePrListInput, resolvePrSelectionInput } from './system-pr-input-resolver.js';
import { prCiStatusOptions, resolvePrCiFailure, rerunCiEffect } from './system-pr-ci.js';

const CI_FIX_PUSH_STEP = 'push_ci_fix';
const CI_INVESTIGATION_STEP = 'investigate_ci';

function listQueueTasks(projectCwd: string) {
  return new TaskRunner(projectCwd).listAllTaskItems();
}

function buildTaskQueueContext(tasks: ReturnType<typeof listQueueTasks>) {
  const counts = {
    pending_count: 0,
    running_count: 0,
    completed_count: 0,
    failed_count: 0,
    exceeded_count: 0,
    pr_failed_count: 0,
  };

  for (const task of tasks) {
    const key = `${task.kind}_count` as keyof typeof counts;
    if (key in counts) {
      counts[key] += 1;
    }
  }

  return {
    exists: tasks.length > 0,
    total_count: tasks.length,
    ...counts,
    items: tasks.map((task) => ({
      task_name: task.name,
      kind: task.kind,
      issue: task.issueNumber,
      pr: task.prNumber,
    })),
  };
}

function resolveTaskQueueInput(
  input: Extract<WorkflowSystemInput, { type: 'task_queue_context' }>,
  options: SystemStepServicesOptions,
) {
  const tasks = listQueueTasks(options.projectCwd);
  if (input.exclude_current_task !== true) {
    return buildTaskQueueContext(tasks);
  }

  const runSlug = options.taskContext?.runSlug;
  if (!runSlug) {
    throw new Error('task_queue_context.exclude_current_task requires current task run slug');
  }

  return buildTaskQueueContext(tasks.filter((task) => task.runSlug !== runSlug));
}

function resolveInput(
  options: SystemStepServicesOptions,
  input: WorkflowSystemInput,
  state?: WorkflowState,
  stepName?: string,
  resolutionContext?: SystemStepInputResolutionContext,
): unknown {
  switch (input.type) {
    case 'command':
      if (state === undefined) throw new Error('Command system input requires workflow state');
      return resolveCommandInput(input, options, state);
    case 'pr_status': {
      const context = options.prExecutionContext;
      if (!context) throw new Error('pr_status requires PR execution context');
      const provider = options.gitProvider ?? getGitProvider();
      if (!provider.fetchPrStatus) throw new Error('PR status is not supported by this Git provider');
      const status = provider.fetchPrStatus(context.prNumber, options.projectCwd,
        prCiStatusOptions(input, state, resolutionContext?.prStatusFetchOptions ?? { signal: options.abortSignal }));
      return status.then((value) => ({ ...value,
        rerunHeadChanged: value.ci.rerunHeadChange !== undefined,
        rerunHeadChangeReason: value.ci.rerunHeadChange?.reason ?? '',
      }));
    }
    case 'pr_ci_failure':
      return resolvePrCiFailure(options, input, state,
        resolutionContext?.prStatusFetchOptions ?? { signal: options.abortSignal });
    case 'task_context':
      return options.task.length > 0
        ? { exists: true, body: options.task }
        : { exists: false };
    case 'branch_context': {
      const resolvedBranch = resolveCurrentBranch(options.cwd);
      if (resolvedBranch.error) {
        throw new Error(`Failed to resolve current branch: ${resolvedBranch.error}`);
      }
      return resolvedBranch.branch ? { exists: true, name: resolvedBranch.branch } : { exists: false };
    }
    case 'pr_context': {
      if (options.prExecutionContext) {
        const pr = fetchPrContext(options.projectCwd, options.prExecutionContext.prNumber, options.gitProvider);
        return { exists: true, number: pr.number, url: pr.url, branch: pr.headRefName,
          baseBranch: pr.baseRefName, title: pr.title, body: pr.body };
      }
      const resolvedBranch = resolveCurrentBranch(options.cwd);
      if (resolvedBranch.error) {
        throw new Error(`Failed to resolve current branch: ${resolvedBranch.error}`);
      }
      if (!resolvedBranch.branch) {
        return { exists: false };
      }
      const existingPr = fetchExistingPr(options.projectCwd, resolvedBranch.branch, options.gitProvider);
      if (!existingPr) {
        return { exists: false, branch: resolvedBranch.branch };
      }
      const pr = fetchPrContext(options.projectCwd, existingPr.number, options.gitProvider);
      return {
        exists: true,
        number: pr.number,
        url: pr.url,
        branch: pr.headRefName,
        baseBranch: pr.baseRefName,
        title: pr.title,
        body: pr.body,
      };
    }
    case 'issue_context': {
      const issueNumber = options.taskContext?.issueNumber;
      if (issueNumber == null) {
        return { exists: false };
      }
      const issue = fetchIssueContext(options.projectCwd, issueNumber, options.gitProvider);
      return {
        exists: true,
        number: issue.number,
        title: issue.title,
        body: issue.body,
        labels: issue.labels,
        comments: issue.comments,
      };
    }
    case 'task_queue_context': {
      return resolveTaskQueueInput(input, options);
    }
    case 'issue_list':
      return resolveIssueListInput(input, options.projectCwd, options.gitProvider, resolutionContext);
    case 'issue_selection':
      return resolveIssueSelectionInput(
        input,
        options.projectCwd,
        options.gitProvider,
        state,
        stepName,
        resolutionContext,
      );
    case 'pr_list':
      return resolvePrListInput(input, options.projectCwd, options.gitProvider, resolutionContext);
    case 'pr_selection':
      return resolvePrSelectionInput(
        input,
        options.projectCwd,
        options.gitProvider,
        state,
        stepName,
        resolutionContext,
      );
  }
}

/**
 * #292: in a run resumed from saved results, a stop comment must not be posted with a reference that only the
 * missing steps would have provided. The engine's missing-reference check already ends such a run before this
 * point; this keeps a direct effect call from interpolating an absent restored value into the comment.
 */
function assertStopCommentReferences(
  effect: WorkflowEffect,
  state: WorkflowState,
  options: SystemStepServicesOptions,
): void {
  if (effect.type !== 'comment_pr' || options.ciRecoveryResume?.startStep === undefined) return;
  if (typeof effect.body !== 'string') return;
  const references = [...effect.body.matchAll(/\{(context|structured):([^}]+)\}/g)].map(([, root, path]) =>
    `${root}.${path!.replace(/:/g, '.')}`);
  const missing = references.some((reference) => {
    try {
      resolveWorkflowStateReference(reference, state);
      return false;
    } catch {
      return true;
    }
  });
  if (missing) throw new Error(CI_RECOVERY_STOPPED_MISSING_EVIDENCE);
}

/**
 * #292: `push_ci_fix` re-applies the clone's fix, so it may only restart when this run can prove the recovery
 * left no unconfirmed action. A saved run that recorded no fix push cannot be distinguished from one whose
 * reservation is unknown, so a direct restart stops before `commit_and_push`. A confirmed round is re-pushed.
 */
async function assertCiPushRestartAllowed(
  effect: WorkflowEffect,
  payload: Record<string, unknown>,
  state: WorkflowState,
  options: SystemStepServicesOptions,
): Promise<void> {
  const resume = options.ciRecoveryResume;
  if (effect.type !== 'commit_and_push' || resume?.startStep !== 'push_ci_fix') return;
  const modifier = resume.sourceWorkflow?.steps.find((candidate) => candidate.name === 'collect_ci_failure');
  if (!modifier?.systemInputs?.some((input) => input.type === 'pr_ci_failure')) return;
  if (!hasCurrentEvidenceContract(modifier, state) || !hasInvestigationSummary(state)) {
    throw new Error(CI_RECOVERY_STOPPED_MISSING_EVIDENCE);
  }
  if ((state.stepIterations.get('push_ci_fix') ?? 0) === 0) {
    throw new Error('CI fix push cannot restart: the recovery has no confirmed action to continue from');
  }
  // #292: a fix pushed under this same recovery run reconciles from its terminal record; an unconfirmed or
  // foreign record still stops before `commit_and_push`. A run outside this recovery is never affected.
  if (options.runPaths === undefined) {
    throw new Error('CI fix push cannot restart: the recovery trial record is unavailable');
  }
  const ledger = await readCiRecoveryLedgerForResume({ runPaths: options.runPaths, recoveryRunId: options.runPaths.slug });
  // A reference-only target resolves to the canonical record under the same recovery id; no target may open its own.
  if (ledger === undefined) {
    throw new Error('CI fix push cannot restart: no recovery trial record for this run');
  }
  const requestedHeadSha = typeof payload.headSha === 'string' ? payload.headSha : options.prExecutionContext?.headSha;
  const matchedFix = requestedHeadSha !== undefined
    ? [...ledger.record.operations].reverse().find((operation) => operation.kind === 'fix' && operation.headSha === requestedHeadSha)
    : [...ledger.record.operations].reverse().find((operation) => operation.kind === 'fix');
  const headSha = matchedFix?.headSha;
  if (headSha === undefined) {
    throw new Error('CI fix push cannot restart: the recovery has no fix operation to continue from');
  }
  // A `confirmed` fix alone cannot tell "push never sent" from "push already applied", so the restart needs the
  // new-format delivery receipt bound to that fix and HEAD. Without it the run stops before any Git action.
  const receipt = provenPushReceipt(ledger.record, headSha);
  if (receipt === undefined) {
    throw new Error('CI fix push cannot restart: the recovery action result is not confirmed');
  }
  if (receipt.status !== 'confirmed') {
    throw new Error(`CI fix push cannot restart: the recovery action result is not confirmed (${receipt.status})`);
  }
}

/**
 * #292: the fix slot is consumed before the editable `fix_ci` agent starts (see the engine's
 * `ciRecoveryReserveFix`); completion, review and push add nothing. The `push_ci_fix` boundary confirms that
 * reservation once the push succeeds. A run that never went through the guarded agent start (an old copy or a
 * direct effect call) holds no reservation yet, so this boundary consumes the slot once before pushing — it
 * never adds a second one when the engine already reserved it.
 */
async function commitAndPushWithFixReservation(
  options: SystemStepServicesOptions,
  effect: WorkflowEffect,
  payload: Record<string, unknown>,
  state: WorkflowState,
): Promise<Record<string, unknown>> {
  const isCiFixPush = effect.type === 'commit_and_push' && state.currentStep === CI_FIX_PUSH_STEP
    && state.structuredOutputs.has(CI_INVESTIGATION_STEP);
  // An ordinary `push` step, or any non-CI-fix commit, keeps its existing contract and never touches the ledger.
  if (!isCiFixPush) {
    return commitAndPushEffect(options, payload as Parameters<typeof commitAndPushEffect>[1]);
  }
  // #292: the managed CI-fix push needs its trial record; a managed run that cannot open one must not push.
  if (options.runPaths === undefined) {
    throw new Error('CI fix push requires the recovery trial record of this run');
  }
  // A target the canonical lineage selected must not open a fresh ledger before pushing when its reference is gone.
  const gate = await withholdCiRecoveryAction({ runPaths: options.runPaths, recoveryRunId: options.runPaths.slug });
  if (gate !== undefined && 'stop' in gate) throw new Error(gate.stop);
  const context = options.prExecutionContext;
  const headSha = typeof payload.headSha === 'string' ? payload.headSha : context?.headSha;
  if (context === undefined || headSha === undefined) {
    throw new Error('CI fix push requires the PR execution context');
  }
  const record = await beginCiRecoveryRun({
    runPaths: options.runPaths, recoveryRunId: options.runPaths.slug,
    repository: context.headRepositoryUrl, prNumber: context.prNumber,
  });
  let fixOperation = [...record.operations].reverse()
    .find((operation) => operation.kind === 'fix' && operation.headSha === headSha);
  if (fixOperation === undefined) {
    const operationId = ciRecoveryOperationId({ recoveryRunId: record.recoveryRunId, kind: 'fix',
      generation: record.generation, headSha });
    const reservation = await reserveCiRecoveryOperation({
      runPaths: options.runPaths, recoveryRunId: record.recoveryRunId, kind: 'fix',
      generation: record.generation, headSha, runs: [], operationId,
    });
    if (!reservation.ok) throw new Error(`CI fix push blocked: ${reservation.reason}`);
    fixOperation = [...reservation.record.operations].reverse()
      .find((operation) => operation.kind === 'fix' && operation.headSha === headSha);
  }
  if (fixOperation === undefined) throw new Error('CI fix push requires a fix slot before it can push');
  // #292 "作用結果と試行枠": an effect whose result is already recorded as not confirmed cannot be re-sent by a
  // later call in the same run. A `confirmed` round may be re-pushed; an `unknown` (or otherwise non-confirmed)
  // receipt proves the same commit_and_push may have run, so stop before invoking the effect again.
  // A later call in this run must stop before the effect; returning the terminal unknown result keeps the run's
  // existing failure handling intact instead of turning a re-invocation into an exception.
  const recordedReceipt = provenPushReceipt(record, headSha);
  if (recordedReceipt !== undefined && recordedReceipt.status !== 'confirmed') {
    return { success: false, failed: true,
      error: `CI fix push cannot resend: the recorded result of this push is ${recordedReceipt.status}` };
  }
  const result = await commitAndPushEffect(options, payload as Parameters<typeof commitAndPushEffect>[1]);
  const succeeded = result.success === true;
  // New format: persist the delivery receipt bound to this fix and HEAD so a later restart can prove whether the
  // push was applied, and a `confirmed` fix alone can never authorize a resend. A receipt that cannot be persisted
  // leaves the run's outcome unknown: report the effect as failed so the caller stops instead of continuing blind.
  try {
    const commitOutcome = result.commitOutcome as { status?: 'pending' | 'delivered' | 'unknown' } | undefined;
    const pushOutcomes = result.pushOutcomes as Array<{ destination: string; status: 'notSent' | 'delivered' | 'unknown' }> | undefined;
    const receiptOutcome = await recordCiRecoveryPushReceipt({ runPaths: options.runPaths, recoveryRunId: record.recoveryRunId,
      operationId: fixOperation.id, headSha, status: succeeded ? 'confirmed' : 'unknown',
      ...(succeeded || typeof result.error !== 'string' ? {} : { error: result.error }),
      ...(commitOutcome?.status === undefined ? {} : { commitStatus: commitOutcome.status }),
      ...(pushOutcomes === undefined ? {} : { destinations: pushOutcomes }) });
    if (!receiptOutcome.ok) {
      return { success: false, failed: true,
        error: `CI fix push receipt could not be persisted; the push outcome is unknown: ${receiptOutcome.reason}` };
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { success: false, failed: true,
      error: `CI fix push receipt could not be persisted; the push outcome is unknown: ${reason}` };
  }
  if (fixOperation.status === 'pending') {
    await settleCiRecoveryOperation({ runPaths: options.runPaths, recoveryRunId: record.recoveryRunId,
      operationId: fixOperation.id, status: succeeded ? 'confirmed' : 'unknown',
      ...(succeeded || typeof result.error !== 'string' ? {} : { error: result.error }) });
  }
  return result;
}

async function runEffect(
  options: SystemStepServicesOptions,
  effect: WorkflowEffect,
  payload: Record<string, unknown>,
  state: WorkflowState,
): Promise<Record<string, unknown>> {
  assertStopCommentReferences(effect, state, options);
  await assertCiPushRestartAllowed(effect, payload, state, options);
  switch (effect.type) {
    case 'rerun_ci':
      return rerunCiEffect(options, payload, state);
    case 'caccia':
      if (!options.cacciaService) throw new Error('Caccia execution service is required');
      return options.cacciaService.execute(payload.pr as number);
    case 'commit_and_push':
      return commitAndPushWithFixReservation(options, effect, payload, state);
    case 'enqueue_task':
      return enqueueTaskEffect(options, payload as Parameters<typeof enqueueTaskEffect>[1]);
    case 'comment_pr':
      return commentPrEffect(options, payload as Parameters<typeof commentPrEffect>[1]);
    case 'sync_with_root': {
      const result = await syncWithRootEffect(options, payload as Parameters<typeof syncWithRootEffect>[1]);
      const concurrency = options.prExecutionContext?.mergeConcurrency;
      if (concurrency === undefined) return result;
      return { ...result,
        resyncCount: Math.max(0, (state.stepIterations.get(state.currentStep) ?? 1) - 1),
        resyncLimit: Math.max(2, concurrency - 1),
      };
    }
    case 'resolve_conflicts_with_ai':
      return resolveConflictsWithAiEffect(options, payload as Parameters<typeof resolveConflictsWithAiEffect>[1]);
    case 'merge_pr':
      return mergePrEffect(options, payload as Parameters<typeof mergePrEffect>[1]);
    case 'close_pr':
      return closePrEffect(options, payload as Parameters<typeof closePrEffect>[1]);
  }
}

export class DefaultSystemStepServices implements SystemStepServices {
  constructor(private readonly options: SystemStepServicesOptions) {}

  resolveSystemInput = (
    input: WorkflowSystemInput,
    state?: WorkflowState,
    stepName?: string,
    resolutionContext?: SystemStepInputResolutionContext,
  ): unknown => {
    return resolveInput(this.options, input, state, stepName, resolutionContext);
  };

  executeEffect = async (
    effect: WorkflowEffect,
    payload: Record<string, unknown>,
    state: WorkflowState,
  ): Promise<Record<string, unknown>> => {
    validateSystemEffectPayload(effect, payload);
    return runEffect(this.options, effect, payload, state);
  };
}

export function createDefaultSystemStepServices(
  options: SystemStepServicesOptions,
): SystemStepServices {
  return new DefaultSystemStepServices(options);
}
