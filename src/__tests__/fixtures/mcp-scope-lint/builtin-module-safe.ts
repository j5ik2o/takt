// 正例: process.getBuiltinModule で node:fs の読取りでない関数だけを使う。
export function flush(descriptor: number): void {
  const { fsyncSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  fsyncSync(descriptor);
}
