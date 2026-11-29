# #247（と #264）の red の記録

設計：`docs/design/issue-247-standalone-question-scope.md`（3版、bfa9dfdd8）の 7 の red の表（R・G・U・W）と 10 の表（R9〜R11、U2、W2）。1〜4 コミット目を流したときの本番は、この枝が取り込んでいた統合ブランチの c3d7a02da と同じ中身（この枝は設計の文書だけを足していた）。その後に進んだ統合ブランチは、末尾の「統合ブランチのマージ」で取り込んで流し直した。この作業で変えたのは、試験、試験の登録（`tsconfig.tests.json` と `scripts/test-classification.mjs`）、この記録だけである。

流し方：heavy の IT は `npm_config_ignore_scripts=true node scripts/run-heavy-it-parallel.mjs <file>`（`npm test -- <file>` と同じ設定。deepseek-harness の型の前段だけ飛ばした）、light の IT は `npx vitest run --config vitest.config.it.parallel.ts <file>`、単体は `npx vitest run --config vitest.config.unit.parallel.ts <file>`。どれも `PATH="$PWD/bin:$PATH"` で流した。macOS（大文字小文字を区別しないファイルシステム）で流した。

直しの本番はまだ無いので、直した後に緑になることは流して確かめていない。

## 1 コミット目：`it-goal-mcp-stdio.test.ts`（R1〜R11、G3〜G8、登録の送信の順序）

ファイル：`src/__tests__/it-goal-mcp-stdio.test.ts`（既存に足す、heavy の並列 IT。`tsconfig.tests.json` と `scripts/test-classification.mjs` に載っている）。試験は describe `standalone inquiries through a shared non-manager MCP server` の末尾に足した。既存の試験と hook は変えていない。後始末は、足した試験の中の `onTestFinished` で行う。

結果：**108 件が走り、14 件が落ち、94 件が通った。** 足す前は 88 件が走り、すべて通った。足した 20 件のうち 14 件が落ち、6 件が通った。既存の 88 件は通った。`releaseVerificationWiring.test.ts` を単独で流して 98 件が通った。`npx tsc -p tsconfig.tests.json --noEmit` は通った（`npm run build` のあと）。

### 落ちた 14 件（red）

| # | 試験 | 今の本番で落ちた所 |
|---|---|---|
| R1 | `rejects listing, withdrawing and asking when the repository of cwd lies above the allowed root` | 3つの道具がどれも成功した。一覧は A の1件を返し、取り下げは withdrawn にし、登録は `questionId` を返した |
| R2 | `rejects asking when the project configuration links outside the allowed root: a config file link to a broken file` | `Configuration error: failed to parse [path] …` が返り、範囲の外のファイルの目印の2行が出た |
| R2 | 同 `a config file link to a valid file` | 登録が成功した |
| R2 | 同 `a .takt directory link to a valid file` | 登録が成功した |
| R3・R10 | `saves nothing when the project configuration cannot be read with manager tools` | エラー文に `DUPLICATE_KEY` が無い |
| R3・R10 | 同 `with all tools` | 同上 |
| R4 | `rejects the workspace of the repository above the allowed root` | 3つの道具がどれも成功した |
| R5 | `rejects a workspace with repositories outside the allowed root from a server started above its repositories` | 3つの道具がどれも成功した |
| R6 | `ignores inquiries registered outside the allowed root by a former workspace member` | 一覧が `isError: true` で、`skippedInquiryFiles` と、pending の3件（範囲の外の登録元と登録元の無い記録を含む）を返した |
| R7 | `treats a sibling directory with the same prefix as outside the allowed root` | 一覧が成功した |
| R8 | `judges workspace members by their current real path` | 一覧が成功した |
| G3 | `hands the repository root to asking from a subdirectory cwd` | `resolveGitRepositoryDirectory` が登録1回で3回呼ばれた（1回のはず） |
| R9 | `does not echo lines of a broken global configuration when asking` | エラー文に `Configuration error: failed to parse global configuration` が無い（yaml の文がそのまま出る） |
| R11 | `does not echo configuration lines through other tools` | `takt_list_workflows` のエラー文に `DUPLICATE_KEY` が無い |

### 最初の assert のあとの assert

最初に落ちる assert の後ろが空振りしないことを、足した試験の `expect` を一時的に `expect.soft` に差し替えて流して確かめた（流した後に元の内容に戻した。コミットしていない。このときの R6 は、一覧の `isError` の assert を足す前の形）。今の本番で次の assert も落ちた。

