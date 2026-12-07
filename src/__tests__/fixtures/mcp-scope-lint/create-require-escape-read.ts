// 負例: createRequire の require で読み込んだ node:fs を関数から返し、その戻り値から読む。
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const load = () => require('node:fs') as typeof import('node:fs');

export function readLedgerText(path: string): string {
  return load().readFileSync(path, 'utf8');
}
