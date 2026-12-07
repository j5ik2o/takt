// 負例: createRequire で作った require で台帳の生の reader のモジュールを読み込む。
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export async function listAll(globalConfigDirectory: string): Promise<number> {
  const registry = require('../../../infra/config/global/workspaceRegistry.js') as typeof import('../../../infra/config/global/workspaceRegistry.js');
  return (await registry.readWorkspaceRegistry(globalConfigDirectory)).length;
}
