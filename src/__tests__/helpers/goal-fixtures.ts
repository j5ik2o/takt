export const goalId = '550e8400-e29b-41d4-a716-446655440000';

export function goalInput() {
  return {
    objective: 'ローカルのゴールを管理する',
    outOfScope: ['GitHub連携'],
    acceptanceCriteria: ['TUIで登録したゴールを読み取れる'],
    constraints: [],
  };
}

export function goalRecord() {
  return {
    id: goalId,
    creationOrigin: 'manager' as const,
    questionRoute: 'human' as const,
    ...goalInput(),
    mode: 'local' as const,
    status: 'created' as const,
    executionStatus: 'active' as const,
    acceptanceCriteriaVersion: 1,
    workLog: [],
    branch: 'takt/20261004T1443-goal-550e8400',
    startBranch: 'main',
    integrationBranch: 'main',
  };
}

type IntegrateGoalTask = typeof import('../../infra/goals/integration.js').integrateGoalTask;

// Exercise historical callers with both flag values even after the option leaves the production API.
export type GoalIntegrationWithLegacyFlag = (
  cwd: string, goalId: string, taskName: string, expectedSha: string, signal: AbortSignal | undefined,
  notifications: Parameters<IntegrateGoalTask>[5], language: Parameters<IntegrateGoalTask>[6],
  preserveWorktree: boolean,
) => ReturnType<IntegrateGoalTask>;
