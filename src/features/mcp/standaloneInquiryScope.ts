import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import { resolveGitRepositoryDirectory, resolveGitWorkTree } from '../../infra/task/gitRepositoryDirectory.js';
import { readWorkspaceRegistry } from '../../infra/config/global/workspaceRegistry.js';
import { getProjectConfigPath } from '../../infra/config/project/projectConfigPaths.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import type { ManagerAssignment } from '../manager/startupResolution.js';
import type { GoalQuestion } from '../../infra/goals/schema.js';
import {
  canonicalizePathWithExistingAncestor,
  isCanonicalPathInside,
  isSameCanonicalPath,
  type PathPlatform,
} from '../../shared/utils/pathBoundary.js';

export interface StandaloneInquiryScope {
  readonly assignment: ManagerAssignment;
  readonly repositoryDirectory: string;
  readonly acceptsInquiry?: (question: GoalQuestion) => boolean;
}

type PathApi = Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>;

function platformOf(paths: PathApi): PathPlatform {
  return paths.sep === '\\' ? 'win32' : 'posix';
}

/**
 * パスが許可根の内側か（同一を含む）を単一関所の純粋比較で判定する。
 * 既存の呼出し形を保つため paths 引数は残し、区切り文字からプラットフォームを選ぶ。
 */
export function isInsideDirectory(target: string, root: string, paths: PathApi = path): boolean {
  return isCanonicalPathInside(target, root, platformOf(paths));
}

export async function resolveStandaloneInquiryScope(
  cwd: string, allowedRoot: string, globalConfigDirectory: string,
): Promise<StandaloneInquiryScope> {
  const repositoryDirectory = await resolveGitRepositoryDirectory(cwd);
  if (!isInsideDirectory(repositoryDirectory, allowedRoot)) {
    throw new Error(`Git repository of cwd is outside the allowed project root; start takt-mcp at the repository root: ${repositoryDirectory}`);
  }
  const workspace = (await readWorkspaceRegistry(globalConfigDirectory))
    .find((candidate) => candidate.repositoryDirectories
      .some((directory) => isSameCanonicalPath(directory, repositoryDirectory)));
  if (workspace === undefined) {
    return { assignment: { kind: 'repository', repositoryDirectory, repositoryDirectories: [repositoryDirectory] }, repositoryDirectory };
  }
  const assignment: ManagerAssignment = { kind: 'workspace', workspaceId: workspace.id, name: workspace.name, repositoryDirectories: workspace.repositoryDirectories };
  if (isSameCanonicalPath(repositoryDirectory, allowedRoot) && await isSameWorkTree(cwd, allowedRoot)) return { assignment, repositoryDirectory };
  const members = workspace.repositoryDirectories.map(currentMemberDirectory);
  if (!members.every((member) => isInsideDirectory(member, allowedRoot))) {
    throw new Error(outsideMemberMessage(workspace.name, repositoryDirectory, isSameCanonicalPath(repositoryDirectory, allowedRoot)));
  }
  return {
    assignment, repositoryDirectory,
    acceptsInquiry: (question) => question.operation !== undefined
      && isInsideDirectory(
        canonicalizePathWithExistingAncestor(question.operation.cwd) ?? question.operation.cwd,
        allowedRoot,
      ),
  };
}

function currentMemberDirectory(directory: string): string {
  return canonicalizePathWithExistingAncestor(directory) ?? directory;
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
      && isSameCanonicalPath(fromCwd.root, allowedRoot)
      && isSameCanonicalPath(fromRoot.root, allowedRoot)
      && isSameCanonicalPath(fromCwd.gitDirectory, fromRoot.gitDirectory);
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
