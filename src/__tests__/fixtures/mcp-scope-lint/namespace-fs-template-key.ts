// 負例: fs の名前空間の読取りの関数を、補間の無いテンプレートリテラルの計算キーで引く。
import * as fs from 'node:fs';

export function readLedgerText(path: string): string {
  return fs[`readFileSync`](path, 'utf8');
}
