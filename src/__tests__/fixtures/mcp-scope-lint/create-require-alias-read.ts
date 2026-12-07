// 負例: createRequire の別名で作った require で node:fs を読み込んで読む。
import { createRequire } from 'node:module';

const makeRequire = createRequire;
const req = makeRequire(import.meta.url);

export function readLedgerText(path: string): string {
  const fs = req('node:fs') as typeof import('node:fs');
  return fs.readFileSync(path, 'utf8');
}
