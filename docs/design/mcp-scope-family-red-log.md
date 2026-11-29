# takt-mcp の許可範囲の族（#285）PR-1 の red の記録

- 設計：`docs/design/mcp-scope-family.md`（88759a817 の版）の red の表のうち PR-1 の行（通番 1・2・14・18・19・21・25）。通番は表の先頭を1とする
- 本番のコード：設計の枝の 88759a817 と統合ブランチ integration/takt-mcp の 8855fe727 を取り込んだ fecfb9b77 のまま。この記録を足すコミットは、`src/__tests__/`、`scripts/test-classification.mjs`、`tsconfig.tests.json`、この記録だけを変える
- 実行の仕方：軽い IT は `PATH="$PWD/bin:$PATH" npx vitest run --config vitest.config.it.parallel.ts <ファイル>`。heavy IT は `PATH="$PWD/bin:$PATH" npm run test:it:heavy:parallel -- <ファイル>`
- red に数えるのは、assert の値の不一致で落ちた試験だけである
- 観測口と `scope/` のモジュールは本番にまだ無い。試験は `scope/readers.js`・`scope/registry.js` を実行時の指定子で読み込み、読み込めないことも assert で落とす。観測口の型は `src/__tests__/helpers/mcp-scope-fixtures.ts` の局所の型（`ObservedApproval`・`ApprovalObserver`・`CreateObservedDirector`）で先に書いた。本番の型に観測口が入ったら、局所の型を消して本番の型を使える

## 1行目「登録名と読取り用途がそろう」と2行目「cwd を台帳読取りに渡せない」

| ファイル | 層（設定） | 走った件数 | 成功 | 失敗 |
|---|---|---|---|---|
| `src/__tests__/mcp-scope-registration.integration.test.ts` | heavy（`vitest.config.it.heavy.parallel.ts`） | 8 | 0 | 8 |
| `src/__tests__/mcp-scope-types.integration.test.ts` | 軽い（`vitest.config.it.parallel.ts`） | 4 | 0 | 4 |

| 行 | 試験の名前 | 落ちた内容（期待 → 今の値） |
|---|---|---|
| 1 | toolSet 別の tools/list の実名と、条件付き登録と director を含めて、登録表が一致する | 登録表：`MCP_TOOL_REGISTRATIONS` の配列 → モジュールが読み込めない |
| 1 | 呼出し時の要求 ID を持つ承認イベントが、登録表の用途で届く（7件：O、W、E、G、view=workspace、wait_command、登録案の別名） | 呼出しごとの承認イベント：道具名1つ・要求 ID 1つ → 0件。呼出し自体は7件とも成功する |
| 2 | 正例: ledger の承認は読める | 診断：無し → TS2307（`approval.js`・`readers.js`）の2件 |
| 2 | CheckedCwd を Approved に渡せない、異種の Approved を渡せない | 呼出しの行の TS2345 → TS2307 の2件 |
| 2 | 引数を省略できない | 呼出しの行の TS2554 → TS2307 の2件 |

### 1行目で決めて観測するもの

- tools/list は、`all`・`read-only`・`manager` を stdio で、`requestDaemon` と `goalExecutionConnection` を渡す manager と director をプロセス内の接続で読む。登録表は `server` の値で2つに分かれ、片方が通常サーバーの実名の和、もう片方が director の13名と一致する
- 用途の文字列は設計に無いので、値は固定しない。`takt_list_goals`・`takt_get_goal`・`takt_create_goal` の3つが互いに違い、全登録の用途がこの3つのどれかであることを見る
- 登録表の名前はサーバーごとに重複を除いて比べる。設計の表は view=workspace と通常の `takt_tell_run` を別の行にしていて、通常サーバーは70経路・68名である。登録表が68行でも70行でも通る。同じ名前の行が複数あるときは、承認イベントの用途がそのどれかであればよい
- 登録の行には toolSet の欄が無いので、toolSet ごとの対応は見ない。4つの読み方の実名の和が、通常サーバーの名前の集合と一致することを見る
- 要求 ID は、MCP の JSON-RPC の ID と同じとは決めない。1回の呼出しの中で1つで、呼出しごとに違うことを見る
- 承認イベントは、今の本番で成功する呼出しだけで確かめる。呼出しに使うために、`ensureManagerRun`・`ensureDaemon`・登録案の IPC の client を差し替える。daemon には接続しない

## 14行目「承認前の snapshot と拒否時の autoRun を止める」

