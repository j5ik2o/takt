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
  readonly headRepositoryUrl: string;
  readonly headRepositoryPushUrls: readonly string[];
  readonly baseRepositoryUrl: string;
  readonly baseDiffRef: string;
  /** #294: the clone gate the executing task holds for the whole preparation. */
  readonly gateLease?: CloneGateLease;
  /** #294: the running execution that records `prepared` and the swap operation ID. */
  readonly recordExecutionId?: string;
  /** #294: the saved prepared record, read under the gate. */
  readonly readPreparedRecord?: () => { readonly prepared: boolean | undefined; readonly operationId: string | undefined };
  /** #294: a direct `takt merge` task is created prepared, so this entry never replaces its clone. */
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
    headRepositoryUrl: input.headRepositoryUrl, headRepositoryPushUrls: [...input.headRepositoryPushUrls],
    baseRepositoryUrl: input.baseRepositoryUrl, baseDiffRef: input.baseDiffRef, abortSignal: input.abortSignal,
    allowGitHooks: resolveConfigValue(input.projectCwd, 'allowGitHooks') === true,
    ...(input.gateLease === undefined ? {} : { gateLease: input.gateLease }),
    ...(input.recordExecutionId === undefined ? {} : { recordExecutionId: input.recordExecutionId }),
    ...(input.readPreparedRecord === undefined ? {} : { readPreparedRecord: input.readPreparedRecord }),
    ...(input.allowReplacement === undefined ? {} : { allowReplacement: input.allowReplacement }),
    ...(input.recordPreparedForOperation === undefined
      ? {} : { recordPreparedForOperation: input.recordPreparedForOperation }),
  };
}
