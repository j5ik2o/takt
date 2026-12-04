const GITHUB_SSH_CANONICAL_HOSTS: ReadonlySet<string> = new Set(['github.com', 'ssh.github.com']);

interface SshRemoteAddress {
  readonly hostname: string;
  readonly user?: string;
  readonly port?: string;
  readonly prefix: string;
  readonly path: string;
}

export function parseScpRemoteUrl(url: string): SshRemoteAddress | undefined {
  const match = /^((?:([^@/\s]+)@)?([^@/:\s]+):)(.+)$/u.exec(url);
  if (!match?.[1] || !match[3] || !match[4]) return undefined;
  const [, prefix, user, hostname, path] = match;
  // A bare drive letter is also a valid prefix for a Windows path.
  if (user === undefined && /^[a-z]$/iu.test(hostname)) return undefined;
  return { hostname, user, prefix, path };
}

export function parseSshRemoteUrl(url: string): SshRemoteAddress | undefined {
  const trimmed = url.trim();
  const match = /^((?:ssh|git\+ssh|ssh\+git):\/\/[^\s/?#]+\/)(.*)$/iu.exec(trimmed);
  if (!match?.[1] || match[2] === undefined) {
    return /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? undefined : parseScpRemoteUrl(trimmed);
  }
  const parsed = URL.parse(trimmed);
  if (!parsed?.hostname) return undefined;
  return {
    hostname: parsed.hostname,
    user: parsed.username || undefined,
    port: parsed.port || undefined,
    prefix: match[1],
    path: match[2],
  };
}

/**
 * Canonicalize GitHub's official SSH-over-HTTPS endpoint (`ssh.github.com`)
 * to the web/API host `github.com`.
 */
export function canonicalizeGitHubHost(hostname: string): string {
  const normalized = hostname.toLowerCase();
  return GITHUB_SSH_CANONICAL_HOSTS.has(normalized) ? 'github.com' : normalized;
}

/** Match SSH hosts exactly, with support for GitHub's alternate SSH endpoint. */
export function matchesTargetSshHost(host: string, targetHostname: string): boolean {
  const normalizedHost = host.toLowerCase();
  const normalizedTarget = targetHostname.toLowerCase();
  return normalizedHost === normalizedTarget
    || (normalizedTarget === 'github.com' && GITHUB_SSH_CANONICAL_HOSTS.has(normalizedHost));
}
