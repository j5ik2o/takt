// 正例: fs の名前空間から読取りでない関数を分割代入と別名で取り出しても診断しない。
import * as fs from 'node:fs';

const { mkdirSync } = fs;
const files = fs;
export function prepare(path: string): void {
  mkdirSync(path, { recursive: true });
  files.writeFileSync(path, '');
}
