// 正例: createRequire で作った require で、対象外の組み込みと JSON を読み込み、resolve で場所だけを引く。
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function describe(name: string): string {
  const { basename } = require('node:path') as typeof import('node:path');
  const { version } = require('../../../../package.json') as { version: string };
  return `${basename(require.resolve(name))}@${version}`;
}
