import type { WorkflowState, WorkflowSystemInput } from '../../../core/models/types.js';
import { ciFailureRunKey, ciFailureRunsWithLogs, PrCiFailureSchema, PrCiRerunSchema, type PrCiFailure } from '../../../core/workflow/system/pr-ci.js';
import type { PrStatusFetchOptions } from '../../../core/workflow/system/pr-execution-context.js';
import type { SystemStepServicesOptions } from '../../../core/workflow/system/system-step-services.js';
import { resolveWorkflowStateReference } from '../../../core/workflow/state/workflow-state-access.js';
import { parseWorkflowStateReference } from '../../../core/models/workflow-state-reference.js';
import { getGitProvider } from '../../git/index.js';
import { saveCiFailureEvidence } from './ci-failure-evidence.js';
import { hasCurrentEvidenceContract, hasInvestigationSummary } from './ci-recovery-resume.js';
import { CI_RECOVERY_STOPPED_MISSING_EVIDENCE } from '../../../core/workflow/engine/system-step-reference-guard.js';
import {
  withholdCiRecoveryAction,
  beginCiRecoveryRun,
  ciRecoveryOperationId,
  recordCiRecoveryEvidenceGeneration,
  reserveCiRecoveryOperation,
  settleCiRecoveryOperation,
} from './ci-recovery-ledger.js';

const FIX_PUSH_STEP = 'push_ci_fix';
const INVESTIGATION_STEP = 'investigate_ci';
const COLLECT_STEP = 'collect_ci_failure';

function referenceValue(reference: string, state: WorkflowState): unknown {
  return resolveWorkflowStateReference(reference.slice(1, -1).replace(':', '.'), state);
}

function rerunTargets(failure: PrCiFailure): Array<{ id: number; attempt: number }> {
  const unique = new Map<string, { id: number; attempt: number }>();
  for (const { run } of failure.checks) unique.set(run.url, { id: run.id, attempt: run.attempt });
  return [...unique.values()];
}

async function openRecoveryLedger(options: SystemStepServicesOptions, _failure: PrCiFailure) {
  const context = options.prExecutionContext;
  if (!context || options.runPaths === undefined) return undefined;
  // A target selected by the canonical lineage must not open a fresh ledger when its reference is gone: stop
  // before any action instead.
  const gate = await withholdCiRecoveryAction({ runPaths: options.runPaths, recoveryRunId: options.runPaths.slug });
  if (gate !== undefined && 'stop' in gate) throw new Error(gate.stop);
  // The same repository identity the collection used, so the record is shared across the run's actions.
  const record = await beginCiRecoveryRun({
    runPaths: options.runPaths, recoveryRunId: options.runPaths.slug,
    repository: context.headRepositoryUrl, prNumber: context.prNumber,
  });
  return { recoveryRunId: record.recoveryRunId, generation: record.generation, version: record.version };
}

export function prCiStatusOptions(
  input: Extract<WorkflowSystemInput, { type: 'pr_status' }>,
  state: WorkflowState | undefined,
  options: PrStatusFetchOptions,
): PrStatusFetchOptions {
  if (input.rerun_from === undefined) return options;
  if (!state) throw new Error('CI rerun reference requires workflow state');
  const reference = input.rerun_from.slice(1, -1).replace(':', '.');
  const parsed = parseWorkflowStateReference(reference);
  // Before the optional rerun step has executed, ordinary polling still applies.
  if (parsed.root === 'effect') {
    const effects = state.effectResults.get(parsed.scope!);
    if (!effects) return options;
    const result = effects[parsed.path[0]!];
    if (typeof result === 'object' && result !== null && 'success' in result && result.success === false) {
      return options;
    }
  }
  const rerun = PrCiRerunSchema.parse(referenceValue(input.rerun_from, state));
  const caccia = state.effectResults.get('caccia')?.caccia;
  if (typeof caccia === 'object' && caccia !== null && 'headSha' in caccia
    && caccia.headSha !== rerun.headSha) return options;
  return { ...options, rerun };
}

