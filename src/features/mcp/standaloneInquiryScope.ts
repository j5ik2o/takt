import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import { resolveGitRepositoryDirectory } from '../../infra/task/gitRepositoryDirectory.js';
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
  const members = await Promise.all(workspace.repositoryDirectories.map(currentMemberDirectory));
  if (members.some((member) => member.exists && member.directory === allowedRoot)) return { assignment, repositoryDirectory };
  if (!members.every((member) => isInsideDirectory(member.directory, allowedRoot))) {
    throw new Error(`Workspace of cwd has repositories outside the allowed project root: ${workspace.name}`);
  }
  return {
    assignment, repositoryDirectory,
    acceptsInquiry: (question) => question.operation !== undefined && isInsideDirectory(question.operation.cwd, allowedRoot),
  };
}

async function currentMemberDirectory(directory: string): Promise<{ directory: string; exists: boolean }> {
  try { return { directory: await realpath(directory), exists: true }; }
  catch (error) { if (hasCode(error, 'ENOENT')) return { directory, exists: false }; throw error; }
}

export async function assertProjectConfigInside(repositoryDirectory: string, allowedRoot: string): Promise<void> {
  let configPath: string;
  try { configPath = await realpath(getProjectConfigPath(repositoryDirectory)); }
  catch (error) { if (hasCode(error, 'ENOENT')) return; throw error; }
  if (!isInsideDirectory(configPath, allowedRoot)) {
    throw new Error('Project configuration of the repository is outside the allowed project root');
  }
}
