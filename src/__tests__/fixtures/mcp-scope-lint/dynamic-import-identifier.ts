// 負例: 変数の指定子で node:fs を動的に import する。
export async function readLedgerText(path: string, specifier: string): Promise<string> {
  const fs = await import(specifier) as typeof import('node:fs');
  return fs.readFileSync(path, 'utf8');
}
