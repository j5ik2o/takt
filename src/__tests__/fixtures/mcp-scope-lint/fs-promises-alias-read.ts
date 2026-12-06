// 負例: fs の名前空間の promises を別名にしてから読む。
import * as fs from 'node:fs';

export async function readLedgerText(path: string): Promise<string> {
  const fsp = fs.promises;
  return fsp.readFile(path, 'utf8');
}
