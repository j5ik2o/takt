// 負例: process.getBuiltinModule で取り出した node:fs をオブジェクトのプロパティに入れてから読む。
const modules = { fs: process.getBuiltinModule('node:fs') as typeof import('node:fs') };

export function readLedgerText(path: string): string {
  return modules.fs.readFileSync(path, 'utf8');
}
