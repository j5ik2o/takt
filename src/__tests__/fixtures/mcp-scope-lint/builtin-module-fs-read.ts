// 負例: process.getBuiltinModule で node:fs を取り出して読む。
export function readLedgerText(path: string): string {
  const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  return fs.readFileSync(path, 'utf8');
}
