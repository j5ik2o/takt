/**
 * SSH host alias resolution via OpenSSH `ssh -G`.
 *
 * Security & operational boundaries:
 * - `ssh -G` does not open any network (TCP) connection, but it evaluates the
 *   user's local `~/.ssh/config` (`Include`, `Match exec`). Callers must only
 *   pass hostnames from trusted local git remotes, never untrusted remote input.
 *   The bounded timeout prevents hangs; it does not prevent `Match exec`.
 * - Option injection is blocked in depth: hostnames must match
 *   `SSH_HOST_ALIAS_REGEX` (disallowing leading `-`, whitespace, and special
 *   characters) and `--` terminates ssh flags.
 * - `port`, `proxycommand`, and `proxyjump` are intentionally ignored because
 *   takt never sends credentials over SSH; only the resolved `hostname` is used
 *   to determine whether an SSH alias targets GitHub or a published PR host.
 * - No caching: canonical hosts and HTTP(S) URLs short-circuit without spawning
 *   `ssh`, and all callers are one-shot operations (not hot polling loops).
 */

import { execFileSync } from 'node:child_process';

const SSH_HOST_ALIAS_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const RESOLVED_HOSTNAME_REGEX = /^[a-z0-9.-]+$/i;
const GITHUB_SSH_CANONICAL_HOSTS: ReadonlySet<string> = new Set(['github.com', 'ssh.github.com']);
const DEFAULT_SSH_CONFIG_TIMEOUT_MS = 3_000;

export type SshHostResolver = (host: string) => string | undefined;

export interface ResolveSshHostOptions {
  readonly timeoutMs?: number;
}

/**
 * Resolve an SSH host alias to its effective `HostName` via `ssh -G -- <host>`.
 *
 * Fails closed (`undefined`) when the host contains unsafe characters, `ssh`
 * is unavailable, exits non-zero, times out, or emits no valid `hostname` line.
 */
export function resolveSshHostName(host: string, options?: ResolveSshHostOptions): string | undefined {
  if (!SSH_HOST_ALIAS_REGEX.test(host)) {
    return undefined;
  }

  let output: string;
  try {
    const raw = execFileSync('ssh', ['-G', '--', host], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: options?.timeoutMs ?? DEFAULT_SSH_CONFIG_TIMEOUT_MS,
      windowsHide: true,
    });
    if (typeof raw !== 'string') {
      return undefined;
    }
    output = raw;
  } catch {
    return undefined;
  }

  for (const line of output.split(/\r?\n/u)) {
    const match = /^hostname\s+(\S+)$/iu.exec(line.trim());
    if (match?.[1] !== undefined) {
      const resolved = match[1].toLowerCase();
      return RESOLVED_HOSTNAME_REGEX.test(resolved) ? resolved : undefined;
    }
  }

  return undefined;
}

/**
 * Canonicalize GitHub's official SSH-over-HTTPS endpoint (`ssh.github.com`)
 * to the web/API host `github.com`.
 */
export function canonicalizeGitHubHost(hostname: string): string {
  const normalized = hostname.toLowerCase();
  return GITHUB_SSH_CANONICAL_HOSTS.has(normalized) ? 'github.com' : normalized;
}

/**
 * Return `true` only when `host` is a canonical GitHub SSH host or resolves via
 * local SSH config to a canonical GitHub SSH host (`github.com` or `ssh.github.com`).
 *
 * Never uses suffix matching (`*.github.com`) and fails closed on trailing dots
 * (`github.com.`) or unresolvable hosts.
 */
export function isGitHubSshHost(
  host: string,
  resolveHost: SshHostResolver = resolveSshHostName,
): boolean {
  const normalized = host.toLowerCase();
  if (GITHUB_SSH_CANONICAL_HOSTS.has(normalized)) {
    return true;
  }
  const resolved = resolveHost(host);
  return resolved !== undefined && GITHUB_SSH_CANONICAL_HOSTS.has(resolved.toLowerCase());
}

/**
 * Return `true` when an SSH origin host matches `targetHostname` directly or
 * after resolving through local SSH config.
 */
export function matchesTargetSshHost(
  originHost: string,
  targetHostname: string,
  resolveHost: SshHostResolver = resolveSshHostName,
): boolean {
  const normalizedOrigin = originHost.toLowerCase();
  const normalizedTarget = targetHostname.toLowerCase();
  if (normalizedOrigin === normalizedTarget) {
    return true;
  }
  if (normalizedTarget === 'github.com' && GITHUB_SSH_CANONICAL_HOSTS.has(normalizedOrigin)) {
    return true;
  }
  const resolved = resolveHost(originHost);
  if (resolved === undefined) {
    return false;
  }
  const normalizedResolved = resolved.toLowerCase();
  return normalizedResolved === normalizedTarget
    || (normalizedTarget === 'github.com' && GITHUB_SSH_CANONICAL_HOSTS.has(normalizedResolved));
}
