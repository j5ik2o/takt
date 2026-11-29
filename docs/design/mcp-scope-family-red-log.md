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

| 壊し方 | 落ちた守り（red の5件はどの壊し方でも落ちる） |
|---|---|
| `operation` の cwd の照合の前に `withWorkflowConfig` を呼ぶ | 外の cwd の拒否：manager の3件。成功：manager の `takt_list_workflows`・`takt_list_runtime_assignments` |
| cwd の拒否の `catch` でも `ensureManagerRun` を呼ぶ | 外の cwd の拒否：manager の2件と all の3件 |
| `finally` の `launchAfterOperation` の条件を外す | 成功：all の `takt_list_goal_questions` |
| `finally` の `readOnly` の条件を外す | 成功：read-only の `takt_get_run`・`takt_list_goals` |

操作がエラーを返したら `ensureManagerRun` を呼ばない仮の直しを同じ clone に入れると、22件すべて通った。この仮の直しは試験が緑になれることの確認で、実装の案ではない。