export async function resolvePrCiFailure(
  options: SystemStepServicesOptions,
  input: Extract<WorkflowSystemInput, { type: 'pr_ci_failure' }>,
  state: WorkflowState | undefined,
  fetchOptions: PrStatusFetchOptions,
) {
  const context = options.prExecutionContext;
  if (!context || !state) throw new Error('CI failure input requires PR context and workflow state');
  const resume = options.ciRecoveryResume;
  const postCollectionSteps = new Set([
    'investigate_ci', 'refresh_ci', 'fix_ci', 'review_ci_fix', 'push_ci_fix', 'rerun_ci', 'ci_stopped',
  ]);
  if (resume?.startStep !== undefined && postCollectionSteps.has(resume.startStep)
    && !hasInvestigationSummary(state)) {
    // #292: a restored investigation without the summary the stop comment needs cannot lead anywhere.
    throw new Error(CI_RECOVERY_STOPPED_MISSING_EVIDENCE);
  }
  const headSha = referenceValue(input.head_sha, state);
  if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/i.test(headSha)) throw new Error('CI failure target requires a HEAD SHA');
  const fixRounds = state.stepIterations.get(FIX_PUSH_STEP) ?? 0;
  const rerunResults = [...state.effectResults.values()]
    .filter((effects) => Object.hasOwn(effects, 'rerun_ci'))
    .map((effects) => effects.rerun_ci);
  const rerunCount = rerunResults.length;
  const rerunResult = rerunResults.at(-1);
  const recoveryError = typeof rerunResult === 'object' && rerunResult !== null && 'error' in rerunResult
    ? rerunResult.error : undefined;
  const status = state.systemContexts.get('wait_ci')?.status;
  const headChangeReason = typeof status === 'object' && status !== null
    && 'rerunHeadChanged' in status && status.rerunHeadChanged === true
    && 'rerunHeadChangeReason' in status ? status.rerunHeadChangeReason
    : typeof rerunResult === 'object' && rerunResult !== null && 'headChanged' in rerunResult
      && rerunResult.headChanged === true ? recoveryError : undefined;
  let failure: PrCiFailure;
  if (typeof headChangeReason === 'string') {
    const previous = PrCiFailureSchema.parse(state.systemContexts.get('collect_ci_failure')?.failure);
    if (previous.number !== context.prNumber || previous.headSha !== headSha) {
      throw new Error('Saved CI evidence does not match the investigation target');
    }
    failure = { ...previous, complete: false,
      unavailable: [...previous.unavailable, { name: 'CI', reason: headChangeReason }] };
  } else {
    try {
      const provider = options.gitProvider ?? getGitProvider();
      if (!provider.fetchPrCiFailure) throw new Error('CI failure evidence is not supported by this Git provider');
      const rerun = typeof rerunResult === 'object' && rerunResult !== null && 'success' in rerunResult && rerunResult.success === true
        ? PrCiRerunSchema.parse(Reflect.get(rerunResult, 'rerun')) : undefined;
      failure = PrCiFailureSchema.parse(await provider.fetchPrCiFailure(context.prNumber, headSha, options.projectCwd,
        rerun === undefined || rerun.headSha !== headSha ? fetchOptions : { ...fetchOptions, rerun }));
      if (failure.number !== context.prNumber || failure.headSha !== headSha) throw new Error('CI evidence does not match the requested PR and HEAD');
    } catch (error) {
      fetchOptions.signal?.throwIfAborted();
      failure = { number: context.prNumber, headSha, complete: false, checks: [],
        unavailable: [{ name: 'CI', reason: error instanceof Error ? error.message : String(error) }] };
    }
  }
  let promptEvidence: string;
  // Saved job logs. A defect verdict may lead to a fix only when at least one log backs it.
  let logCount = 0;
  try {
    if (!options.runPaths) throw new Error('Run-owned CI evidence directory is unavailable');
    const saved = await saveCiFailureEvidence(failure, options.runPaths, options.cwd, fixRounds, rerunCount,
      recoveryError, fetchOptions.signal);
    failure = saved.failure;
    promptEvidence = saved.promptEvidence;
    logCount = saved.logCount;
    const ledgerContext = options.prExecutionContext;
    if (ledgerContext !== undefined) {
      const head = saved.failure.headSha;
      const evidenceKey = JSON.stringify([head, saved.failure.checks
        .map(({ run }) => [run.id, run.attempt]).sort((a, b) => a[0]! - b[0]!)]);
      const opened = await beginCiRecoveryRun({
        runPaths: options.runPaths, recoveryRunId: options.runPaths.slug,
        repository: ledgerContext.headRepositoryUrl, prNumber: ledgerContext.prNumber,
      });
      // Persist the collected evidence generation; totals and operation results carry across HEAD changes.
      const evidenceOutcome = await recordCiRecoveryEvidenceGeneration({
        runPaths: options.runPaths, recoveryRunId: opened.recoveryRunId, evidenceKey,
      });
      if (!evidenceOutcome.ok) {
        throw new Error(evidenceOutcome.reason);
      }
    }
  } catch (error) {
    fetchOptions.signal?.throwIfAborted();
    const reason = error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? `CI evidence storage failed (${error.code})`
      : error instanceof Error ? error.message : String(error);
    failure = { ...failure, complete: false,
      unavailable: [...failure.unavailable, { name: 'CI evidence storage', reason }] };
    promptEvidence = `CI evidence could not be saved for PR #${failure.number}, HEAD ${failure.headSha}. Return insufficient_evidence; do not rerun CI. Storage error: ${reason.slice(0, 300)}`;
  }
  return { ...failure, logCount, fixRounds, rerunCount, recoveryError, promptEvidence,
    evidenceVerdict: !failure.complete ? 'insufficient' as const : logCount > 0 ? 'logged' as const : 'rerun-only' as const,
    details: JSON.stringify({
      checks: failure.checks.map(({ name, run, jobs }) => ({
        name, run, jobs: jobs.map(({ id, name: jobName, url, cancelledBySibling }) => ({
          id, name: jobName, url,
          ...(cancelledBySibling === true ? { cancelledBySibling } : {}),
        })),
      })),
      ...(failure.external === undefined ? {} : { external: failure.external }),
      unavailable: failure.unavailable,
      recoveryError,
    }) };
}

