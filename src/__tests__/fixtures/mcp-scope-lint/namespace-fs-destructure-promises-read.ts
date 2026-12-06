// 負例: fs の名前空間から promises を分割代入で取り出して読む。
import * as fs from 'node:fs';

const { promises } = fs;
export async function readLedgerText(path: string): Promise<string> {
  return promises.readFile(path, 'utf8');
}
