import { createHash } from 'node:crypto';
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
const CURSOR_VERSION = '1';

type CleanupMode = 'preview' | 'confirm';

// 並びと続きの位置は記録の内容から作る固定長のダイジェストで表す。
// タスク名や作成日時には長さの上限がないので、カーソルに入れると応答の切り詰めで壊れる。
interface CleanupPosition {
  readonly key: string;
  readonly skipSameKey: number;
}

interface CleanupCursor extends CleanupPosition {
  readonly mode: CleanupMode;
  readonly filter: string;
}

interface CleanupCandidate {
  readonly task: TaskListItem;
  readonly key: string;
}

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

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 16);
}

function taskKey(task: TaskListItem): string {
  return digest([
    task.name, task.kind, task.createdAt, task.content, task.goalId ?? null, task.branch ?? null,
    task.executionId ?? null, task.runSlug ?? null, task.worktreePath ?? null, task.startedAt ?? null,
    task.completedAt ?? null, task.prUrl ?? null,
    task.remoteAssignment?.executionId ?? null, task.remoteAssignment?.requestId ?? null,
  ]);
}

function filterDigest(input: CleanupTasksInput): string {
  return digest([
    input.cwd,
    input.statuses === undefined ? null : [...new Set(input.statuses)].sort(),
    input.goalId ?? null,
    input.branch ?? null,
  ]);
}

function encodeCursor(cursor: CleanupCursor): string {
  return [CURSOR_VERSION, cursor.mode === 'preview' ? 'p' : 'c', cursor.filter, cursor.key, cursor.skipSameKey].join('.');
}

// 書式は入力スキーマが検査済み。ここでは呼び出しの条件と合うかだけを見る。
function parseCursor(raw: string, mode: CleanupMode, filter: string): CleanupPosition {
  const [, modeTag, cursorFilter, key, skipSameKey] = raw.split('.');
  const cursorMode: CleanupMode = modeTag === 'p' ? 'preview' : 'confirm';
  if (cursorMode !== mode) {
    throw new Error(cursorMode === 'preview'
      ? 'Invalid cursor: the cursor continues a preview. To remove the previewed tasks, call with confirm true and no cursor.'
      : 'Invalid cursor: the cursor continues a removal. Pass it with confirm true.');
  }
  if (cursorFilter !== filter) {
    throw new Error('Invalid cursor: the cursor does not match the current cleanup filters.');
  }
  return { key: key!, skipSameKey: Number(skipSameKey) };
}

function candidatesAfter(tasks: readonly TaskListItem[], start: CleanupPosition | undefined): CleanupCandidate[] {
  const sorted = tasks.map((task) => ({ task, key: taskKey(task) }))
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  if (start === undefined) return sorted;
  let skipped = 0;
  return sorted.filter(({ key }) => {
    if (key !== start.key) return key > start.key;
    skipped++;
    return skipped > start.skipSameKey;
  });
}

function advance(position: CleanupPosition | undefined, key: string): CleanupPosition {
  return { key, skipSameKey: position?.key === key ? position.skipSameKey + 1 : 1 };
}

function keptClone(retirement: CloneRetirement | undefined): KeptClone | undefined {
  if (retirement === undefined || retirement.outcome === 'none') return undefined;
  if (retirement.outcome === 'kept-ownership-unknown') return { pathUnverified: true, ownershipUnverified: true };
  return retirement.location.verified ? { path: retirement.location.path } : { pathUnverified: true };
}

function withContinuation(body: Record<string, unknown>, remainingCount: number, nextCursor: string | undefined): Record<string, unknown> {
  return { ...body, ...(nextCursor !== undefined ? { remainingCount, nextCursor } : {}) };
}

function cleanupBody(results: CleanupResultEntry[], anyKept: boolean, language: 'en' | 'ja'): Record<string, unknown> {
  return { results, ...(anyKept ? { keptCloneNotes: keptCloneCheckLines(language) } : {}) };
}

function fitsResponse(payload: Record<string, unknown>): boolean {
  const text = JSON.stringify(payload);
  const envelope = JSON.stringify({ isError: true, content: [{ type: 'text', text }] });
  return Buffer.byteLength(envelope) <= MCP_RESPONSE_MAX_BYTES;
}

export async function cleanupTaktTasks(input: CleanupTasksInput, deps: McpOperationDependencies): Promise<CallToolResult> {
  try {
    assertCwdAllowedByMcpRoot(input.cwd, deps.allowedProjectRoot);
    const mode: CleanupMode = input.confirm === true ? 'confirm' : 'preview';
    const filter = filterDigest(input);
    const start = input.cursor === undefined ? undefined : parseCursor(input.cursor, mode, filter);
    const candidates = candidatesAfter(selectTasksForDeletion(new TaskRunner(input.cwd).listAllTaskItems(), {
      status: input.statuses, goal: input.goalId, branch: input.branch,
    }), start);
    const cursorAt = (position: CleanupPosition | undefined, remainingCount: number): string | undefined =>
      remainingCount > 0 && position !== undefined ? encodeCursor({ mode, filter, ...position }) : undefined;

    if (mode === 'preview') {
      const tasks: CleanupTaskIdentity[] = [];
      let position = start;
      for (const { task, key } of candidates) {
        const next = advance(position, key);
        const identity = taskIdentity(task);
        const remainingCount = candidates.length - tasks.length - 1;
        if (tasks.length > 0
          && !fitsResponse(withContinuation({ tasks: [...tasks, identity] }, remainingCount, cursorAt(next, remainingCount)))) break;
        tasks.push(identity);
        position = next;
      }
      const remainingCount = candidates.length - tasks.length;
      return jsonResult(withContinuation({ tasks }, remainingCount, cursorAt(position, remainingCount)));
    }

    const language = resolveConfigValue(input.cwd, 'language');
    const results: CleanupResultEntry[] = [];
    let anyKept = false;
    let position = start;
    for (const { task, key } of candidates) {
      const next = advance(position, key);
      const remainingCount = candidates.length - results.length - 1;
      // 削除前に、このタスクが作る最大の結果と続きのカーソルで応答に収まるかを確かめる。
      // 収まらないタスクは削除せず、remainingCount として数える。
      const estimatedKept = keptClone(retireClone({ projectDir: input.cwd, task }));
      const worstEntry: CleanupResultEntry = {
        ...taskIdentity(task), success: false, reason: FAILED_TASK_REASON,
        ...(estimatedKept !== undefined ? { worktreeKept: estimatedKept } : {}),
      };
      const candidate = withContinuation(cleanupBody([...results, worstEntry], anyKept || estimatedKept !== undefined, language),
        remainingCount, cursorAt(next, remainingCount));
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
      position = next;
    }
    const remainingCount = candidates.length - results.length;
    return jsonResult(
      withContinuation(cleanupBody(results, anyKept, language), remainingCount, cursorAt(position, remainingCount)),
      results.some((result) => !result.success),
    );
  } catch (error) {
    return jsonResult({ error: safeExternalErrorMessage(error) }, true);
  }
}
