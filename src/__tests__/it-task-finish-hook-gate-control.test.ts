import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { invalidateAllResolvedConfigCache } from '../infra/config/index.js';
import { TaskRunner } from '../infra/task/runner.js';
import { acquireCloneGateForPath } from '../features/merge/clone-swap-gate.js';
import { executeTaskAndCompleteWithDetails } from '../features/tasks/execute/taskExecution.js';

const HOOK = `
const fs = require('node:fs');
const [out] = process.argv.slice(2);
fs.appendFileSync(out, JSON.stringify({ status: process.env.TAKT_FINISH_STATUS }) + '\\n');
`;

const dirs = new Set<string>();

interface Project { readonly dir: string; readonly out: string; readonly runner: TaskRunner }

function createProject(): Project {
  const dir = mkdtempSync(join(tmpdir(), 'takt-gate-diag-'));
  dirs.add(dir);
  const script = join(dir, 'hook.cjs');
  const out = join(dir, 'calls.jsonl');
  writeFileSync(script, HOOK, 'utf-8');
  mkdirSync(join(dir, '.takt'), { recursive: true });
  writeFileSync(join(dir, '.takt', 'config.yaml'), stringifyYaml({
    language: 'en', provider: 'mock',
    task_finish_hook: { command: [process.execPath, script, out] },
  }));
  invalidateAllResolvedConfigCache();
  return { dir, out, runner: new TaskRunner(dir) };
}

function start(runner: TaskRunner, clone: string) {
  return runner.startPrMergeTask({
    prNumber: 7, headBranch: 'feature', baseBranch: 'main', headSha: 'a'.repeat(40),
    headRepositoryUrl: 'https://example.invalid/org/repo.git',
    headRepositoryPushUrls: ['https://example.invalid/org/repo.git'],
    until: 'merge', workflow: 'merge-review', method: 'squash', worktreePath: clone,
    threatCheckMaxDiffBytes: 1024, concurrency: 1,
  });
}

function hooks(project: Project): string[] {
  if (!existsSync(project.out)) return [];
  return readFileSync(project.out, 'utf-8').trim().split('\n').filter(Boolean)
    .map((line) => (JSON.parse(line) as { status: string }).status);
}

function managedClone(project: Project): string {
  const root = join(dirname(project.dir), 'takt-worktrees');
  mkdirSync(root, { recursive: true });
  return join(root, `20260101T0000-merge-pr-7-${randomBytes(8).toString('hex')}`);
}

function unmanagedClone(project: Project): string {
  return join(project.dir, 'merge-clone');
}

function materialize(clone: string): void {
  mkdirSync(clone, { recursive: true });
  writeFileSync(join(clone, 'marker.txt'), 'old\n');
}

async function execute(project: Project, task: ReturnType<typeof start>): Promise<void> {
  await executeTaskAndCompleteWithDetails(task, project.runner, project.dir,
    async () => ({ success: true }), undefined, { outputMode: 'silent' }).catch(() => undefined);
}

describe('finish hook gate controls', () => {
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.clear();
    invalidateAllResolvedConfigCache();
  });

  it('ends an unmanaged refusal as failed and keeps the saved clone', async () => {
    const project = createProject();
    const clone = unmanagedClone(project);
    const created = start(project.runner, clone);
    materialize(clone);
    const running = project.runner.updateRunningTaskExecution(created.name, { runSlug: 'diag' });
    await execute(project, running);
    const status = project.runner.listTaskStateItems().find((item) => item.name === created.name)!.status;
    expect({ status, hooks: hooks(project), marker: existsSync(join(clone, 'marker.txt')) })
      .toEqual({ status: 'failed', hooks: ['failed'], marker: true });
  });

  it('does not end the owner when the gate is busy under the same execution ID', async () => {
    const project = createProject();
    const clone = managedClone(project);
    const created = start(project.runner, clone);
    materialize(clone);
    const running = project.runner.updateRunningTaskExecution(created.name, { runSlug: 'diag' });
    const gate = await acquireCloneGateForPath(project.dir, clone);
    if (gate.outcome !== 'acquired') throw new Error('gate not acquired');
    try {
      await execute(project, running);
    } finally {
      await gate.release();
    }
    const status = project.runner.listTaskStateItems().find((item) => item.name === created.name)!.status;
    expect({ status, hooks: hooks(project), marker: existsSync(join(clone, 'marker.txt')) })
      .toEqual({ status: 'running', hooks: [], marker: true });
  });

  it('does not save or run the hook for another execution ID', async () => {
    const project = createProject();
    const clone = managedClone(project);
    const created = start(project.runner, clone);
    materialize(clone);
    const running = project.runner.updateRunningTaskExecution(created.name, { runSlug: 'diag' });
    const gate = await acquireCloneGateForPath(project.dir, clone);
    if (gate.outcome !== 'acquired') throw new Error('gate not acquired');
    try {
      await execute(project, { ...running, executionId: 'f'.repeat(32) });
    } finally {
      await gate.release();
    }
    const status = project.runner.listTaskStateItems().find((item) => item.name === created.name)!.status;
    expect({ status, hooks: hooks(project), marker: existsSync(join(clone, 'marker.txt')) })
      .toEqual({ status: 'running', hooks: [], marker: true });
  });

  it('does not end a legacy record without an execution ID when the gate is busy', async () => {
    const project = createProject();
    const clone = managedClone(project);
    const created = start(project.runner, clone);
    materialize(clone);
    const gate = await acquireCloneGateForPath(project.dir, clone);
    if (gate.outcome !== 'acquired') throw new Error('gate not acquired');
    try {
      await execute(project, created);
    } finally {
      await gate.release();
    }
    const status = project.runner.listTaskStateItems().find((item) => item.name === created.name)!.status;
    expect({ status, hooks: hooks(project), marker: existsSync(join(clone, 'marker.txt')) })
      .toEqual({ status: 'running', hooks: [], marker: true });
  });

  it('ends a legacy record without an execution ID on unmanaged refusal once', async () => {
    const project = createProject();
    const clone = unmanagedClone(project);
    const created = start(project.runner, clone);
    materialize(clone);
    await execute(project, created);
    const status = project.runner.listTaskStateItems().find((item) => item.name === created.name)!.status;
    expect({ status, hooks: hooks(project), marker: existsSync(join(clone, 'marker.txt')) })
      .toEqual({ status: 'failed', hooks: ['failed'], marker: true });
  });
});
