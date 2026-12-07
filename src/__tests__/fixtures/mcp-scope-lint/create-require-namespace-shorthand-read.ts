// 負例: node:module の名前空間から省略記法の分割代入で取り出した createRequire で node:fs を読み込んで読む。
import * as moduleApi from 'node:module';

const { createRequire } = moduleApi;
const req = createRequire(import.meta.url);

export function readLedgerText(path: string): string {
  const fs = req('node:fs') as typeof import('node:fs');
  return fs.readFileSync(path, 'utf8');
}
