// 負例: 補間の無いテンプレートリテラルで node:fs を動的に import して読む。
export async function readLedgerText(path: string): Promise<string> {
  const fs = await import(`node:fs`);
  return fs.readFileSync(path, 'utf8');
}
