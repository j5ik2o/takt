import { execFileSync, spawnSync } from 'node:child_process';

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

function isAncestor(cwd: string, ancestor: string, descendant: string, env?: NodeJS.ProcessEnv): boolean {
  const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (result.error !== undefined) throw result.error;
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git merge-base --is-ancestor failed (${result.signal ?? result.status}): ${result.stderr.trim()}`);
}

function hasMergeHead(cwd: string, env?: NodeJS.ProcessEnv): boolean {
  const result = spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (result.error !== undefined) throw result.error;
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git rev-parse MERGE_HEAD failed (${result.signal ?? result.status}): ${result.stderr.trim()}`);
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
    return {
      collapsedTo: 'first_parent',
      resultTreeOid,
      firstParentTreeOid,
      secondParentTreeOid,
    };
  }
  if (resultTreeOid === secondParentTreeOid) {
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
