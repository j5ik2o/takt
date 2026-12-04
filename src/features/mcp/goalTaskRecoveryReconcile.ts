import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { AsyncCommand } from '../../infra/daemon/command.js';
import type { TaskRecord } from '../../infra/task/schema.js';
import { isValidLocalBranchName } from '../../shared/utils/gitBranchValidation.js';
import { assertTaskStateWorktreeOwnership } from '../tasks/taskStateWorktreeOwnership.js';

type RefField = 'currentHead' | 'currentBaseSha';
type MissingReason = 'worktree_unverified' | 'repository_mismatch' | 'deadline' | 'unparseable'
  | 'command_failed' | 'invalid_ref_name' | 'superseded' | 'record_unavailable';
type Missing = { field: RefField; reason: MissingReason } | { field: 'worktreeDirty'; reason: 'not_checked' };

const GIT_OVERRIDES = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT', 'GIT_IMPLICIT_WORK_TREE',
]);

function repositoryIdentity(target: string) {
  return [target, join(target, '.git')].map((path) => {
    const stat = lstatSync(path, { bigint: true });
    return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
  }).join('/');
}

async function readRef(
  target: string, ref: string, signal: AbortSignal, deadline: number,
): Promise<{ sha: string } | { reason: MissingReason }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !GIT_OVERRIDES.has(key) && !/^GIT_CONFIG_(KEY|VALUE)_/.test(key)));
  env.GIT_CEILING_DIRECTORIES = dirname(target);
  env.GIT_TERMINAL_PROMPT = '0';
  const command = new AsyncCommand();
  const run = (args: string[], timeoutMs: number) => command.run({
    executable: 'git', args: ['-C', target, 'rev-parse', ...args], cwd: target, env, maxOutputBytes: 4096,
  }, { signal, timeoutMs: Math.min(3000, timeoutMs) });
  try {
    let remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return { reason: 'deadline' };
    if (realpathSync(target) !== target) return { reason: 'repository_mismatch' };
    let identity: string;
    try {
      identity = repositoryIdentity(target);
    } catch {
      return { reason: 'repository_mismatch' };
    }
    const top = await run(['--show-toplevel'], remaining);
    if (top.code !== 0) return { reason: 'repository_mismatch' };
    const topPath = Buffer.from(top.stdout).toString('utf8').replace(/\r?\n$/, '');
    if (top.truncated || /[\r\n]/.test(topPath) || !isAbsolute(topPath)) return { reason: 'unparseable' };
    if (realpathSync(topPath) !== target || repositoryIdentity(target) !== identity) {
      return { reason: 'repository_mismatch' };
    }
    remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return { reason: 'deadline' };
    const value = await run(['--verify', '--quiet', '--end-of-options', ref], remaining);
    if (realpathSync(target) !== target || repositoryIdentity(target) !== identity) {
      return { reason: 'repository_mismatch' };
    }
    if (value.truncated) return { reason: 'unparseable' };
    if (value.code !== 0) return { reason: 'command_failed' };
    const sha = Buffer.from(value.stdout).toString('utf8').trim();
    return /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(sha) ? { sha } : { reason: 'unparseable' };
  } catch {
    return { reason: performance.now() >= deadline ? 'deadline' : 'command_failed' };
  }
}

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
      worktreePath = realpathSync(record.worktree_path);
    } catch {
      return unavailable('unavailable', 'worktree_unverified');
    }
    const head = await readRef(worktreePath, 'HEAD', signal, deadline);
    const base = record.base_branch;
    const currentBase = base !== undefined && /^[\w./-]+$/.test(base) && isValidLocalBranchName(base)
      ? await readRef(realpathSync(cwd), `refs/heads/${base}`, signal, deadline)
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
