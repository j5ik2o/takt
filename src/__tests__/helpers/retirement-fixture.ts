import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskRunner } from '../../infra/task/runner.js';
import { TaskStore } from '../../infra/task/store.js';
import { getCloneMetaPath, saveCloneMeta } from '../../infra/task/clone-meta.js';
import { initializeGitFixture } from './git-fixture.js';

export function createRetirementFixture(kind: 'completed' | 'failed' | 'pr_failed', pr = false, outside = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'retained-task-')));
  const project = join(root, 'project');
  const base = join(root, 'takt-worktrees');
  const branch = 'feature/result';
  const path = outside ? join(root, 'fake'.repeat(4)) : join(base, 'result');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8', stdio: 'pipe' }).trim();
  mkdirSync(project);
  mkdirSync(base);
  initializeGitFixture(project, []);
  git('branch', '-M', 'main');
  git('branch', branch);
  git('clone', '--quiet', '--branch', branch, '--', project, path);
  const marker = join(path, 'output.mp4');
  writeFileSync(marker, Buffer.from([0, 65, 255]));
  saveCloneMeta(project, branch, path);
  writeFileSync(join(project, '.takt/config.yaml'), 'language: en\n');
  const store = new TaskStore(project);
  const time = '2026-01-01T00:00:00Z';
  store.update(() => ({ tasks: [{ name: 'result', content: 'work', status: kind, branch, worktree: true, worktree_path: path,
    created_at: time, started_at: time, completed_at: time, ...(kind === 'failed' ? { failure: { error: 'failed' } } : {}),
    ...(pr ? { base_branch: 'main', merge_task: true, source: 'pr_review', pr_number: 1, merge_method: 'merge',
      merge_head_repository_url: project, merge_head_repository_push_urls: [project], merge_initial_head_sha: git('rev-parse', 'HEAD'),
      merge_threat_check_max_diff_bytes: 1000, merge_clone_prepared: true } as const : {}) }] }));
  return { root, project, path, branch, marker, meta: getCloneMetaPath(project, branch), store,
    task: new TaskRunner(project).listAllTaskItems()[0]! };
}
