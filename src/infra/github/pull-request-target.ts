import { matchesTargetSshHost, parseSshRemoteUrl } from '../git/ssh-host.js';

export interface GitHubPullRequestTarget {
  readonly hostname: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly url: string;
}

export function parseGitHubPullRequestTarget(value: string): GitHubPullRequestTarget {
  const url = new URL(value);
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/u.exec(url.pathname);
  const number = Number(match?.[3]);
  if (url.protocol !== 'https:' || url.username || url.password || match === null
    || !Number.isSafeInteger(number) || number < 1) {
    throw new Error('Invalid GitHub pull request URL');
  }
  const owner = match[1]!;
  const repo = match[2]!;
  return { hostname: url.hostname, owner, repo, number,
    url: `${url.origin}/${owner}/${repo}/pull/${number}` };
}

export function assertGitHubPullRequestTarget(value: string, target: GitHubPullRequestTarget): void {
  const actual = parseGitHubPullRequestTarget(value);
  if (actual.hostname !== target.hostname || actual.owner.toLowerCase() !== target.owner.toLowerCase()
    || actual.repo.toLowerCase() !== target.repo.toLowerCase() || actual.number !== target.number) {
    throw new Error('GitHub returned a different pull request than the published target');
  }
}

interface GitHubOrigin {
  readonly protocol: 'ssh' | 'https';
  readonly hostname: string;
  readonly prefix: string;
  readonly repository: string;
}

export function parseGitHubOrigin(url: string): GitHubOrigin | undefined {
  if (url !== url.trim()) return undefined;
  const ssh = parseSshRemoteUrl(url);
  const https = /^(https:\/\/[^\s/?#]+\/)(.*)$/u.exec(url);
  const path = ssh?.path ?? https?.[2];
  const repository = path?.match(/^([^\s/?#]+\/[^\s/?#]+)\/?$/u)?.[1]?.replace(/\.git$/iu, '');
  if (repository === undefined) return undefined;
  if (ssh !== undefined) {
    return { protocol: 'ssh', hostname: ssh.hostname, prefix: ssh.prefix, repository };
  }
  const hostname = URL.parse(url)?.hostname;
  if (!hostname || !https?.[1]) return undefined;
  return { protocol: 'https', hostname, prefix: https[1], repository };
}

type ResolveRemoteHost = (url: string) => string | undefined | Promise<string | undefined>;

export async function matchesGitHubOriginHost(
  origin: GitHubOrigin,
  targetHostname: string,
  url: string,
  resolveRemoteHost?: ResolveRemoteHost,
): Promise<boolean> {
  if (origin.protocol === 'https') return origin.hostname.toLowerCase() === targetHostname.toLowerCase();
  if (matchesTargetSshHost(origin.hostname, targetHostname)) return true;
  const resolved = await resolveRemoteHost?.(url);
  return resolved !== undefined && matchesTargetSshHost(resolved, targetHostname);
}

export async function resolvePublishedPrRepositoryUrl(
  originUrl: string,
  repositorySshUrl: string,
  target: GitHubPullRequestTarget,
  resolveRemoteHost?: ResolveRemoteHost,
): Promise<string> {
  const repositoryMatch = /^git@([^:\s/]+):([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\.git$/u.exec(repositorySshUrl);
  if (!repositoryMatch?.[2] || repositoryMatch[1]?.toLowerCase() !== target.hostname
    || repositoryMatch[2].endsWith('/.') || repositoryMatch[2].endsWith('/..')) {
    throw new Error(`Invalid published pull request repository for #${target.number}`);
  }
  const repository = repositoryMatch[2];
  const origin = parseGitHubOrigin(originUrl);
  if (origin !== undefined && await matchesGitHubOriginHost(origin, target.hostname, originUrl, resolveRemoteHost)) {
    if (origin.repository.toLowerCase() === repository.toLowerCase()) return originUrl;
    return `${origin.prefix}${repository}.git`;
  }
  // A source checkout on another host cannot supply credentials for this PR.
  return repositorySshUrl;
}
