import { basename, dirname, join } from 'node:path';
import type { TaskInfo } from '../../infra/task/types.js';
import { resolveConfigValue } from '../../infra/config/index.js';
import type { CloneGateLease } from './clone-swap-gate.js';
import { preparePrMergeCloneReplacement } from './pr-merge-clone-preparation.js';

type Preparation = Parameters<typeof preparePrMergeCloneReplacement>[0];

export interface PrMergeClonePreparationFields {
  readonly projectCwd: string;
  readonly abortSignal?: AbortSignal;
  readonly prNumber: number;
  readonly cwd: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha: string;
  readonly initialHeadSha?: string;
  readonly headRepositoryUrl: string;
  readonly headRepositoryPushUrls: readonly string[];
  readonly baseRepositoryUrl: string;
  readonly baseDiffRef: string;
  /** #294: the clone gate the executing task holds for the whole preparation. */
  readonly gateLease?: CloneGateLease;
  /** #294: the running execution that records `prepared` and the swap operation ID. */
  readonly recordExecutionId?: string;
  /** #294: the operation ID this task was created with; only it may stand in for "no swap yet". */
  readonly freshOperationId?: string;
  /** #294: sync the task store file and its parent after the prepared write. */
  readonly syncPreparedRecord?: () => void;
  /** #294: the saved prepared record, read under the gate. */
  readonly readPreparedRecord?: () => { readonly prepared: boolean | undefined; readonly operationId: string | undefined };
  /** #294: only a saved, unprepared re-execution may replace its clone; a new direct task may not. */
  readonly allowReplacement?: boolean;
  /** #294: the store update that writes `prepared` and the operation ID together. */
  readonly recordPreparedForOperation?: (
    operationId: string,
  ) => { readonly prepared: boolean; readonly operationId: string | undefined };
}

/** Preparation input for replacing an unfinished PR merge clone. */
export function prMergeClonePreparationInput(
  task: TaskInfo, input: PrMergeClonePreparationFields,
): Preparation {
  return {
    projectCwd: input.projectCwd, cwd: input.cwd, taskName: task.name, prNumber: input.prNumber,
    headBranch: input.headBranch, baseBranch: input.baseBranch, headSha: input.headSha,
    ...(input.initialHeadSha === undefined ? {} : { initialHeadSha: input.initialHeadSha }),
    headRepositoryUrl: input.headRepositoryUrl, headRepositoryPushUrls: [...input.headRepositoryPushUrls],
    baseRepositoryUrl: input.baseRepositoryUrl, baseDiffRef: input.baseDiffRef, abortSignal: input.abortSignal,
    allowGitHooks: resolveConfigValue(input.projectCwd, 'allowGitHooks') === true,
    ...(input.gateLease === undefined ? {} : { gateLease: input.gateLease }),
    ...(input.recordExecutionId === undefined ? {} : { recordExecutionId: input.recordExecutionId }),
    ...(input.syncPreparedRecord === undefined ? {} : { syncPreparedRecord: input.syncPreparedRecord }),
    ...(input.freshOperationId === undefined ? {} : { freshOperationId: input.freshOperationId }),
    ...(input.readPreparedRecord === undefined ? {} : { readPreparedRecord: input.readPreparedRecord }),
    ...(input.allowReplacement === undefined ? {} : { allowReplacement: input.allowReplacement }),
    ...(input.recordPreparedForOperation === undefined
      ? {} : { recordPreparedForOperation: input.recordPreparedForOperation }),
  };
}

/**
 * #294: the sibling names a swap of this clone would use before its operation ID is known. A new
 * task checks the bare journal name, so a journal left by an earlier failed attempt is seen even
 * when its operation ID differs.
 */
export function createPrMergeCloneSiblingNames(clonePath: string): { readonly journalBare: string } {
  const base = dirname(clonePath);
  const name = basename(clonePath);
  return { journalBare: join(base, `${name}--journal`) };
}
