// 負例: fs の名前空間から読取りの関数を分割代入で取り出す。
import * as fs from 'node:fs';

const { readFileSync } = fs;
export function readLedgerText(path: string): string {
  return readFileSync(path, 'utf8');
}
