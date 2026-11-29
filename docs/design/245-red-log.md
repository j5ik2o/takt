# #245 の red の記録

設計：`docs/design/issue-245-claude-sdk-preflight-integrity.md`（a6bc95d61）の 5 節の R1〜R22 の表。本番のコードは統合ブランチの `c3d7a02da` を取り込んだ `f19738db8` と同じ中身で、`src` の本番は `8d76e36cf` から変わっていない（取り込みで増えたのは文書だけ）。

流し方：どれも `PATH="$PWD/bin:$PATH"` で流した。heavy の IT は `npm_config_ignore_scripts=true node scripts/run-heavy-it-parallel.mjs <file>`、unit は `npx vitest run --config vitest.config.unit.parallel.ts <file>`。型は `npm run build` のあとに `tsc --noEmit -p tsconfig.tests.json`（`npm run test:types` と同じ引数）で確かめた。

直しで足す欄と関数（`cliPath`・`entries`・`claudeNativeExecutable`）は今の本番に無いので、試験は構造の型にキャストして読む。型の確かめは直す前も後も通る。

## 着手前に決めた期待値

設計の表の「今のコード」と、2回目の読み（`245-adversarial-read2.md`）の「red 22件と muse」の表は、22件すべてで同じ向きだった。設計の表のとおりに決めた。

| 期待 | 試験 | 件数 |
|---|---|---|
| 直す前に落ちる | R1〜R5、R7〜R11、R13〜R15、R17、R19〜R21 | 17 |
| 直す前も通る（守り） | R6、R12、R16、R18、R22（R22 は Windows で未実測の見込み） | 5 |

読みが挙げた観測の条件のうち、設計の判断の要らないものは試験に入れた（各節に書く）。判断の要るものは、書く前に質問した（`msg_e6b9dbac8910`）。返事は次のとおり。

| 問い | 返事 |
|---|---|
| Q1 設計の表が置き換え・書き直しを指定する R8・R9・R17 | 表のとおり置き換え・書き直す。元の assert、新しい assert、理由をこの記録に書き、確かめを減らさない |
| Q2 `claude_cli_path` の空文字、`entries` の本数の不一致 | 試験に書かない。E5 が明記する「`entries` が無い」は R14 に1件足す |
| Q3 E2 の `or failed to load`、E3 の範囲の文と表示 | 固定しない。R7・R15 は E2 の型、`takt install claude-sdk`、E3 の最初の一文、その cause だけを見る |
| Q4 対話式の入れ直し、`takt update`、別世代の必要フラグ、照合の失敗と中断の重なり、実データの `stale` の `cliPath`、空白入りの明示 `.exe` | 22件の外なので書かない |
| Q5 R21・R22 を未実測のまま書き、`ci.yml` の Windows の job に足す | 足す |

## 1 コミット目：管理 SDK の IT（R1〜R7、R13、R15、R16）

ファイル：`src/__tests__/claude-sdk-runtime-managed.integration.test.ts`（R1〜R3・R6）と `src/__tests__/managed-provider-integrity.integration.test.ts`（R4・R5・R7・R13・R15・R16）。どちらも heavy の並列の IT で、`tsconfig.tests.json` に載っている。既存の試験の assert は変えていない。

結果：**20 件が走り、8 件が落ち、12 件が通った。** 足した 10 件のうち 8 件が落ち、R6・R16 の 2 件が通った。既存の 10 件は通った。`releaseVerificationWiring.test.ts` を単独で流して 98 件が通った。`tsc -p tsconfig.tests.json` は通った。

### 落ちた 8 件（red）

| # | 試験 | 落ちた所 |
|---|---|---|
| R1 | `launches the integrity-checked CLI when the native package manifest maps ./claude elsewhere` | `expected { checkedCli: false, outsideCli: true } to deeply equal { checkedCli: true, outsideCli: false }`。管理世代の外の CLI が起動された |
| R2 | `launches the integrity-checked CLI when a nested native package sits under the SDK package` | `expected { checkedCli: false, nestedCli: true } to deeply equal { checkedCli: true, nestedCli: false }` |
| R3 | `does not evaluate a modified SDK entry during preflight` | `{ modifiedSdkEvaluated: true, cliRan: false }`。拒む前に、書き換えたエントリーが評価された |
| R4 | `does not evaluate a modified SDK entry while inspecting the installation` | `{ state: 'missing', modifiedSdkEvaluated: true }` |
| R5 | `returns the real paths of the CLI and the SDK entry it hashed` | `expected { cliPath: undefined, entries: undefined } to deeply equal …`。欄が無いことの赤 |
| R7 | `asks for takt install when a verified SDK lacks a required export` | `expected 'Managed SDK export is missing: query' to contain 'Managed SDK failed to load although its recorded files passed the integrity check.'`。E4 が直の cause で、E3 が無い |
| R13 | `loads the verified SDK and returns the hashed CLI path` | `expected undefined to be '…/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude'`。欄が無いことの赤。先の `modules[0].query` は関数だった |
| R15 | `reports ready but asks for takt install when an unrecorded dependency is missing` | `expected 'missing' to be 'ready'` |

