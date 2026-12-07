// 負例: createRequire で作った require に、静的に決まらない指定子を渡す。
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function load(moduleName: string): unknown {
  return require(moduleName);
}