- R1・R4・R5：保存先が前と同じこと
- R2（3つの形）：A の保存先が空であること、`loadProjectConfig` が projectA で呼ばれないこと。(a) は `Configuration error` と目印を含まないことも落ちた。後の2つは (a)〜(c) の全部で落ちたので、`vi.spyOn` は `managerConfig.ts` からの呼び出しを捕まえる
- R3（manager と all）：目印を含まないこと（2回とも）と、A の保存先が空であること（2件残った）。保存の順序の確かめは、manager の形でも単独で落ちる
- R6：totalCount と `nextOffset`、`skippedInquiryFiles`、範囲の外と登録元の無い記録の取り下げが知らない ID と同じ応答になること、保存先が変わらないこと
- R9：`DUPLICATE_KEY`、目印を含まないこと、A の保存先が空であること
- R11：目印を含まないこと

G3 の spy は `src/infra/task/gitRepositoryDirectory.ts` の export に掛けた。`server.ts`・`workspaceRegistry.ts`・`assignment.ts` はラッパの `repositoryDirectory.ts` から呼ぶが、3回とも捕まった。

今の本番でも通る assert は、R9 の `line 2, column 1`、R2 の (b)(c) の `Configuration error` と目印を含まないこと、R6 の answered の記録の取り下げが今の状態を返すことである。

### 通った 6 件（守り）

壊す場所は、設計の表と試験の文を読んで確かめた。直した本番はまだ無いので、壊して流してはいない。

| # | 試験 | 本番のどこを壊せば落ちるか |
|---|---|---|
| G4 | `keeps serving a workspace whose repositories are all inside the allowed root` | `resolveStandaloneInquiryScope` が workspace をすべて拒むと落ちる。`acceptsInquiry` を許可範囲でなく cwd の根で絞ると、cwd＝projectA の一覧が B の1件を落とす |
| G5 | `keeps listing the workspace from a server started at one of its repositories` | 根の例外（許可範囲＝今あるメンバーの実パス）を落とすと、一覧が確認 2 でエラーになる |
| G6 | `accepts a case-variant allowed root on a case-insensitive file system` | `server.ts` で固定する許可範囲を、`fs.realpathSync.native` でなく表記を残す `fs.realpathSync` で取ると、確認 1 で外と見て落ちる。大文字小文字を区別するファイルシステムでは飛ばす（`it.runIf`） |
| G7 | `keeps serving a workspace after a member directory is removed` | `currentMemberDirectory` が `ENOENT` を投げ直すか、消えたメンバーを範囲の外と見ると落ちる |
| G8 | `accepts a project configuration linked inside the allowed root` | `assertProjectConfigInside` がリンクをすべて拒むか、範囲を根（projectA）で見ると、リンク先 `root/shared/config.yaml` が外になって落ちる。設定の中身を無視して送ると、`sendSlackNotification` が呼ばれて落ちる |
| W1（登録の側） | `saves the inquiry before sending its notification and answers only after the delivery finished` | `askTaktStandaloneQuestion` が保存の前に送る、または `sendStandaloneQuestionNotification` を await せずに返すと落ちる |

G8 の「送信が呼ばれない」の対照は、W1（登録の側）の試験である。同じ `sendSlackNotification` の spy が、`notifications.ts` からの呼び出しを1回捕まえて通る。

G1 と G2 は既存の試験で、変えていない（上の 94 件に含まれ、通った）。

### 設計の表との違い

- R10 は、設計のとおり R3 の期待値（目印を含まないこと、`DUPLICATE_KEY`）なので、R3 の試験に入れた。
- W1 の「登録の側」の確かめ（送信の時点で保存済み、送り終わるまで道具の結果が返らない）は、既存の登録の試験に assert を足さず、新しい `it` にした。
- R6 の一覧は `isError` でないことも assert する。設計の文書に明記が無かったので聞き、「読めない記録は無いのと同じに扱い、`accepts` を渡す一覧は成功にする」と答えを受けた。`accepts` を渡さない今までの一覧（読めない記録があると `isError: true`）は変えない。
- G6 は、許可範囲と cwd を `PROJECT-A` の表記で渡し、保存した記録の `operation.cwd` が実際の表記の projectA になることも見る。
- R6 は、`removeWorkspaceRepository` が範囲の外のメンバーを外したことを assert していない（渡すのは作ったときと同じ実パス）。直した後に R6 の一覧が確認 2 の文で落ちたら、まずメンバーが外れたかを見る。

