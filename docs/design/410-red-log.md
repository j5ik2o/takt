# 項目410 の (a) の red の記録

設計：`docs/design/daemon-child-path.md`（a97104b9e）の 4 節の U1〜U5・U3'・H1〜H3。2 回目の敵対的な読みの指摘のうち (a) に当たるものも入れた。S1〜S13（`check-takt-runtime.sh` の 4 番目の確認）は https://github.com/j5ik2o/takt/issues/259 で扱うので書いていない。

直す前の本番は、この枝のマージ 9f6874008（`integration/takt-mcp` の c3d7a02da まで）と同じ中身である。この枝は本番のコードを変えていない。

流し方：unit は `npx vitest run --config vitest.config.unit.parallel.ts <file>`、light の IT は `npx vitest run --config vitest.config.it.parallel.ts <file>`。どれも `PATH="$PWD/bin:$PATH"` で流した。

`src/shared/utils/own-bin-path.ts`（M1）は今の本番に無い。試験は `src/__tests__/helpers/own-bin-path-module.ts` が、変数に入れた指定子で動的に読み込み、手元で書いた型（M1 の署名）にする。そのため `tsconfig.tests.json` の型の確かめは直す前も後も通る。M1 の署名が実装とずれても型の確かめは気付かないので、ずれは試験の実行で見る。

## 1 コミット目：U

| ファイル | 層 | 走った | 落ちた | 通った |
|---|---|---|---|---|
| `src/__tests__/own-bin-path.test.ts`（新規） | light の IT | 4 | 4 | 0 |
| `src/__tests__/own-bin-path.pbt.test.ts`（新規） | unit | 1 | 1 | 0 |
| `src/__tests__/claude-executor.test.ts`（既存） | unit | 126 | 3 | 123 |

`own-bin-path.test.ts` は `node:fs` を使うので、`scripts/test-classification.mjs` の `fileSystemIntegrationTestFiles` に足した。新しい 2 ファイルは `tsconfig.tests.json` に足した。`releaseVerificationWiring.test.ts` を単独で流して 98 件が通った。`npx tsc -p tsconfig.tests.json --noEmit` は通った（`npm run build` のあと）。

### 落ちた 8 件（red）

| # | 試験 | 落ちた所 |
|---|---|---|
| U1 | `puts the entries first, once, and leaves every other segment as it was` | `Cannot find module '.../own-bin-path.js'` |
| U2 | `prependPathEntries keeps the head, the rest and idempotence` | 同上 |
| U3 | `ownBinPathEntries names the package bin that holds an executable bin/takt, and nothing on win32` | 同上 |
| U3' | `ownBinPathEntries returns nothing when the install path contains the PATH delimiter` | 同上 |
| U5 | `putOwnBinFirstOnProcessPath leaves PATH untouched when there is nothing to add or no PATH` | 同上 |
| U4 | `現在の Node.js 実行ディレクトリを PATH の先頭に追加する` | `PATH` の先頭が node のディレクトリで、自分の bin は元の位置に残る |
| U4（読みの中4） | `puts this install's bin and then the Node.js directory on an 'unset' PATH` | node のディレクトリ 1 件だけになる |
| U4（読みの中4） | 同 `'empty' PATH` | 同上 |

U1〜U3'・U5 は、モジュールが無いことで落ちている。assert までは届いていない。assert が働くことは、下の「壊して確かめた」で見た。

### 通った新しい 2 件（守り）

| 試験 | 守ること | 本番のどこを壊せば落ちるか |
|---|---|---|
| `lists the directory once when the Node.js directory is this install's bin`（読みの中4） | node のディレクトリが自分の bin と同じとき、1 回だけ並ぶ | `buildSdkEnv` の `new Set` を外す |
| `keeps the Node.js directory first and adds no TAKT bin on win32`（読みの中4 の Windows の互換） | `process.platform` を `win32` にすると、先頭は node のディレクトリのままで、自分の bin は入らない | M5 が `ownBinPathEntries()` を使わず、platform を見ずに自分の bin を足す |

### 既存の試験の直し

設計の U4 の指定どおり、`現在の Node.js 実行ディレクトリを PATH の先頭に追加する` を直した。名前は変えていない。

- POSIX では、前の 3 つの assert（先頭が node のディレクトリ、`/usr/bin` を含む、node のディレクトリを含む）を、`PATH` の全体の一致（自分の bin、node のディレクトリ、残りは元の順）に置き換えた。先頭が node のディレクトリという期待は、直した後は成り立たない。
- win32 では、前の 3 つの assert をそのまま残した。
- 入力の `PATH` は、prepare が足した形の `/tmp/prepared-bin` を先頭に置き、途中に自分の bin と node のディレクトリを入れた。

### 壊して確かめた

作業ツリーの外に写し（`git archive`）を作り、設計の M1・M5 から書いた使い捨ての実装を入れた（コミットしていない）。unit の 127 件と light の IT の 4 件がすべて通った。そこに 1 か所ずつ壊した版を 19 通り流し、どれも 1 件以上が落ちた。

| 壊した所 | 落ちた試験 |
|---|---|
| 後ろに足す | U1・U2・U5 |
| 自分の項目を 2 回残す／空の項目を消す／ほかの重複を消す／`''` で空の項目を作る／`entries` の重複を残す／`entries` が空でも組み直す／win32 を `:` で区切る | U1・U2 |
| 未設定の `PATH` を作る／空の `PATH` を埋める／足す項目が無いのに組み直す／`process.env` も書き換える | U5 |
| 区切り文字の確かめを外す | U3' |
| win32 で bin を返す | U3、win32 の守り |
| bin の相対の深さを間違える | U3、U4 の 3 件、同じディレクトリの守り |
| M5 を入れない／自分の bin を node の後ろに置く | U4 の 3 件 |
| `new Set` を外す | U4、同じディレクトリの守り |
| platform を見ずに自分の bin を足す | win32 の守り |

### 書いていないもの

- 配置のパスに `:` があるときの Claude SDK の子の `PATH`（読みの中4 の 1 つ目）。`buildSdkOptions` から自分の bin の場所を差し替える入口が無い。`ownBinPathEntries` が空を返すことは U3' が見ていて、M5 はその結果を並べるだけである。