R15 の後半（cause の `code` が `ERR_MODULE_NOT_FOUND`）は今の本番では届かないので、今の照合の `cause` の `code` を一時の出力で見て、vitest の下の読み込みでも `ERR_MODULE_NOT_FOUND` になることを確かめた（出力の行はコミットしていない）。

### 通った 2 件（守り）

壊す確かめは、作業ツリーの外に写した使い捨ての木で行った。作業ツリーの本番のコードは変えていない。

| # | 試験 | 守りであること | 本番のどこを壊せば落ちるか（流した結果） |
|---|---|---|---|
| R6 | `refuses to install an SDK whose entry lacks a required export and keeps the current generation` | 今は `installationFiles` が stage の export を確かめるので通る。直した後も、export の欠けた SDK を公開せず、前の世代を残す | `package.ts` の必須の export を確かめる繰り返しを外すと、`promise resolved "undefined" instead of rejecting` で落ちた。直した後は、stage に `importManagedModules` を呼ばない形がこれに当たる |
| R16 | `repairs an installation that passes the file check but fails to load with a plain takt install` | 今は照合が読み込みに失敗して `missing` になり、入れ直すので通る。直した後も、普通の `takt install` で直る | `package.ts` の `installationFiles` から `import()` と export の確認を外す（照合はファイルだけ、入れ直しを省く前の読み込みの確認は無し）と、`expected '…/sdk-…' not to be '…/sdk-…'` で落ちた（入れ直しを省き、壊れた世代が残った） |

### 試験の形について

- R1・R2 は、誤った CLI の印が無いことだけでなく、照合した CLI の印があることも1つの比較で見る。
- R3・R4・R7・R15・R16 は、公開した世代を書き換える前に `inspectManagedProvider` や `loadManagedSdk` で読まない。integrity の側は新しい helper `installUnreadGeneration()` で入れ、読み込みを含む `installedBinary()` は使わない。
- R5 は、設計の表の CLI のリンクに加え、SDK のエントリーも `node_modules` の中の別のファイルへのリンクにした（2回目の読みの中3。実パスを返さず固定パスを探し直す形を、エントリーでも区別する）。Windows ではリンクの作成に権限が要るので、R5 は Windows で飛ばす。
- 偽の npm は、runtime の側にネイティブパッケージの `package.json` を足した（設計の 5 節）。ほかの形（`query` の無いエントリー、`dep.js`、リンク）は環境変数 `TAKT_TEST_SDK_WITHOUT_QUERY`・`TAKT_TEST_SDK_DEPENDENCY`・`TAKT_TEST_INTEGRITY_LINKS` があるときだけ作り、既存の試験の入力は変えない。

## 2 コミット目：unit（R8〜R12、R14、R17〜R20）

ファイル：`src/__tests__/claude-sdk-runtime.test.ts`（R8〜R10・R17・R18）、`src/__tests__/claude-executor.test.ts`（R11・R12）、新しい `src/__tests__/managed-provider-loader-exports.test.ts`（R14・R19）と `src/__tests__/managed-provider-claude-native.test.ts`（R20）。新しい2つは `tsconfig.tests.json` に足した。どれも unit。

結果：**143 件が走り、9 件が落ち、134 件が通った。** 落ちた 9 件は、R8〜R11・R14・R17・R19・R20 と、R14 に足した1件。通った 134 件は、R12・R18 と、変えていない既存の 132 件。`tsc -p tsconfig.tests.json` は通った。

### 落ちた 9 件（red）

