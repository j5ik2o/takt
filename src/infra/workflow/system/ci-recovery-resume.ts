import type { WorkflowState, WorkflowStep } from '../../../core/models/types.js';
import { PrCiFailureSchema } from '../../../core/workflow/system/pr-ci.js';

const INVESTIGATION = 'investigate_ci';
export const CI_RECOVERY_FIX_STEP = 'fix_ci';
export const CI_RECOVERY_REVIEW_STEP = 'review_ci_fix';
export const CI_RECOVERY_PUSH_STEP = 'push_ci_fix';
const FAILURE_SCOPE = 'collect_ci_failure';

export interface CiRecoveryResumeContext {
  /** The step the engine starts the run at, when this run restarts a saved one. */
  readonly startStep?: string;
}

/** `true` when this run starts directly at `step`, without the steps that would have prepared it. */
export function isDirectResumeOf(options: CiRecoveryResumeContext, step: string): boolean {
  return options.startStep === step;
}

/**
 * Whether the saved evidence this run holds is the shape the current engine saves: a `collect_ci_failure`
 * system input, a `details` JSON string and the evidence index written by `saveCiFailureEvidence`. A run that
 * starts before `collect_ci_failure` produces such evidence itself; a restored or foreign input that lacks it
 * cannot be re-verified, so `fix_ci`, `review_ci_fix` and `rerun_ci` must stop instead of consuming it.
 */
export function hasCurrentEvidenceContract(step: WorkflowStep, state: WorkflowState): boolean {
  if (!step.systemInputs?.some((input) => input.type === 'pr_ci_failure')) return false;
  const saved = state.systemContexts.get(FAILURE_SCOPE)?.failure;
  if (typeof saved !== 'object' || saved === null) return false;
  const record = saved as Record<string, unknown>;
  if (typeof record.details !== 'string') return false;
  try {
    JSON.parse(record.details);
  } catch {
    return false;
  }
  const parsed = PrCiFailureSchema.safeParse(record);
  if (!parsed.success) return false;
  if (parsed.data.complete === true) {
    return parsed.data.checks.length > 0
      && parsed.data.checks.every(({ jobs }) => jobs.length > 0
        && jobs.every((job) => typeof job.log === 'string' && job.log.trim().length > 0));
  }
  return true;
}

/** The summary that `ci_stopped` comments; a restored investigation without it cannot produce the stop comment. */
export function hasInvestigationSummary(state: WorkflowState): boolean {
  const investigation = state.structuredOutputs.get(INVESTIGATION);
  return typeof investigation === 'object' && investigation !== null
    && Object.hasOwn(investigation, 'summary');
}
