import { execFileSync } from 'node:child_process';
import { realpathSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { createTaktMcpServer, type TaktMcpServerOptions } from '../features/mcp/server.js';
import { TaskStore } from '../infra/task/store.js';
import { TaskRunner } from '../infra/task/runner.js';
import * as deletion from '../features/tasks/list/taskDeleteActions.js';
import * as taskActions from '../features/tasks/list/taskActions.js';
import * as response from '../features/mcp/response.js';
import { firstTextContent } from './helpers/mcp-content.js';

const statuses = ['pending', 'completed', 'failed', 'exceeded', 'pr_failed'] as const;
const goalId = '550e8400-e29b-41d4-a716-446655440000';
let project: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'takt-mcp-cleanup-'));
  mkdirSync(join(project, '.takt'));
  writeFileSync(join(project, '.takt', 'tasks.yaml'), stringify({
    tasks: [...statuses, 'running'].map((status) => ({
      name: status, status, content: status, branch: 'feature/shared', goal_id: goalId,
      created_at: '2026-02-09T00:00:00Z',
      started_at: status === 'pending' ? null : '2026-02-09T00:01:00Z',
      completed_at: status === 'pending' || status === 'running' ? null : '2026-02-09T00:02:00Z',
      ...(status === 'failed' ? { failure: { error: 'failed' } } : {}),
    })),
  }));
  vi.spyOn(taskActions, 'deleteBranch').mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(project, { recursive: true, force: true });
});

