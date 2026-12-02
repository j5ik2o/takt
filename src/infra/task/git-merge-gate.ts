import { execFileSync } from 'node:child_process';

export type GitMergeFastForwardMode = 'ff' | 'no-ff' | 'ff-only';

export type GitMergeArgsSpec =
  | {
      readonly kind: 'merge';
      readonly ffMode: GitMergeFastForwardMode;
      readonly ref: string;
      readonly noEdit?: boolean;
    }
  | {
      readonly kind: 'squash';
      readonly ref: string;
    }
  | {
      readonly kind: 'abort';
    };

export interface MergeTreeInvariantCheck {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly firstParent: string;
  readonly secondParent: string;
  readonly resultTreeOid: string;
}

export type MergeTreeCollapseViolation =
  | {
      readonly collapsedTo: 'first_parent';
      readonly resultTreeOid: string;
      readonly firstParentTreeOid: string;
      readonly secondParentTreeOid: string;
    }
  | {
      readonly collapsedTo: 'second_parent';
      readonly resultTreeOid: string;
      readonly firstParentTreeOid: string;
      readonly secondParentTreeOid: string;
    };

export interface FinalizeMergeCommitOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly noVerify?: boolean;
}

export function buildGitMergeArgs(spec: GitMergeArgsSpec): string[] {
  if (spec.kind === 'abort') {
    return ['merge', '--abort'];
  }
  if (spec.kind === 'squash') {
    return ['merge', '--ff', '--squash', spec.ref];
  }
  if (spec.ffMode === 'ff-only') {
    return ['merge', '--ff-only', spec.ref];
  }
  const ffFlag = spec.ffMode === 'no-ff' ? '--no-ff' : '--ff';
  return spec.noEdit === false
    ? ['merge', ffFlag, spec.ref]
    : ['merge', ffFlag, '--no-edit', spec.ref];
}

function runGitText(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

function isExitStatusOne(error: unknown): boolean {
  return error instanceof Error && 'status' in error && error.status === 1;
}

function isAncestor(cwd: string, ancestor: string, descendant: string, env?: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return true;
  } catch (error) {
    if (isExitStatusOne(error)) return false;
    throw error;
  }
}

function hasMergeHead(cwd: string, env?: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return true;
  } catch (error) {
    if (isExitStatusOne(error)) return false;
    throw error;
  }
}

function resolveMergeBase(
  cwd: string,
  firstParentOid: string,
  secondParentOid: string,
  env?: NodeJS.ProcessEnv,
): string | undefined {
  try {
    return runGitText(cwd, ['merge-base', firstParentOid, secondParentOid], env);
  } catch (error) {
    if (isExitStatusOne(error)) return undefined;
    throw error;
  }
}

function changedPathsBetween(
  cwd: string,
  fromCommit: string,
  toCommit: string,
  env?: NodeJS.ProcessEnv,
): Set<string> {
  const output = execFileSync('git', ['diff', '--name-only', '-z', fromCommit, toCommit], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return new Set(output.split('\0').filter(Boolean));
}

function isSinglePathMutualConflict(
  cwd: string,
  discardedParentOid: string,
  keptParentOid: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  const mergeBase = resolveMergeBase(cwd, discardedParentOid, keptParentOid, env);
  if (mergeBase === undefined || mergeBase === '') return false;
  const discardedChanged = changedPathsBetween(cwd, mergeBase, discardedParentOid, env);
  if (discardedChanged.size > 1) return false;
  const keptChanged = changedPathsBetween(cwd, mergeBase, keptParentOid, env);
  for (const path of discardedChanged) {
    if (!keptChanged.has(path)) return false;
  }
  return true;
}

export function detectSingleParentTreeCollapse(
  check: MergeTreeInvariantCheck,
): MergeTreeCollapseViolation | undefined {
  const { cwd, env, firstParent, secondParent } = check;
  const resultTreeOid = check.resultTreeOid.trim();
  const firstParentOid = runGitText(cwd, ['rev-parse', '--verify', `${firstParent}^{commit}`], env);
  const secondParentOid = runGitText(cwd, ['rev-parse', '--verify', `${secondParent}^{commit}`], env);

  if (isAncestor(cwd, firstParentOid, secondParentOid, env) || isAncestor(cwd, secondParentOid, firstParentOid, env)) {
    return undefined;
  }

  const firstParentTreeOid = runGitText(cwd, ['rev-parse', '--verify', `${firstParentOid}^{tree}`], env);
  const secondParentTreeOid = runGitText(cwd, ['rev-parse', '--verify', `${secondParentOid}^{tree}`], env);
  if (firstParentTreeOid === secondParentTreeOid) {
    return undefined;
  }

  if (resultTreeOid === firstParentTreeOid) {
    if (isSinglePathMutualConflict(cwd, secondParentOid, firstParentOid, env)) {
      return undefined;
    }
    return {
      collapsedTo: 'first_parent',
      resultTreeOid,
      firstParentTreeOid,
      secondParentTreeOid,
    };
  }
  if (resultTreeOid === secondParentTreeOid) {
    if (isSinglePathMutualConflict(cwd, firstParentOid, secondParentOid, env)) {
      return undefined;
    }
    return {
      collapsedTo: 'second_parent',
      resultTreeOid,
      firstParentTreeOid,
      secondParentTreeOid,
    };
  }
  return undefined;
}

export function assertMergePreservesBothParents(check: MergeTreeInvariantCheck): void {
  const violation = detectSingleParentTreeCollapse(check);
  if (violation === undefined) return;
  const collapsedParent = violation.collapsedTo === 'first_parent'
    ? `${check.firstParent} (first_parent)`
    : `${check.secondParent} (second_parent)`;
  throw new Error(
    `Refusing destructive merge: resulting tree ${violation.resultTreeOid} is identical to ${collapsedParent} tree, discarding the other parent's changes`,
  );
}

export function finalizeMergeCommit(cwd: string, options?: FinalizeMergeCommitOptions): void {
  const env = options?.env;
  if (!hasMergeHead(cwd, env)) {
    throw new Error('Cannot finalize merge commit: MERGE_HEAD is not present');
  }
  if (runGitText(cwd, ['ls-files', '-u'], env) !== '') {
    throw new Error('Cannot finalize merge commit: unmerged files remain');
  }
  const resultTreeOid = runGitText(cwd, ['write-tree'], env);
  assertMergePreservesBothParents({
    cwd,
    env,
    firstParent: 'HEAD',
    secondParent: 'MERGE_HEAD',
    resultTreeOid,
  });
  const commitArgs = options?.noVerify === true
    ? ['commit', '--no-verify', '--no-edit']
    : ['commit', '--no-edit'];
  execFileSync('git', commitArgs, { cwd, env, stdio: 'pipe' });
  if (hasMergeHead(cwd, env)) {
    throw new Error('PR merge commit was not created');
  }
}
