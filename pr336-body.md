## 概要

上流 `nrslib/takt` の main が、`integration/takt-mcp` より進んでいた **21 コミット** を取り込みました。
この PR #336 は open のまま重ね、枝 `sync/upstream-main-20261202` を最新まで進めています。新しい PR・枝は立てていません。

- 取り込んだ上流コミットの範囲: `e60ef1745` → `238ee2bf3`（`e60ef1745..238ee2bf3`、21 コミット）
- 基準にした統合先: `origin/integration/takt-mcp` = `aa8879b38`
- 枝の新しい先端: `7f6eca283`
- 競合: 38 ファイル（すべて解決済み。未解決 0）
- 上流へは何も送っていません。force-push もしていません（fast-forward のみ）。

## 進め方

1. 枝を `origin/integration/takt-mcp` の最新（`aa8879b38`）へマージした。
2. そのうえに `upstream/main`（`238ee2bf3`）をマージした。`main` に入っている変更は除外していない。
3. 競合は `upstream-sync-rules.md` の規則 1〜5 に沿って 1 件ずつ解いた。
4. 型検査・lint・単体・統合を回し、落ちた原因を切り分けて直した（試験は弱めていない）。

## 競合を解いた箇所の一覧

「上流」は上流の変更を採った、「フォーク」はフォークの変更を残した、「両方」は両方を組み合わせた、の意味です。

