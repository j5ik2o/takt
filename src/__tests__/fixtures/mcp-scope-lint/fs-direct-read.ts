// 負例: fs を直接読む。
import { readFile } from 'node:fs/promises';

export async function readLedgerText(path: string): Promise<string> {
  return readFile(path, 'utf8');
}
