import { execFileSync } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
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

/** `remote get-url` applies the project's `url.<base>.insteadOf` rules, which the clone does not share. */
function getOriginUrl(projectDir: string): string {
  return execFileSync(
    'git', ['remote', 'get-url', 'origin'],
    { cwd: projectDir, encoding: 'utf-8', stdio: 'pipe' },
  ).trim();
}

/**
 * The origin URL as the clone must fetch it. A relative local path in the project's config is
 * relative to the project, and a bare name would otherwise be read as a remote of the clone.
 * Local means what git's `url_is_local_not_ssh` means: no colon, or a slash before the first colon.
 */
function fetchSourceForClone(projectDir: string, originUrl: string): string {
  const colon = originUrl.indexOf(':');
  const slash = originUrl.indexOf('/');
  const isLocalPath = colon === -1 || (slash !== -1 && slash < colon);
  return isLocalPath && !isAbsolute(originUrl) ? resolve(projectDir, originUrl) : originUrl;
}

// Up to the last `@` before the path, so an unencoded `@` in a password stays in the userinfo.
const URL_USERINFO = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@/i;

/**
 * The password of a URL remote, and over HTTP(S) also the user, raw and percent-decoded:
 * `https://TOKEN@host` has no colon for the shared redaction to find. An SSH user such as
 * `git` is not a secret, and hiding it would hide every `git` in the message. Read with a
 * pattern, not `new URL`, so a URL that git accepts but URL parsing rejects is still covered.
 */
function urlCredentials(url: string): string[] {
  const [, scheme = '', userinfo = ''] = URL_USERINFO.exec(url) ?? [];
  const colon = userinfo.indexOf(':');
  const user = colon === -1 ? userinfo : userinfo.slice(0, colon);
  const password = colon === -1 ? '' : userinfo.slice(colon + 1);
  const userIsSecret = /^https?$/i.test(scheme);
  const credentials = new Set<string>();
  for (const raw of [userIsSecret ? user : '', password]) {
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
    execFileSync('git', ['fetch', '--', fetchSourceForClone(projectDir, originUrl), toLocalBranchRef(branch)], {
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