export async function rerunCiEffect(
  options: SystemStepServicesOptions, payload: Record<string, unknown>, state: WorkflowState,
): Promise<Record<string, unknown>> {
  try {
    const context = options.prExecutionContext;
    const failure = PrCiFailureSchema.parse(payload.failure);
    if (!context || payload.pr !== context.prNumber || failure.number !== context.prNumber) {
      throw new Error('CI rerun must target the current PR');
    }
    if (state.structuredOutputs.get(INVESTIGATION_STEP)?.verdict !== 'external') {
      throw new Error('CI rerun requires an external cause established by investigation');
    }
    const rerunAttempted = [...state.effectResults.values()].some((effects) => Object.hasOwn(effects, 'rerun_ci'));
    if ((state.stepIterations.get(state.currentStep) ?? 0) > 1 || rerunAttempted) {
      throw new Error('CI rerun budget is exhausted');
    }
    const status = state.systemContexts.get('wait_ci')?.status;
    if (typeof status !== 'object' || status === null || !('headSha' in status) || status.headSha !== failure.headSha) {
      throw new Error('CI rerun evidence is stale');
    }
    const runsWithLogs = ciFailureRunsWithLogs(failure);
    if (!failure.complete || failure.unavailable.length > 0 || failure.checks.length === 0
      || failure.checks.some(({ run, jobs }) => run.headSha !== failure.headSha
        || jobs.length === 0 || jobs.some((job) => {
          if (job.cancelledBySibling === true) return !runsWithLogs.has(ciFailureRunKey(run));
          return job.log === undefined || job.log.trim().length === 0;
        }))) {
      throw new Error('CI rerun requires complete failure evidence');
    }
    const provider = options.gitProvider ?? getGitProvider();
    if (!provider.rerunPrCi) throw new Error('CI rerun is not supported by this Git provider');
    // #292: a run that restarts at rerun_ci never collected the evidence itself, so its restored input is
    // not reused to rerun CI. A run that reached rerun_ci through collect_ci_failure holds fresh evidence.
    if (options.ciRecoveryResume?.startStep === 'rerun_ci') {
      const modifier = options.ciRecoveryResume.sourceWorkflow?.steps
        .find((candidate) => candidate.name === COLLECT_STEP);
      if (modifier === undefined || !hasCurrentEvidenceContract(modifier, state)) {
        throw new Error('CI rerun requires evidence re-collected and saved by this run');
      }
    }
    if (!provider.fetchPrStatus) throw new Error('PR status is not supported by this Git provider');
    const current = await provider.fetchPrStatus(context.prNumber, options.projectCwd, { signal: options.abortSignal });
    if (current.number !== context.prNumber) throw new Error('PR status response does not match the requested PR');
    if (current.headSha !== failure.headSha) {
      return { success: false, failed: true, headChanged: true,
        error: `PR HEAD changed from ${failure.headSha} to ${current.headSha} before CI rerun` };
    }
    // #292: an unmanaged rerun (no run directory) keeps the existing single-attempt provider boundary. A managed
    // rerun must hold its trial record; without an openable one it stops before any provider call.
    if (options.runPaths === undefined) {
      const rerun = await provider.rerunPrCi(failure, options.projectCwd, { signal: options.abortSignal });
      return { ...rerun, rerun: { number: rerun.number, headSha: rerun.headSha, runs: rerun.runs } };
    }
    const ledger = await openRecoveryLedger(options, failure);
    if (ledger === undefined) {
      throw new Error('CI rerun requires the recovery trial record of this run');
    }
    const operationId = ciRecoveryOperationId({
      recoveryRunId: ledger.recoveryRunId, kind: 'rerun', generation: ledger.generation, headSha: failure.headSha,
    });
    // Reserve the one shared rerun slot under the ledger lock before any send; an unconfirmed reservation stops.
    const reservation = await reserveCiRecoveryOperation({
      runPaths: options.runPaths!, recoveryRunId: ledger.recoveryRunId, kind: 'rerun',
      generation: ledger.generation, headSha: failure.headSha, runs: rerunTargets(failure), operationId,
    });
    if (!reservation.ok) throw new Error(`CI rerun blocked: ${reservation.reason}`);
    const rerun = await provider.rerunPrCi(failure, options.projectCwd, { signal: options.abortSignal });
    // A partial or unknown multi-run send stops the rest: record it and do not retry in this run.
    if (!rerun.success) {
      // A head change is confirmed before any send; any other failure may have reached GitHub and stays unknown.
      await settleCiRecoveryOperation({ runPaths: options.runPaths!, recoveryRunId: ledger.recoveryRunId,
        operationId, status: rerun.headChanged === true ? 'failed' : 'unknown',
        ...(rerun.error === undefined ? {} : { error: rerun.error }),
        ...(rerun.runOutcomes === undefined ? {} : { attemptOutcomes: rerun.runOutcomes }) });
      return { ...rerun, rerun: { number: rerun.number, headSha: rerun.headSha, runs: rerun.runs } };
    }
    await settleCiRecoveryOperation({ runPaths: options.runPaths!, recoveryRunId: ledger.recoveryRunId,
      operationId, status: 'confirmed',
      ...(rerun.runOutcomes === undefined ? {} : { attemptOutcomes: rerun.runOutcomes }) });
    return { ...rerun, rerun: { number: rerun.number, headSha: rerun.headSha, runs: rerun.runs } };
  } catch (error) {
    options.abortSignal?.throwIfAborted();
    return { success: false, failed: true, error: error instanceof Error ? error.message : String(error) };
  }
}