## 2 コミット目：新しい単体の試験 2 本（U1、U2）

### U1：`standalone-inquiry-scope.test.ts`

ファイル：`src/__tests__/standalone-inquiry-scope.test.ts`（新規、単体。`tsconfig.tests.json` に登録）。流し方：`npx vitest run --config vitest.config.unit.parallel.ts <file>`。

結果：**8 件が走り、8 件が落ちた。** どれも `Cannot find module '/src/features/mcp/standaloneInquiryScope.js'`（`ERR_MODULE_NOT_FOUND`）である。

- 直しで足す本番のモジュールは今は無いので、指定子を変数にした動的 import と構造の型へのキャストで呼ぶ。型の確かめは直す前も後も通る。代わりに、直した後の `isInsideDirectory` の型の違いは `tsc` では見つからない。
- 指定子を一時的に、今ある `../features/mcp/response.js` に差し替えて流し、8 件が `TypeError: isInsideDirectory is not a function` になる（`.js` の指定子で `.ts` の本番を読み込める）ことを確かめて、元に戻した。
- 期待値は、設計の 4 の `isInsideDirectory` の式を使い捨ての `node -e` に写して流し、8 行とも一致することを確かめた。本番の直しを入れた確かめではない。
- 行：`path.posix` は、同じ、子、`..` で始まる名前の子、親、同じ接頭辞の兄弟。`path.win32` は、別ドライブ、別の UNC 共有、同じ共有の子。「`..` で始まる名前の子」は設計の表に無い行で、`relative.startsWith('..')` で書いた実装を落とすために足した。大文字小文字だけ違う別の親は #262 で扱うので入れていない。

### U2：`config-parse-error-message.test.ts`

ファイル：`src/__tests__/config-parse-error-message.test.ts`（新規）。実ファイルを書いて読むので、設計の「単体試験」でなく light の IT にした（`scripts/test-classification.mjs` の `fileSystemIntegrationTestFiles` と `tsconfig.tests.json` に登録。単体に残すと `releaseVerificationWiring.test.ts` の境界の検査に掛かる分類）。流し方：`npx vitest run --config vitest.config.it.parallel.ts <file>`。

結果：**6 件が走り、6 件が落ちた。**

| 試験 | 今の本番で落ちた所 |
|---|---|
| `does not echo the lines of a global configuration with 'a duplicate key'` / `'an unclosed flow sequence'` / `'an unresolved alias'`（3 件） | 前の文 `Configuration error: failed to parse global configuration <パス>` が無く、yaml の文がそのまま出る |
| `does not echo the lines of a project configuration with` の同じ 3 形（3 件） | 前の文はあるが、目印（`Zq24Zq…`）がエラー文に出る |

- 種類と位置の期待値は、同じ形の文書を yaml 2.9.1 の `parse` に掛けて確かめた：重複キーは `DUPLICATE_KEY` の 2 行 1 列、閉じない flow の列は `BAD_INDENT` の 3 行 1 列、未定義のエイリアスは `ReferenceError`（`code` も `linePos` も無い）。
- 設計の M10 の「元のエラーを `cause` に付けない」に合わせ、`error.cause` が無いことも見る。今の本番にも `cause` は無いので、これは守りの assert である（外せば落ちる場所：`new Error(…, { cause: error })` にする）。

`releaseVerificationWiring.test.ts` を単独で流して 98 件が通った。`npx tsc -p tsconfig.tests.json --noEmit` は通った。

## 3 コミット目：書き換える既存の試験（W1、W2）

どれも設計の表が指定した所だけを書き換えた。

### W1：`manager-notifications.test.ts`（単体）

M5 で `sendSavedStandaloneQuestionNotification` を消して `resolveStandaloneQuestionNotification` と `sendStandaloneQuestionNotification` に分けるので、2 つの試験を 2 つの関数を呼ぶ形にした。直す前も `tsc` が通るように、消える関数の import を外し、新しい 2 つは namespace の import を構造の型にキャストして呼ぶ。

流し方：`npx vitest run --config vitest.config.unit.parallel.ts src/__tests__/manager-notifications.test.ts`。結果：**27 件が走り、3 件が落ち、24 件が通った。** 書き換える前は 27 件が通った。落ちた 3 件は、どれも `TypeError: standalone.resolveStandaloneQuestionNotification is not a function` である。