| ファイル | 層（設定） | 走った件数 | 成功 | 失敗 |
|---|---|---|---|---|
| `src/__tests__/mcp-scope-autorun.integration.test.ts` | heavy（`vitest.config.it.heavy.parallel.ts`） | 22 | 17 | 5 |

| 試験の名前 | 今の結果 | 落ちた内容（期待 → 今の値） |
|---|---|---|
| worktree の所有確認で拒否した呼出しは autoRun を起動しない（5件：`takt_get_run` の all・toolSet 無し・manager、`takt_tell_run` の all・toolSet 無し） | 落ちる | `ensureManagerRun` の回数：0 → 1。拒否の理由（所有の記録が無い）は今の本番でも返る |
| 起動根の外の cwd の拒否は config reader も autoRun も起動しない（6件） | 通る（守り） | — |
| 成功した呼出しは従来の回数だけ autoRun と snapshot を起動する（11件） | 通る（守り） | — |

- config reader は `loadProjectConfig`・`loadGlobalConfig`・`loadProjectConfigTraceState`・`loadGlobalConfigTraceState`・`resolveManagerConfig` の呼出しを数える。所有確認の拒否では、確認そのものが設定を読むので、reader の回数は見ない
- 成功時の snapshot の回数は、snapshot だけが呼ぶ2つの trace の reader で数える（manager の workflow 一覧と runtime 割当一覧は1回、ほかは0回）
- 所有確認の拒否と成功は同じ足場で、違いは clone の持ち主の記録（`saveCloneMeta`）の有無だけである

### 守りの試験と壊す場所

使い捨ての clone で `src/features/mcp/server.ts` を壊して流した。このリポジトリの本番は変えていない。

| 壊し方 | 落ちた守り（red の5件は上の4つの壊し方では落ちたままで、最後の壊し方では通る） |
|---|---|
| `operation` の cwd の照合の前に `withWorkflowConfig` を呼ぶ | 外の cwd の拒否：manager の3件。成功：manager の `takt_list_workflows`・`takt_list_runtime_assignments` |
| cwd の拒否の `catch` でも `ensureManagerRun` を呼ぶ | 外の cwd の拒否：manager の2件と all の3件 |
| `finally` の `launchAfterOperation` の条件を外す | 成功：all の `takt_list_goal_questions` |
| `finally` の `readOnly` の条件を外す | 成功：read-only の `takt_get_run`・`takt_list_goals` |
| `finally` で `ensureManagerRun` を呼ばない | 成功：autoRun を1回と期待する8件 |

5つの壊し方を合わせて、守りの17件はそれぞれ1回以上落ちた。

操作がエラーを返したら `ensureManagerRun` を呼ばない仮の直しを同じ clone に入れると、22件すべて通った。この仮の直しは試験が緑になれることの確認で、実装の案ではない。

## 18行目「偽造・失効した承認を実行時に拒否する」（PR-1 の分）

| ファイル | 層（設定） | 走った件数 | 成功 | 失敗 |
|---|---|---|---|---|
| `src/__tests__/mcp-scope-approvals.integration.test.ts` | heavy | 8 | 0 | 8 |

| 試験の名前 | 落ちた内容（期待 → 今の値） |
|---|---|
| 正例: 実行中の要求の ledger の承認は台帳を読める | `readLedger` の関数 → モジュールが読み込めない |
| 偽造した承認は、実行中の要求でも I/O なしで拒む（4件：空のオブジェクト、展開の写し、prototype、JSON の写し） | 同上 |
| 終了した要求の承認は I/O なしで拒む | 同上 |
| 終了した要求の承認は、別の要求の実行中でも I/O なしで拒む | 同上 |
| 別の対象種別の承認は、実行中の要求でも I/O なしで拒む | 同上 |

- 承認は `observeApproval` の `target` で受け取る。実行中の要求の中の読取りは、通知の関数の中から呼ぶ。このため、本番は通知を要求の `AsyncLocalStorage` の中で同期に呼ぶことが前提になる
- この試験は、manager の view=workspace の要求が `kind: 'ledger'` の承認を1件以上出すことと、manager の `takt_list_goals` の要求が `ledger` 以外の承認も出すことを前提にする。設計はどの要求がどの種別を出すかを決めていない
- I/O は、読み手を呼んだ非同期の文脈の中の `node:fs`・`node:fs/promises` の呼出しと、開いたハンドルの呼出しを数える
- 「別用途」は、対象種別の違いと、別の要求の承認として観測する。同じ `ledger` の承認で用途だけが違う場合は、`readLedger` がどの用途を受けるかが設計に無いので書いていない
- fd の解放を待つこと（PR-2）と、委任を失った後の commit が0回であること（PR-3）は書いていない

