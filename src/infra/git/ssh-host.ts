const GITHUB_SSH_CANONICAL_HOSTS: ReadonlySet<string> = new Set(['github.com', 'ssh.github.com']);

export type SshHostResolver = (host: string) => string | undefined;

/**
 * Canonicalize GitHub's official SSH-over-HTTPS endpoint (`ssh.github.com`)
 * to the web/API host `github.com`.
 */
export function canonicalizeGitHubHost(hostname: string): string {
  const normalized = hostname.toLowerCase();
  return GITHUB_SSH_CANONICAL_HOSTS.has(normalized) ? 'github.com' : normalized;
}

/**
 * Return `true` when an SSH origin host matches `targetHostname` directly or
 * after resolving through local SSH config.
 */
export function matchesTargetSshHost(
  originHost: string,
  targetHostname: string,
  resolveHost?: SshHostResolver,
): boolean {
  const normalizedOrigin = originHost.toLowerCase();
  const normalizedTarget = targetHostname.toLowerCase();
  if (normalizedOrigin === normalizedTarget) {
    return true;
  }
  if (normalizedTarget === 'github.com' && GITHUB_SSH_CANONICAL_HOSTS.has(normalizedOrigin)) {
    return true;
  }
  const resolved = resolveHost?.(originHost);
  if (resolved === undefined) {
    return false;
  }
  const normalizedResolved = resolved.toLowerCase();
  return normalizedResolved === normalizedTarget
    || (normalizedTarget === 'github.com' && GITHUB_SSH_CANONICAL_HOSTS.has(normalizedResolved));
}