| ファイル / 関数 | 採った側 | 理由 |
|---|---|---|
| `src/infra/config/global/workspaceRegistry.ts` の `writeWorkspace` | 上流（書き込み）＋フォーク（大きさ上限） | 上流 #2133 が `writePrivateFile(…, signal)` へ変え、書き込みの契約が変わったため、書き込みは上流に揃えた。フォークの `MAX_WORKSPACE_FILE_BYTES` と読み取り側の検査（`lstat`・strict・不正エントリの隔離）は残した。 |
| `src/__tests__/workspace-registry-updates.test.ts` | 両方 | `writePrivateFile` の差し替え（上流）と `lstat`/`readdir` の模擬（フォーク）を両立させた。 |
| `src/infra/github/pr-ci.ts` の収集（`processJobs`・`actionsReference`・後片付け） | 両方 | フォークの #292（job 単位の照合・既知終端の検査・試行をまたぐ重複排除）を土台に、上流 #2163 の fail-fast 判定（`siblingFailuresDuringCancelledJob`・注釈の読み取り）を組み込んだ。 |
| `src/core/workflow/system/pr-ci.ts` の `ciFailureRunKey` / `ciFailureRunsWithLogs` | 上流 | フォーク側と同一関数で、上流が `ciFailureRunsWithLogs` を足していたため。 |
| `src/infra/workflow/system/ci-failure-evidence.ts` の `saveCiFailureEvidence` | 両方 | フォークの `logCount` と注記の組み立てを残し、上流の同期判定（後述の方針で不足に倒す）を入れた。 |
| `src/infra/workflow/system/system-pr-ci.ts` の `resolveSystemInput` / 再実行の関所 | 両方 | `logCount`・`evidenceVerdict`（フォーク）を残しつつ、`cancelledBySibling` を証拠に数えない形に揃えた。 |
| `src/infra/task/remoteTaskLifecycle.ts` の import | 両方 | フォークの `appendPendingCompletionPublication` と上流の `resumesLocalRun`（#209 の守り）を両立。 |
| `src/infra/task/taskRecordMutations.ts` の `resumesLocalRun` | 上流（1 つにまとめた） | 両側が同一内容を追加していたため、片方に寄せた。フォークの完了通知の往復記録（#287）は残している。 |
| `src/infra/task/taskStateReader.ts` の import | フォーク＋上流の `GoalTaskResultSchema` | フォークの `parseYaml`（YAML の警告を出す読み）と上流の schema を両立。 |
| `src/features/tasks/execute/parallelExecution.ts` の完了一報 | 両方 | フォークの durable outbox（`publishTaskCompletion`）を残し、上流の準備済み PR 通知を併走させた（後述）。 |
| `src/features/workerPool/builtinProjectRuntime.ts`（5 か所） | 両方 | 同上。`initGitProvider` と `#208` の注記はフォーク、完了通知の経路は両方。 |
| `src/features/manager/notifications.ts` | 両方 | フォークの単独質問の通知の分離（#247）を残し、上流の Slack のリンク整形（`escapeSlackMentions`・`slackLinks`）を当てた。 |
| `src/features/mcp/goalWrite.ts` の保存後の通知 | 両方 | フォークの「`publish_pr` の失敗時は通知しない」「`remove` の失敗」を残し、上流の `reconciledPr`（準備済み PR の作り直し）を足した。 |
| `src/features/director/mcp.ts` の `takt_get_github_item` / `takt_notify_human` | 両方 | フォークの「承認は割当なしと確定した直後に発行」を残し、上流の説明文・入力の説明を採った。 |
| `src/features/tasks/execute/workflowExecution.ts` | フォーク | 再開時の束の読み直し（フォーク）を残した。上流側の変更は同じ処理の書き方を戻すだけだった。 |
| `src/features/daemon/conversationProjection.ts` の import | フォーク＋上流の `GoalIdSchema`・`Goal` | フォークの `parseInquiryFile` を使い、上流の型を足した。 |
| `src/features/manager/ManagerView.tsx` の行数の見積り | 両方 | 上流の `discussion` の 1 行とフォークの再確認行（7/8 行）を足し合わせた。 |
| `src/infra/daemon/eventStore.ts` の `turns` | 両方 | フォークの `deepFreeze` と件数上限、上流の `directorGoalDeletion` を両立。 |
| `src/infra/config/loaders/workflowLookupDirectories.ts` | フォーク | 管理下の workflow の読み取りの関所（`checkManagedWorkflowDir`）を残した。 |
| `src/infra/config/providerOptions.ts` | 両方 | フォークの `AgyEffort` と上流の `KiroMode` を両立。 |
| `src/core/worker-pool/scheduler.ts` の `BUILTIN_RESUME_WAITING_REASON` | フォーク | 文言も値も同一で、フォーク側に #209 の注記があるため。 |
| `flake.nix` の `npmDepsHash` | どちらも採らない（再計算） | 取り込み後の `package-lock.json` はフォークとも上流とも一致しないため、`prefetch-npm-deps` で計算し直した（`sha256-NnxoseGzf/E33REOTxH5Q5SFIYWtEoIAL9gE2BHd2iM=`）。 |
| `CHANGELOG.md` / `docs/CHANGELOG.ja.md` | 両方 | フォークの未公開分と上流の Kiro V3 の項目を両方残した。 |
| `builtins/{en,ja}/facets/instructions/manager.md` | 両方 | フォークの詳細な運用文と上流の「準備完了の自動通知と重複させない」注記を両立。 |
| `docs/workflows{,.ja,.zh-CN}.md` の `pr_ci_failure` | フォーク＋上流の 1 文 | フォークの書き直しを残し、上流 #2163 の fail-fast の説明を足した。説明は実装の方針（不足に倒す）に合わせて書き換えた。 |
| `tsconfig.tests.json` | 両方 | 両側で足した試験の登録を和集合にした。 |
| 試験ファイル 9 本（`claude-executor`・`it-merge-workflow-execution`・`it-worker-pool-git-provider`・`it-worker-pool-runtime`・`manager-notifications`・`merge-clone.integration`・`pr-status.integration`・`system-pr-status`・`workflow-doctor`） | 両方（下の「試験の扱い」も参照） | どちらの試験も消さずに統合した。上流が同じ試験を書き換えている箇所は上流の版に合わせた。 |

## 方針を決めた 2 点

### CI の証拠: fail-fast の取消は「不足」のままにする

上流 #2163 は、fail-fast で取り消された job の空ログを、兄弟の失敗ログと Check Run の注釈を根拠に証拠から外します。
フォークの #256 / #292 は、**ログ本文の無い失敗 job をどの経路でも不足にする**と決めています（`docs/design/issue-256-ci-recovery-evidence.md`）。
上流の除外は、注釈から発行元と原因 job を確定できず推しになるため、規則 1（同じ不具合を同じかそれ以上に直していると確かめられたときだけフォーク側を消す）に当たらないと判断し、フォークの方針を採りました。

- 収集・保存・再実行の関所のどこでも、ログの無い job は `unavailable` に入り `complete: false` になります。
- `cancelledBySibling` の印は評価には使わず、索引や調査の prompt にも出しません（フォークの既存試験の期待に合わせました）。
- これに合わせて、`pr-status.test.ts` と `system-pr-status.test.ts` に上流が足していた 3 + 2 本の試験は、フォークの期待（不足のまま）へ書き換えました。理由は上のとおりで、各試験の直前にコメントを残しています。

