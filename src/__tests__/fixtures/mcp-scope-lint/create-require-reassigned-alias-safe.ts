// 正例: createRequire で初期化した変数を、呼ぶ前に文字列を返すだけの関数へ差し替えた後の呼出しは診断しない。
import { createRequire } from 'node:module';

export function describeModule(): string {
  let factory: typeof createRequire | (() => (name: string) => string) = createRequire;
  factory = () => (name: string) => name;
  return (factory as () => (name: string) => string)()('node:fs');
}