| # | 試験 | 落ちた所 |
|---|---|---|
| R8 | `launches the CLI path returned by the integrity check` | `execFile` の第1引数が `/managed/sdk-real/claude` でなく `/sdk/claude`（パッケージ解決の結果） |
| R9 | `asks for takt install claude-sdk when the integrity check returns no CLI path` | `promise resolved "undefined" instead of rejecting` |
| R10 | `does not launch the help probe when aborted while the integrity check is pending` | `promise resolved "undefined" instead of rejecting`。照合を待つあいだの中断の後も確認が通った |
| R11 | `passes the integrity-checked CLI path to the SDK query when claude_cli_path is not set` | `expected undefined to be '/managed/claude'` |
| R14 | `refuses a claude-sdk inspection without a verified CLI path before loading` | `expected 'loaded' to be an instance of ManagedProviderInstallRequiredError` |
| R14（追加） | `refuses a claude-sdk inspection without verified entry paths before loading` | 同上 |
| R17 | `accepts a stale installation that passed its integrity check, as the query does` | `execFile` の第1引数が `/managed/sdk-old/claude` でなく `/sdk/claude` |
| R19 | `imports the entry paths returned by the integrity check` | `expected 'resolved-again' to be 'verified'`。照合が返したパスでなく、探し直したエントリーを読んだ |
| R20 | `selects the native CLI the integrity check hashes for each platform` | `TypeError: claudeNativeExecutable is not a function`。関数が無いことの赤 |

### 通った 2 件（守り）

| # | 試験 | 守りであること | 本番のどこを壊せば落ちるか（使い捨ての木で流した結果） |
|---|---|---|---|
| R12 | `keeps the configured claude_cli_path over the managed CLI path` | 今の executor は設定したパスをそのまま渡す。直した後も、管理の CLI より設定を優先する | `executor.ts` の `executionOptions` で loader の `cliPath` を設定より先にすると、`expected '/managed/claude' to be '/configured/claude'` で落ちた |
| R18 | `does not inspect the managed SDK when claude_cli_path is configured` | 今の `\|\|` は設定があれば照合しない | `sdk-runtime.ts` で設定を見る前に `resolveBundledCli()` を呼ぶと、`expected "vi.fn()" to not be called at all` で落ちた。同じ壊し方で、明示のパスを渡す既存の試験 6 件も落ちた |

### 置き換えた・書き直した既存の試験（設計の表の指定、Q1 の返事）

どれも `claude-sdk-runtime.test.ts`。古い試験は、直しでやめる動き（照合の返した値でなくパッケージ解決で CLI を決める）を正しい動きとして固定していた。

#### 1. R8（設計 5 節の R8「今の `inspects the native executable bundled …` と置き換える」、直し方は 3-1）

元：`inspects the native executable bundled with the takt-managed SDK when no CLI override is configured`
新：`launches the CLI path returned by the integrity check`

入力の `inspect` は、`{ state: 'ready', directory: '/managed/sdk' }` に `cliPath: '/managed/sdk-real/claude'` を足した。`assertClaudeSdkRuntime` の引数は同じ。

| 元の assert | 新の assert | 理由 |
|---|---|---|
| `origins` が `/managed/sdk/…/claude-agent-sdk/package.json` の1件 | `origins` が空 | 3-1 はパッケージ解決をやめる |
| `resolve` が `@anthropic-ai/claude-agent-sdk-` を含む名前で呼ばれた | `resolve` が呼ばれない | 同上 |
| `execFile` が `('/sdk/claude', ['--help'], cwd '/repo', callback)` で呼ばれた | `execFile` が `('/managed/sdk-real/claude', ['--help'], cwd '/repo', callback)` でちょうど1回呼ばれた | 起動するのは照合の返した CLI。回数の確かめを足した |
| `inspect` が `execFile` より先に呼ばれた | 同じ | 変えていない |
| （無し） | `inspect` が `'claude-sdk'` でちょうど1回呼ばれた | 足した |

#### 2. R9（設計 5 節の R9「今の `rejects missing optional native packages …` と置き換える」、直し方は 3-1、文言は 3-5 の E1）

元：`rejects missing optional native packages before launching a process`
新：`asks for takt install claude-sdk when the integrity check returns no CLI path`

| 元の入力と assert | 新の入力と assert | 理由 |
|---|---|---|
| 入力：`resolve` が `MODULE_NOT_FOUND` を投げる | 入力：`inspect` が `cliPath` の無い `ready` を返す。`resolve` は成功する形のまま | 3-1 ではネイティブパッケージの欠けは照合の失敗になり、確認の側に残る分岐は `cliPath` が無いときだけ |
| `claude_cli_path` を含むメッセージで拒む | E1 の全文と一致するメッセージで拒む | 3-1 は `--force` と `claude_cli_path` を勧めるエラー文を消し、E1 にする。部分一致を全文の一致にした |
| `execFile` が呼ばれない | 同じ | 変えていない |
| （無し） | `resolve` が呼ばれない | 足した |

