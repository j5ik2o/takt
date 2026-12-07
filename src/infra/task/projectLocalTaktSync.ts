import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { getProjectResourcesDir } from '../resources/index.js';
import { createLogger, isRealPathInside } from '../../shared/utils/index.js';
import { buildSafeGitEnvironment } from './git-environment.js';
import { isGitRepository, resolveGitRepositoryDirectory } from './repositoryDirectory.js';
import { QUALITY_GATE_LOGS_TAKT_PATH, RETRY_SYNC_BACKUPS_TAKT_PATH } from './runtime-paths.js';

const log = createLogger('project-local-takt-sync');

const SYNCED_TAKT_RESOURCES = ['config.yaml', 'workflows', 'facets', 'steps', 'quality-gates', 'checks'] as const;
const RETRY_SYNC_BACKUPS_GIT_EXCLUDE_PATTERN = `/.takt/${RETRY_SYNC_BACKUPS_TAKT_PATH}/`;
const PRESERVED_WORKTREE_TAKT_PATHS: readonly string[] = [QUALITY_GATE_LOGS_TAKT_PATH];
const TAKT_RUNS_GIT_EXCLUDE_PATTERN = '/.takt/runs/';
const QUALITY_GATE_LOGS_GIT_EXCLUDE_PATTERN = `/.takt/${QUALITY_GATE_LOGS_TAKT_PATH}/`;
const SYNCED_RESOURCES_IGNORE_START = '# BEGIN TAKT synced resources';
const SYNCED_RESOURCES_IGNORE_START_WITH_SEPARATOR = `${SYNCED_RESOURCES_IGNORE_START} with separator`;
const SYNCED_RESOURCES_IGNORE_END = '# END TAKT synced resources';

type PathKind = 'missing' | 'file' | 'directory' | 'symlink';

function getPathKind(targetPath: string): PathKind {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'missing';
    }
    throw error;
  }

  if (stat.isSymbolicLink()) {
    return 'symlink';
  }
  if (stat.isDirectory()) {
    return 'directory';
  }
  if (stat.isFile()) {
    return 'file';
  }

  throw new Error(`Unsupported filesystem entry: ${targetPath}`);
}

function removePath(targetPath: string): void {
  fs.rmSync(targetPath, { recursive: true, force: true });
}

function assertTargetPathInside(targetRoot: string, targetPath: string): void {
  if (!isRealPathInside(targetRoot, targetPath)) {
    throw new Error(`Refusing to sync outside target .takt directory: ${targetPath}`);
  }
}

function ensureSafeDirectory(targetRoot: string, directoryPath: string): void {
  const pathKind = getPathKind(directoryPath);
  if (pathKind === 'symlink' || pathKind === 'file') {
    removePath(directoryPath);
  }
  fs.mkdirSync(directoryPath, { recursive: true });
  assertTargetPathInside(targetRoot, directoryPath);
}

function ensureWorktreeTaktDirectory(worktreePath: string): string {
  const targetTaktDir = path.join(worktreePath, '.takt');
  const pathKind = getPathKind(targetTaktDir);
  if (pathKind === 'missing') {
    fs.mkdirSync(targetTaktDir, { recursive: true });
    assertTargetPathInside(worktreePath, targetTaktDir);
    return targetTaktDir;
  }
  if (pathKind !== 'directory') {
    throw new Error(`Worktree .takt must be a directory or missing: ${targetTaktDir}`);
  }

  assertTargetPathInside(worktreePath, targetTaktDir);
  return targetTaktDir;
}

function ensureSourcePathKind(sourcePath: string): Exclude<PathKind, 'symlink'> {
  const pathKind = getPathKind(sourcePath);
  if (pathKind === 'symlink') {
    throw new Error(`Refusing to sync symbolic link: ${sourcePath}`);
  }

  return pathKind;
}

function syncFile(sourcePath: string, targetPath: string, targetRoot: string): void {
  const targetKind = getPathKind(targetPath);
  if (targetKind === 'symlink' || targetKind === 'directory') {
    removePath(targetPath);
  }
  ensureSafeDirectory(targetRoot, path.dirname(targetPath));
  fs.copyFileSync(sourcePath, targetPath);
  assertTargetPathInside(targetRoot, targetPath);
}

