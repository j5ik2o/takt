import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRecoveryReconcile } from '../features/mcp/goalTaskRecoveryReconcile.js';
import { AsyncCommand } from '../infra/daemon/command.js';
import type { TaskRecord } from '../infra/task/schema.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

describe('goal task recovery Git reconciliation', () => {
  let root: string;
  let cwd: string;
  let clone: string;
  let record: TaskRecord;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-recovery-git-')));
    cwd = join(root, 'project');
    clone = join(cwd, '.takt', 'worktrees', 'recovery');
    vi.stubEnv('HOME', join(root, 'home'));
    vi.stubEnv('TAKT_CONFIG_DIR', join(root, 'config'));
    invalidateGlobalConfigCache();
    mkdirSync(clone, { recursive: true });
    writeFileSync(join(cwd, '.takt', 'config.yaml'), 'provider: mock\n');
    git(cwd, 'init', '-b', 'main');
    git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'base');
    record = {
      name: 'recovery', content: 'work', status: 'failed', execution_id: 'execution',
      branch: 'main', base_branch: 'main', worktree_path: clone, run_slug: 'run', owner_pid: null,
      created_at: new Date().toISOString(), started_at: new Date().toISOString(), completed_at: new Date().toISOString(),
      failure: { error: 'interrupted' },
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  const read = (reread = () => record) => readRecoveryReconcile(cwd, record, new AbortController().signal, reread);

  it('reads only refs even with a dirty filtered file, missing base object, and inherited GIT_DIR', async () => {
    git(cwd, 'clone', '--local', cwd, clone);
    writeFileSync(join(clone, '.gitattributes'), 'tracked filter=probe\n');
    writeFileSync(join(clone, 'tracked'), 'original\n');
    git(clone, 'add', '.gitattributes', 'tracked');
    git(clone, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'tracked');
    const head = git(clone, 'rev-parse', 'HEAD');
    git(clone, 'config', 'filter.probe.clean', 'touch filter-ran; cat');
    writeFileSync(join(clone, 'tracked'), 'changed\n');
    utimesSync(join(clone, 'tracked'), new Date(0), new Date(0));
    const index = join(clone, '.git', 'index');
    const before = readFileSync(index);
    const beforeMtime = statSync(index, { bigint: true }).mtimeNs;
    const missingObject = 'a'.repeat(40);
    writeFileSync(join(cwd, '.git', 'refs', 'heads', 'main'), missingObject + '\n');
    vi.stubEnv('GIT_DIR', join(clone, '.git'));
    const result = await read();
    expect(result.local).toMatchObject({
      currentHead: head, currentBaseSha: missingObject, missing: [{ field: 'worktreeDirty', reason: 'not_checked' }],
    });
    expect(result.local).not.toHaveProperty('worktreeDirty');
    expect(readFileSync(index)).toEqual(before);
    expect(statSync(index, { bigint: true }).mtimeNs).toBe(beforeMtime);
    expect(existsSync(join(clone, 'filter-ran'))).toBe(false);
  });

  it('does not substitute the parent repository HEAD for a clone without Git metadata', async () => {
    expect((await read()).local).toMatchObject({
      missing: expect.arrayContaining([{ field: 'currentHead', reason: 'repository_mismatch' }]),
    });
  });

  it('discards Git values if a different base branch is saved during reconciliation', async () => {
    git(cwd, 'clone', '--local', cwd, clone);
    const actual = AsyncCommand.prototype.run;
    let current = record;
    vi.spyOn(AsyncCommand.prototype, 'run').mockImplementationOnce(function (this: AsyncCommand, ...args) {
      current = { ...record, base_branch: 'replacement' };
      return actual.apply(this, args);
    });
    const result = await read(() => current);
    expect(result.local.state).toBe('superseded');
    expect(result.local).not.toHaveProperty('currentHead');
    expect(result.local).not.toHaveProperty('currentBaseSha');
  });

  it.each(['main^{commit}', '-x', 'a..b'])('skips an invalid base ref %s', async (base_branch) => {
    git(cwd, 'clone', '--local', cwd, clone);
    record = { ...record, base_branch };
    const command = vi.spyOn(AsyncCommand.prototype, 'run');
    expect((await read()).local).toMatchObject({
      missing: expect.arrayContaining([{ field: 'currentBaseSha', reason: 'invalid_ref_name' }]),
    });
    expect(command).toHaveBeenCalledTimes(2);
  });
});