async function withClient<T>(
  toolSet: TaktMcpServerOptions['toolSet'],
  action: (client: Client) => Promise<T>,
): Promise<T> {
  const server = createTaktMcpServer({}, { toolSet, allowedProjectRoot: project });
  const client = new Client({ name: 'cleanup-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return await action(client);
  } finally {
    await client.close();
    await server.close();
  }
}

async function callCleanup(input: Record<string, unknown>): Promise<CallToolResult> {
  return withClient('all', async (client) => await client.callTool({
    name: 'takt_cleanup_tasks', arguments: { cwd: project, reason: 'Finished work', ...input },
  }) as CallToolResult);
}

describe('MCP task cleanup', () => {
  it.each([undefined, 'all', 'manager', 'read-only'] as const)('registers cleanup only in all, tool set=%s', async (toolSet) => {
    await withClient(toolSet, async (client) => {
      const tools = await client.listTools();
      expect(tools.tools.some((tool) => tool.name === 'takt_cleanup_tasks')).toBe(toolSet === 'all');
    });
  });

  it.each([undefined, false])('previews stopped tasks without deleting when confirm=%s', async (confirm) => {
    const original = readFileSync(join(project, '.takt', 'tasks.yaml'), 'utf8');
    const remove = vi.spyOn(deletion, 'deleteTaskResources');
    const json = vi.spyOn(response, 'jsonResult');

    const result = await callCleanup({ statuses: [...statuses], ...(confirm === undefined ? {} : { confirm }) });
    const payload = JSON.parse(firstTextContent(result.content)) as { tasks: Array<{ name: string; goalId: string }> };

    expect(result.isError).not.toBe(true);
    expect(payload.tasks.map((task) => task.name)).toEqual([...statuses]);
    expect(payload.tasks.every((task) => task.goalId === goalId)).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalled();
    expect(readFileSync(join(project, '.takt', 'tasks.yaml'), 'utf8')).toBe(original);
  });

  it('deletes the five stopped states through the shared function and preserves running', async () => {
    const remove = vi.spyOn(deletion, 'deleteTaskResources');
    const json = vi.spyOn(response, 'jsonResult');

    const result = await callCleanup({ statuses: [...statuses], confirm: true });
    const payload = JSON.parse(firstTextContent(result.content)) as { results: Array<{ success: boolean }> };

    expect(result.isError).not.toBe(true);
    expect(payload.results).toHaveLength(5);
    expect(payload.results.every((item) => item.success)).toBe(true);
    expect(remove.mock.calls.map(([task, options]) => [task.kind, options])).toEqual(
      statuses.map((status) => [status, { quiet: true }]),
    );
    expect(json).toHaveBeenCalled();
    expect(new TaskRunner(project).listAllTaskItems().map((task) => task.kind)).toEqual(['running']);
  });

  it('previews only identifying fields, keeping private task contents out of the response', async () => {
    const marker = 'fake'.repeat(6);
    new TaskStore(project).update(({ tasks }) => ({ tasks: tasks.map(task => ({ ...task, content: marker, worktree_path: join(project, marker) })) }));
    const reply = await callCleanup({ statuses: [...statuses] });
    const text = firstTextContent(reply.content);
    expect(reply.isError).not.toBe(true);
    expect(text).not.toContain(marker);
    expect(JSON.parse(text).tasks).toEqual(statuses.map(kind => ({ name: kind, kind, goalId, branch: 'feature/shared' })));
  });

  it('keeps both clones, unpublished commits and ignored videos during real batch cleanup', async () => {
    vi.mocked(taskActions.deleteBranch).mockRestore();
    const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    const marker = 'fake'.repeat(8);
    const base = join(project, 'worktrees');
    mkdirSync(base);
    git(project, 'init', '-q', '-b', 'main');
    git(project, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
    const clones = ['failed', 'completed'].map(kind => {
      const path = join(base, kind);
      git(project, 'clone', '--quiet', '--', project, path);
      git(path, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', kind);
      mkdirSync(join(path, '.git/info'), { recursive: true });
      writeFileSync(join(path, '.git/info/exclude'), '*.mp4\n');
      writeFileSync(join(path, 'render.mp4'), marker);
      return { kind, path, sha: git(path, 'rev-parse', 'HEAD') };
    });
    const { saveGlobalConfig } = await import('../infra/config/global/globalConfig.js');
    saveGlobalConfig({ language: 'en', worktreeDir: base, autoFetch: false });
    new TaskStore(project).update(({ tasks }) => ({ tasks: tasks.map(task => {
      const clone = clones.find(item => item.kind === task.status);
      return clone ? { ...task, branch: clone.kind, worktree_path: clone.path, content: marker } : task;
    }) }));
    const reply = await callCleanup({ statuses: ['completed','failed'], confirm: true });
    const text = firstTextContent(reply.content);
    expect(reply.isError).not.toBe(true);
    expect(text).not.toContain(marker);
    const payload = JSON.parse(text);
    expect(payload.results).toEqual(clones.map(({ kind }) =>
      ({ name: kind, kind, branch: kind, goalId, success: true, worktreeKept: { path: realpathSync(base) + '/' + kind } }))
      .sort((a, b) => a.name.localeCompare(b.name)));
    expect(payload.keptCloneNotes).toEqual([
      'Before deleting it, check uncommitted changes and untracked files: git -C <clone> status --short',
      'Before deleting it, check stashed changes: git -C <clone> stash list',
      'Before deleting it, check ignored files such as rendered videos: git -C <clone> status --short --ignored',
      'Before deleting it, check branches with commits that HEAD does not contain: git -C <clone> branch --no-merged HEAD',
    ]);
    for (const { kind, path, sha } of clones) {
      expect(readFileSync(join(path, 'render.mp4'), 'utf8')).toBe(marker);
      expect(git(path, 'cat-file', '-e', sha)).toBe('');
      expect(new TaskRunner(project).listAllTaskItems().map(item => item.name)).not.toContain(kind);
    }
  });

  it('returns fixed reasons for remote and failed local tasks in the same batch', async () => {
    const marker = 'fake'.repeat(8);
    const uuid = '11111111-1111-4111-8111-111111111111';
    const store = new TaskStore(project);
    store.update(({ tasks }) => ({ tasks: tasks.map(task => task.status === 'completed'
      ? { ...task, worker_name: 'worker', execution_id: uuid, remote_assignment: {
        workerId: 'w1', registrationGeneration: uuid, projectId: 'project', taskName: task.name, executionId: uuid,
        assignmentGeneration: 1, workerName: 'worker', requestId: uuid, originalSha: 'a'.repeat(40),
        origin: 'file:///unused', branch: task.branch!, leaseExpiresAt: 1, lastAcknowledgedLogSequence: 0,
        controlSequence: 0, workLocation: marker, retryReservation: false,
      } } : { ...task, content: marker }) }));
    vi.mocked(taskActions.deleteBranch).mockImplementation(() => { throw new Error(marker); });
    const reply = await callCleanup({ statuses: ['completed','failed'], confirm: true });
    expect(reply.isError).toBe(true);
    const text = firstTextContent(reply.content);
    expect(text).not.toContain(marker);
    const payload = JSON.parse(text);
    expect(payload.results).toEqual(['completed','failed'].map(kind => ({ name: kind, kind,
      goalId, branch: 'feature/shared', success: false, reason: kind === 'completed'
        ? 'The task is assigned to a remote worker; remove it with takt_remove_goal_task.'
        : 'The task could not be removed. Check its state with takt_list_tasks before retrying.' })));
    expect(payload).not.toHaveProperty('keptCloneNotes');
  });

  it('omits retention notes and locations when removing a record without a clone', async () => {
    const reply = await callCleanup({ statuses: ['pending'], confirm: true });
    expect(reply.isError).not.toBe(true);
    expect(JSON.parse(firstTextContent(reply.content))).toEqual({ results: [
      { name: 'pending', kind: 'pending', branch: 'feature/shared', goalId, success: true },
    ] });
  });

  it('removes exactly the reported records when the complete response would exceed 64 KiB', async () => {
    const store = new TaskStore(project);
    const template = store.read().tasks[0]!;
    const names = Array.from({ length: 96 }, (_, i) => `${i}-${'n'.repeat(800)}`);
    store.update(() => ({ tasks: names.map(name => ({ ...template, name, worktree: false })) }));
    const apply = async () => {
      const reply = await callCleanup({ statuses: ['pending'], confirm: true });
      const text = firstTextContent(reply.content);
      expect(reply.isError).not.toBe(true);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(65536);
      const payload = JSON.parse(text);
      expect(payload).not.toHaveProperty('truncated');
      return { removed: payload.results.map((item: { name: string }) => item.name) as string[], remaining: payload.remainingCount };
    };
    const first = await apply();
    const rest = names.filter(name => !first.removed.includes(name));
    expect(first.removed.length).toBeGreaterThan(0);
    expect(rest.length).toBeGreaterThan(0);
    expect(first.remaining).toBe(rest.length);
    expect(store.read().tasks.map(task => task.name)).toEqual(rest);
    expect((await apply()).removed.sort()).toEqual(rest.sort());
    expect(store.read().tasks).toEqual([]);
  });

  it('combines goal, statuses and branch while keeping branch-only selection completed-only', async () => {
    const preview = async (input: Record<string, unknown>) => {
      const result = await callCleanup(input);
      return (JSON.parse(firstTextContent(result.content)) as { tasks: Array<{ name: string }> }).tasks.map((task) => task.name);
    };
    expect(await preview({ branch: 'feature/shared' })).toEqual(['completed']);
    expect(await preview({ branch: 'feature/shared', statuses: ['failed'], goalId })).toEqual(['failed']);
    expect(await preview({ goalId: '550e8400-e29b-41d4-a716-446655440001' })).toEqual([]);
  });

  it.each([undefined, false, true])('rejects missing filters without deleting, confirm=%s', async (confirm) => {
    const remove = vi.spyOn(deletion, 'deleteTaskResources');
    const json = vi.spyOn(response, 'jsonResult');
    const result = await callCleanup(confirm === undefined ? {} : { confirm });
    expect(result.isError).toBe(true);
    expect(json).toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(new TaskRunner(project).listAllTaskItems()).toHaveLength(6);
  });

  it.each([
    { statuses: ['running'] }, { statuses: ['completed', 'running'] }, { statuses: [] },
    { reason: undefined }, { reason: '' }, { reason: '   ' },
  ])('rejects invalid input %j before deletion', async (input) => {
    const remove = vi.spyOn(deletion, 'deleteTaskResources');
    const result = await callCleanup({ statuses: ['completed'], confirm: true, ...input });
    expect(result.isError).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    expect(new TaskRunner(project).listAllTaskItems()).toHaveLength(6);
  });

  it.each(['false', 'throw'] as const)('returns JSON errors and preserves the record after cleanup %s', async (failure) => {
    if (failure === 'false') vi.mocked(taskActions.deleteBranch).mockReturnValue(false);
    else vi.mocked(taskActions.deleteBranch).mockImplementation(() => { throw new Error('cleanup failed'); });
    const json = vi.spyOn(response, 'jsonResult');
    const result = await callCleanup({ statuses: ['completed'], confirm: true });
    const payload = JSON.parse(firstTextContent(result.content)) as { results: Array<{ success: boolean }> };
    expect(result.isError).toBe(true);
    expect(payload.results).toEqual([expect.objectContaining({ success: false })]);
    expect(json).toHaveBeenCalled();
    expect(new TaskRunner(project).listAllTaskItems().map((task) => task.name)).toContain('completed');
  });
});