### 完了通知: 保存を 1 回に、PR の通知を足す

上流 #2133 は、準備済み PR の通知（`publishGoalTaskCompletion`）を足しましたが、これは自分でも完了イベントを保存します。
フォークは完了イベントを durable outbox（`publishTaskCompletion`）で保存しているため、そのまま併走させると同じイベントが 2 回保存されます。
そこで `notifications.ts` から**通知だけを行う `notifyPreparedGoalTaskCompletion` を切り出し**、`parallelExecution.ts` と `builtinProjectRuntime.ts` は保存を 1 回にしたうえで通知を足す形にしました。既存の `publishGoalTaskCompletion` は上流と同じ意味のまま残しています。

## 試験の扱い

消した試験・弱めた試験はありません。書き換えたのは次の 6 本で、理由は各試験の近くにも書いています。

1. `src/__tests__/pr-status.test.ts`「fail-fast で実行途中に取り消された job のログが空でも…」→ 期待を「不足」に変更（上の CI の方針）。
2. `src/__tests__/pr-status.test.ts`「取消 job の注釈が 100 件を超えても…」→ 同上（注釈を読まずに不足にする）。
3. `src/__tests__/pr-status.test.ts`「run 単位の失敗チェックに fail-fast 取消 job が混在しても…」→ 同上。
4. `src/__tests__/system-pr-status.test.ts`「兄弟 job の失敗で取り消された job を不足証拠にせず…」→ 同上。
5. `src/__tests__/system-pr-status.test.ts`「…prompt には区別の注記を足さない」→ 件数の欄そのものを無くしたため、欄が無いことを見る形に変更。
6. `src/__tests__/goal-task-pr-retry-operations.test.ts`「…work-log のエラー」→ 上流が通知の前に保存後のゴールを 1 回多く読むため、読み取りの回数を 2 → 3 に更新（直したのは数だけで、見る内容は変えていない）。

また `src/__tests__/worker-pool-local-resume-routing.test.ts` は上流の版（フォークの 5 本を含み、3 本を足したもの）に揃えました。そのうち「warns once」の試験は、上流で「いったん消したあともう一度警告する」期待に変わっており、その差だけは上流の挙動になっています。

## テスト結果（手元、macOS / Node 24）

- 型検査: `tsc -p tsconfig.json`・`tsconfig.tests.json`・`tsconfig.type-contracts.json` すべて 0 エラー
- `npm run build`: 成功
- `npm run lint`: 成功
- `npm run test:deepseek-harness:types` と `verify-deepseek-sdk-lock.mjs --pack`: 成功
- 単体: 16,099 件すべて成功（1 件は skip）
- 統合（light）: 6,925 件すべて成功（1 件は skip。managed SDK の依存を入れたあとで再実行して全緑）
- 競合を解いた関数の試験（`pr-status`・`system-pr-status`・`workspace-registry-*`・`workerPool`・`manager-notifications`・`merge-clone`・`debug` など）: 成功

## 取り込みで直した、フォーク側の追加の直し

上流の取り込みで `src/infra/config/global/workspaceRegistry.ts` などが daemon の到達範囲に入り、
`npm run lint` の「daemon で同期 fs を使わない」「MCP の関所を迂回しない」が落ちました。次のように直しています。

- `workspaceRegistry.ts` は `debug` ではなく `LogManager` の `warn` で記録する。
- `infra/goals/activity.ts` は `task/schema` を読まず、使う列だけの形を自前で持つ。
- `infra/providers/mock.ts` と `infra/config/traced/tracedConfigRuntimeBridge.ts` は barrel ではなく個別に読む。
- 上流 #2149 / #1767 で入った読取りを、approved reader の許可一覧へ辺単位で足す。

## 元帥への上申が必要な箇所

次の 2 点は、守りの仕組み（CI の証拠を採る条件）と秘密を伏せる仕組み（MCP の関所）に触れるため、**マージの前に元帥の判断が要ります**。

1. 上流 #2163 の fail-fast 除外を採らないという判断（上の「CI の証拠」）。上流の直しを戻す形になるため。
2. approved reader の許可一覧に 9 つの辺を足したこと（上流の新しい読取りを通すため）。辺の追加で関所を緩めていないか、独立した確認が要ります。

## 状態

- 競合なし・draft を外してレビュー可能な形にしています。
- マージはしません。必須 CI が緑・未解決 0・競合なし・直前の `integration/takt-mcp` の前進がない、を確かめたうえで中将が判断してください。
