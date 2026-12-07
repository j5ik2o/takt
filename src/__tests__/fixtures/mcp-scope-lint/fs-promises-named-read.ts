// 負例: fs から promises を名前付きで import して読む。
import { promises as fsp } from 'node:fs';

export async function readLedgerText(path: string): Promise<string> {
  return fsp.readFile(path, 'utf8');
}
