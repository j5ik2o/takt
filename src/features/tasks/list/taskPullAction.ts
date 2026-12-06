import { execFileSync } from 'node:child_process';
import { buildGitMergeArgs } from '../../../infra/task/git-merge-gate.js';
import { success, error as logError } from '../../../shared/ui/index.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { toLocalBranchRef } from '../../../shared/utils/gitBranchValidation.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import {
  type BranchActionTarget,
  resolveTargetBranch,
  validateWorktreeTarget,
  pushWorktreeToOrigin,
} from './taskActionTarget.js';

const log = createLogger('list-tasks');

function getOriginUrl(projectDir: string): string {
  return execFileSync(
    'git', ['config', '--get', 'remote.origin.url'],
    { cwd: projectDir, encoding: 'utf-8', stdio: 'pipe' },
  ).trim();
}

/**
 * The password of a URL remote, and over HTTP(S) also the user, raw and percent-decoded:
 * `https://TOKEN@host` has no colon for the shared redaction to find. An SSH user such as
 * `git` is not a secret, and hiding it would hide every `git` in the message.
 */
function urlCredentials(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  const userIsSecret = parsed.protocol === 'https:' || parsed.protocol === 'http:';
  const credentials = new Set<string>();
  for (const raw of [userIsSecret ? parsed.username : '', parsed.password]) {
    if (!raw) continue;
    credentials.add(raw);
    try {
      credentials.add(decodeURIComponent(raw));
    } catch {
      // A malformed escape leaves only the raw form to hide.
    }
  }
  return [...credentials];
}

/** The origin URL is in the fetch command line, so a failed git command's message can carry its credentials. */
function safeErrorMessage(err: unknown, originUrl: string): string {
  const message = sanitizeSensitiveText(getErrorMessage(err));
  const credentials = urlCredentials(originUrl);
  return credentials.length > 0 ? sanitizeSensitiveText(message, credentials) : message;
}

export function pullFromRemote(
  projectDir: string,
  target: BranchActionTarget,
): boolean {
  if (!validateWorktreeTarget(target, 'Pull')) {
    return false;
  }
  const worktreePath = target.worktreePath;
  const branch = resolveTargetBranch(target);

  let originUrl: string;
  try {
    originUrl = getOriginUrl(projectDir);
  } catch (err) {
    logError(`Failed to get origin URL: ${getErrorMessage(err)}`);
    log.error('getOriginUrl failed', { projectDir, error: getErrorMessage(err) });
    return false;
  }

  // Fetch by URL into FETCH_HEAD only: the clone's own remotes and refs/remotes/* are the user's.
  try {
    execFileSync('git', ['fetch', '--', originUrl, toLocalBranchRef(branch)], {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: 'pipe',
    });
  } catch (err) {
    const msg = safeErrorMessage(err, originUrl);
    logError(`Fetch from origin failed: ${msg}`);
    log.error('git fetch failed', { worktreePath, branch, error: msg });
    return false;
  }

  try {
    execFileSync('git', buildGitMergeArgs({ kind: 'merge', ffMode: 'ff-only', ref: 'FETCH_HEAD' }), {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: 'pipe',
    });
    log.info('Pull succeeded', { worktreePath, branch });
  } catch (err) {
    const msg = safeErrorMessage(err, originUrl);
    logError(`Pull failed (not fast-forwardable?): ${msg}`);
    logError('If the branch has diverged, use "Sync with root" instead.');
    log.error('git merge --ff-only failed', { worktreePath, branch, error: msg });
    return false;
  }

  try {
    pushWorktreeToOrigin(worktreePath, projectDir, branch);
  } catch (err) {
    const msg = safeErrorMessage(err, originUrl);
    logError(`Push failed after pull: ${msg}`);
    log.error('pushWorktreeToOrigin failed', { worktreePath, projectDir, branch, error: msg });
    return false;
  }
  success('Pulled & pushed.');
  return true;
}