## 19行目「director の13登録は director の要求を通る」

| ファイル | 層（設定） | 走った件数 | 成功 | 失敗 |
|---|---|---|---|---|
| `src/__tests__/mcp-scope-director.integration.test.ts` | heavy | 10 | 9 | 1 |

| 試験の名前 | 今の結果 | 落ちた内容（期待 → 今の値） |
|---|---|---|
| 13登録の呼出しが、呼出し時の要求 ID を持つ承認イベントを、登録表の director の用途で出す | 落ちる | 13件の呼出しごとの承認イベント：道具名1つ・要求 ID 1つ → 0件。呼出し自体は13件とも成功する |
| 通常サーバーは全件の担当を扱う director の道具を持たない（4件） | 通る（守り） | — |
| 個別の読取りは担当外の cwd を、その goal を開かずに拒む（4件） | 通る（守り） | — |
| add_manager の準備は、委任の照合に失敗したら repository を調べず、承認も出さない | 通る（守り） | — |

- `takt_notify_human` は、対象を読ませるために `target`（goal）を付けて呼ぶ
- 状態を変える操作（`DirectorStateActions`）は差し替える。MCP の層が通ることだけを見る

### 18・19行目の緑の確認と壊す場所

使い捨ての clone に、承認モジュール・`readLedger`・登録表・観測口の仮の実装を入れると、1・18・19行目の26件（8・8・10）と2行目の4件がすべて通り、`tsconfig.tests.json` の型検査も通った（観測口の型は設計の総称の形）。仮の実装は実装の案ではなく、このリポジトリには入れていない。

| 壊し方（仮の実装、または clone の本番） | 落ちた試験 |
|---|---|
| 読み手が prototype の先の承認も認める | 偽造：prototype の1件 |
| 実行中の要求の照合を外す | 終了した要求の2件 |
| 要求 ID の照合を外す | 別の要求の実行中の1件 |
| 対象種別の照合を外す | 別の対象種別の1件 |
| 読んだ後で拒む | 拒否の7件すべて |
| director の `takt_list_goals`・`takt_get_goal` の担当の照合を外す（別々に） | 担当外の cwd：それぞれの1件 |
| `assertDirectorGoalTarget` の担当の照合を外す | 担当外の cwd：質問の2件 |
| `add_manager` の準備で、委任の照合より先に repository を調べる | add_manager の準備の1件 |
| 通常サーバーに `takt_list_managers` を登録する | 通常サーバーの4件 |

## 21行目「所属不要の操作は各 PR で別台帳を開かない」

| ファイル | 層（設定） | 走った件数 | 成功 | 失敗 |
|---|---|---|---|---|
| `src/__tests__/mcp-scope-ledger-access.integration.test.ts` | heavy | 3 | 3 | 0 |

守りの試験である。toolSet が `all` の `takt_list_goals` は、別の workspace の台帳が JSON でない、スキーマに合わない、ID がディレクトリと違う、の3件で成功し、`<全体設定>/workspaces` の下の fs の呼出しは0回、応答に台帳の中身の印は無い。`ensureManagerRun` は差し替えず、`finally` の読取りも数える。

| 壊し方（使い捨ての clone の `src/features/mcp/server.ts`） | 落ちた件数と落ち方 |
|---|---|
| `operation` が全 toolSet で `currentAssignment()` を解決する | 3件。list_goals が台帳の診断で失敗する |
| 同じ解決を足して失敗を握りつぶす | 3件。list_goals は成功するが、台帳の呼出しが2回記録される |

## 25行目「生の reader に届く新しい依存を lint で拒む」

| ファイル | 層（設定） | 走った件数 | 成功 | 失敗 |
|---|---|---|---|---|
| `src/__tests__/mcp-scope-lint.integration.test.ts` | 軽い | 5 | 0 | 5 |

| 試験の名前 | 落ちた内容（期待 → 今の値） |
|---|---|
| 台帳の直接 import／別名の再 export を経た呼出し／動的 import／fs の直接読取り を takt/mcp-approved-readers-only が診断する（4件） | lint の失敗無し → `Could not find "mcp-approved-readers-only" in plugin "takt"` |
| 承認済みの reader だけを呼ぶ正例は診断しない（1件） | 同上 |

