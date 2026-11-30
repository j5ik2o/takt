import type { TaskInfo } from '../../infra/task/types.js';
import { resolveConfigValue } from '../../infra/config/index.js';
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
  readonly recordPrepared: () => void;
}

/** Preparation input for replacing an unfinished PR merge clone, built outside the removal gate. */
export function prMergeClonePreparationInput(
  task: TaskInfo, input: PrMergeClonePreparationFields,
): Preparation {
  return {
    projectCwd: input.projectCwd, cwd: input.cwd, taskName: task.name, prNumber: input.prNumber,
    headBranch: input.headBranch, baseBranch: input.baseBranch, headSha: input.headSha,
    headRepositoryUrl: input.headRepositoryUrl, headRepositoryPushUrls: [...input.headRepositoryPushUrls],
    baseRepositoryUrl: input.baseRepositoryUrl, baseDiffRef: input.baseDiffRef, abortSignal: input.abortSignal,
    allowGitHooks: resolveConfigValue(input.projectCwd, 'allowGitHooks') === true,
    recordPrepared: input.recordPrepared,
  };
}
