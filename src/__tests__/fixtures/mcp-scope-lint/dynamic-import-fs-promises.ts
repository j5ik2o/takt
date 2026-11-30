// 負例: node:fs/promises を動的に import して読む。
export async function readLedgerText(path: string): Promise<string> {
  const fs = await import('node:fs/promises');
  return fs.readFile(path, 'utf8');
}
