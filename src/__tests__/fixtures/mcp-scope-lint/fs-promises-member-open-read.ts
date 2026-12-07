// 負例: fs の名前空間の promises.open で得た FileHandle から読む。
import * as fs from 'node:fs';

export async function readLedgerText(path: string): Promise<string> {
  const handle = await fs.promises.open(path, 'r');
  try { return await handle.readFile('utf8'); } finally { await handle.close(); }
}