| 試験 | 元の assert | 新しい assert | 理由 |
|---|---|---|---|
| `awaits standalone question delivery using the policy and language of its repository` | `sendSavedStandaloneQuestionNotification('/work/selected', question)` を呼んだ後、`resolveManagerConfig` と言語の読み込みがそれぞれ `/work/selected` で 1 回、`sendSlackNotification` が正確な URL と本文（言語 `ja`、プロジェクト名 `selected`）で 1 回、送り終わるまで解決しない | 元の assert をすべて残した。呼び方は `resolveStandaloneQuestionNotification('/work/selected')` → `sendStandaloneQuestionNotification(値, question)` にした。足した assert：解決の値が `{ webhookUrl, language: 'ja', project: 'selected' }`、解決しただけでは送らない。方針と言語が 1 回の assert は送った後に置くので、送信が読み直すと落ちる | M5 の分割。設定の読み込みを保存の前に移すので、読むことと送ることが別の関数になる |
| `skips standalone notification delivery when disabled` / `when no webhook`（`it.each` の 2 行） | `sendSavedStandaloneQuestionNotification('/project', …)` の後、`sendSlackNotification` が呼ばれない | `resolveStandaloneQuestionNotification('/project')` が `undefined`、言語を読まない、`sendSlackNotification` が呼ばれない | M5 の分割と、2 回目の中4（送らない設定のときに言語の読み込みで失敗する道を増やさない）。送るかどうかは、返る値が `undefined` かで決まる |

- 元の試験は 1 つの関数が送らないことを見ていた。分けた後は、`undefined` を受けた `askTaktStandaloneQuestion` が送らないことを、この単体の試験は見ない。方針が無効な場合は、`it-goal-mcp-stdio.test.ts` の G8 が登録の道具を通して送信が呼ばれないことを見る。webhook が無い場合は、送る先の URL が無い。
- 登録の側（保存した後に送る、送り終わるまで道具の結果が返らない）は、1 コミット目の `saves the inquiry before sending its notification and answers only after the delivery finished` が見る。

### W2：yaml の説明の文を見ていた 6 件

`/Map keys must be unique/i` を `/DUPLICATE_KEY/` にした。M10 でエラー文から yaml の説明の文を外し、種類と位置にするためである。どれも「重複キーの設定を読むと投げる」ことは同じで、何の誤りかは yaml のエラーの種類で見る。文字列の一部一致なので、assert の強さは同じである。`projectConfig.test.ts` の `/failed to parse/` はそのまま通る形なので変えていない。

| ファイルと試験 | 元の assert | 新しい assert |
|---|---|---|
| `project-provider-profiles.test.ts` の `rejects duplicate step_permission_overrides keys in project config` | `toThrow(/Map keys must be unique/i)` | `toThrow(/DUPLICATE_KEY/)` |
| 同 `rejects duplicate step_permission_overrides keys before custom validation` | 同上 | 同上 |
| `globalConfig.test.ts` の `should fail fast when %s are duplicated`（`it.each` の 3 行） | 同上 | 同上 |
| `global-provider-profiles.test.ts` の `rejects duplicate step_permission_overrides keys at YAML parse time` | 同上 | 同上 |

流し方：heavy の IT（`scripts/test-classification.mjs` の `auditedIntegrationBoundaryTestFiles`）。結果：**3 ファイルで 67 件が走り、6 件が落ち、61 件が通った。** 書き換える前は 67 件が通った。落ちた 6 件は上の表の 6 件で、どれも `Map keys must be unique at line …` が返って `/DUPLICATE_KEY/` に合わない。

`project-provider-profiles.test.ts` と `global-provider-profiles.test.ts` は `tsconfig.tests.json` に載っていなかったので足した。型の誤りは無かった。`npx tsc -p tsconfig.tests.json --noEmit` は通った。

## 4 コミット目：`standalone-inquiries.test.ts` の 3 件（設計の表に無かった書き換え）

設計の 7 は、`sendSavedStandaloneQuestionNotification` を使う試験はほかに無いとしていたが、違った。`standalone-inquiries.test.ts`（単体）は `notifications.js` を丸ごと mock してこの関数を使い、M5 の後は 3 件が落ち、`tsc` も落ちる。聞いて、書き手が W1 と同じ考えで書き換える答えを受けた。ほかの試験は変えていない。

