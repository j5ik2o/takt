// 負例: node:module の名前空間から分割代入で別名にした createRequire で node:fs を読み込んで読む。
import * as moduleApi from 'node:module';

const { createRequire: makeRequire } = moduleApi;
const req = makeRequire(import.meta.url);

export function readLedgerText(path: string): string {
  const fs = req('node:fs') as typeof import('node:fs');
  return fs.readFileSync(path, 'utf8');
}
