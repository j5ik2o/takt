import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTaktMcpServer } from '../features/mcp/server.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { goalId } from './helpers/goal-fixtures.js';
import { fsListeners } from './helpers/mcp-scope-fs-probe.js';
import { connectInMemory, createScopeSandbox, resultText, saveGoal, type ScopeSandbox } from './helpers/mcp-scope-fixtures.js';

vi.mock('node:fs', async (original) => {
  const { recordingFs } = await import('./helpers/mcp-scope-fs-probe.js');
  return recordingFs(await original<Record<string, unknown>>(), false);
});
vi.mock('node:fs/promises', async (original) => {
  const { recordingFs } = await import('./helpers/mcp-scope-fs-probe.js');
  return recordingFs(await original<Record<string, unknown>>(), true);
});

const otherWorkspaceId = '650e8400-e29b-41d4-a716-446655440285';
// 応答に入力の抜粋が混じらないことを見る印。実行時に部品をつないで作る。
const marker = ['Zq24Zq', 'fake', 'fake'].join('-');

let sandbox: ScopeSandbox;
beforeEach(() => { sandbox = createScopeSandbox(); });
afterEach(() => { fsListeners.clear(); sandbox.dispose(); });

describe('所属不要の操作は各 PR で別台帳を開かない', () => {
  it.each([
    ['JSON でない', `{ "name": "${marker}"`],
    ['スキーマに合わない', JSON.stringify({ id: otherWorkspaceId, name: marker })],
    ['ID がディレクトリと違う', JSON.stringify({
      id: '750e8400-e29b-41d4-a716-446655440285', name: marker, repositoryDirectories: [],
    })],
  ])('all の list_goals は、別の台帳が壊れていても、台帳に触れずに成功する: %s', async (_name, ledger) => {
    const repository = sandbox.repository('project');
    await saveGoal(repository);
    const workspaces = join(getGlobalConfigDir(), 'workspaces');
    mkdirSync(join(workspaces, otherWorkspaceId), { recursive: true, mode: 0o700 });
    writeFileSync(join(workspaces, otherWorkspaceId, 'workspace.json'), ledger, { mode: 0o600 });
    const connection = await connectInMemory(createTaktMcpServer({}, { toolSet: 'all', allowedProjectRoot: repository }));
    const touched: string[] = [];
    const seen: string[] = [];
    try {
      fsListeners.add((operation, target) => {
        if (typeof target !== 'string') return;
        seen.push(target);
        if (target.startsWith(workspaces)) touched.push(`${operation} ${target}`);
      });
      const result = await connection.client.callTool({ name: 'takt_list_goals', arguments: { cwd: repository } });
      fsListeners.clear();
      expect(result.isError ?? false, resultText(result)).toBe(false);
      expect(resultText(result)).toContain(goalId);
      expect(resultText(result)).not.toContain(marker);
      // 記録が動いていることの正例: goal の読取りは記録される。
      expect(seen.some((target) => target.startsWith(join(repository, '.takt', 'goals')))).toBe(true);
      expect(touched).toEqual([]);
    } finally { await connection.close(); }
  });
});