function isPreservedWorktreeTaktPath(relativePath: string): boolean {
  return PRESERVED_WORKTREE_TAKT_PATHS.some(
    (preserved) => relativePath === preserved || relativePath.startsWith(`${preserved}/`),
  );
}

function hasPreservedWorktreeDescendant(relativePath: string): boolean {
  const prefix = `${relativePath}/`;
  return PRESERVED_WORKTREE_TAKT_PATHS.some((preserved) => preserved.startsWith(prefix));
}

function removePathPreservingProtected(
  targetPath: string,
  targetRoot: string,
  relativePath: string,
): boolean {
  if (isPreservedWorktreeTaktPath(relativePath)) {
    return getPathKind(targetPath) !== 'missing';
  }

  const targetKind = getPathKind(targetPath);
  if (targetKind === 'missing') {
    return false;
  }

  if (targetKind !== 'directory' || !hasPreservedWorktreeDescendant(relativePath)) {
    removePath(targetPath);
    return false;
  }

  assertTargetPathInside(targetRoot, targetPath);

  let preservedAny = false;
  for (const entry of fs.readdirSync(targetPath)) {
    const childPath = path.join(targetPath, entry);
    const childRelativePath = `${relativePath}/${entry}`;
    if (removePathPreservingProtected(childPath, targetRoot, childRelativePath)) {
      preservedAny = true;
    }
  }

  if (!preservedAny) {
    removePath(targetPath);
  }
  return preservedAny;
}

function syncDirectory(
  sourceDir: string,
  targetDir: string,
  targetRoot: string,
  relativeDir: string,
): void {
  const sourceKind = ensureSourcePathKind(sourceDir);
  if (sourceKind !== 'directory') {
    throw new Error(`Expected directory while syncing project-local .takt: ${sourceDir}`);
  }

  const targetKind = getPathKind(targetDir);
  if (targetKind === 'symlink' || targetKind === 'file') {
    removePath(targetDir);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  assertTargetPathInside(targetRoot, targetDir);

  const sourceEntries = new Set(
    fs.readdirSync(sourceDir).filter((entry) => !isPreservedWorktreeTaktPath(`${relativeDir}/${entry}`)),
  );
  for (const entry of fs.readdirSync(targetDir)) {
    if (!sourceEntries.has(entry)) {
      removePathPreservingProtected(path.join(targetDir, entry), targetRoot, `${relativeDir}/${entry}`);
    }
  }

  for (const entry of sourceEntries) {
    const sourcePath = path.join(sourceDir, entry);
    const targetPath = path.join(targetDir, entry);
    const sourceEntryKind = ensureSourcePathKind(sourcePath);
    if (sourceEntryKind === 'directory') {
      syncDirectory(sourcePath, targetPath, targetRoot, `${relativeDir}/${entry}`);
      continue;
    }
    if (sourceEntryKind !== 'file') {
      throw new Error(`Expected file while syncing project-local .takt: ${sourcePath}`);
    }
    syncFile(sourcePath, targetPath, targetRoot);
  }
}

function ensureWorktreeTaktGitignoreFile(targetTaktDir: string): void {
  const targetPath = path.join(targetTaktDir, '.gitignore');
  const targetKind = getPathKind(targetPath);
  if (targetKind === 'file') {
    return;
  }
  if (targetKind !== 'missing') {
    throw new Error(`Worktree .takt/.gitignore must be a regular file or missing: ${targetPath}`);
  }

  const sourcePath = path.join(getProjectResourcesDir(), 'dotgitignore');
  const sourceKind = ensureSourcePathKind(sourcePath);
  if (sourceKind !== 'file') {
    throw new Error(`Expected built-in project .gitignore template: ${sourcePath}`);
  }

  fs.copyFileSync(sourcePath, targetPath);
  assertTargetPathInside(targetTaktDir, targetPath);
}

function resolveGitExcludePath(worktreePath: string, env?: NodeJS.ProcessEnv): string | undefined {
  let gitPath: string;
  try {
    gitPath = execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: 'pipe',
      env,
    }).trim();
  } catch (error: unknown) {
    // The protection only matters where git commands (e.g. git clean) can run;
    // if git itself is unavailable or the repository is broken, skip instead of
    // failing the whole workflow startup.
    log.warn('Skipping .takt git protection: git info/exclude path resolution failed', {
      worktreePath,
      error: String(error),
    });
    return undefined;
  }
  if (gitPath.length === 0) {
    throw new Error(`Git returned an empty info/exclude path for worktree: ${worktreePath}`);
  }
  const excludePath = path.isAbsolute(gitPath) ? gitPath : path.resolve(worktreePath, gitPath);
  const excludeKind = getPathKind(excludePath);
  if (excludeKind !== 'missing' && excludeKind !== 'file') {
    throw new Error(`Git info/exclude must be a regular file or missing: ${excludePath}`);
  }

  return excludePath;
}

