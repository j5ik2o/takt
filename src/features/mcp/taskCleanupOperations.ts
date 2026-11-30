import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { TaskRunner } from '../../infra/task/runner.js';
import type { TaskListItem } from '../../infra/task/types.js';
import { retireClone, type CloneRetirement } from '../../infra/task/clone.js';
import { resolveConfigValue } from '../../infra/config/index.js';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';
import { selectTasksForDeletion } from '../tasks/list/taskDeleteSelection.js';
import { executeTaskDeletion } from '../tasks/list/taskDeleteExecution.js';
import { keptCloneCheckLines } from '../tasks/list/keptCloneNotice.js';
import { assertCwdAllowedByMcpRoot, type McpOperationDependencies } from './operations.js';
import { jsonResult, MCP_RESPONSE_MAX_BYTES } from './response.js';
import type { CleanupTasksInput } from './schemas.js';

const REMOTE_TASK_REASON = 'The task is assigned to a remote worker; remove it with takt_remove_goal_task.';
const FAILED_TASK_REASON = 'The task could not be removed. Check its state with takt_list_tasks before retrying.';

type KeptClone = { path: string } | { pathUnverified: true; ownershipUnverified?: true };

interface CleanupTaskIdentity {
  name: string;
  kind: TaskListItem['kind'];
  goalId?: string;
  branch?: string;
}

interface CleanupResultEntry extends CleanupTaskIdentity {
  success: boolean;
  worktreeKept?: KeptClone;
  reason?: string;
}

function taskIdentity(task: TaskListItem): CleanupTaskIdentity {
  return {
    name: task.name,
    kind: task.kind,
    ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
    ...(task.branch !== undefined ? { branch: task.branch } : {}),
  };
}

function keptClone(retirement: CloneRetirement | undefined): KeptClone | undefined {
  if (retirement === undefined || retirement.outcome === 'none') return undefined;
  if (retirement.outcome === 'kept-ownership-unknown') return { pathUnverified: true, ownershipUnverified: true };
  return retirement.location.verified ? { path: retirement.location.path } : { pathUnverified: true };
}

function cleanupPayload(results: CleanupResultEntry[], remainingCount: number, anyKept: boolean, language: 'en' | 'ja'): Record<string, unknown> {
  return {
    results,
    ...(anyKept ? { keptCloneNotes: keptCloneCheckLines(language) } : {}),
    ...(remainingCount > 0 ? { remainingCount } : {}),
  };
}

function fitsResponse(payload: Record<string, unknown>): boolean {
  const text = JSON.stringify(payload);
  const envelope = JSON.stringify({ isError: true, content: [{ type: 'text', text }] });
  return Buffer.byteLength(envelope) <= MCP_RESPONSE_MAX_BYTES;
}

export async function cleanupTaktTasks(input: CleanupTasksInput, deps: McpOperationDependencies): Promise<CallToolResult> {
  try {
    assertCwdAllowedByMcpRoot(input.cwd, deps.allowedProjectRoot);
    const tasks = selectTasksForDeletion(new TaskRunner(input.cwd).listAllTaskItems(), {
      status: input.statuses, goal: input.goalId, branch: input.branch,
    });
    if (input.confirm !== true) {
      return jsonResult({ tasks: tasks.map(taskIdentity) });
    }
    const language = resolveConfigValue(input.cwd, 'language');
    const results: CleanupResultEntry[] = [];
    let anyKept = false;
    for (const task of tasks) {
      // 削除前に、このタスクが作る最大の結果で応答に収まるかを確かめる。
      // 収まらないタスクは削除せず、remainingCount として数える。
      const estimatedKept = keptClone(retireClone({ projectDir: input.cwd, task }));
      const worstEntry: CleanupResultEntry = {
        ...taskIdentity(task), success: false, reason: FAILED_TASK_REASON,
        ...(estimatedKept !== undefined ? { worktreeKept: estimatedKept } : {}),
      };
      const candidate = cleanupPayload([...results, worstEntry], tasks.length - results.length - 1,
        anyKept || estimatedKept !== undefined, language);
      if (results.length > 0 && !fitsResponse(candidate)) break;
      // #294: the deletion takes the clone gate of a saved PR merge task before it reads it.
      const [result] = await executeTaskDeletion([task]);
      if (result === undefined) break;
      const kept = result.success ? keptClone(result.retirement) : undefined;
      results.push({
        ...taskIdentity(task),
        success: result.success,
        ...(kept !== undefined ? { worktreeKept: kept } : {}),
        ...(!result.success
          ? { reason: task.remoteAssignment !== undefined ? REMOTE_TASK_REASON : FAILED_TASK_REASON }
          : {}),
      });
      if (kept !== undefined) anyKept = true;
    }
    return jsonResult(
      cleanupPayload(results, tasks.length - results.length, anyKept, language),
      results.some((result) => !result.success),
    );
  } catch (error) {
    return jsonResult({ error: safeExternalErrorMessage(error) }, true);
  }
}