- 負例と正例は `src/__tests__/fixtures/mcp-scope-lint/` に置いた。同じ場所の `tsconfig.json` は、型情報を使う規則のための範囲で、本番のビルドと `tsconfig.tests.json` には含めない
- リポジトリの `eslint.config.js` を読み、`src/__tests__/` の除外を外して、fixtures にだけ規則を `error` で足す。規則は `takt` という名前の plugin に登録することが前提である。規則に必須の option があると、この呼び方では渡らない
- 別名の再 export の例は、呼ぶ側のファイルだけに適用する。再 export するファイルの診断では通らない

| 壊し方（使い捨ての clone に仮の規則を入れる） | 落ちた試験 |
|---|---|
| 台帳の module への直接の import を見ない | 直接 import の1件 |
| 再 export の元を見ない | 別名の1件 |
| 動的 import を見ない | 動的 import の1件 |
| `node:fs` を見ない | fs の1件 |
| すべてのファイルを診断する | 正例の1件 |

仮の規則では5件すべて通った。仮の規則は import の文字列を見るだけのもので、実装の案ではない。

## まとめ

PR-1 の7行で60件を走らせ、31件が落ち、29件が通る。軽い IT の2ファイルは9件中9件が落ち、heavy IT の5ファイルは51件中22件が落ちる。

| 行 | 走った件数 | 失敗 | 通る（守り） |
|---|---|---|---|
| 1 | 8 | 8 | 0 |
| 2 | 4 | 4 | 0 |
| 14 | 22 | 5 | 17 |
| 18 | 8 | 8 | 0 |
| 19 | 10 | 1 | 9 |
| 21 | 3 | 0 | 3 |
| 25 | 5 | 5 | 0 |

`npm run build` の後の `npm run test:types` は通る。`releaseVerificationWiring.test.ts` を単独で流して98件が通る。

## 設計に無くて書かなかったもの、限ったもの

- 18行目：同じ `ledger` の承認で用途だけが違う場合。`readLedger` がどの用途を受けるかが設計に無い
- 1行目：承認イベントは、通常サーバーの21の呼出し（O が5、W が3、E が5、G が2、view=workspace と wait_command が各1、登録案の別名が4）と director の13件で見る。残りの登録は、tools/list と登録表の一致だけで見る
- 1行目：関所から reader までのうち、観測するのは関所が出す承認イベントまでである。reader の側の観測口は設計に無い
- 25行目：「関所を迂回する変更を検出する」の節にある brand の型アサーションと、直す場所の表にある reader の未 await I/O の禁止は、25行目の負例に無いので書いていない。許可一覧が完全一致で、ディレクトリ単位の例外が無いことも、負例では見ていない
- 21行目：toolSet は `all` だけである

## 試験が本番に課していて、設計に明記の無い契約

設計の判断が違うときは、試験の側を直す必要がある。

- 1行目と19行目：呼び出した道具は、どれも関所で承認イベントを1件以上出す。director の `takt_fire_manager` と `takt_set_goal_question_route` は、MCP の層では状態の操作（`DirectorStateActions`）を呼ぶだけで、試験はその操作を差し替える。承認を操作の中だけで発行する実装は、MCP の層でイベントが0件になって落ちる。設計は「実際に発行した承認だけを通知する」と書くが、どの道具が承認を発行するかは道具ごとに決めていない
- 18行目：view=workspace の要求が `ledger` の承認を出し、manager の `takt_list_goals` の要求が `ledger` 以外の承認も出し、通知は要求の `AsyncLocalStorage` の中で同期に呼ぶ
- 19行目：`takt_notify_human` は `target` を付けた呼出しで承認を出す。`target` の無い呼出しは見ない
- 25行目：規則は `takt` という名前の plugin に登録し、option を指定しなくても診断する

## 追加の red：PR を開く前の読みの重2件

PR-1 の本番の直し（枝 j5ik2o/takt-mcp-scope-family-prod の 53b3da97d）を読んで出た重-1（拒まれる呼出しにも承認が出る）と重-2（lint が見ない依存）を落とす試験である。ここの件数は、上の「まとめ」の60件には入れない。

- この枝の基点は 00ec93783（62ed552f0 に設計の直しを足したもの。本番のコードは fecfb9b77 と同じ）。このコミットは、`src/__tests__/`、`scripts/test-classification.mjs`、`tsconfig.tests.json`、この記録だけを変える
- 直す前の本番は、53b3da97d を使い捨ての clone に取り出し、この枝の試験を載せて流した。clone の中で試験と分類と型検査の一覧のほかは変えていない

### 件数

