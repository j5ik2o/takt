// 負例: 2段の別名の再 export を経て、台帳の生の reader を呼ぶ。
import { listEveryLedger } from './two-level-reexport-relay.js';

export async function listAll(globalConfigDirectory: string): Promise<number> {
  return (await listEveryLedger(globalConfigDirectory)).length;
}