function appendGitignorePatterns(ignorePath: string, patterns: readonly string[]): void {
  const content = getPathKind(ignorePath) === 'file' ? fs.readFileSync(ignorePath, 'utf-8') : '';
  const existingPatterns = new Set(content.split(/\r?\n/));
  const missingPatterns = patterns.filter((pattern) => !existingPatterns.has(pattern));
  if (missingPatterns.length === 0) {
    return;
  }

  fs.mkdirSync(path.dirname(ignorePath), { recursive: true });
  const separator = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(ignorePath, `${separator}${missingPatterns.join('\n')}\n`, 'utf-8');
}

function replaceSyncedResourceIgnorePatterns(ignorePath: string, patterns: readonly string[]): void {
  const content = getPathKind(ignorePath) === 'file' ? fs.readFileSync(ignorePath, 'utf-8') : '';
  const managedBlock = new RegExp(
    `(?:\\n${SYNCED_RESOURCES_IGNORE_START_WITH_SEPARATOR}|^${SYNCED_RESOURCES_IGNORE_START})\\r?\\n[\\s\\S]*?^${SYNCED_RESOURCES_IGNORE_END}(?:\\r?\\n|$)`,
    'gm',
  );
  const userContent = content.replace(managedBlock, '');
  const separator = userContent.length > 0 && !userContent.endsWith('\n') ? '\n' : '';
  const start = separator ? SYNCED_RESOURCES_IGNORE_START_WITH_SEPARATOR : SYNCED_RESOURCES_IGNORE_START;
  const block = patterns.length > 0
    ? `${separator}${start}\n${patterns.join('\n')}\n${SYNCED_RESOURCES_IGNORE_END}\n`
    : '';
  const updatedContent = `${userContent}${block}`;
  if (updatedContent !== content) {
    fs.mkdirSync(path.dirname(ignorePath), { recursive: true });
    fs.writeFileSync(ignorePath, updatedContent, 'utf-8');
  }
}

