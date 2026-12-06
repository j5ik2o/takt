// 負例: fs の名前空間の promises を、再代入しない let の別名にしてから読む。
import * as fs from 'node:fs';

export async function readLedgerText(path: string): Promise<string> {
  let reader = fs.promises;
  return reader.readFile(path, 'utf8');
}
