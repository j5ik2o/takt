// 負例: fs を名前空間で import して読む。
import * as fs from 'node:fs';

export function readLedgerText(path: string): string {
  return fs.readFileSync(path, 'utf8');
}
