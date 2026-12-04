import { readRecoveryRef, type RecoveryRefMissingReason } from '../../infra/task/taskRecoveryGit.js';
import type { TaskRecord } from '../../infra/task/schema.js';
import { realpathNative } from '../../shared/utils/pathBoundary.js';
import { isValidLocalBranchName } from '../../shared/utils/gitBranchValidation.js';
import { assertTaskStateWorktreeOwnership } from '../tasks/taskStateWorktreeOwnership.js';

type RefField = 'currentHead' | 'currentBaseSha';
type MissingReason = RecoveryRefMissingReason | 'worktree_unverified' | 'invalid_ref_name'
  | 'superseded' | 'record_unavailable';
type Missing = { field: RefField; reason: MissingReason } | { field: 'worktreeDirty'; reason: 'not_checked' };

function sameAttempt(record: TaskRecord, current: TaskRecord | undefined): boolean {
  return current !== undefined && record.goal_id === current.goal_id
    && record.execution_id === current.execution_id && record.status === current.status
    && record.run_slug === current.run_slug && record.branch === current.branch
    && record.base_branch === current.base_branch && record.worktree_path === current.worktree_path;
}

export async function readRecoveryReconcile(
  cwd: string, record: TaskRecord, signal: AbortSignal, reread: () => TaskRecord | undefined,
) {
  const deadline = performance.now() + 10_000;
  const saved = {
    attempt: { executionId: record.execution_id, runSlug: record.run_slug },
    observedAt: new Date().toISOString(),
    branch: record.branch,
    baseBranch: record.base_branch,
    resume: { startStep: record.start_step, resumeStep: record.resume_point?.stack.at(-1)?.step },
    publication: {
      autoPr: record.auto_pr,
      shouldPublishBranchToOrigin: record.should_publish_branch_to_origin,
      savedPrUrl: record.pr_url ?? null,
    },
    remoteChecked: false,
  };
  const dirty: Missing = { field: 'worktreeDirty', reason: 'not_checked' };
  const unavailable = (state: 'unavailable' | 'superseded', reason: MissingReason) => ({
    ...saved, local: { state, missing: [dirty, { field: 'currentHead', reason }, { field: 'currentBaseSha', reason }] },
  });

  try {
    if (!sameAttempt(record, reread())) return unavailable('superseded', 'superseded');
    let worktreePath: string;
    try {
      if (record.worktree_path === undefined) return unavailable('unavailable', 'worktree_unverified');
      assertTaskStateWorktreeOwnership(cwd, { branch: record.branch, worktreePath: record.worktree_path });
      worktreePath = realpathNative(record.worktree_path);
    } catch {
      return unavailable('unavailable', 'worktree_unverified');
    }
    const head = await readRecoveryRef(worktreePath, 'HEAD', signal, deadline);
    const base = record.base_branch;
    const currentBase = base !== undefined && /^[\w./-]+$/.test(base) && isValidLocalBranchName(base)
      ? await readRecoveryRef(realpathNative(cwd), `refs/heads/${base}`, signal, deadline)
      : { reason: 'invalid_ref_name' as const };
    if (!sameAttempt(record, reread())) return unavailable('superseded', 'superseded');
    const missing: Missing[] = [dirty];
    if ('reason' in head) missing.push({ field: 'currentHead', reason: head.reason });
    if ('reason' in currentBase) missing.push({ field: 'currentBaseSha', reason: currentBase.reason });
    return {
      ...saved,
      local: {
        state: 'observed', worktreePath,
        ...('sha' in head ? { currentHead: head.sha } : {}),
        ...('sha' in currentBase ? { currentBaseSha: currentBase.sha } : {}),
        missing,
      },
    };
  } catch {
    return unavailable('unavailable', 'record_unavailable');
  }
}
