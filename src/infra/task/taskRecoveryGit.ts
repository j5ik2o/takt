import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { realpathNative } from '../../shared/utils/pathBoundary.js';
import { AsyncCommand } from '../daemon/command.js';

export type RecoveryRefMissingReason = 'repository_mismatch' | 'deadline' | 'unparseable' | 'command_failed';

const GIT_OVERRIDES = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT', 'GIT_IMPLICIT_WORK_TREE',
]);

function repositoryIdentity(target: string) {
  return [target, join(target, '.git')].map((path) => {
    const stat = lstatSync(path, { bigint: true });
    return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
  }).join('/');
}

export async function readRecoveryRef(
  target: string, ref: string, signal: AbortSignal, deadline: number,
): Promise<{ sha: string } | { reason: RecoveryRefMissingReason }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !GIT_OVERRIDES.has(key) && !/^GIT_CONFIG_(KEY|VALUE)_/.test(key)));
  env.GIT_CEILING_DIRECTORIES = dirname(target);
  env.GIT_TERMINAL_PROMPT = '0';
  const command = new AsyncCommand();
  const run = (args: string[], timeoutMs: number) => command.run({
    executable: 'git', args: ['-C', target, 'rev-parse', ...args], cwd: target, env, maxOutputBytes: 4096,
  }, { signal, timeoutMs: Math.min(3000, timeoutMs) });
  try {
    let remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return { reason: 'deadline' };
    if (realpathNative(target) !== target) return { reason: 'repository_mismatch' };
    let identity: string;
    try {
      identity = repositoryIdentity(target);
    } catch {
      return { reason: 'repository_mismatch' };
    }
    const top = await run(['--show-toplevel'], remaining);
    if (top.code !== 0) return { reason: 'repository_mismatch' };
    const topPath = Buffer.from(top.stdout).toString('utf8').replace(/\r?\n$/, '');
    if (top.truncated || /[\r\n]/.test(topPath) || !isAbsolute(topPath)) return { reason: 'unparseable' };
    if (realpathNative(topPath) !== target || repositoryIdentity(target) !== identity) {
      return { reason: 'repository_mismatch' };
    }
    remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return { reason: 'deadline' };
    const value = await run(['--verify', '--quiet', '--end-of-options', ref], remaining);
    if (realpathNative(target) !== target || repositoryIdentity(target) !== identity) {
      return { reason: 'repository_mismatch' };
    }
    if (value.truncated) return { reason: 'unparseable' };
    if (value.code !== 0) return { reason: 'command_failed' };
    const sha = Buffer.from(value.stdout).toString('utf8').trim();
    return /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(sha) ? { sha } : { reason: 'unparseable' };
  } catch {
    return { reason: performance.now() >= deadline ? 'deadline' : 'command_failed' };
  }
}
