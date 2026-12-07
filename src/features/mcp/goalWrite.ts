import { GoalStore } from '../../infra/goals/store.js';
import { isGoalPaused } from '../../infra/goals/state.js';
import { resolveManagerNotificationOptions, sendSavedGoalNotifications } from '../manager/notifications.js';
import { assertCwdAllowedByMcpRoot, errorResult, jsonResult, type McpOperationDependencies } from './operations.js';
import {
  askGoalQuestionInputSchema, completeGoalInputSchema, enqueueGoalTaskInputSchema, goalWriteInputSchema,
  mergeGoalTaskInputSchema, mergeGoalPrInputSchema, notifyGoalInputSchema, reopenGoalInputSchema, resolveGoalNotificationInputSchema, tellGoalRunInputSchema, updateGoalBranchesInputSchema, withdrawGoalQuestionInputSchema, type GoalIdentityInput,
} from './schemas.js';
import { requeueGoalTaskInputSchema, retryGoalTaskInputSchema } from './goalTaskRetrySchemas.js';
import { publishPrFailedGoalTaskInputSchema } from './goalTaskPrRetrySchemas.js';
import { removeGoalTaskInputSchema } from './goalTaskRemovalSchemas.js';
import { skipManagerAutoRun } from './response.js';
import { stopGoalTaskInputSchema } from './goalTaskStopSchemas.js';
import { recoverGoalTaskInputSchema } from './goalTaskRecoverySchemas.js';
import { finishGoalInputSchema } from './goalFinishSchemas.js';

// 中止したゴールでも後片付けは必要なので、状態を書き換えずに終了・整理できる操作だけを通す。
const ABORTED_GOAL_ALLOWED_TOOLS = ['withdraw_question', 'resolve_notification', 'remove', 'finish_aborted', 'recover'] as const;

const inputSchemas = {
  enqueue: enqueueGoalTaskInputSchema, integrate: mergeGoalTaskInputSchema, complete: completeGoalInputSchema,
  question: askGoalQuestionInputSchema, notify: notifyGoalInputSchema, resolve_notification: resolveGoalNotificationInputSchema,
  withdraw_question: withdrawGoalQuestionInputSchema, check_completion: goalWriteInputSchema,
  requeue: requeueGoalTaskInputSchema, retry: retryGoalTaskInputSchema, remove: removeGoalTaskInputSchema,
  reopen: reopenGoalInputSchema, tell: tellGoalRunInputSchema,
  update_branches: updateGoalBranchesInputSchema,
  stop: stopGoalTaskInputSchema,
  recover: recoverGoalTaskInputSchema,
  merge_pr: mergeGoalPrInputSchema,
  publish_pr: publishPrFailedGoalTaskInputSchema,
  finish_aborted: finishGoalInputSchema,
};

export async function goalWrite(
  input: GoalIdentityInput, deps: McpOperationDependencies, signal: AbortSignal,
  action: (options: ReturnType<typeof resolveManagerNotificationOptions>) => Promise<Record<string, unknown>>,
  errorContext: string, tool: keyof typeof inputSchemas,
) {
  try {
    const parsedInput = inputSchemas[tool].safeParse(input);
    if (!parsedInput.success) {
      const detail = parsedInput.error.issues
        .map((issue) => issue.message)
        .filter((message) => message.length > 0)
        .join('; ');
      throw new Error(detail || 'invalid data format');
    }
    assertCwdAllowedByMcpRoot(input.cwd, deps.allowedProjectRoot);
    const store = new GoalStore(input.cwd);
    const previous = await store.get(input.goalId);
    signal.throwIfAborted();
    if (previous.executionStatus === 'aborted'
      && !(ABORTED_GOAL_ALLOWED_TOOLS as readonly string[]).includes(tool)) {
      throw new Error('Goal is aborted. Work cannot continue for this goal.');
    }
    if (isGoalPaused(previous) && ['enqueue', 'integrate', 'complete', 'check_completion', 'requeue', 'retry', 'publish_pr', 'reopen', 'tell', 'merge_pr', 'update_branches'].includes(tool)) {
      throw new Error('Goal is paused. Resume it before continuing work.');
    }
    const options = resolveManagerNotificationOptions(input.cwd);
    const result = await action(options);
    if (tool === 'recover') return jsonResult(result, result.result === 'refused');
    if (tool === 'question') {
      if (result.result === 'refused') return jsonResult(result, true);
      if (result.result === 'existing_supersession') {
        return { ...jsonResult(result), [skipManagerAutoRun]: true };
      }
    }
    const current = await store.get(input.goalId);
    const prBodyFailed = tool === 'complete' && typeof result.pullRequestBodyError === 'string';
    const previousPr = previous.pullRequest;
    const reconciledPr = tool === 'complete' && !prBodyFailed
      && result.status === 'awaiting_merge' && current.status === 'awaiting_merge'
      && previousPr !== undefined && current.pullRequest?.number === previousPr.number
      && current.pullRequest.url === previousPr.url
      && previous.notifications?.some((notice) => notice.prFailure !== undefined);
    if (tool !== 'publish_pr' || typeof result.workLogError !== 'string') {
      await sendSavedGoalNotifications(input.cwd, previous, current, options.webhookUrl,
        ...(reconciledPr ? [true] as const : [] as const));
    }
    return jsonResult(result, prBodyFailed
      || (tool === 'remove' && typeof result.workLogError === 'string'));
  } catch (error) { return errorResult(errorContext, error); }
}
