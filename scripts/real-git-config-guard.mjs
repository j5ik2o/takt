import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// The keys that decide who a commit belongs to. Other workers sharing the clone add
// branch and remote settings all the time, so the rest of the file is not compared.
const IDENTITY_KEYS = '^(user|author|committer)\\.|^commit\\.gpgsign$';

function runGit(args, env) {
  const result = spawnSync('git', args, { encoding: 'utf8', env, windowsHide: true });
  if (result.error) throw new Error(`git ${args.join(' ')} could not start: ${result.error.message}`);
  return result;
}

function sharedConfigPath(directory, env) {
  const result = runGit(['-C', directory, 'rev-parse', '--path-format=absolute', '--git-common-dir'], env);
  if (result.status === 0) return join(result.stdout.trim(), 'config');
  // No repository (a packed or Nix source tree) means nothing to watch; a broken one must not.
  if (!existsSync(join(directory, '.git'))) return undefined;
  throw new Error(`git rev-parse failed in ${directory}: ${result.stderr.trim()}`);
}

function readIdentity(configPath, env) {
  const result = runGit(['config', '--file', configPath, '--get-regexp', IDENTITY_KEYS], env);
  if (result.status === 1) return '';
  if (result.status !== 0) throw new Error(`Could not read ${configPath}: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

/**
 * Watches the identity in the config shared by every worktree of the repository at
 * `directory`. A linked worktree, even one under tmp, writes that same file.
 */
export function watchRealGitIdentity(directory) {
  // Taken now: a test may later point GIT_DIR or GIT_CONFIG_* elsewhere, or change PATH.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const configPath = sharedConfigPath(directory, env);
  if (configPath === undefined) return { check() {} };
  const before = readIdentity(configPath, env);
  return {
    check(label) {
      const after = readIdentity(configPath, env);
      if (after === before) return;
      throw new Error(
        `The Git identity in ${configPath} changed while ${label} ran `
        + '(this test file, or another process using the same clone, wrote it).\n'
        + `before:\n${before || '(none)'}\nafter:\n${after || '(none)'}\n`
        + 'Write identities only into a throwaway repository under mkdtemp, not into this checkout '
        + 'or a worktree added from it; `git worktree add` under tmp still shares this config.',
      );
    },
  };
}
