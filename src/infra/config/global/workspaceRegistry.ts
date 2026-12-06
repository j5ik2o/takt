import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { writePrivateFile } from '../../daemon/privateFile.js';
import { warn } from '../../../shared/ui/LogManager.js';
import { resolveGitRepositoryDirectory } from '../../task/repositoryDirectory.js';
import { conversationId } from '../../conversations/identity.js';
import { withManagerLifecycleLock } from '../../conversations/managerLifecycleLock.js';
import { sqliteLocksEnabled } from '../../../shared/utils/sqlite-lock-activation.js';
import { issueWorkspaceLockKeys, reserveRepositoryLockKeys } from '../../locks/registry.js';
import { withRepositoryAssignmentLocks } from '../../conversations/assignmentLock.js';

const WORKSPACE_FILE_NAME = 'workspace.json';
const MAX_WORKSPACE_FILE_BYTES = 1024 * 1024;
const WorkspaceIdSchema = z.uuid();
const WorkspaceSchema = z.object({
  id: WorkspaceIdSchema,
  name: z.string().trim().min(1),
  repositoryDirectories: z.array(z.string().refine(isAbsolute)).readonly(),
}).readonly();
export type Workspace = z.infer<typeof WorkspaceSchema>;

export interface ReadWorkspaceRegistryOptions {
  readonly strict?: boolean;
}

function workspaceDirectory(globalConfigDirectory: string, id: string): string {
  return join(globalConfigDirectory, 'workspaces', WorkspaceIdSchema.parse(id));
}

async function writeWorkspace(globalConfigDirectory: string, workspace: Workspace, signal: AbortSignal): Promise<Workspace> {
  const parsed = WorkspaceSchema.parse(workspace);
  const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_WORKSPACE_FILE_BYTES) {
    throw new Error('Invalid workspace configuration: file too large');
  }
  const directory = workspaceDirectory(globalConfigDirectory, parsed.id);
  // 上流 #2133 が writeWorkspace に signal を渡す契約へ変えたため、書き込みは上流の writePrivateFile に揃える。
  await writePrivateFile(join(directory, WORKSPACE_FILE_NAME), serialized, signal);
  return parsed;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function isPermissionDenied(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EPERM');
}

function safeWorkspaceRegistryReason(error: unknown): string {
  if (isPermissionDenied(error)) return 'permission denied';
  if (error instanceof Error && (
    error.message.startsWith('Invalid workspace configuration:')
    || error.message === 'Workspace ID differs from its directory'
  )) {
    return error.message;
  }
  return 'unreadable workspace configuration';
}

export async function readWorkspace(globalConfigDirectory: string, id: string): Promise<Workspace | undefined> {
  const filePath = join(workspaceDirectory(globalConfigDirectory, id), WORKSPACE_FILE_NAME);
  let serialized: string;
  try {
    const stats = await lstat(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error('Invalid workspace configuration: must be a regular file');
    }
    if (stats.size > MAX_WORKSPACE_FILE_BYTES) {
      throw new Error('Invalid workspace configuration: file too large');
    }
    serialized = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(serialized) as unknown;
  } catch {
    throw new Error('Invalid workspace configuration: invalid JSON');
  }
  const parsed = WorkspaceSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('Invalid workspace configuration: invalid schema');
  }
  const workspace = parsed.data;
  if (workspace.id !== id) throw new Error('Workspace ID differs from its directory');
  return workspace;
}

