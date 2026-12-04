import { TaskRunner, type TaskListItem } from '../../infra/task/index.js';
import type { WorkflowRestartPoint, WorkflowResumePoint } from '../../core/models/index.js';
import type { InteractiveImageAttachment } from '../interactive/imageAttachments.js';
import {
  cleanupPersistedTaskOrderRevision,
  persistTaskOrderRevision,
  type PersistedTaskOrderRevision,
} from './orderRevision.js';
import { assertPrMergeRetryWorktreePath, assertReusableWorktreePath } from './execute/reusedWorktree.js';
import { checkQueuedTaskProviders, terminalProviderConfirmation } from './execute/providerPreflight.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';

const log = createLogger('task-retry-persistence');
import {
  acquireSavedPrMergeCloneGate, isSavedSwapRecordConsistent, prMergeCloneHoldReason,
} from './execute/prMergeCloneClaimGate.js';
import { isQuietManagedClonePath } from './execute/prMergeCloneQuietCheck.js';

export interface FailedTaskRetryPersistenceOptions {
  readonly task: TaskListItem;
  readonly projectDir: string;
  readonly worktreePath: string | undefined;
  readonly freshStart?: boolean;
  readonly startStep: string | undefined;
  readonly retryNote: string | undefined;
  readonly resumePoint: WorkflowResumePoint | undefined;
  readonly workflow: string | undefined;
  readonly runtimeAssignment?: string;
  readonly taskDir: string | undefined;
  readonly sourceRunSlug: string | null;
  readonly restartPoint: WorkflowRestartPoint | undefined;
  readonly sourceResumePoint?: WorkflowResumePoint;
  readonly revisedOrder?: {
    readonly content: string;
    readonly lang: 'en' | 'ja';
    readonly attachments?: readonly InteractiveImageAttachment[];
  };
}

export function appendRetryNote(existing: string | undefined, additional: string): string {
  const trimmedAdditional = additional.trim();
  if (trimmedAdditional === '') {
    throw new Error('Additional instruction is empty.');
  }
  if (!existing || existing.trim() === '') {
    return trimmedAdditional;
  }
  return `${existing}\n\n${trimmedAdditional}`;
}


/**
 * #294: take the clone gate just before the retry of a saved PR merge clone is written. The gate
 * is released when the persistence ends; a clone whose gate or swap state cannot be checked is
 * refused before the task is re-queued.
 */
async function lockMergeCloneForRetry(
  options: FailedTaskRetryPersistenceOptions | undefined,
): Promise<(() => Promise<void>) | undefined> {
  if (options === undefined || options.worktreePath === undefined) return undefined;
  if (!isQuietManagedClonePath(options.projectDir, options.worktreePath)) return undefined;
  const gate = await acquireSavedPrMergeCloneGate(options.projectDir, {
    merge_task: true, worktree_path: options.worktreePath,
    ...(options.task.data?.merge_clone_prepared === undefined ? {} : { merge_clone_prepared: options.task.data.merge_clone_prepared }),
    ...(options.task.data?.merge_clone_prepared_operation_id === undefined
      ? {} : { merge_clone_prepared_operation_id: options.task.data.merge_clone_prepared_operation_id }),
  });
  if (gate.outcome === 'held') throw new Error(`PR merge clone retry is held: ${gate.reason}`);
  return gate.release;
}

/** Persist an approved failed-task retry and return the task to pending. */
export async function persistFailedTaskRetry(options: FailedTaskRetryPersistenceOptions): Promise<void> {
  if (options.task.kind !== 'failed') {
    throw new Error(`Failed task retry persistence requires failed task. received: ${options.task.kind}`);
  }
  const remote = options.task.remoteAssignment !== undefined;
  if (!remote && (options.freshStart === true) !== (options.worktreePath === undefined)) {
    throw new Error('Fresh clone retry and worktree path disagree.');
  }

  // #294: the saved clone's swap record and journal are checked before the clone path is judged;
  // the clone gate itself is taken only where this retry writes (see `lockMergeCloneForRetry`).
  if (options.task.data?.merge_task === true && !remote && options.worktreePath !== undefined
    && !isSavedSwapRecordConsistent({
      merge_clone_prepared: options.task.data.merge_clone_prepared,
      merge_clone_prepared_operation_id: options.task.data.merge_clone_prepared_operation_id,
    })) {
    throw new Error('PR merge clone retry is held:'
      + ' The saved clone swap operation ID disagrees with its prepared flag');
  }
  if (options.task.data?.merge_task === true && !remote && options.worktreePath !== undefined) {
    const held = prMergeCloneHoldReason(options.projectDir, options.worktreePath);
    if (held !== undefined) throw new Error(`PR merge clone retry is held: ${held}`);
  }
  // #294: the clone gate is taken before the provider preflight and before the task is re-queued.
  // A gate file that cannot be created keeps the task failed rather than remembered unprotected.
  let releaseGate: (() => Promise<void>) | undefined;
  try {
    releaseGate = await lockMergeCloneForRetry(
      options.task.data?.merge_task === true && !remote ? options : undefined);
  } catch (error) {
    try {
      log.warn('PR merge clone retry kept while its gate is unavailable', { error: getErrorMessage(error) });
    } catch {
      // A logger must not decide whether the retry is remembered.
    }
    throw error;
  }
  // #294: the gate taken above is released once the retry is written or any check fails; a clone
  // whose gate or swap state cannot be checked keeps the task failed.
  const assertWorktree = (): void => {
    if (remote || options.freshStart) return;
    const worktreePath = options.worktreePath;
    if (worktreePath === undefined) {
      throw new Error('Worktree path is not set for task retry.');
    }
    if (options.task.data?.merge_task === true) {
      assertPrMergeRetryWorktreePath(options.projectDir, worktreePath,
        options.task.data.merge_clone_prepared === true);
    } else {
      assertReusableWorktreePath(options.projectDir, worktreePath);
    }
  };
  let revision: PersistedTaskOrderRevision | undefined;
  try {
    assertWorktree();
    const preflightTask = options.runtimeAssignment === undefined || options.task.data === undefined
      ? options.task
      : { ...options.task, data: { ...options.task.data, runtime_assignment: options.runtimeAssignment } };
    if (!remote) {
      await checkQueuedTaskProviders(options.projectDir,
        options.freshStart ? { ...preflightTask, kind: 'pending' } : preflightTask,
        {}, terminalProviderConfirmation(), undefined, {
          workflow: options.workflow,
          worktreePath: options.worktreePath,
        });
    }
    if (options.revisedOrder !== undefined) {
      revision = persistTaskOrderRevision(
        options.projectDir,
        options.task.taskDir,
        options.revisedOrder.content,
        options.revisedOrder.lang,
        options.revisedOrder.attachments,
      );
    }

    assertWorktree();
    new TaskRunner(options.projectDir).requeueTask(
      options.task.name,
      ['failed'],
      {
        startStep: options.startStep,
        retryNote: options.retryNote,
        resumePoint: options.resumePoint,
        workflow: options.workflow,
        runtimeAssignment: options.runtimeAssignment,
        taskDir: revision?.taskDirRelative ?? options.taskDir,
        sourceRunSlug: options.sourceRunSlug,
        restartPoint: options.restartPoint,
        sourceResumePoint: options.sourceResumePoint,
        ...(options.freshStart ? { freshStart: true } : {}),
      },
    );
  } catch (error) {
    cleanupPersistedTaskOrderRevision(revision);
    throw error;
  } finally {
    await releaseGate?.();
  }
}