#### 3. R17（設計 5 節の R17「今の試験を書き直す」、直し方は 3-1 と 3-6）

名前は同じ：`accepts a stale installation that passed its integrity check, as the query does`

| 元の入力と assert | 新の入力と assert | 理由 |
|---|---|---|
| 入力：`{ state: 'stale', directory: '/managed/sdk' }` | 入力：`{ state: 'stale', directory: '/managed/sdk-old', cliPath: '/managed/sdk-old/claude' }` | `stale` でも照合の返した CLI を使う（3-6） |
| 解決する | 同じ | 変えていない |
| `execFile` がちょうど1回呼ばれた | `execFile` が `('/managed/sdk-old/claude', ['--help'], options, callback)` でちょうど1回呼ばれた | 回数に、起動するパスと引数の確かめを足した |

### 試験の形について

- `claude-sdk-runtime.test.ts` の `node:module` と `node:fs` のモックは残した。設計の 5 節のとおり、muse の直しの後に Sonnet が外す。R8・R9 の `origins` と `resolve` の確かめは、そのモックがある間だけ意味があるので、外すときに一緒に扱う。
- R10 は、`inspect` が呼ばれたことを確かめてから理由を付けて中断し、その後で `cliPath` 付きの正常な結果を返す。`signal.reason` で拒むことと、`execFile` を呼ばないことの両方を見る。
- R11・R12 は、この2件の中でだけ `vi.spyOn` で loader の結果に `cliPath: '/managed/claude'` を足し、終わりに戻す。`helpers/managed-sdk.ts` は変えていない。
- R14・R19 は `package.js` を `importOriginal` で残し、`inspectManagedProvider` と `managedModulePath` だけを差し替える。直しで足す読み込みの関数は本物のまま通る。
- R14・R19 のエントリーは、コミットした3つの小さなモジュール（`helpers/managed-sdk-{verified,resolved,unloaded}-entry.mjs`）。unit の `.test.ts` で `node:fs` を読み込まないためと、読み込みの有無を分けるため。R14 は、拒むことに加えて、エントリーが評価されないことを見る（試験の名前の「before loading」）。
- R14 の追加の1件は、設計の 3-5 の E5 が挙げる「`entries` が無い」の側（Q2 の返事）。22件の数には入れない。

## 直しの近似で緑になること、外せば落ちることの確かめ（1・2 コミット目）

作業ツリーの外（scratchpad）に写した使い捨ての木に、M1〜M4 を最小限で入れた。コミットせず、作業ツリーの本番のコードは変えていない。使い捨ての木の本番は `tsc -p tsconfig.json` を通った。

近似では、足した試験を含む 6 ファイルがすべて通った（IT 20 件、unit 143 件）。`managed-providers.test.ts`（85 件）、`managed-provider-retry-preflight.test.ts` と `tui-managed-provider.test.ts`（合わせて 34 件）も通った。`deepseek-managed-install.integration.test.ts` は近似の木で流していない。

そこから1か所ずつ外し、IT の外し方は IT の2ファイル、unit の外し方は unit の4ファイルを流した。

| 外したもの | 落ちた試験 |
|---|---|
| stage の `importManagedModules`（照合だけにする） | R6 |
| 入れ直しを省く前の読み込みの確認 | R16 |
| ハッシュを取る所に `import()` を戻す | R3・R4・R15 |
| `ownedPath` の結果でなく、元のパスを返す | R5 |
| `claudeNativeExecutable` の musl の分岐 | R20 |
| E3 の包み（元のエラーをそのまま cause にする） | R7・R15 |
| `entries` と `cliPath` の確かめ | R14 の2件 |
| 照合の返した `entries` でなく、エントリーを探し直す | R19 |
| `execFile` の直前の `throwIfAborted()` | R10 |
| 設定より先に管理 SDK を照合する | R18 と、明示のパスの既存の 6 件 |
| executor が `cliPath` を渡さない | R11 |
| executor が loader の `cliPath` を設定より優先する | R12 |

この近似は本物の直しではない。muse の本番で同じことを確かめ直す必要がある。R1・R2 の外し方（パッケージ解決で CLI を決める）は今の本番の形で、1 コミット目の red がそれに当たる。

## 3 コミット目：Windows（R21・R22）と CI の配線

