// 負例: 台帳の module を名前空間で import して、生の reader を呼ぶ。
import * as registry from '../../../infra/config/global/workspaceRegistry.js';

export async function workspaceName(globalConfigDirectory: string, id: string): Promise<string | undefined> {
  return (await registry.readWorkspace(globalConfigDirectory, id))?.name;
}
