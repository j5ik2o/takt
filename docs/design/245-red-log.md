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
