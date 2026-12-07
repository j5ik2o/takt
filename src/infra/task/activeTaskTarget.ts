import type { TaskRecord, TaskStatus } from './schema.js';

export type ActiveTaskTarget =
  | { kind: 'pr'; value: number }
  | { kind: 'issue'; value: number }
  | { kind: 'branch'; value: string };

export class ActiveTaskTargetConflictError extends Error {
  constructor(
    readonly target: ActiveTaskTarget,
    readonly existingTaskName: string,
    readonly existingTaskStatus: 'pending' | 'running',
  ) {
    super(
      `Active task target already exists: ${target.kind}=${String(target.value)} `
      + `(${existingTaskName}, ${existingTaskStatus})`,
    );
    this.name = 'ActiveTaskTargetConflictError';
  }
}

function isActiveStatus(status: TaskStatus): status is 'pending' | 'running' {
  return status === 'pending' || status === 'running';
}

function isRunningStatus(status: TaskStatus): status is 'running' {
  return status === 'running';
}

function normalizeBranchTarget(branch: string | undefined): string | undefined {
  if (branch === undefined) return undefined;
  const trimmed = branch.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

type TargetTask = Pick<TaskRecord, 'pr_number' | 'issue' | 'branch' | 'merge_task' | 'merge_head_repository_url'>;

function candidateTargets(candidate: TargetTask): ActiveTaskTarget[] {
  const normalizedBranch = normalizeBranchTarget(candidate.branch);
  return [
    ...(candidate.pr_number !== undefined ? [{ kind: 'pr' as const, value: candidate.pr_number }] : []),
    ...(candidate.issue !== undefined ? [{ kind: 'issue' as const, value: candidate.issue }] : []),
    ...(normalizedBranch !== undefined ? [{ kind: 'branch' as const, value: normalizedBranch }] : []),
  ];
}

function matchesTarget(task: TaskRecord, target: ActiveTaskTarget): boolean {
  switch (target.kind) {
    case 'pr':
      return task.pr_number === target.value;
    case 'issue':
      return task.issue === target.value;
    case 'branch':
      return normalizeBranchTarget(task.branch) === target.value;
  }
}

function isForkMergeBranchExclusion(
  existing: TaskRecord,
  candidate: TargetTask,
  target: ActiveTaskTarget,
): boolean {
  return target.kind === 'branch'
    && existing.merge_task === true
    && candidate.merge_task === true
    && existing.merge_head_repository_url !== candidate.merge_head_repository_url;
}

function findTaskTargetConflict(
  tasks: readonly TaskRecord[],
  candidate: TargetTask,
  targets: readonly ActiveTaskTarget[],
  matchesStatus: (status: TaskStatus) => status is 'pending' | 'running',
): ActiveTaskTargetConflictError | undefined {
  for (const target of targets) {
    const existing = tasks.find((task) => matchesStatus(task.status)
      && matchesTarget(task, target)
      && !isForkMergeBranchExclusion(task, candidate, target));
    if (existing && matchesStatus(existing.status)) {
      return new ActiveTaskTargetConflictError(target, existing.name, existing.status);
    }
  }
  return undefined;
}

export function findActiveTaskTargetConflict(
  tasks: readonly TaskRecord[],
  candidate: TargetTask,
): ActiveTaskTargetConflictError | undefined {
  return findTaskTargetConflict(tasks, candidate, candidateTargets(candidate), isActiveStatus);
}

export function findRunningTaskTargetConflict(
  tasks: readonly TaskRecord[],
  candidate: TargetTask,
): ActiveTaskTargetConflictError | undefined {
  // Tasks that share only an issue get separate generated branches, so they may run side by side.
  const targets = candidateTargets(candidate).filter((target) => target.kind !== 'issue');
  return findTaskTargetConflict(tasks, candidate, targets, isRunningStatus);
}