| ファイル | 層 | 走った件数 | 53b3da97d：失敗／成功 | この枝の本番：失敗／成功 |
|---|---|---|---|---|
| `src/__tests__/mcp-scope-rejections.integration.test.ts`（新しい） | heavy | 16 | 8／8 | 8／8 |
| `src/__tests__/mcp-scope-lint.integration.test.ts`（7件を足して12件） | 軽い | 12 | 6／6 | 12／0 |

足した試験は23件（rejections が16件、lint が7件）で、53b3da97d では14件が落ち、9件が通る。

この枝の本番には観測口と lint の規則が無い。rejections は、拒まれる8件が観測口の無いために通り、守りの8件が落ちる。lint は規則が無いので12件すべて落ちる。

### 重-1：拒まれた呼出しは承認イベントが0件

53b3da97d での落ち方は、8件とも、拒否の理由の照合は通り、承認イベントの一覧が `[]` → 1件になる。

| 試験の名前（拒まれた呼出しは承認イベントが0件） | 拒否の理由 | 53b3da97d |
|---|---|---|
| all の `takt_get_goal`（起動根の外の cwd） | `MCP cwd is outside the allowed project root` | 落ちる |
| all の `takt_list_goals`（起動根の外の cwd） | 同上 | 落ちる |
| manager の `takt_list_goals`（担当の外の repository） | `Git repository is not assigned to this manager` | 落ちる |
| manager の `takt_list_tasks view=workspace`（workspace に属さない担当） | `Manager does not belong to a workspace` | 落ちる |
| manager の `takt_list_epics`（workspace に属さない担当） | `An assigned workspace is required for Epic operations` | 落ちる |
| director の `takt_list_goals`（存在しない managerId） | `Manager is outside the daemon assignment` | 落ちる |
| director の `takt_get_goal_question`（存在しない managerId） | 同上 | 落ちる |
| director の `takt_tell_manager`（存在しない managerId。`tellManager` は0回） | 同上 | 落ちる |

- 呼出しはどれも入力の検証を通る形である。入力の検証で止まる呼出しは handler に届かず、直す前でもイベントが0件になる
- manager の拒否は、repository 担当の manager で起こす。workspace 担当の manager では、担当の台帳の承認が cwd の拒否より先に出てよいかを設計が決めていない
- director は本番と同じ HTTP の接続で呼ぶ
- 守り「同じ道具の通る呼出しは承認イベントを出す」8件は、同じ道具を通る引数と担当で呼び、イベントが1件以上で道具名がそろうことを見る。53b3da97d では8件とも通る

| 壊し方（53b3da97d の clone） | 落ちた守り |
|---|---|
| `server.ts` の登録の包みが承認を出さない | all の2件と manager の `takt_list_goals` |
| 同じ壊し方に加えて、view=workspace の台帳の承認も出さない | 上の3件と view=workspace |
| `epicOperations.ts` が承認を出さない | `takt_list_epics` |
| `director/mcp.ts` が承認を出さない | director の3件 |

### 重-2：lint が落とす負例

どれも `takt/mcp-approved-readers-only` の診断が1件以上あることを見る。fixture は違反を1つだけ含む。53b3da97d では、6件とも lint は失敗せず解析の誤りも無く、同じ規則の診断が0件で落ちる。

| 試験の名前 | fixture |
|---|---|
| 名前空間の import の fs の読取り | `namespace-fs-read.ts` |
| 名前空間の import の台帳の reader の呼出し | `namespace-ledger-read.ts` |
| 既定の import の fs の読取り | `default-fs-read.ts` |
| 承認モジュールの外の Approved への型アサーション | `approval-brand-assertion.ts` |
| 承認モジュールと登録アダプターの外の issueApproval の import | `issue-approval-import.ts` |
| 2段の再 export を経た台帳の reader の呼出し | `two-level-reexport-call.ts`（`two-level-reexport-relay.ts` の本文には元の module の名前を書かない） |

正例を1件足した。`unrelated-namespace-and-assertion.ts`（`node:path` の名前空間の import と `as string`）は診断しない。53b3da97d で通る。

### 緑になれることの確認

53b3da97d の clone に、承認を呼出しが成功した後にだけ出す仮の直しと、lint の規則への仮の追加を入れると、PR-1 の試験は83件（heavy 67、軽い 16）すべて通った。仮の直しは実装の案ではなく、どの枝にも入れていない。承認を handler の後に出すので、読み手へ承認を渡す形にはならない。

### 書かなかったもの、設計との差

