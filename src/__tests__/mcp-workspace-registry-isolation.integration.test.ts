import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTaktMcpServer } from '../features/mcp/server.js';
import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { goalId } from './helpers/goal-fixtures.js';
import {
  connectInMemory,
  createScopeSandbox,
  resultText,
  saveGoal,
  type ScopeSandbox,
} from './helpers/mcp-scope-fixtures.js';

const otherWorkspaceId = '650e8400-e29b-41d4-a716-446655440293';
const ownWorkspaceId = '750e8400-e29b-41d4-a716-446655440294';
const marker = ['Zq24Zq', 'fake', 'fake'].join('-');

let sandbox: ScopeSandbox;
let chmodTargets: string[];

beforeEach(() => {
  sandbox = createScopeSandbox();
  chmodTargets = [];
});

afterEach(() => {
  for (const target of chmodTargets) {
    try { chmodSync(target, 0o600); } catch { /* ignore cleanup errors */ }
  }
  sandbox.dispose();
});

function writeCorruptWorkspace(id: string, setup: (dir: string) => void): void {
  const dir = join(getGlobalConfigDir(), 'workspaces', id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  setup(dir);
}

describe('issue #293: MCP workspace registry isolation and non-leakage', () => {
  it.each([
    ['broken JSON', (dir: string) => {
      writeFileSync(join(dir, 'workspace.json'), `${marker} broken-json`, { mode: 0o600 });
    }],
    ['empty file', (dir: string) => {
      writeFileSync(join(dir, 'workspace.json'), '', { mode: 0o600 });
    }],
    ['invalid schema', (dir: string) => {
      writeFileSync(join(dir, 'workspace.json'), JSON.stringify({ id: otherWorkspaceId, name: marker }), { mode: 0o600 });
    }],
    ['mismatched ID', (dir: string) => {
      writeFileSync(join(dir, 'workspace.json'), JSON.stringify({
        id: '850e8400-e29b-41d4-a716-446655440295', name: marker, repositoryDirectories: [],
      }), { mode: 0o600 });
    }],
    ['symlink file', (dir: string) => {
      const secretFile = join(sandbox.root, 'outside-secret.txt');
      writeFileSync(secretFile, `${marker} outside`, { mode: 0o600 });
      symlinkSync(secretFile, join(dir, 'workspace.json'));
    }],
    ['oversized file', (dir: string) => {
      writeFileSync(join(dir, 'workspace.json'), `${marker}${'x'.repeat(1024 * 1024 + 16)}`, { mode: 0o600 });
    }],
  ])('external takt-mcp standalone inquiry and proposal tools succeed without leaking when another workspace is corrupt: %s', async (_label, setup) => {
    const repository = sandbox.repository('project');
    writeCorruptWorkspace(otherWorkspaceId, setup);
    const connection = await connectInMemory(createTaktMcpServer({}, { toolSet: 'all', allowedProjectRoot: repository }));
    try {
      const asked = await connection.client.callTool({
        name: 'takt_ask_standalone_question',
        arguments: { cwd: repository, body: 'Proceed with release?' },
      });
      const askedText = resultText(asked);
      expect(asked.isError ?? false, askedText).toBe(false);
      expect(askedText).not.toContain('Zq24Zq');
      const { questionId } = JSON.parse(askedText) as { questionId: string };

      const listed = await connection.client.callTool({
        name: 'takt_list_standalone_inquiries',
        arguments: { cwd: repository },
      });
      const listedText = resultText(listed);
      expect(listed.isError ?? false, listedText).toBe(false);
      expect(listedText).toContain(questionId);
      expect(listedText).not.toContain('Zq24Zq');

      const withdrawn = await connection.client.callTool({
        name: 'takt_withdraw_standalone_inquiry',
        arguments: { cwd: repository, id: questionId, reason: 'No longer needed' },
      });
      const withdrawnText = resultText(withdrawn);
      expect(withdrawn.isError ?? false, withdrawnText).toBe(false);
      expect(withdrawnText).not.toContain('Zq24Zq');

      const proposals = await connection.client.callTool({
        name: 'takt_list_goal_proposals',
        arguments: { cwd: repository },
      });
      const proposalsText = resultText(proposals);
      expect(proposals.isError ?? false, proposalsText).toBe(false);
      expect(proposalsText).not.toContain('Zq24Zq');
    } finally {
      await connection.close();
    }
  });

  it('repository manager tools (takt_list_goals, takt_list_workflows) succeed and do not leak when another workspace is corrupt or unreadable', async () => {
    const repository = sandbox.repository('project');
    await saveGoal(repository);
    writeCorruptWorkspace(otherWorkspaceId, (dir) => {
      writeFileSync(join(dir, 'workspace.json'), `${marker} broken-json`, { mode: 0o600 });
    });
    if (process.getuid?.() !== 0) {
      const unreadableId = '950e8400-e29b-41d4-a716-446655440296';
      writeCorruptWorkspace(unreadableId, (dir) => {
        const file = join(dir, 'workspace.json');
        writeFileSync(file, `${marker} unreadable`, { mode: 0o600 });
        chmodSync(file, 0o000);
        chmodTargets.push(file);
      });
    }

    const connection = await connectInMemory(createTaktMcpServer({}, {
      toolSet: 'manager',
      allowedProjectRoot: repository,
    }));
    try {
      const goals = await connection.client.callTool({
        name: 'takt_list_goals',
        arguments: { cwd: repository },
      });
      const goalsText = resultText(goals);
      expect(goals.isError ?? false, goalsText).toBe(false);
      expect(goalsText).toContain(goalId);
      expect(goalsText).not.toContain('Zq24Zq');

      const workflows = await connection.client.callTool({
        name: 'takt_list_workflows',
        arguments: { cwd: repository },
      });
      const workflowsText = resultText(workflows);
      expect(workflows.isError ?? false, workflowsText).toBe(false);
      expect(workflowsText).not.toContain('Zq24Zq');
    } finally {
      await connection.close();
    }
  });

  it('resolves a healthy workspace even when another workspace is corrupt', async () => {
    const repository = sandbox.repository('project');
    await saveGoal(repository);
    const healthy = await createWorkspace({
      globalConfigDirectory: getGlobalConfigDir(),
      name: 'healthy-team',
      repositoryDirectories: [repository],
    });
    writeCorruptWorkspace(otherWorkspaceId, (dir) => {
      writeFileSync(join(dir, 'workspace.json'), `${marker} broken-json`, { mode: 0o600 });
    });

    const connection = await connectInMemory(createTaktMcpServer({}, {
      toolSet: 'manager',
      allowedProjectRoot: repository,
    }));
    try {
      const view = await connection.client.callTool({
        name: 'takt_list_tasks',
        arguments: { cwd: repository, view: 'workspace' },
      });
      const viewText = resultText(view);
      expect(view.isError ?? false, viewText).toBe(false);
      expect(viewText).toContain(healthy.id);
      expect(viewText).not.toContain('Zq24Zq');
    } finally {
      await connection.close();
    }
  });

  it('returns a normalized error without leaking file fragments when the explicitly assigned workspace itself is corrupt', async () => {
    const repository = sandbox.repository('project');
    writeCorruptWorkspace(ownWorkspaceId, (dir) => {
      writeFileSync(join(dir, 'workspace.json'), `${marker} broken-own-workspace`, { mode: 0o600 });
    });

    const connection = await connectInMemory(createTaktMcpServer({}, {
      toolSet: 'manager',
      allowedProjectRoot: repository,
      managerAssignment: { kind: 'workspace', workspaceId: ownWorkspaceId },
    }));
    try {
      for (const call of [
        { name: 'takt_list_goals', arguments: { cwd: repository } },
        { name: 'takt_list_tasks', arguments: { cwd: repository, view: 'workspace' } },
      ]) {
        const res = await connection.client.callTool(call);
        const text = resultText(res);
        expect(res.isError).toBe(true);
        expect(text).toContain('Invalid workspace configuration: invalid JSON');
        expect(text).not.toContain(marker);
        expect(text).not.toContain('Zq24Zq');
      }
    } finally {
      await connection.close();
    }
  });
});
