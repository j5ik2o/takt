import { GoalStore } from '../../infra/goals/store.js';
import { appendGoalWorkLog } from '../../infra/goals/workLog.js';
import { findRecordPendingCompletionPublication } from '../../infra/task/goalCompletionContract.js';
import { publishAndClearPendingMark } from '../../infra/task/goalCompletionPublication.js';
import { toTaskState } from '../../infra/task/mapper.js';
import { TaskRunner } from '../../infra/task/runner.js';
import type { TaskRecord } from '../../infra/task/schema.js';
import { TaskStore } from '../../infra/task/store.js';
import type { InterruptedExecutionSave } from '../../infra/task/taskLifecycleService.js';
import { observeTaskOwner } from '../../infra/task/taskOwnerObservation.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { acquireSavedPrMergeCloneGate } from '../tasks/execute/prMergeCloneClaimGate.js';
import type { RecoverGoalTaskInput } from './goalTaskRecoverySchemas.js';
import { readRecoveryReconcile } from './goalTaskRecoveryReconcile.js';
import { goalWrite } from './goalWrite.js';
import type { McpOperationDependencies } from './operations.js';

const RECOVERY_REASON = 'Task execution owner process ended without saving a result. Recovered through takt_recover_goal_task.';

const REFUSAL_DETAILS = {
  task_missing: 'Task name does not match a saved task.',
  execution_unidentified: 'The saved task has no execution ID.',
  execution_replaced: 'The saved task no longer identifies this goal execution.',
  execution_changed: 'The saved execution changed during recovery.',
  remote_owned: 'The execution is assigned to a remote worker.',
  owner_alive: 'The owner process of this execution is still running. Use takt_stop_goal_task.',
  owner_unknown: 'Cannot verify that the execution owner is dead.',
  clone_gate_held: 'Cannot take the saved PR merge clone gate.',
};

function publishRecoveryNotice(
  runner: TaskRunner, cwd: string, saved: TaskRecord, tasksFile: string, warnings: string[],
) {
  let mark: 'not_attempted' | 'cleared' | 'cleared_unconfirmed' | 'already_absent' | 'kept_reserved' | 'record_missing'
    = 'not_attempted';
  try {
    const delivery = publishAndClearPendingMark((name, identity) => {
      const outcome = runner.clearCompletionPublicationPendingOnly(name, identity);
      mark = outcome.kind;
      if (outcome.kind === 'cleared') {
        if (outcome.persistence === 'unconfirmed') mark = 'cleared_unconfirmed';
        warnings.push(...outcome.warnings);
      }
    }, cwd, toTaskState(tasksFile, saved), { quiet: true });
    if (delivery.kind === 'retry_needed') {
      warnings.push(delivery.error);
      return { delivery: 'retry_needed', mark: 'not_attempted' };
    }
    if (delivery.clearError !== undefined) warnings.push(delivery.clearError);
    return {
      delivery: delivery.kind,
      mark: delivery.clearError === undefined ? mark : 'clear_failed',
      ...(delivery.kind === 'not_applicable' ? { reason: delivery.reason } : {}),
    };
  } catch (error) {
    warnings.push(sanitizeSensitiveText(getErrorMessage(error)));
    return { delivery: 'error', mark: 'not_attempted' };
  }
}