ファイル：新しい `src/__tests__/claude-sdk-runtime-managed-windows.integration.test.ts`（heavy の並列 IT、`tsconfig.tests.json` に足した）。`.github/workflows/ci.yml` の `windows-private-artifacts` の `npm test --` の並びの末尾に、このファイルを足した。

結果：**darwin では 2 件とも飛ばされる（2 skipped）。Windows では流していない。** `releaseVerificationWiring.test.ts` を単独で流して 98 件が通った。`tsc -p tsconfig.tests.json` は通った。

| # | 試験 | Windows での見込み | 本番のどこを壊せば落ちるか |
|---|---|---|---|
| R21 | `launches the managed claude.exe through the generation junction under a path with a space` | 直す前は落ちる（`cliPath` が無い） | 照合が実パスの `cliPath` を返さない、または確認がジャンクションの側のパスや別のファイルを起動する |
| R22 | `rejects a configured .cmd CLI as before`（守り） | 直す前も後も通る（未実測の見込み） | 確認が `.cmd` をシェル経由で起動する |

R21 の流れは、使い捨ての木で名前だけを darwin 向け（`claude`、`…-darwin-arm64`、偽の npm に実行の権限）に替えて流した。直しの近似では通り、今の本番では `expected undefined to be '…/claude'`（`cliPath` が無い）で落ちた。ジャンクション、`claude.exe`、cross-spawn が shebang の偽の npm を Node で起動することは、Windows で確かめていない。

R22 は流していない。拒む理由は Node の仕様（シェルなしの `execFile` は `.cmd` を起動しない）から、エラーの `code`（包まれる場合は `cause` の `code`）が `EINVAL` であることを見る。文言は固定していない。Windows で別の形なら、この assert を見直す。

### 試験の形について

- `execFile` は本物のまま通し、`--help` の呼び出しだけを記録する。R21 は起動を頼まれたファイルが照合の返した実パスで、`spawn` が起きたことを見る。R22 は `spawn` が起きないことと、印が無いことを見る。
- R22 の `.cmd` は、確認に渡す前にシェルで1回流し、印が残ることを確かめてから印を消す。
- 偽の npm は `process.execPath` を `claude.exe` に写す。設定の場所は、空白を含む一時の場所の下の `config dir` にする。

## 全体

| 区分 | 走った | 落ちた | 通った | 飛ばした |
|---|---|---|---|---|
| IT（2 ファイル） | 20 | 8 | 12 | 0 |
| unit（4 ファイル） | 143 | 9 | 134 | 0 |
| Windows（1 ファイル、darwin） | 0 | 0 | 0 | 2 |

22件の内訳：落ちた 16 件（R1〜R5、R7〜R11、R13〜R15、R17、R19、R20）、通った守り 4 件（R6・R12・R16・R18）、Windows で未実行 2 件（R21・R22）。落ちた unit の 9 件目は、R14 に足した1件。

## 書かなかったもの

設計の 22件の外か、設計の判断が要るので、書いていない。

| 内容 | 出所 | 扱い |
|---|---|---|
| 対話式の入れ直しがなくなることと、`takt update` の対象の変化の呼び出し元の試験 | 読みの中1 | Q4 の返事で書かない |
| 別の世代の CLI の必要フラグ | 読みの中2 | 同上 |
| `claude_cli_path` の空文字、`entries` の本数の不一致と空配列 | 読みの中3 | Q2 の返事で書かない |
| 2エントリー（OpenCode・Pi）の順 | 読みの中3 | 表の外 |
| 空白入りの明示 `.exe` | 読みの中4 | Q4 の返事で書かない |
| E2 の全文、E3 の範囲の文と利用者への表示 | 読みの中5・中6 | Q3 の返事で固定しない |
| 照合の失敗と中断が重なるときの結果 | 読みの軽1（M3） | Q4 の返事で書かない |
| 実データの `stale` の `cliPath`（既存の `deepseek-managed-install.integration.test.ts` の旧世代の試験への追加） | 読みの軽3 | 同上 |
| `claudeNativeExecutable` を本番の照合が呼ぶことの、実行環境の外の platform での確かめ | 読みの中4 | R5・R13 は流した platform の分だけを見る |

## muse の直しの後に残る試験の仕事

- `claude-sdk-runtime.test.ts` の `node:module` と `node:fs` のモック、`claude-sdk-runtime-managed.integration.test.ts` の `node:module` のモックを外す（設計の 5 節）。外すときは、R8・R9 の `origins` と `resolve` の確かめも合わせて見直す。
- Windows の CI で R21・R22 の結果を確かめる。