function protectSyncedTaktResources(worktreePath: string): void {
  if (getPathKind(path.join(worktreePath, '.git')) === 'missing') {
    return;
  }
  const gitOptions = { cwd: worktreePath, encoding: 'utf-8' as const, stdio: 'pipe' as const };
  const indexedTakt = execFileSync('git', ['ls-files', '--stage', '-z', '--', '.takt'], gitOptions);
  if (/(?:^|\0)120000 [0-9a-f]+ 0\t\.takt\0/.test(indexedTakt)) {
    const replacedPaths = execFileSync('git', [
      'diff', '--cached', '--diff-filter=DM', '--name-only', '--no-renames', '-z', '--', '.takt',
    ], gitOptions).split('\0').filter(Boolean);
    if (replacedPaths.length > 0) {
      execFileSync('git', ['reset', '--quiet', 'HEAD', '--', '.takt'], gitOptions);
    }
    // Deleted descendants mean the index just replaced a tracked directory with the link.
    if (!replacedPaths.some((filePath) => filePath.startsWith('.takt/'))) {
      // Adding any file under the overlay would replace the indexed .takt link.
      replaceSyncedResourceIgnorePatterns(path.join(worktreePath, '.takt', '.gitignore'), ['/*']);
      execFileSync('git', ['update-index', '--skip-worktree', '--', '.takt'], gitOptions);
      return;
    }
  }

  const resourcePaths: string[] = SYNCED_TAKT_RESOURCES.map((resource) => `.takt/${resource}`);
  const trackedPaths = execFileSync('git', ['ls-files', '-z', '--', ...resourcePaths], gitOptions);
  if (trackedPaths.length > 0) {
    execFileSync('git', ['update-index', '--no-skip-worktree', '-z', '--stdin'], {
      ...gitOptions,
      input: trackedPaths,
    });
  }
  // Retry must discard staged configuration overlays as well as unstaged ones.
  execFileSync('git', ['reset', '--quiet', 'HEAD', '--', ...resourcePaths], gitOptions);
  // `git ls-files --others` without `--exclude-standard` also lists ignored worktree-generated logs;
  // exclude preserved runtime paths so they are never written into synced-resource ignore blocks.
  const untrackedPaths = execFileSync('git', [
    'ls-files', '--others', '-z', '--', ...resourcePaths, '.takt/.gitignore',
  ], gitOptions)
    .split('\0')
    .filter((filePath) => filePath.length > 0
      && !(filePath.startsWith('.takt/') && isPreservedWorktreeTaktPath(filePath.slice('.takt/'.length))));
  const excludePatterns = untrackedPaths.map((filePath) => `/${filePath.replace(/[\\*?[\]]/g, '\\$&')}`);
  const excludePath = resolveGitExcludePath(worktreePath);
  if (excludePath === undefined) {
    return;
  }
  appendGitignorePatterns(excludePath, [QUALITY_GATE_LOGS_GIT_EXCLUDE_PATTERN]);
  replaceSyncedResourceIgnorePatterns(excludePath, excludePatterns);
  // Local negations take precedence over info/exclude, so repeat exact file rules here.
  replaceSyncedResourceIgnorePatterns(
    path.join(worktreePath, '.takt', '.gitignore'),
    excludePatterns.map((pattern) => pattern.slice('/.takt'.length)),
  );
  const trackedGitignore = execFileSync('git', ['ls-files', '-z', '--', '.takt/.gitignore'], gitOptions);
  if (trackedGitignore.length > 0) {
    execFileSync('git', ['update-index', '--no-skip-worktree', '-z', '--stdin'], {
      ...gitOptions,
      input: trackedGitignore,
    });
  }
  if (untrackedPaths.length > 0) {
    resourcePaths.push('.takt/.gitignore');
    if (trackedGitignore.length > 0) {
      execFileSync('git', ['reset', '--quiet', 'HEAD', '--', '.takt/.gitignore'], gitOptions);
    }
  }
  const changedPaths = execFileSync('git', [
    'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', '--',
    ...resourcePaths,
  ], gitOptions);
  if (changedPaths.length === 0) {
    return;
  }
  // Identical tracked resources remain editable without an explicit opt-in.
  execFileSync('git', ['update-index', '--skip-worktree', '-z', '--stdin'], {
    cwd: worktreePath,
    input: changedPaths,
    stdio: 'pipe',
  });
}

export function ensureWorktreeTaktGitignore(worktreePath: string): void {
  if (getPathKind(worktreePath) !== 'directory') {
    throw new Error(`Worktree path must be an existing directory: ${worktreePath}`);
  }

  const targetTaktDir = ensureWorktreeTaktDirectory(worktreePath);
  ensureWorktreeTaktGitignoreFile(targetTaktDir);
}

export function ensureWorktreeTaktRuntimeProtection(worktreePath: string): void {
  ensureWorktreeTaktGitignore(worktreePath);
  appendWorktreeGitExcludes(worktreePath, [TAKT_RUNS_GIT_EXCLUDE_PATTERN, QUALITY_GATE_LOGS_GIT_EXCLUDE_PATTERN]);
}

