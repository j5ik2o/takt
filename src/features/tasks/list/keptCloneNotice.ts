import { dirname } from 'node:path';
import { getLabel } from '../../../shared/i18n/index.js';
import { sanitizeTerminalText } from '../../../shared/utils/text.js';
import { info } from '../../../shared/ui/index.js';
import { retireClone, type CloneRetirement } from '../../../infra/task/clone.js';
import type { TaskListItem } from '../../../infra/task/types.js';

type KeptCloneLanguage = 'en' | 'ja' | undefined;

const CHECK_LABEL_KEYS = [
  'taskDeletion.keptCloneCheckStatus',
  'taskDeletion.keptCloneCheckStash',
  'taskDeletion.keptCloneCheckIgnored',
  'taskDeletion.keptCloneCheckBranches',
] as const;

export function keptCloneCheckLines(language: KeptCloneLanguage): string[] {
  return CHECK_LABEL_KEYS.map((key) => getLabel(key, language));
}

export function keptCloneFirstLine(retirement: CloneRetirement, language: KeptCloneLanguage): string | undefined {
  if (retirement.outcome === 'none') return undefined;
  if (retirement.outcome === 'kept-ownership-unknown') {
    return getLabel('taskDeletion.worktreeKeptOwnershipUnverified', language);
  }
  if (retirement.location.verified) {
    return getLabel('taskDeletion.worktreeKept', language, { path: sanitizeTerminalText(retirement.location.path) });
  }
  return getLabel('taskDeletion.worktreeKeptUnverified', language);
}

export function keptCloneNoteLines(retirement: CloneRetirement, language: KeptCloneLanguage): string[] {
  const firstLine = keptCloneFirstLine(retirement, language);
  if (firstLine === undefined) return [];
  return [firstLine, ...keptCloneCheckLines(language)];
}

export function printKeptCloneCheckLines(language: KeptCloneLanguage): void {
  for (const line of keptCloneCheckLines(language)) {
    info(line);
  }
}

export function printKeptCloneNotice(retirement: CloneRetirement, language: KeptCloneLanguage): void {
  for (const line of keptCloneNoteLines(retirement, language)) {
    info(line);
  }
}

export function verifiedKeptClonePath(retirement: CloneRetirement): string | undefined {
  if (retirement.outcome === 'kept' && retirement.location.verified) return retirement.location.path;
  return undefined;
}

export function retireTaskClone(task: TaskListItem): CloneRetirement {
  return retireClone({ projectDir: dirname(dirname(task.filePath)), task });
}

export function verifiedTaskClonePath(task: TaskListItem): string | undefined {
  return verifiedKeptClonePath(retireTaskClone(task));
}
