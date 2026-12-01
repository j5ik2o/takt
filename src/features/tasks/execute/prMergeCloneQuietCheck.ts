/**
 * #294: the read-only checks and the small helpers that keep them independent of the executing
 * task's provider and Git settings. A claim, a retry or a deletion reads a saved clone's state
 * before it takes the clone gate, so these helpers read files only and never resolve config.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const OPERATION_ID_PATTERN = /^[0-9a-f]{32}$/u;
/** A path that names one of the swap's own moved copies never becomes a gate key of its own. */
export const MOVED_COPY_PATTERN = /--(?:candidate|backup|journal|unchecked)/u;

/** The clone parents the executing task can use, without reading the project config. */
function legacyCloneRoots(projectDir: string): string[] {
  return [...new Set([
    resolve(dirname(projectDir), 'takt-worktrees'),
    resolve(projectDir, '.takt', 'worktrees'),
  ])];
}

function inside(directory: string, root: string): boolean {
  return directory === root || directory.startsWith(`${root}/`) || directory.startsWith(`${root}\\`);
}

/**
 * #294: the real path of a clone, its parent or the clone base, judged for the clone's
 * preservation and the gate key. This is the one approved `realpathSync` edge for clone reads;
 * the swap compares the same resolution through it. A path that cannot be resolved is unknown,
 * and the caller keeps the clone instead of guessing with the unresolved text.
 */
export function resolveCloneRealPath(candidate: string): string | undefined {
  try {
    return realpathSync(candidate);
  } catch {
    return undefined;
  }
}

/** The gate key's own resolution: an unresolvable parent keeps its unresolved text as the key. */
function realOrUndefined(candidate: string): string | undefined {
  return resolveCloneRealPath(candidate);
}

export interface QuietCloneGateKey {
  readonly parent: string;
  readonly name: string;
}

/**
 * The saved clone path is inside one of the clone boundaries, judged by text and real paths only.
 */
export function isQuietManagedClonePath(projectCwd: string, clonePath: string): boolean {
  const parentCandidate = dirname(resolve(clonePath));
  return legacyCloneRoots(projectCwd).some((root) => inside(parentCandidate, root));
}

/** The gate key of a saved clone path without any project configuration read. */
export function quietCloneGateKey(projectCwd: string, clonePath: string): QuietCloneGateKey | undefined {
  const candidate = resolve(clonePath);
  const name = basename(candidate);
  if (name === '' || name === '.' || name === '..' || MOVED_COPY_PATTERN.test(name)) return undefined;
  if (!isQuietManagedClonePath(projectCwd, clonePath)) return undefined;
  const parentCandidate = dirname(candidate);
  return { parent: realOrUndefined(parentCandidate) ?? parentCandidate, name };
}

export interface QuietJournalState {
  readonly outcome: 'none' | 'unfinished' | 'unknown';
  readonly stage?: string;
  readonly reason?: string;
}

/**
 * Whether an open swap journal sits next to the saved clone. This is the read-only form of the
 * swap's own scan: a journal is named `<clone>--journal-<operation ID>` (the swap's own
 * `cloneSwapJournalName`), and a journal that cannot be read keeps the clone like an unfinished one.
 * The `<clone>--<operation ID>--journal` form of the earlier product is scanned as well.
 */
export function readOpenSwapJournal(clonePath: string): QuietJournalState {
  const parent = dirname(resolve(clonePath));
  if (!existsSync(parent)) return { outcome: 'none' };
  try {
    if (lstatSync(parent).isSymbolicLink()) return { outcome: 'unknown', reason: 'Clone parent is a symlink' };
  } catch {
    return { outcome: 'unknown', reason: 'Clone parent cannot be read' };
  }
  const recordedName = basename(resolve(clonePath));
  const prefix = `${recordedName}--journal-`;
  const legacyJournalName = `${recordedName}--`;
  let entries: string[];
  try {
    entries = readdirSync(parent).filter((entry) => (entry.startsWith(prefix)
      && OPERATION_ID_PATTERN.test(entry.slice(prefix.length)))
      || (entry.startsWith(legacyJournalName) && OPERATION_ID_PATTERN.test(entry.slice(legacyJournalName.length, -'--journal'.length))
        && entry.endsWith('--journal')));
  } catch {
    return { outcome: 'unknown', reason: 'Clone parent cannot be listed' };
  }
  if (entries.length === 0) return { outcome: 'none' };
  if (entries.length > 1) return { outcome: 'unknown', reason: 'Multiple clone swap journals are open for this task' };
  const directory = join(parent, entries[0]!);
  let records: string[];
  try {
    records = readdirSync(directory).filter((entry) => entry.endsWith('.json')).sort();
  } catch {
    return { outcome: 'unknown', reason: 'Clone swap journal cannot be read' };
  }
  const stages: string[] = [];
  for (const entry of records) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(directory, entry), 'utf-8'));
      const record = parsed as { readonly type?: string; readonly stage?: string };
      if (record.type === 'done') return { outcome: 'none' };
      if (record.type === 'stage' && typeof record.stage === 'string') stages.push(record.stage);
    } catch {
      return { outcome: 'unknown', reason: 'Clone swap journal cannot be read' };
    }
  }
  return { outcome: 'unfinished', stage: stages.at(-1) ?? 'staged' };
}