export function ensureWorktreeTaktRunsIgnored(worktreePath: string): void {
  appendWorktreeGitExcludes(worktreePath, [TAKT_RUNS_GIT_EXCLUDE_PATTERN]);
}

function appendWorktreeGitExcludes(worktreePath: string, patterns: readonly string[]): void {
  if (getPathKind(path.join(worktreePath, '.git')) === 'missing') {
    return;
  }
  const excludePath = resolveGitExcludePath(worktreePath);
  if (excludePath !== undefined) {
    appendGitignorePatterns(excludePath, patterns);
  }
}

export async function ensureDirectoryIgnoredByGit(directory: string): Promise<void> {
  if (!await isGitRepository(directory)) return;
  const gitRoot = await resolveGitRepositoryDirectory(directory);
  const relativeDirectory = path.relative(gitRoot, fs.realpathSync(directory));
  if (relativeDirectory === '' || relativeDirectory === '..' || relativeDirectory.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativeDirectory) || /[\r\n]/u.test(relativeDirectory)) {
    throw new Error('Cannot protect directory outside its Git worktree');
  }
  const gitRelativeDirectory = relativeDirectory.split(path.sep).join('/');
  const environment = await buildSafeGitEnvironment(gitRoot, { allowGitHooks: true, allowGitFilters: true });
  const gitOptions = { cwd: gitRoot, env: environment, stdio: 'pipe' as const };
  if (execFileSync('git', ['ls-files', '-z', '--', gitRelativeDirectory], gitOptions).length > 0) {
    throw new Error('CI evidence directory contains tracked files');
  }
  const excludePath = resolveGitExcludePath(gitRoot, environment);
  if (excludePath === undefined) throw new Error('Cannot protect CI evidence from Git');
  const escaped = gitRelativeDirectory.split('/')
    .map((segment) => segment.replace(/[\\*?[\] ]/gu, '\\$&')).join('/');
  appendGitignorePatterns(excludePath, [`/${escaped}/`]);
  const checkEnvironment = { ...environment };
  delete checkEnvironment.GIT_LITERAL_PATHSPECS;
  try {
    execFileSync('git', ['check-ignore', '-q', '--stdin', '-z'], {
      cwd: gitRoot, env: checkEnvironment, input: `${gitRelativeDirectory}\0`, stdio: ['pipe', 'ignore', 'ignore'],
    });
  } catch {
    throw new Error('CI evidence directory is not ignored by Git');
  }
}

function syncedResourceExclusions(excludePath: string): Set<string> {
  const owned = new Set<string>();
  if (getPathKind(excludePath) !== 'file') return owned;
  let inBlock = false;
  for (const line of fs.readFileSync(excludePath, 'utf-8').split(/\r?\n/)) {
    if (line === SYNCED_RESOURCES_IGNORE_START || line === SYNCED_RESOURCES_IGNORE_START_WITH_SEPARATOR) {
      inBlock = true;
    } else if (line === SYNCED_RESOURCES_IGNORE_END) {
      inBlock = false;
    } else if (inBlock && line.startsWith('/')) {
      owned.add(line.slice(1).replace(/\\(.)/g, '$1'));
    }
  }
  return owned;
}

/**
 * Paths under the synced `.takt` resources (relative to `.takt`) proven to hold no unsaved work: tracked
 * files without changes against HEAD (skip-worktree overlays the sync wrote count as unchanged) and
 * untracked copies an earlier sync listed in its exclude block. Everything else is backed up, so a path Git
 * reports in another shape is never dropped. `undefined` means Git could not tell, and nothing is proven clean.
 */
