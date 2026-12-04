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
import { matchesTargetSshHost, type SshHostResolver } from './ssh-host.js';

const SSH_HOST_ALIAS_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const RESOLVED_HOSTNAME_REGEX = /^[a-z0-9.-]+$/i;
const DEFAULT_SSH_CONFIG_TIMEOUT_MS = 3_000;

export interface ResolveSshHostOptions {
  readonly timeoutMs?: number;
  readonly user?: string;
  readonly port?: string;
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

  const args = ['-G'];
  if (options?.user !== undefined) {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u.test(options.user)) {
      return undefined;
    }
    args.push('-l', options.user);
  }
  if (options?.port !== undefined) {
    args.push('-p', options.port);
  }
  args.push('--', host);

  let output: string;
  try {
    const raw = execFileSync('ssh', args, {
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
 * Evaluate SSH config with the same explicit user and port as the Git remote.
 * OpenSSH can select a different HostName depending on those values.
 */
export function resolveSshRemoteHostName(url: string): string | undefined {
  const trimmed = url.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) {
    const parsed = URL.parse(trimmed);
    if (parsed === null || !['ssh:', 'git+ssh:', 'ssh+git:'].includes(parsed.protocol)) {
      return undefined;
    }
    return resolveSshHostName(parsed.hostname, {
      user: parsed.username || undefined,
      port: parsed.port || undefined,
    });
  }

  const match = /^(?:([^@/\s]+)@)?([^@/:\s]{2,}):.+$/u.exec(trimmed);
  return match?.[2] === undefined
    ? undefined
    : resolveSshHostName(match[2], { user: match[1] });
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
  return matchesTargetSshHost(host, 'github.com', resolveHost);
}
