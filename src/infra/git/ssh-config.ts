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

import { execFile, execFileSync } from 'node:child_process';
import { parseSshRemoteUrl } from './ssh-host.js';

const SSH_HOST_ALIAS_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const RESOLVED_HOSTNAME_REGEX = /^[a-z0-9.-]+$/i;
const DEFAULT_SSH_CONFIG_TIMEOUT_MS = 3_000;

export interface ResolveSshHostOptions {
  readonly timeoutMs?: number;
  readonly user?: string;
  readonly port?: string;
}

function sshConfigArgs(host: string, options?: ResolveSshHostOptions): string[] | undefined {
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
  return args;
}

/**
 * Resolve an SSH host alias to its effective `HostName` via `ssh -G`.
 * Returns undefined if SSH config cannot be evaluated or yields an invalid hostname.
 */
export function resolveSshHostName(host: string, options?: ResolveSshHostOptions): string | undefined {
  const args = sshConfigArgs(host, options);
  if (args === undefined) return undefined;

  try {
    const output = execFileSync('ssh', args, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: options?.timeoutMs ?? DEFAULT_SSH_CONFIG_TIMEOUT_MS,
      windowsHide: true,
    });
    return typeof output === 'string' ? parseResolvedHostname(output) : undefined;
  } catch {
    return undefined;
  }
}

function parseResolvedHostname(output: string): string | undefined {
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
  const remote = parseSshRemoteUrl(url);
  return remote === undefined ? undefined : resolveSshHostName(remote.hostname, remote);
}

export async function resolveSshRemoteHostNameAbortable(url: string, signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted();
  const remote = parseSshRemoteUrl(url);
  const args = remote === undefined ? undefined : sshConfigArgs(remote.hostname, remote);
  if (args === undefined) return undefined;

  let output: string | undefined;
  try {
    output = await new Promise<string | undefined>((resolve) => {
      execFile('ssh', args, {
        encoding: 'utf-8',
        timeout: DEFAULT_SSH_CONFIG_TIMEOUT_MS,
        windowsHide: true,
        killSignal: 'SIGKILL',
        signal,
      }, (error, stdout) => resolve(error ? undefined : stdout));
    });
  } finally {
    signal?.throwIfAborted();
  }
  return output === undefined ? undefined : parseResolvedHostname(output);
}
