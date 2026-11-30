// 負例: 台帳の生の reader を直接 import する。
import { readWorkspaceRegistry } from '../../../infra/config/global/workspaceRegistry.js';

export async function listAll(globalConfigDirectory: string): Promise<number> {
  return (await readWorkspaceRegistry(globalConfigDirectory)).length;
}
