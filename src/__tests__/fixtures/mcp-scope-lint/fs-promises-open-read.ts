// 負例: node:fs/promises の open で得た FileHandle から読む。
import { open } from 'node:fs/promises';

export async function readLedgerText(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try { return await handle.readFile('utf8'); } finally { await handle.close(); }
}
