// 負例: fs の名前空間の promises を経て読む。
import * as fs from 'node:fs';

export async function readLedgerText(path: string): Promise<string> {
  return fs.promises.readFile(path, 'utf8');
}