function listCleanSyncedPaths(worktreePath: string): Set<string> | undefined {
  if (getPathKind(path.join(worktreePath, '.git')) === 'missing') return undefined;
  const gitOptions = { cwd: worktreePath, encoding: 'utf-8' as const, stdio: 'pipe' as const };
  const resourcePaths = SYNCED_TAKT_RESOURCES.map((resource) => `.takt/${resource}`);
  try {
    const changed = new Set(execFileSync('git', [
      'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', 'HEAD', '--', ...resourcePaths,
    ], gitOptions).split('\0'));
    const tracked = execFileSync('git', ['ls-files', '-z', '--', ...resourcePaths], gitOptions).split('\0');
    const excludePath = resolveGitExcludePath(worktreePath);
    if (excludePath === undefined) return undefined;
    const clean = new Set<string>();
    for (const filePath of [...tracked.filter((candidate) => !changed.has(candidate)), ...syncedResourceExclusions(excludePath)]) {
      if (filePath.startsWith('.takt/')) clean.add(filePath.slice('.takt/'.length));
    }
    return clean;
  } catch (error) {
    log.warn('Treating every changed .takt item as unsaved: Git could not list the clone changes', {
      worktreePath, error: String(error),
    });
    return undefined;
  }
}

function listExistingSyncedItems(targetTaktDir: string): string[] {
  const items: string[] = [];
  const visit = (relativePath: string): void => {
    if (isPreservedWorktreeTaktPath(relativePath)) return;
    const kind = getPathKind(path.join(targetTaktDir, relativePath));
    if (kind === 'directory') {
      for (const entry of fs.readdirSync(path.join(targetTaktDir, relativePath))) visit(`${relativePath}/${entry}`);
    } else if (kind !== 'missing') {
      items.push(relativePath);
    }
  };
  for (const resource of SYNCED_TAKT_RESOURCES) visit(resource);
  return items;
}

function syncWouldChange(sourceTaktDir: string, targetTaktDir: string, relativePath: string): boolean {
  const targetPath = path.join(targetTaktDir, relativePath);
  if (getPathKind(targetPath) !== 'file') return true;
  try {
    const sourcePath = path.join(sourceTaktDir, relativePath);
    if (!fs.lstatSync(sourcePath).isFile()) return true;
    return !fs.readFileSync(sourcePath).equals(fs.readFileSync(targetPath));
  } catch {
    return true;
  }
}

interface RetrySyncBackup {
  /** Directory that holds the copies, keeping each item's path relative to `.takt`. */
  readonly directory: string;
  /** Backed-up paths relative to `.takt`. */
  readonly paths: readonly string[];
}

function backupUnsavedSyncedItems(projectDir: string, worktreePath: string): RetrySyncBackup | undefined {
  const targetTaktDir = path.join(worktreePath, '.takt');
  if (getPathKind(targetTaktDir) !== 'directory') return undefined;
  const sourceTaktDir = path.join(projectDir, '.takt');
  const clean = listCleanSyncedPaths(worktreePath);
  const paths = listExistingSyncedItems(targetTaktDir)
    .filter((relativePath) => clean === undefined || !clean.has(relativePath))
    .filter((relativePath) => syncWouldChange(sourceTaktDir, targetTaktDir, relativePath));
  if (paths.length === 0) return undefined;

  const stamp = `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomBytes(4).toString('hex')}`;
  const backupsDir = path.join(targetTaktDir, RETRY_SYNC_BACKUPS_TAKT_PATH);
  const directory = path.join(backupsDir, stamp);
  try {
    // A project .takt/.gitignore that does not ignore everything would let the success auto-commit add the copies.
    appendWorktreeGitExcludes(worktreePath, [RETRY_SYNC_BACKUPS_GIT_EXCLUDE_PATTERN]);
    fs.mkdirSync(backupsDir, { recursive: true });
    if (getPathKind(backupsDir) !== 'directory') {
      throw new Error(`${backupsDir} is not a directory`);
    }
    assertTargetPathInside(targetTaktDir, backupsDir);
    fs.mkdirSync(directory);
    const links: Array<{ sourcePath: string; copyPath: string }> = [];
    for (const relativePath of paths) {
      const sourcePath = path.join(targetTaktDir, relativePath);
      const copyPath = path.join(directory, relativePath);
      fs.mkdirSync(path.dirname(copyPath), { recursive: true });
      if (getPathKind(sourcePath) === 'symlink') {
        links.push({ sourcePath, copyPath });
        continue;
      }
      fs.cpSync(sourcePath, copyPath, { recursive: true, errorOnExist: true, force: false });
    }
    // cpSync rejects a dangling link as its source, so links move instead; the sync replaces them anyway.
    const moved: typeof links = [];
    try {
      for (const link of links) {
        fs.renameSync(link.sourcePath, link.copyPath);
        moved.push(link);
      }
    } catch (error) {
      for (const link of moved.reverse()) fs.renameSync(link.copyPath, link.sourcePath);
      throw error;
    }
  } catch (error) {
    throw new Error(
      `Retry preparation stopped before syncing the project .takt: could not back up uncommitted .takt items (${paths.join(', ')}) to ${directory}. No synced .takt item was changed.`,
      { cause: error },
    );
  }
  return { directory, paths };
}

