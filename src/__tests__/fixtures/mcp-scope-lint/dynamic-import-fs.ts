// 負例: fs を動的に import して読む。
export async function readLedgerText(path: string): Promise<string> {
  const fs = await import('fs');
  return fs.readFileSync(path, 'utf8');
}
