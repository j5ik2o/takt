import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { buildSafeGitEnvironment } from './git-environment.js';

export async function resolveGitRepositoryDirectory(directory: string): Promise<string> {
  const cwd = await realpath(directory);
  const { stdout } = await promisify(execFile)('git', ['rev-parse', '--show-toplevel'], {
    cwd, encoding: 'utf8',
    env: await buildSafeGitEnvironment(cwd, { allowGitHooks: false, allowGitFilters: false }),
  });
  return realpath(stdout.replace(/\r?\n$/u, ''));
}

export interface GitWorkTree { readonly root: string; readonly gitDirectory: string }

/**
 * 作業ツリーの根と Git の管理ディレクトリを、別々の Git の照会から実パスで求める。
 * どちらかの値が空、絶対パスでない、改行を含むときは undefined を返す。照会が失敗したときは投げる。
 */
export async function resolveGitWorkTree(directory: string): Promise<GitWorkTree | undefined> {
  const cwd = await realpath(directory);
  const env = await buildSafeGitEnvironment(cwd, { allowGitHooks: false, allowGitFilters: false });
  const root = await gitPath(cwd, env, '--show-toplevel');
  const gitDirectory = await gitPath(cwd, env, '--absolute-git-dir');
  if (root === undefined || gitDirectory === undefined) return undefined;
  return { root: await realpath(root), gitDirectory: await realpath(gitDirectory) };
}

/** 1つの照会の出力を1つのパスとして読む。末尾の改行1つだけを外し、パスの一部は削らない。 */
async function gitPath(cwd: string, env: NodeJS.ProcessEnv, option: '--show-toplevel' | '--absolute-git-dir'): Promise<string | undefined> {
  const { stdout } = await promisify(execFile)('git', ['rev-parse', option], { cwd, encoding: 'utf8', env });
  const value = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  return value !== '' && isAbsolute(value) && !/[\r\n]/u.test(value) ? value : undefined;
}