/**
 * #417: the retry sync of an existing clone. Items the sync would remove or overwrite while they hold
 * unsaved work are copied first to `.takt/retry-sync-backups/<stamp>/`, outside the synced resources;
 * the project `.takt` still wins afterwards. A failed backup stops before anything is synced.
 */
export function syncProjectLocalTaktForReusedWorktree(projectDir: string, worktreePath: string): void {
  if (getPathKind(worktreePath) !== 'directory') {
    throw new Error(`Worktree path must be an existing directory: ${worktreePath}`);
  }
  const backup = backupUnsavedSyncedItems(projectDir, worktreePath);
  if (backup !== undefined) {
    const message = `TAKT copied ${backup.paths.length} .takt item(s) with uncommitted work to ${backup.directory} before replacing them with the project .takt for the retry: ${backup.paths.join(', ')}. The project .takt still wins on every retry sync, so commit a change in the clone or put it in the project .takt to keep it.`;
    log.warn('Backed up uncommitted .takt items before the retry sync', { directory: backup.directory, paths: backup.paths });
    process.emitWarning(message, { code: 'TAKT_RETRY_SYNC_BACKUP' });
  }
  syncProjectLocalTaktForRetry(projectDir, worktreePath);
}

export function syncProjectLocalTaktForRetry(projectDir: string, worktreePath: string): void {
  if (getPathKind(worktreePath) !== 'directory') {
    throw new Error(`Worktree path must be an existing directory: ${worktreePath}`);
  }

  const sourceTaktDir = path.join(projectDir, '.takt');
  const sourceTaktKind = getPathKind(sourceTaktDir);
  const sourceTaktIsDirectory = sourceTaktKind === 'symlink'
    ? fs.statSync(sourceTaktDir).isDirectory()
    : sourceTaktKind === 'directory';
  if (sourceTaktKind !== 'missing' && !sourceTaktIsDirectory) {
    throw new Error(`Project-local .takt must be a directory: ${sourceTaktDir}`);
  }

  const targetTaktDir = path.join(worktreePath, '.takt');
  ensureSafeDirectory(worktreePath, targetTaktDir);
  ensureWorktreeTaktGitignoreFile(targetTaktDir);

  for (const resource of SYNCED_TAKT_RESOURCES) {
    const sourcePath = path.join(sourceTaktDir, resource);
    const targetPath = path.join(targetTaktDir, resource);
    const sourceKind = ensureSourcePathKind(sourcePath);
    if (sourceKind === 'missing') {
      removePathPreservingProtected(targetPath, targetTaktDir, resource);
      continue;
    }

    if (sourceKind === 'directory') {
      syncDirectory(sourcePath, targetPath, targetTaktDir, resource);
      continue;
    }
    if (resource === 'checks') {
      throw new Error(`Machine check directory must be a real directory: ${sourcePath}`);
    }
    if (sourceKind !== 'file') {
      throw new Error(`Expected file while syncing project-local .takt: ${sourcePath}`);
    }
    // If a synced resource is a file in the project, it cannot coexist with a preserved child directory in the worktree.
    syncFile(sourcePath, targetPath, targetTaktDir);
  }
  protectSyncedTaktResources(worktreePath);
}
