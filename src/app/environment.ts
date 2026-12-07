/* eslint-disable @typescript-eslint/no-restricted-imports, no-restricted-syntax -- React のビルド選択は daemon 起動前に同期で固定する必要がある。 */
import { createRequire } from 'node:module';
import { setFlagsFromString } from 'node:v8';

// Node 24 の process.exit() は、主スレッドの GC を待つ V8 の並行コンパイルのスレッドを待ち続けて
// 終わらないことがある（https://github.com/nodejs/node/issues/67596）。その待ちを作る2つを止める。
setFlagsFromString('--no-maglev');
setFlagsFromString('--no-concurrent-sparkplug');

// ビルド選択だけに production を使い、ユーザーのコマンドへ継承させない。
if (process.env.NODE_ENV === undefined) {
  process.env.NODE_ENV = 'production';
  try {
    const require = createRequire(import.meta.url);
    require('react');
    require('react/jsx-runtime');

    const requireFromInk = createRequire(require.resolve('ink'));
    requireFromInk('react');
    requireFromInk('react-reconciler');
    requireFromInk('react-reconciler/constants.js');
    requireFromInk('scheduler');

    // reconciler の依存はファクトリ呼び出し時に読み込まれる。
    const requireFromReconciler = createRequire(requireFromInk.resolve('react-reconciler'));
    requireFromReconciler('react');
    requireFromReconciler('scheduler');
  } finally {
    delete process.env.NODE_ENV;
  }
}
/* eslint-enable @typescript-eslint/no-restricted-imports, no-restricted-syntax */
