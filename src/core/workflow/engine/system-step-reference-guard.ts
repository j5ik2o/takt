import type { WorkflowState, WorkflowStep } from '../../models/types.js';
import { parseWorkflowStateReference } from '../../models/workflow-state-reference.js';
import { resolveWorkflowStateRoot } from '../state/workflow-state-access.js';
import { isSystemWorkflowStep } from '../step-kind.js';

/**
 * #292: a CI recovery run stops through `ci_stopped` / `ci_push_failed`, whose comment body interpolates
 * `failure.fixRounds`, `failure.rerunCount`, `failure.details` and `investigate_ci.summary`. The engine
 * interpolates effects before `SystemStepExecutor` evaluates the rules, so a restored `failure` that was
 * deleted, or an investigation summary that was never saved, turns the stop into an interpolation exception.
 * A system step of a recovery workflow is checked before any of its inputs, effects or rules run: when it, or
 * a system step it leads straight to, posts a recovery stop whose references are missing, the run ends with a
 * fixed diagnostic instead of the interpolation error.
 */
export const CI_RECOVERY_STOPPED_MISSING_EVIDENCE =
  'CI 回復を停止しました。再開に必要な証拠または調査結果がありません。';

const COLLECT_STEP = 'collect_ci_failure';
const INVESTIGATION = 'investigate_ci';
// A shared global regex would carry `lastIndex` into the next step, so each scan starts from a fresh one.
const templatePattern = () => /\{(context|structured):([^}]+)\}/g;

function isRecoveryReference(root: string, path: string): boolean {
  return (root === 'context' && path.startsWith(`${COLLECT_STEP}.`))
    || (root === 'structured' && path.startsWith(`${INVESTIGATION}.`));
}

/** The recovery-evidence references in a step's effects, in source order. */
function recoveryReferences(step: WorkflowStep): string[] {
  const references: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(templatePattern())) {
        if (isRecoveryReference(match[1]!, match[2]!)) references.push(`${match[1]}.${match[2]}`);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    if (typeof value === 'object' && value !== null) {
      for (const item of Object.values(value)) collect(item);
    }
  };
  collect(step.effects);
  return references;
}

function isMissing(state: WorkflowState, reference: string): boolean {
  let parsed: ReturnType<typeof parseWorkflowStateReference>;
  try {
    parsed = parseWorkflowStateReference(reference);
  } catch {
    return false;
  }
  if ((parsed.root !== 'context' && parsed.root !== 'structured') || parsed.scope === undefined) return false;
  let current: unknown = resolveWorkflowStateRoot(state, parsed.root).get(parsed.scope);
  if (current === null || current === undefined) return true;
  for (const key of parsed.path) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)
      || !Object.hasOwn(current, key)) return true;
    current = (current as Record<string, unknown>)[key];
    if (current === null || current === undefined) return true;
  }
  return false;
}

/**
 * The fixed diagnostic when this system step, or a system step its rules lead straight to, posts a recovery
 * stop with a missing reference; otherwise `undefined`. `steps` is every step of the running workflow.
 */
export function missingSystemStepReferences(
  step: WorkflowStep,
  state: WorkflowState,
  steps: readonly WorkflowStep[] | undefined,
): string | undefined {
  if (steps === undefined || !isSystemWorkflowStep(step)) return undefined;
  // Only a workflow that collects CI failure evidence has recovery stops to protect.
  if (!steps.some((candidate) => candidate.name === COLLECT_STEP)) return undefined;
  const byName = new Map(steps.map((candidate) => [candidate.name, candidate]));
  const direct = (step.rules ?? [])
    .flatMap((rule) => (rule.next === undefined ? [] : [byName.get(rule.next)]))
    .filter((target): target is WorkflowStep => target !== undefined && isSystemWorkflowStep(target));
  const references = [step, ...direct].flatMap(recoveryReferences);
  return references.some((reference) => isMissing(state, reference)) ? CI_RECOVERY_STOPPED_MISSING_EVIDENCE : undefined;
}
