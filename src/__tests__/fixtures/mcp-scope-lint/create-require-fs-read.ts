// 負例: createRequire で作った require で node:fs を読み込んで読む。
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function readLedgerText(path: string): string {
  const fs = require('node:fs') as typeof import('node:fs');
  return fs.readFileSync(path, 'utf8');
}
