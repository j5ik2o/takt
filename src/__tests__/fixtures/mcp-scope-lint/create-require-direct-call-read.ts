// 負例: createRequire の戻り値をその場で呼んで node:fs を読み込み、分割代入で読取りの関数を取り出す。
import { createRequire } from 'node:module';

const { readFileSync } = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');

export function readLedgerText(path: string): string {
  return readFileSync(path, 'utf8');
}