- Epic の拒否は、workspace に属さない担当の1件だけである。担当の外の cwd や、担当の外の member の拒否で0件になるべきか（承認を出す位置）は、設計が決めていない
- 設計の「PR-1 の red が固定する契約と、後続で確かめる範囲」は、型アサーションの負例を PR-2 で足すと書いている。この追加は、読みの重-2 に従って PR-1 の red に前倒しした。設計の文書は変えていない
- 「拒まれた呼出しは承認イベントが0件」は、設計では「無条件に Approved を発行しない」と add_manager の準備の記述だけである。この試験が、上の8件について明示の契約にする
- fs の動的 import、角括弧の型アサーション、`issueToolApproval` の import、台帳の reader を中継する関数と値を返す writer は、負例を足していない

## 追加の red：修正の確認で残った重2件

直しの後の本番 2d26d1d4b（枝 j5ik2o/takt-mcp-scope-family-prod）を確かめて残った、重-1（照合より先に承認が出る道）と重-2（lint が見ない依存）を落とす試験である。この枝の基点は 1932a72a1 で、このコミットは `src/__tests__/` とこの記録だけを変える。2d26d1d4b は使い捨ての clone に取り出し、この枝の試験を載せて流した。件数は前の節と同じファイルの全体の数である。

| ファイル | 走った件数 | 2d26d1d4b：失敗／成功 | この枝の本番：失敗／成功 |
|---|---|---|---|
| `src/__tests__/mcp-scope-rejections.integration.test.ts`（10件を足して26件） | 26 | 6／20 | 12／14 |
| `src/__tests__/mcp-scope-lint.integration.test.ts`（3件を足して15件） | 15 | 3／12 | 15／0 |

足した試験は13件で、2d26d1d4b では9件が落ち、4件（通る呼出しの守り）が通る。落ちるのは足した試験だけである。

| 試験（拒まれた呼出しは承認イベントが0件） | 拒否の理由 | 2d26d1d4b |
|---|---|---|
| director の `takt_fire_manager`（daemon の担当に含まれない managerId） | `Manager is outside the daemon assignment` | 落ちる（1件出る） |
| director の `takt_set_goal_question_route`（director 自身を指示元にする入力） | `A current human instruction is required to change the question route` | 落ちる |
| director の `takt_set_goal_question_route`（人の指示でない巡回のターン） | 同上 | 落ちる |
| manager の `takt_rename_workspace`（workspace に属さない担当） | `Manager does not belong to a workspace` | 落ちる |
| manager の `takt_remove_workspace_repository`（workspace に属さない担当） | 同上 | 落ちる |
| manager の `takt_remove_workspace_repository`（担当の外の削除対象） | `Repository is not assigned to this manager` | 落ちる |

| lint の負例（`takt/mcp-approved-readers-only` の診断が1件以上） | fixture | 2d26d1d4b |
|---|---|---|
| 承認モジュールと登録アダプターの外の `runApprovalRequest` の import | `run-approval-request-import.ts` | 落ちる（診断0件） |
| `node:fs/promises` の動的 import | `dynamic-import-fs-promises.ts` | 落ちる |
| `fs` の動的 import | `dynamic-import-fs.ts` | 落ちる |

- director の2つの道は、`createTurnBusiness` が作る本物の状態の操作を使う。差し替えるのは実行環境と会話の処理で、daemon への fire の要求には、担当に含まれる managerId なら成功、それ以外は担当外の失敗を返す。本番が `DirectorStateActions` に照合の操作を足しても、試験の差し替えは要らない。daemon への新しい種類の要求で照合する直しは、この差し替えに種類を足す必要がある
- `takt_list_managers` は全件の列挙なので、拒否の試験に入れていない
- 2d26d1d4b の clone に仮の直し（fire と workspace の2道は照合の後に、質問の経路は操作の成功の後に発行し、lint に `runApprovalRequest` の import と fs の動的 import を足す）を入れると、PR-1 の96件（heavy 77、軽い 19）がすべて通った。仮の直しは実装の案ではなく、どの枝にも入れていない

### 書かなかったもの、後で確かめること

- 担当の外の削除対象で0件を求めるので、この照合の前に担当の workspace の台帳の承認も出せない。PR-3 で台帳を読む承認を足すときに、この試験との順序を決める必要がある
- `takt_add_workspace_repository` の拒否と、未完了の goal がある repository の削除の拒否は書いていない
- fs 以外の module の動的 import は正例にしていない。設計は、動的 import の追加を落とすと書いている