mock は `resolveStandaloneQuestionNotification` と `sendStandaloneQuestionNotification` の 2 つに差し替え、直す前も `tsc` が通るように、namespace の import を構造の型にキャストして呼ぶ。`resolve` は、3 件とも送る値を返すようにした。`undefined` を返すままだと、間違った実装でも送らないので、「`send` を呼ばない」が空振りする。

流し方：`npx vitest run --config vitest.config.unit.parallel.ts src/__tests__/standalone-inquiries.test.ts`。結果：**64 件が走り、2 件が落ち、62 件が通った。** 書き換える前は 64 件が通った。`npx tsc -p tsconfig.tests.json --noEmit` は通った。

| 試験（名前は変えていない） | 元の assert | 新しい assert | 理由 | 今の本番 |
|---|---|---|---|---|
| `saves a standalone MCP question before notifying and returns its saved ID` | 返る ID、保存した記録の中身、`questionType` が無い。古い関数が `(input.cwd, 保存した記録)` で 1 回呼ばれ、書き込みがその呼び出しより前 | 返る ID、記録の中身、`questionType` の assert はそのまま。`resolve` が `input.cwd` で 1 回、`send` が `(resolve の返した値, 保存した記録)` で 1 回。順は `resolve` → 書き込み → `send` | M5 の分割と、設定を保存の前に読む順序（M4）。元の「保存してから通知する」は残し、「読むのは保存の前」を足した | 赤：`No "sendSavedStandaloneQuestionNotification" export is defined on the … mock`（本番がまだ古い関数を呼ぶ） |
| `does not notify when saving a standalone MCP question fails` | 登録が reject し、何も保存されず、古い関数が呼ばれない | reject の文が `write failed`、何も保存されない、`resolve` が `input.cwd` で 1 回、`send` が呼ばれない | 保存に失敗したら送らないことは残した。読むのは保存の前なので、`resolve` は 1 回呼ばれる。`write failed` まで見て、別の理由の失敗では通らないようにした | 赤：`resolve` が呼ばれない |
| `does not save or notify a cancelled standalone MCP question` | 登録が reject し、何も保存されず、古い関数が呼ばれない | reject し、何も保存されず、`resolve` も `send` も呼ばれない | 取り消した呼び出しは、設定も読まない | 緑（守り）。壊す場所：`askTaktStandaloneQuestion` で `signal.throwIfAborted()` より前に設定を読むと、`resolve` が呼ばれて落ちる（読みで確かめた） |

### 試験を変えずに、本番の直しの側で守ること

`goal-question-operations.test.ts` の 3 つの assert（`:479` と `:497` の `listPendingPage` の `(offset, limit)`、`:515` の `withdraw` の `(id, reason)`）は、引数の数まで見る。vitest は、末尾に `undefined` を足した呼び出しを一致としない。聞いた答えは、試験を変えず、M3・M4 の直しで「`accepts` が `undefined` のときは引数を足さずに呼ぶ」である。設計の 7 の「`listPendingPage` に足す引数は省けるので、呼び方はそのまま通る」は、この試験には当たらない。

## 統合ブランチのマージ

作業を始めたときは統合ブランチに新しいコミットが無かった。4 本のコミットの間に d5e61e070（#261、#245 の直し）まで進んだので、渡したコミットを付け替えずに、後からマージした（cc7f36d90）。衝突は無い。両方の親に対して消えたファイルは無く、マージの木 c16198f69 は、親の木（5850d7978 と 2e8fb36ac）のどちらとも違う。

マージの後に `npm run build` をやり直して、触った試験のファイルを流し直した。落ちる試験の名前の集まりは、マージの前と同じだった。

| ファイル | 走った | 落ちた |
|---|---:|---:|
| `it-goal-mcp-stdio.test.ts` | 108 | 14 |
| `standalone-inquiry-scope.test.ts`（U1） | 8 | 8 |
| `config-parse-error-message.test.ts`（U2） | 6 | 6 |
| `manager-notifications.test.ts`（W1） | 27 | 3 |
| `project-provider-profiles.test.ts`（W2） | 8 | 2 |
| `globalConfig.test.ts`（W2） | 53 | 3 |
| `global-provider-profiles.test.ts`（W2） | 6 | 1 |
| `standalone-inquiries.test.ts` | 64 | 2 |
| 計 | 280 | 39 |

`releaseVerificationWiring.test.ts`（98 件）と、変えていない `goal-question-operations.test.ts`（50 件）は全部通った。`npx tsc -p tsconfig.tests.json --noEmit` と `tsconfig.type-contracts.json` の型の確かめは通った。
