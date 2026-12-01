import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import { resolveGitRepositoryDirectory } from '../../infra/task/gitRepositoryDirectory.js';
import { readWorkspaceRegistry } from '../../infra/config/global/workspaceRegistry.js';
import { getProjectConfigPath } from '../../infra/config/project/projectConfigPaths.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import type { InquiryOwner } from '../../infra/goals/standalone-inquiries.js';
import {
  APPROVAL_PURPOSE_LIST, APPROVAL_PURPOSE_MUTATE,
  type ApprovalIssuer, type Approved, type StandaloneInquiryVisibility,
} from './scope/approval.js';
import {
  canonicalizePathWithExistingAncestor,
  isCanonicalPathInside,
  isSameCanonicalPath,
  type PathPlatform,
} from '../../shared/utils/pathBoundary.js';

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

/**
 * 単独質問の 3 操作（登録・一覧・取り下げ）の唯一の関所。
 *
 * 主体が明示委任された manager なら全件、通常サーバーなら「起動根の中にある
 * 登録元リポジトリ」に限る。すべての検証が通った最後の 1 箇所でだけ承認を発行し、
 * 束縛済みの対象を承認済み I/O 層へ渡す。
 */
export interface StandaloneInquiryAuthorizationRequest {
  readonly subject: 'manager' | 'local';
  readonly action: 'list' | 'ask' | 'withdraw';
  readonly launchRoot: string;
  readonly cwd: string;
  readonly globalConfigDirectory: string;
  /** 明示委任の manager の所属。subject が 'manager' のときだけ使う。 */
  readonly managerOwner?: InquiryOwner;
  /** 取り下げの対象。action が 'withdraw' のときだけ使う。 */
  readonly questionId?: string;
}

export type AuthorizedStandaloneInquiry =
  | {
    readonly kind: 'questionStore';
    readonly target: Approved<'questionStore'>;
    readonly repositoryDirectory: string;
  }
  | {
    readonly kind: 'question';
    readonly target: Approved<'question'>;
    readonly repositoryDirectory: string;
  };

export async function authorizeStandaloneInquiry(
  request: StandaloneInquiryAuthorizationRequest,
  issuer: ApprovalIssuer,
): Promise<AuthorizedStandaloneInquiry> {
  const subject = await resolveSubject(request);
  const repositoryDirectory = subject.repositoryDirectory;
  if (request.action === 'list') {
    const target = requireIssued(issuer.issue('questionStore', APPROVAL_PURPOSE_LIST, {
      globalConfigDirectory: request.globalConfigDirectory,
      owner: subject.owner,
      visibility: subject.visibility,
    }));
    return { kind: 'questionStore', target, repositoryDirectory };
  }
  if (request.action === 'ask') {
    if (request.subject === 'local') await assertProjectConfigInside(repositoryDirectory, request.launchRoot);
    const target = requireIssued(issuer.issue('question', APPROVAL_PURPOSE_MUTATE, {
      action: 'ask',
      globalConfigDirectory: request.globalConfigDirectory,
      owner: subject.owner,
      originRepository: repositoryDirectory,
      notificationConfigVerified: true,
    }));
    return { kind: 'question', target, repositoryDirectory };
  }
  if (request.questionId === undefined) throw new Error('Withdrawal requires a question id');
  const target = requireIssued(issuer.issue('question', APPROVAL_PURPOSE_MUTATE, {
    action: 'withdraw',
    globalConfigDirectory: request.globalConfigDirectory,
    owner: subject.owner,
    questionId: request.questionId,
    visibility: subject.visibility,
  }));
  return { kind: 'question', target, repositoryDirectory };
}

interface AuthorizedSubject {
  readonly owner: InquiryOwner;
  readonly visibility: StandaloneInquiryVisibility;
  readonly repositoryDirectory: string;
}

async function resolveSubject(request: StandaloneInquiryAuthorizationRequest): Promise<AuthorizedSubject> {
  if (request.subject === 'manager') {
    if (request.managerOwner === undefined) throw new Error('Manager standalone inquiry authorization requires an assignment');
    // 明示委任は全件。登録元は ask のときだけ、委任解決済みの cwd を使う。
    const repositoryDirectory = request.action === 'ask' ? request.cwd : request.launchRoot;
    return { owner: request.managerOwner, visibility: { kind: 'full' }, repositoryDirectory };
  }
  const repositoryDirectory = await resolveRepositoryInsideRoot(request.cwd, request.launchRoot);
  const workspace = (await readWorkspaceRegistry(request.globalConfigDirectory))
    .find((candidate) => candidate.repositoryDirectories
      .some((directory) => isSameCanonicalPath(directory, repositoryDirectory)));
  if (workspace === undefined) {
    return {
      owner: { kind: 'repository', repositoryDirectory },
      visibility: { kind: 'scoped', allowedRoot: request.launchRoot, originRepositories: [repositoryDirectory] },
      repositoryDirectory,
    };
  }
  const members = workspace.repositoryDirectories.map(normalizeExisting);
  const originRepositories = [...new Set(members.filter((member) => isInsideDirectory(member, request.launchRoot)))];
  if (!originRepositories.some((origin) => isSameCanonicalPath(origin, repositoryDirectory))) {
    throw new Error(`Git repository of cwd is outside the allowed project root; start takt-mcp at the repository root: ${repositoryDirectory}`);
  }
  return {
    owner: { kind: 'workspace', workspaceId: workspace.id },
    visibility: { kind: 'scoped', allowedRoot: request.launchRoot, originRepositories },
    repositoryDirectory,
  };
}

async function resolveRepositoryInsideRoot(cwd: string, launchRoot: string): Promise<string> {
  const repositoryDirectory = await resolveGitRepositoryDirectory(cwd);
  if (!isInsideDirectory(repositoryDirectory, launchRoot)) {
    throw new Error(`Git repository of cwd is outside the allowed project root; start takt-mcp at the repository root: ${repositoryDirectory}`);
  }
  return repositoryDirectory;
}

function normalizeExisting(directory: string): string {
  return canonicalizePathWithExistingAncestor(directory) ?? directory;
}

function requireIssued<K extends 'questionStore' | 'question'>(target: Approved<K> | undefined): Approved<K> {
  if (target === undefined) throw new Error('Approval request is no longer active');
  return target;
}

export async function assertProjectConfigInside(repositoryDirectory: string, allowedRoot: string): Promise<void> {
  let configPath: string;
  try { configPath = await realpath(getProjectConfigPath(repositoryDirectory)); }
  catch (error) { if (hasCode(error, 'ENOENT')) return; throw error; }
  if (!isInsideDirectory(configPath, allowedRoot)) {
    throw new Error('Project configuration of the repository is outside the allowed project root');
  }
}
