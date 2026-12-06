import { readFileSync } from 'node:fs';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskListItem } from '../infra/task/types.js';

const RUNNING_VERSION_NOTE = `[takt ${(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version}]`;

const {
  mockDeleteTask,
  mockListAllTaskItems,
  mockMergeBranch,
  mockDeleteBranch,
  mockSyncBranchWithRoot,
  mockInfo,
  mockDeleteTaskResources,
  mockDiff,
  mockTry,
} = vi.hoisted(() => ({
  mockDeleteTask: vi.fn(),
  mockListAllTaskItems: vi.fn(),
  mockMergeBranch: vi.fn(),
  mockDeleteBranch: vi.fn(),
  mockSyncBranchWithRoot: vi.fn(),
  mockInfo: vi.fn(),
  mockDeleteTaskResources: vi.fn(),
  mockDiff: vi.fn(),
  mockTry: vi.fn(),
}));

vi.mock('../infra/task/index.js', () => ({
  detectDefaultBranch: vi.fn(() => 'main'),
  TaskRunner: class {
    listAllTaskItems() {
      return mockListAllTaskItems();
    }
    deleteTask(name: string, kind: string) {
      mockDeleteTask(name, kind);
    }
  },
}));

vi.mock('../shared/ui/index.js', () => ({
  info: (...args: unknown[]) => mockInfo(...args),
  success: (...args: unknown[]) => mockInfo(...args),
  error: (...args: unknown[]) => mockInfo(...args),
}));

vi.mock('../features/tasks/list/taskActions.js', () => ({
  tryMergeBranch: mockTry,
  mergeBranch: (...args: unknown[]) => mockMergeBranch(...args),
  deleteBranch: (...args: unknown[]) => mockDeleteBranch(...args),
  showDiffStatForTask: mockDiff,
  syncBranchWithRoot: (...args: unknown[]) => mockSyncBranchWithRoot(...args),
}));

vi.mock('../features/tasks/list/taskDeleteActions.js', () => ({
  deleteTaskResources: mockDeleteTaskResources,
}));

import { listTasksNonInteractive } from '../features/tasks/list/listNonInteractive.js';

