// 正例: fs.promises の別名を、読取りの前に別の実装へ差し替えた後の呼出しは診断しない。
import * as fs from 'node:fs';

type TextReader = { readFile(path: string, encoding: 'utf8'): Promise<string> };
const inMemoryFs: TextReader = { readFile: async () => '' };

export async function readLedgerText(path: string): Promise<string> {
  let reader: TextReader = fs.promises;
  reader = inMemoryFs;
  return reader.readFile(path, 'utf8');
}
