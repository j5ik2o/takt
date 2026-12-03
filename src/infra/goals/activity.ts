import type { Goal } from './schema.js';

type GoalActivity = Pick<Goal, 'id' | 'status' | 'executionStatus'>;

// daemon から到達するので、task/schema を読まずに、使う列だけを持つ形をここに書く
// （task/schema は barrel 経由で同期 fs を引き込む）。
interface MergeTaskActivity {
  readonly goal_id?: string;
  readonly merge_task?: boolean;
  readonly status: string;
}

export function isGoalFinished(goal: Pick<Goal, 'status' | 'executionStatus'>): boolean {
  return goal.status === 'completed' || goal.executionStatus === 'aborted';
}

export function isGoalAwaitingHumanMerge(goal: Pick<Goal, 'id' | 'status'>, tasks: readonly MergeTaskActivity[]): boolean {
  if (goal.status !== 'awaiting_merge') return false;
  const mergeTasks = tasks.filter((task) => task.goal_id === goal.id && task.merge_task === true);
  if (mergeTasks.some((task) => task.status === 'pending' || task.status === 'running')) return false;
  // 仕上げタスクは tasks.yaml の末尾へ追加されるため、配列順を使う。
  const lastStatus = mergeTasks.at(-1)?.status;
  return lastStatus !== 'failed' && lastStatus !== 'exceeded' && lastStatus !== 'pr_failed';
}

export function isGoalPatrolCandidate(goal: GoalActivity, tasks: readonly MergeTaskActivity[]): boolean {
  return goal.executionStatus === 'active' && goal.status !== 'completed' && !isGoalAwaitingHumanMerge(goal, tasks);
}