describe('listTasksNonInteractive completed actions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDeleteTaskResources.mockReturnValue(true);
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    mockListAllTaskItems.mockReturnValue([
      {
        kind: 'completed',
        name: 'completed-task',
        createdAt: '2026-02-14T00:00:00.000Z',
        filePath: '/project/.takt/tasks.yaml',
        content: 'done',
        branch: 'takt/completed-task',
      },
    ]);
  });
  afterEach(() => vi.restoreAllMocks());

  it('should delete completed record after merge action', async () => {
    mockMergeBranch.mockReturnValue(true);

    await listTasksNonInteractive('/project', {
      enabled: true,
      action: 'merge',
      branch: 'takt/completed-task',
      yes: true,
    });

    expect(mockMergeBranch).toHaveBeenCalled();
    expect(mockDeleteTask).toHaveBeenCalledWith('completed-task', 'completed');
  });

  it('should delete completed resources through the shared deletion function', async () => {
    await listTasksNonInteractive('/project', {
      enabled: true,
      action: 'delete',
      branch: 'takt/completed-task',
      yes: true,
    });

    expect(mockDeleteTaskResources).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'completed-task', filePath: '/project/.takt/tasks.yaml' }),
      { quiet: true },
    );
    expect(mockDeleteBranch).not.toHaveBeenCalled();
    expect(mockDeleteTask).not.toHaveBeenCalled();
  });

  it('uses the shared selection result as the input to shared execution', async () => {
    const selection = await import('../features/tasks/list/taskDeleteSelection.js');
    const execution = await import('../features/tasks/list/taskDeleteExecution.js');
    const select = vi.spyOn(selection, 'selectTasksForDeletion');
    const execute = vi.spyOn(execution, 'executeTaskDeletion');

    await listTasksNonInteractive('/project', {
      enabled: true, action: 'delete', branch: 'takt/completed-task', yes: true,
    });

    expect(select).toHaveBeenCalledExactlyOnceWith(mockListAllTaskItems.mock.results[0]?.value,
      expect.objectContaining({ branch: 'takt/completed-task' }));
    expect(execute).toHaveBeenCalledExactlyOnceWith(select.mock.results[0]?.value);
  });

  it('previews a branch deletion with name, state, branch, and goal without deleting', async () => {
    mockListAllTaskItems.mockReturnValue([{
      kind: 'completed', name: 'preview-task', content: 'done', createdAt: '2026-02-14T00:00:00Z',
      filePath: '/project/.takt/tasks.yaml', branch: 'feature/preview', goalId: '550e8400-e29b-41d4-a716-446655440000',
    }]);

    await expect(listTasksNonInteractive('/project', {
      enabled: true, action: 'delete', branch: 'feature/preview',
    })).resolves.toBeUndefined();

    const output = mockInfo.mock.calls.map(([message]) => String(message)).join('\n');
    for (const value of ['preview-task', 'completed', 'feature/preview', '550e8400-e29b-41d4-a716-446655440000']) {
      expect(output).toContain(value);
    }
    expect(process.exit).not.toHaveBeenCalled();
    expect(mockDeleteTaskResources).not.toHaveBeenCalled();
    expect(mockDeleteBranch).not.toHaveBeenCalled();
    expect(mockDeleteTask).not.toHaveBeenCalled();
  });

  it.each([
    { empty: true, yes: true }, { empty: true, yes: false },
    { empty: false, yes: true }, { empty: false, yes: false },
  ])('rejects unfiltered deletion with empty=$empty and yes=$yes', async ({ empty, yes }) => {
    if (empty) mockListAllTaskItems.mockReturnValue([]);

    await expect(listTasksNonInteractive('/project', { enabled: true, action: 'delete', yes }))
      .rejects.toThrow('exit');

    expect(process.exit).toHaveBeenCalledWith(1);
    expect(mockDeleteTaskResources).not.toHaveBeenCalled();
    expect(mockDeleteBranch).not.toHaveBeenCalled();
    expect(mockDeleteTask).not.toHaveBeenCalled();
  });

  it('deletes only matching stopped tasks using multiple statuses and a goal', async () => {
    const goal = '550e8400-e29b-41d4-a716-446655440000';
    const tasks = ['pending', 'completed', 'failed', 'exceeded', 'pr_failed', 'running'].map((kind) => ({
      kind, name: `${kind}-task`, createdAt: '2026-02-14T00:00:00Z', filePath: '/owner/.takt/tasks.yaml',
      content: kind, goalId: goal,
    }));
    mockListAllTaskItems.mockReturnValue([...tasks,
      { ...tasks[0], name: 'other-goal', goalId: '550e8400-e29b-41d4-a716-446655440001' },
      { ...tasks[0], name: 'no-goal', goalId: undefined }]);

    await listTasksNonInteractive('/project', {
      enabled: true, action: 'delete', yes: true,
      status: ['pending', 'failed', 'exceeded', 'pr_failed'], goal,
    });

    expect(mockDeleteTaskResources.mock.calls.map(([target]) => (target as TaskListItem).name))
      .toEqual(['pending-task', 'failed-task', 'exceeded-task', 'pr_failed-task']);
    expect(mockDeleteTask).not.toHaveBeenCalled();
  });

  it('exits non-zero on deletion failure and still processes the remaining targets', async () => {
    mockListAllTaskItems.mockReturnValue(['first', 'second', 'third'].map((name) => ({
      kind: 'completed', name, content: name, createdAt: '2026-02-14T00:00:00Z',
      filePath: '/project/.takt/tasks.yaml', branch: 'feature/shared',
    })));
    mockDeleteTaskResources.mockReturnValueOnce(false)
      .mockImplementationOnce(() => { throw new Error('cleanup failed'); });

    await expect(listTasksNonInteractive('/project', {
      enabled: true, action: 'delete', branch: 'feature/shared', yes: true,
    })).rejects.toThrow('exit');

    expect(mockDeleteTaskResources.mock.calls.map(([target]) => (target as TaskListItem).name))
      .toEqual(['first', 'second', 'third']);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(mockDeleteTask).not.toHaveBeenCalled();
  });

  it.each(['diff', 'sync', 'try', 'merge'])('keeps --branch mandatory for %s', async (action) => {
    await expect(listTasksNonInteractive('/project', { enabled: true, action })).rejects.toThrow('exit');
    expect(process.exit).toHaveBeenCalledWith(1);
    for (const operation of [mockDiff, mockSyncBranchWithRoot, mockTry, mockMergeBranch]) {
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it.each(['diff', 'try'])('keeps the completed branch target for %s', async (action) => {
    await listTasksNonInteractive('/project', { enabled: true, action, branch: 'takt/completed-task' });
    expect(action === 'diff' ? mockDiff : mockTry).toHaveBeenCalledExactlyOnceWith(
      '/project', expect.objectContaining({ name: 'completed-task', kind: 'completed' }),
    );
    expect(mockDeleteTask).not.toHaveBeenCalled();
  });

  it.each(['diff', 'sync', 'try', 'merge'])('keeps failed tasks outside the %s branch lookup', async (action) => {
    mockListAllTaskItems.mockReturnValue([{
      kind: 'failed', name: 'failed-task', branch: 'feature/failed', content: 'failed',
      filePath: '/project/.takt/tasks.yaml', createdAt: '2026-02-14T00:00:00Z',
    }]);
    await expect(listTasksNonInteractive('/project', {
      enabled: true, action, branch: 'feature/failed', status: ['failed'],
    })).rejects.toThrow('exit');
    for (const operation of [mockDiff, mockSyncBranchWithRoot, mockTry, mockMergeBranch]) {
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it('keeps the completed record when merge fails', async () => {
    mockMergeBranch.mockReturnValue(false);
    await listTasksNonInteractive('/project', { enabled: true, action: 'merge', branch: 'takt/completed-task' });
    expect(mockMergeBranch).toHaveBeenCalled();
    expect(mockDeleteTask).not.toHaveBeenCalled();
  });

  it('should run sync action through syncBranchWithRoot', async () => {
    mockSyncBranchWithRoot.mockResolvedValue(true);

    await listTasksNonInteractive('/project', {
      enabled: true,
      action: 'sync',
      branch: 'takt/completed-task',
    });

    expect(mockSyncBranchWithRoot).toHaveBeenCalledWith(
      '/project',
      expect.objectContaining({ branch: 'takt/completed-task' }),
    );
    expect(mockDeleteTask).not.toHaveBeenCalled();
  });

  it('should exit non-zero when sync reports failure, keeping the task record', async () => {
    mockSyncBranchWithRoot.mockResolvedValue(false);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit');
    }) as never);

    try {
      await expect(listTasksNonInteractive('/project', {
        enabled: true,
        action: 'sync',
        branch: 'takt/completed-task',
      })).rejects.toThrow('exit');

      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(mockDeleteTask).not.toHaveBeenCalled();
    } finally {
      exitSpy.mockRestore();
    }
  });

  it('should reject an unknown action listing the allowed set', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit');
    }) as never);

    try {
      await expect(listTasksNonInteractive('/project', {
        enabled: true,
        action: 'rebase',
        branch: 'takt/completed-task',
      })).rejects.toThrow('exit');

      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      exitSpy.mockRestore();
    }
  });
});

