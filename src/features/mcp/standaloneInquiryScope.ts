import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import { resolveGitRepositoryDirectory, resolveGitWorkTree } from '../../infra/task/gitRepositoryDirectory.js';
import { readWorkspaceRegistry } from '../../infra/config/global/workspaceRegistry.js';
import { getProjectConfigPath } from '../../infra/config/project/projectConfigPaths.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import type { ManagerAssignment } from '../manager/startupResolution.js';
import type { GoalQuestion } from '../../infra/goals/schema.js';

export interface StandaloneInquiryScope {
  readonly assignment: ManagerAssignment;
  readonly repositoryDirectory: string;
  readonly acceptsInquiry?: (question: GoalQuestion) => boolean;
}

type PathApi = Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>;

export function isInsideDirectory(target: string, root: string, paths: PathApi = path): boolean {
  const relative = paths.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative));
}

export async function resolveStandaloneInquiryScope(
  cwd: string, allowedRoot: string, globalConfigDirectory: string,
): Promise<StandaloneInquiryScope> {
  const repositoryDirectory = await resolveGitRepositoryDirectory(cwd);
  if (!isInsideDirectory(repositoryDirectory, allowedRoot)) {
    throw new Error(`Git repository of cwd is outside the allowed project root; start takt-mcp at the repository root: ${repositoryDirectory}`);
  }
  const workspace = (await readWorkspaceRegistry(globalConfigDirectory))
    .find((candidate) => candidate.repositoryDirectories.includes(repositoryDirectory));
  if (workspace === undefined) {
    return { assignment: { kind: 'repository', repositoryDirectory, repositoryDirectories: [repositoryDirectory] }, repositoryDirectory };
  }
  const assignment: ManagerAssignment = { kind: 'workspace', workspaceId: workspace.id, name: workspace.name, repositoryDirectories: workspace.repositoryDirectories };
  if (repositoryDirectory === allowedRoot && await isSameWorkTree(cwd, allowedRoot)) return { assignment, repositoryDirectory };
  const members = await Promise.all(workspace.repositoryDirectories.map(currentMemberDirectory));
  if (!members.every((member) => isInsideDirectory(member, allowedRoot))) {
    throw new Error(outsideMemberMessage(workspace.name, repositoryDirectory, repositoryDirectory === allowedRoot));
  }
  return {
    assignment, repositoryDirectory,
    acceptsInquiry: (question) => question.operation !== undefined && isInsideDirectory(question.operation.cwd, allowedRoot),
  };
}

async function currentMemberDirectory(directory: string): Promise<string> {
  try { return await realpath(directory); }
  catch (error) { if (hasCode(error, 'ENOENT')) return directory; throw error; }
}

/**
 * cwd で起動した Git と許可範囲で起動した Git が、どちらも許可範囲を作業ツリーの根とし、同じ管理ディレクトリを見つけるか。
 * 照会が失敗したときと、値を確定できないときは、根の例外を使わない。
 */
async function isSameWorkTree(cwd: string, allowedRoot: string): Promise<boolean> {
  try {
    const fromCwd = await resolveGitWorkTree(cwd);
    const fromRoot = await resolveGitWorkTree(allowedRoot);
    return fromCwd !== undefined && fromRoot !== undefined
      && fromCwd.root === allowedRoot && fromRoot.root === allowedRoot
      && fromCwd.gitDirectory === fromRoot.gitDirectory;
  } catch { return false; }
}

function outsideMemberMessage(name: string, repositoryDirectory: string, startedAtRoot: boolean): string {
  void repositoryDirectory;
  return startedAtRoot
    ? `Workspace of cwd has repositories outside the allowed project root: ${name}. The workspace registry lists a member outside the directory where takt-mcp was started. That directory is the root of the Git repository that contains cwd, but Git run there could not confirm the same work tree and Git directory as Git run in cwd, so this server does not handle the workspace. This happens when Git fails in that directory, when it finds another Git directory, or when the repository path contains a line break. Starting takt-mcp again at that root does not change this.`
    : `Workspace of cwd has repositories outside the allowed project root: ${name}. The workspace registry lists a member outside the directory where takt-mcp was started, so this server handles the workspace only when that directory is the root of the Git repository that contains cwd, and Git run in that directory finds the same work tree and Git directory. To handle this workspace, start takt-mcp at the root of the Git repository that contains cwd.`;
}

export async function assertProjectConfigInside(repositoryDirectory: string, allowedRoot: string): Promise<void> {
  let configPath: string;
  try { configPath = await realpath(getProjectConfigPath(repositoryDirectory)); }
  catch (error) { if (hasCode(error, 'ENOENT')) return; throw error; }
  if (!isInsideDirectory(configPath, allowedRoot)) {
    throw new Error('Project configuration of the repository is outside the allowed project root');
  }
}