export async function readWorkspaceRegistry(
  globalConfigDirectory: string,
  options: ReadWorkspaceRegistryOptions = {},
): Promise<readonly Workspace[]> {
  let entries;
  try {
    entries = await readdir(join(globalConfigDirectory, 'workspaces'), { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const strict = options.strict === true;
  const workspaces: Workspace[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !WorkspaceIdSchema.safeParse(entry.name).success) continue;
    try {
      const workspace = await readWorkspace(globalConfigDirectory, entry.name);
      // UUID directories without workspace.json (e.g. standalone inquiry or lock dirs) are treated as absent workspaces.
      if (workspace !== undefined) workspaces.push(workspace);
    } catch (error) {
      if (strict) throw error;
      // daemon からも読むので、debug の口ではなく端末の警告を使う。
      warn(`Skipped invalid workspace entry ${entry.name}: ${safeWorkspaceRegistryReason(error)}`);
    }
  }
  return workspaces;
}

async function requireWorkspace(globalConfigDirectory: string, id: string): Promise<Workspace> {
  const workspace = await readWorkspace(globalConfigDirectory, id);
  if (workspace === undefined) throw new Error(`Workspace does not exist: ${id}`);
  return workspace;
}

async function assertUnassigned(globalConfigDirectory: string, directory: string, workspaceId: string): Promise<void> {
  const owner = (await readWorkspaceRegistry(globalConfigDirectory, { strict: true }))
    .find((workspace) => workspace.id !== workspaceId && workspace.repositoryDirectories.includes(directory));
  if (owner !== undefined) throw new Error(`Repository already belongs to workspace ${owner.name} (${owner.id}): ${directory}`);
}

export async function findWorkspaceForRepository(globalConfigDirectory: string, repositoryDirectory: string): Promise<Workspace | undefined> {
  const directory = await resolveGitRepositoryDirectory(repositoryDirectory);
  return (await readWorkspaceRegistry(globalConfigDirectory)).find((workspace) => workspace.repositoryDirectories.includes(directory));
}

export async function createWorkspace(options: {
  readonly globalConfigDirectory: string;
  readonly name: string;
  readonly repositoryDirectories: readonly string[];
}): Promise<Workspace> {
  const repositoryDirectories = [...new Set(await Promise.all(options.repositoryDirectories.map(resolveGitRepositoryDirectory)))];
  const signal = new AbortController().signal;
  await reserveRepositoryLocks(options.globalConfigDirectory, repositoryDirectories);
  return withRepositoryAssignmentLocks(options.globalConfigDirectory, repositoryDirectories, signal,
    () => publishWorkspace(options.globalConfigDirectory, options.name, repositoryDirectories, signal));
}

async function publishWorkspace(globalConfigDirectory: string, name: string, repositoryDirectories: readonly string[], signal: AbortSignal): Promise<Workspace> {
  signal.throwIfAborted();
  const workspace = WorkspaceSchema.parse({ id: randomUUID(), name, repositoryDirectories });
  for (const directory of repositoryDirectories) await assertUnassigned(globalConfigDirectory, directory, workspace.id);
  signal.throwIfAborted();
  if (sqliteLocksEnabled()) await issueWorkspaceLockKeys(globalConfigDirectory, workspace.id);
  return writeWorkspace(globalConfigDirectory, workspace, signal);
}

/** With SQLite locks on, a repository's 2b, 3 and 4 are reserved before any of them is taken. */
export async function reserveRepositoryLocks(globalConfigDirectory: string, canonicalRepositories: readonly string[]): Promise<void> {
  if (!sqliteLocksEnabled()) return;
  for (const repository of canonicalRepositories) await reserveRepositoryLockKeys(globalConfigDirectory, repository);
}

// The director retains assignment locks until its response completes; reacquiring them here would deadlock.
export async function getOrCreateWorkspaceForRepositories(globalConfigDirectory: string, canonicalRepositories: readonly string[],
  signal: AbortSignal): Promise<Workspace> {
  signal.throwIfAborted();
  const requested = new Set(canonicalRepositories);
  const existing = (await readWorkspaceRegistry(globalConfigDirectory)).find(workspace =>
    workspace.repositoryDirectories.length === requested.size && workspace.repositoryDirectories.every(directory => requested.has(directory)));
  signal.throwIfAborted();
  return existing ?? publishWorkspace(globalConfigDirectory, generateWorkspaceName(canonicalRepositories), canonicalRepositories, signal);
}

export function generateWorkspaceName(repositoryDirectories: readonly string[]): string {
  return repositoryDirectories.length === 0 ? 'workspace' : repositoryDirectories.map((directory) => basename(directory)).join(' + ');
}

export async function addWorkspaceRepository(globalConfigDirectory: string, id: string, repositoryDirectory: string): Promise<Workspace> {
  const directory = await resolveGitRepositoryDirectory(repositoryDirectory);
  await reserveRepositoryLocks(globalConfigDirectory, [directory]);
  return updateWorkspace(globalConfigDirectory, id, [directory], async (workspace) => {
    await assertUnassigned(globalConfigDirectory, directory, id);
    return workspace.repositoryDirectories.includes(directory) ? workspace
      : { ...workspace, repositoryDirectories: [...workspace.repositoryDirectories, directory] };
  });
}

export async function removeWorkspaceRepository(globalConfigDirectory: string, id: string, repositoryDirectory: string): Promise<Workspace> {
  return updateWorkspace(globalConfigDirectory, id, [repositoryDirectory], async (workspace) => ({
    ...workspace, repositoryDirectories: workspace.repositoryDirectories.filter((directory) => directory !== repositoryDirectory),
  }));
}

export async function renameWorkspace(globalConfigDirectory: string, id: string, name: string): Promise<Workspace> {
  return updateWorkspace(globalConfigDirectory, id, [], async (workspace) => ({ ...workspace, name }));
}

async function updateWorkspace(globalConfigDirectory: string, id: string, repositories: readonly string[],
  update: (workspace: Workspace) => Promise<Workspace>): Promise<Workspace> {
  const managerId = conversationId({ kind: 'workspace', workspaceId: WorkspaceIdSchema.parse(id) });
  const signal = new AbortController().signal;
  return withManagerLifecycleLock(globalConfigDirectory, managerId, signal, () => withRepositoryAssignmentLocks(globalConfigDirectory, repositories, signal, async () => {
    const workspace = await requireWorkspace(globalConfigDirectory, id);
    const updated = await update(workspace);
    return updated === workspace ? workspace : writeWorkspace(globalConfigDirectory, updated, signal);
  }));
}
