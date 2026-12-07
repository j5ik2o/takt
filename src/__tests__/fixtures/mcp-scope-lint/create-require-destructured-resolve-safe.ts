// 正例: createRequire の戻り値から分割代入した resolve は、モジュールを読み込まずに場所だけを引く。
import { createRequire } from 'node:module';

const { resolve: resolveModule } = createRequire(import.meta.url);

export function locate(name: string): string[] {
  return [resolveModule('node:fs'), resolveModule(name)];
}