describe('completed task actions through the CLI', () => {
  it.each([
    ['sync', true], ['try', true], ['merge', true], ['diff', true], ['list', true], ['preview', true], ['delete', true],
    ['sync', false], ['try', false], ['merge', false], ['diff', false],
  ] as const)('handles %s for merge_task=%s with saved clone and Git refs', async (action, pr) => {
    const fs = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { execFileSync, spawnSync } = await import('node:child_process');
    const { stringify } = await import('yaml');
    const { initializeGitFixture } = await import('./helpers/git-fixture.js');
    const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'list-action-')));
    const project = join(root, 'project');
    const clone = join(root, 'worktrees', 'result');
    const branch = 'feature/result';
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
    try {
      fs.mkdirSync(project);
      initializeGitFixture(project, []);
      git(project, 'branch', '-M', 'main');
      git(project, 'branch', branch);
      const origin = join(root, 'origin.git');
      git(root, 'clone', '--bare', '--', project, origin);
      git(project, 'remote', 'add', 'origin', origin);
      git(project, 'fetch', 'origin');
      fs.mkdirSync(join(root, 'worktrees'));
      git(project, 'clone', '--quiet', '-b', branch, '--', project, clone);
      const marker = 'fake'.repeat(5);
      if (pr) fs.writeFileSync(join(clone, 'output.mp4'), marker);
      fs.mkdirSync(join(project, '.takt'));
      const tasks = join(project, '.takt/tasks.yaml');
      const global = join(root, 'global');
      fs.mkdirSync(global);
      fs.writeFileSync(join(global, 'config.yaml'), stringify({ worktree_dir: join(root, 'worktrees'), language: 'en' }));
      fs.writeFileSync(tasks, stringify({ tasks: [{ name: 'result', status: 'completed', branch, content: 'work',
        worktree: true, worktree_path: clone, created_at: '2026-01-01', started_at: '2026-01-01', completed_at: '2026-01-01',
        ...(pr ? { base_branch: 'main', merge_task: true, source: 'pr_review', pr_number: 1, merge_method: 'merge',
          merge_head_repository_url: project, merge_head_repository_push_urls: [project], merge_initial_head_sha: git(project, 'rev-parse', 'HEAD'),
          merge_threat_check_max_diff_bytes: 1000, merge_clone_prepared: true } : {}) }] }));
      const snapshot = (dir: string) => [git(dir, 'symbolic-ref', 'HEAD'), git(dir, 'rev-parse', 'HEAD'),
        git(dir, 'show-ref'), git(dir, 'status', '--porcelain=v1', '--untracked-files=all')];
      const before = [snapshot(project), snapshot(clone)];
      const cloneMeta = join(project, '.takt/clone-meta/feature--result.json');
      fs.mkdirSync(join(project, '.takt/clone-meta'));
      const meta = JSON.stringify({ branch, clonePath: clone });
      fs.writeFileSync(cloneMeta, meta);
      const record = fs.readFileSync(tasks);
      const args = ['list', '--non-interactive', ...(action === 'list' ? [] : ['--branch', branch, '--action', action === 'preview' ? 'delete' : action]),
        ...(action === 'delete' ? ['--yes'] : [])];
      const result = spawnSync(process.execPath, [join(process.cwd(), 'dist/app/cli/index.js'), ...args], {
        cwd: project, encoding: 'utf8', timeout: scaledMs(30000),
        env: { ...process.env, TAKT_CONFIG_DIR: global, NO_UPDATE_NOTIFIER: '1', GIT_ALLOW_PROTOCOL: 'file' },
      });
      const output = result.stdout + result.stderr;
      const restricted = pr && ['sync','try','merge','diff'].includes(action);
      expect(result.status, output).toBe(restricted ? 1 : 0);
      if (restricted) expect(output.split(/\r?\n/).map(line => line.replace(/^\[INFO\]\s*/u, '').trim())).toContain(`PR merge tasks support only --action delete. ${RUNNING_VERSION_NOTE}`);
      if (action === 'merge' && !pr) {
        const { TaskStore } = await import('../infra/task/store.js');
        expect(new TaskStore(project).read().tasks).toEqual([]);
        expect(fs.readFileSync(join(clone, '.gitignore'), 'utf8')).toBe('.takt/\n');
        expect(fs.readFileSync(cloneMeta, 'utf8')).toBe(meta);
        expect(output).toContain(`Kept the work clone without deleting it: ${clone}`);
        for (const command of ['status --short', 'stash list', 'status --short --ignored', 'branch --no-merged HEAD']) {
          expect(output).toContain(`git -C <clone> ${command}`);
        }
      }
      if (pr) {
        expect([snapshot(project), snapshot(clone)]).toEqual(before);
        expect(fs.readFileSync(join(clone, 'output.mp4'), 'utf8')).toBe(marker);
        if (action === 'delete') {
          const { TaskStore } = await import('../infra/task/store.js');
          expect(new TaskStore(project).read().tasks).toEqual([]);
        } else expect(fs.readFileSync(tasks)).toEqual(record);
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