export function recoverTaktGoalTask(input: RecoverGoalTaskInput, deps: McpOperationDependencies, signal: AbortSignal) {
  return goalWrite(input, deps, signal, async () => {
    const { cwd, goalId, taskName, executionId } = input;
    const identity = { goalId, taskName, executionId };
    const store = new TaskStore(cwd);
    const reread = () => store.read().tasks.find((task) => task.name === taskName);
    const refuse = (reason: keyof typeof REFUSAL_DETAILS, current?: TaskRecord, detail = REFUSAL_DETAILS[reason]) => ({
      ...identity, result: 'refused', reason, status: current?.status, detail,
      ...(reason === 'execution_replaced' ? { currentExecutionId: current?.execution_id } : {}),
    });
    const settled = async (record: TaskRecord) => {
      const interrupted = record.completion?.interrupted === true;
      const pending = findRecordPendingCompletionPublication(record, {
        goalId, executionId, runSlug: record.run_slug, status: record.status,
      });
      return {
        ...identity, result: 'already_settled', status: record.status, interrupted,
        completionNotice: { delivery: 'skipped_replay', mark: pending === undefined ? 'absent' : 'pending' },
        ...(interrupted ? { reconcile: await readRecoveryReconcile(cwd, record, signal, reread) } : {}),
      };
    };
    const executionRefusal = (record: TaskRecord) => {
      if (record.goal_id !== goalId) return refuse('execution_replaced', record);
      if (record.execution_id === undefined) return refuse('execution_unidentified', record);
      if (record.execution_id !== executionId) return refuse('execution_replaced', record);
      return undefined;
    };

    const observed = reread();
    if (observed === undefined) return refuse('task_missing');
    if (observed.goal_id !== goalId) throw new Error('Task does not belong to this goal');
    if (observed.remote_assignment !== undefined) return refuse('remote_owned', observed);
    const refusal = executionRefusal(observed);
    if (refusal !== undefined) return refusal;
    if (observed.status !== 'running') return settled(observed);
    const pid = observed.owner_pid;
    const observation = observeTaskOwner(pid, observed.owner_start_time);
    if (observation.kind === 'alive') {
      return { ...refuse('owner_alive', observed), owner: { pid, observation: 'alive' } };
    }
    if (observation.kind === 'unknown' || pid == null) {
      const reason = observation.kind === 'unknown' ? observation.reason : 'no_owner_pid';
      return {
        ...refuse('owner_unknown', observed, `${REFUSAL_DETAILS.owner_unknown} (${reason})`),
        owner: { pid, observation: 'unknown', reason },
      };
    }
    const runner = new TaskRunner(cwd);
    const gate = observed.merge_task === true ? await acquireSavedPrMergeCloneGate(cwd, observed) : undefined;
    if (gate?.outcome === 'held') return refuse('clone_gate_held', observed, gate.reason);
    const warnings: string[] = [];
    let save: InterruptedExecutionSave | undefined;
    try {
      signal.throwIfAborted();
      save = runner.saveInterruptedExecution({ ...observed, status: 'running', execution_id: executionId, owner_pid: pid }, RECOVERY_REASON);
    } finally {
      try {
        await gate?.release();
      } catch (error) {
        if (save?.kind === 'recovered') {
          warnings.push(sanitizeSensitiveText(`Task was written but releasing the clone gate failed: ${getErrorMessage(error)}`));
        }
      }
    }
    if (save.kind === 'lost') {
      if (save.current === undefined) return refuse('task_missing');
      return executionRefusal(save.current) ?? (save.current.status === 'running'
        ? refuse('execution_changed', save.current) : await settled(save.current));
    }

    warnings.unshift(...save.warnings);
    const completionNotice = publishRecoveryNotice(runner, cwd, save.record, store.getTasksFilePath(), warnings);
    let workLogError: string | undefined;
    try {
      await new GoalStore(cwd).update(goalId, (goal) => appendGoalWorkLog(goal, {
        summary: `Recovered interrupted task ${taskName} (execution ${executionId}).`,
      }));
    } catch (error) {
      workLogError = sanitizeSensitiveText(getErrorMessage(error));
    }
    return {
      ...identity, result: 'recovered', status: 'failed', interrupted: true,
      owner: { pid, observation: 'dead', evidence: observation.evidence },
      persistence: save.persistence, completionNotice,
      reconcile: await readRecoveryReconcile(cwd, save.record, signal, reread),
      ...(warnings.length === 0 ? {} : { warnings }),
      ...(workLogError === undefined ? {} : { workLogError }),
    };
  }, 'Goal task recovery failed', 'recover');
}
