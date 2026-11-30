// 負例: 別名の再 export を経て、台帳の生の reader を呼ぶ。
import { listEveryWorkspace } from './reexport-alias-source.js';

export async function listAll(globalConfigDirectory: string): Promise<number> {
  return (await listEveryWorkspace(globalConfigDirectory)).length;
}
