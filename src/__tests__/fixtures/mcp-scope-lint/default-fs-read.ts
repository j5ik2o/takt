// 負例: fs を既定の import で読む。
import fs from 'node:fs';

export function readLedgerText(path: string): string {
  return fs.readFileSync(path, 'utf8');
}
