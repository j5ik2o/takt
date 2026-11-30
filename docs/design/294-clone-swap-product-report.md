# 項目847 · #294 — 製品接続の報告

固定製品 `5b75571864c74caf42df34f4edc724fc18d2020a`（`j5ik2o/takt-294-clone-swap-prod`）の上で、設計 `158731fd70aa767306a741017c3fd41c6cfadf80` と独立報告 `report-v3.md` に沿って、クローン置換のゲートと prepared の証跡を製品へ接続した。retention-check の枝・他のツリー・共有 TAKT・実データ・GitHub には触れていない。push と投稿はしていない。

## 変更の要点

- **ゲート**（新規 `src/features/merge/clone-swap-gate.ts`）
  - キーは正規化したクローン親（設定 worktree ディレクトリまたは `takt-worktrees` / `.takt/worktrees` の境界）と保存時のクローン名。退避中で cwd が消えても同じキーになる。
  - ファイルロックは `.takt/pr-merge-clone-gates/<key>.lock`。取得は project 実行ロックの内側、goal / タスクストアのロックより先。
  - 同じ実行の再入は同じキーと所有トークン（鍵由来でプロセス外に漏れない）を渡したときだけ。最外だけが解放。別キーの取得は待たずに拒否。別プロセスの保持者は非待機では `busy`。
  - 実装中に、同一プロセスで一度解放した直後の再取得がファイルロックの再利用で二重に取れる不具合を見つけたので、ロックを取得時点の実ファイル（dev/ino/内容ハッシュ）で解放する口を `private-file-lock.ts` に足した。
- **入口の接続**
  - 直接 merge `executePrWorkflow`: 予定パスを副作用なしに確保 → 予定パスのゲート取得 → タスク作成（prepared のまま、従来どおり）→ 実行へリースを渡す。
  - manager の `enqueuePrMergeTask`: 予定パスのゲートの下でキュー登録し、書き込み後に解放。実行側は claim の前に保存パスのゲートを取り直す（`claimTasksWithGoalCompletions` と `executePersistedPrMergeTask`）。
  - `executePersistedPrMergeTask`: 保存パスが管理境界内ならゲート取得、リースがあれば同じゲートへ再入。recovery（置換ジャーナルの探索）は prepared/cwd の判定より前。保存スワップの操作 ID と prepared の不一致は状態を変えずに停止。
  - 一括 claim `claimTasksWithGoalCompletions`: 保存済み PR merge クローンが pending に居るときだけ非同期になり、クローンごとに非待機でゲートを取ってから store 更新。取れない候補は pending のまま失敗扱いにしない。`claimTasksForClaimedClones` は取得済みの名前・パス・トークンに claim を限定し、store 更新内で pending・PR・パス・prepared の組を再照合。
  - 名前指定 claim・setup 失敗の保存・provider preflight・runAllTasks の初期 preflight・起動時の中断整理（`failInterruptedTasksWithGoalEvents`, `watch`, ビルトインワーカ）・手動 retry の準備と永続化・自動再キュー・保持判定（`retireClone` の前にゲート）。
  - 表示だけの list と MCP の一括掃除の削除は、分類や削除マークより前にゲートを取り、取れなければ削除せず残す（`executeTaskDeletion`）。作業ツリー内の `takt list` は project 実行ロックを持たないため、ゲートを作れる場所でのみ動く（root が書けない場所では拒否して残す）。
- **prepared の証明**（`taskExecutionSchemas.ts`, `mapper.ts`, `taskLifecycleService.ts`, `runner.ts`）
  - 任意の `merge_clone_prepared_operation_id`（32桁 hex）を追加。旧レコードは欠落のまま読める。
  - `recordPrMergeClonePrepared(task, operation)`: 同一 store 更新で running 実行・PR・正規化パスを照合し、保存値が false/未設定か同じ操作の true のときだけ、true と操作 ID を一緒に書いて読み戻す。別実行・別 PR・別パス・別操作は上書きしない。通常の初回 clone は従来どおり操作 ID なしの true。
  - 置換は候補配置の後 `prepareIntent` を同期 → `recordPreparedForOperation` で同一更新保存 → 読み戻し → `preparedWritten`。確定は独立させ、完了記録（操作 ID）は backup を残すあいだ保持する。`PR_MERGE_CLONE_BACKUP_REMOVAL_ENABLED` は false のまま（自動削除なし）。
  - 保存値が別操作・操作 ID なしの true・ジャーナルの段階と配置の不一致なら、旧と候補をその場に残して停止。
- **置換証跡の探索の先行**: `preparePrMergeCloneReplacement` は保存スワップの整合とジャーナルを読み、その後ゲート下で判定する。`runPrMergeWorkflow` は直接入口・キュー入口とも、retry 中の保存スワップを再検査する（直接入口は prepared タスクのため置換経路に入らない）。

## 試験の結果

- 固定試験 `src/__tests__/merge-clone.integration.test.ts`（light IT 分類）: **136 件すべて通過**。元の 105 件を含み、#294 の製品故障注入 2 件を追加（prepared と操作 ID の同一保存・ジャーナル `parked` での停止と再検査）。元の試験名は 1 件も失っておらず、内容を変えたのは「未完成cloneに利用者の変更がある場合は再作成せず保持する」1 件だけ（原本と現行の `it` 名を集合で照合。現行の重複 0・元の重複 1 は元からの `describe` 名の重複）。
  - 既存試験のうち仕様が実際に変わった 3 件は期待を合わせた（`test-owner-process-identity` の回復順、`manager-task-events` の `listTaskStateItems` 回数、`task-finish-hook-notice` の直接 merge 経路）。他は足すだけで原本を変えていない。
- 関連 IT: `merge-clone.integration`, `merge-caccia`, `it-merge-workflow-execution`, `pr-merge-drivers.integration`, `merge-push.integration`, `it-goal-task-pr-retry`, `it-goal-task-claim`, `it-task-finish-hook`, `runtime-assignment-missing-goal-task.integration`, `it-mcp-task-cleanup`, `it-list-filtered-delete`, `task-finish-hook-notice` ほかで **1356+21 件通過**。
- 全単体: `npm test` **15578 件通過（0 失敗）**。
- 関連型: `npm run build` 成功、`tsc --noEmit`（本体・型契約・Test configs）、`eslint src/` 0 件。
- 既存対照: 固定コミット `5b75571864c74caf42df34f4edc724fc18d2020a` を隔離 worktree に置き、同じ `merge-clone.integration.test.ts`（**変更前の** 105 件）を同ツリーで実行して 105 件通過。原本は固定コミットのまま（枝 `j5ik2o/takt-294-clone-swap-prod` の親 `5b7557186`）で、新しいコミットには含めない。
- 全 IT 試行（`lightItTestGlobs` と `parallelIntegrationTestGlobs` の全体、除外はプロバイダ／デーモンのプロセス系）: **569 ファイル・15695 テスト通過（0 失敗）**。この環境で元から落ちる 2 件（`formalSpecVerifier.integration` の号令、`opencode-review-provider.integration` の setpgid 不可）と、直列では通るが並列負荷で落ちる試験は除外している。

## 処理の同期（設計境界の明示）

- ジャーナルの各記録は新規ファイルに書いて fsync → rename → 親ディレクトリ fsync。各 rename の前後に意図を永続化し、移動元・先の親を同期する（固定版の挙動を維持）。
- タスクストアの prepared は書込み完了とストアロックの取得・解放で境界をとり、直後に読み戻す。親ディレクトリの fsync は既存ストア API が保証しないため、ここでは「書き込み完了＋読み戻し」を境界とした。これは設計の「保証がなければ補う」に対する未達点。同様に、candidate の作業データの配置前 fsync は Git 側の挙動に委ねている。

## 故障注入 API（別候補の試験担当へ）

`src/features/merge/clone-swap-fault-injection.ts` は製品を再エクスポートするだけの入口。各試行は製品と同じ関数を呼ぶ。

- `acquireCloneGateForPath(project, clonePath, { nonBlocking?, timeoutMs?, lease? })` / `withCloneGate({ projectCwd, key, held?, nonBlocking?, timeoutMs? }, fn)` — 取得・待たない・再入（同じキーとトークン）・最外解放。
- `tryAcquireCloneGateFile(project, clonePath)` — 一括 claim の非待機取得（`acquired` / `busy`）。
- `acquireSavedPrMergeCloneGate(project, record)` — 保存タスク 1 件のゲート。`savedClonePrecheck` / `prMergeCloneHoldReason` / `readOpenSwapJournal` で prepared と操作 ID の不一致・進行中ジャーナルが先に止める。
- `isSavedSwapRecordConsistent`, `isSavedPrMergeTaskState`, `isQuietManagedClonePath`, `quietCloneGateKey` — 保存状態の判定と境界。
- `findOpenJournal`, `sameEvidence`, `unmatchedOldTags`, `protectedRefNames`, `PR_MERGE_CLONE_BACKUP_REMOVAL_ENABLED`（false）。
- prepared の保存・読み戻しは `TaskRunner.recordPrMergeClonePreparedForOperation(task, { operationId, prNumber, cwd, executionId? })` と `readPrMergeCloneSwapRecord(task)`。

## 設計判断が必要な点（報告）

1. **直接入口のタスク作成と置換**: 固定版の `executePrWorkflow` はタスクを最初から prepared（`merge_clone_prepared: true`）で作るため、置換経路（`!isRetry && existsSync(cwd)`）は直接入口では到達しない。固定試験 105 件にはこの分岐を直接入口から通し、候補検証なしで作り直す期待があった。製品では直接入口が置換経路に入らない形を保ち、置換は保存タスクの retry 経由（候補検証つき）でのみ行う。直接入口にも置換を認めるかは、設計の入口表と `merge_until` の扱いを含めて判断が必要。
2. **新規 `takt merge` の計画取得失敗**: 固定版は PR 情報の取得と予定パスの割り当てを、タスク作成と同じ関数で行っていた。今回これを副作用なしの計画に分けた。計画取得（`fetchPrDetails` 等）で失敗しても、ゲート取得前に止まるのでタスクは作られない。入口が成功してからクローン作成に失敗する場合は従来どおり running のタスクが失敗として保存される。
3. **ジャーナルの自動回復と確定段階**: 設計の回復表は退避済みの復元・候補掃除・確定（`committed`）を独立段階として求めるが、固定版は `preparedWritten` の直後に `done` を書いて閉じる。今回は固定版の段階を保ち、完了記録（操作 ID）だけを残した。回復表の自動再開を製品に入れるなら、ジャーナル記録の追加と、停止点ごとの故障注入が先。

## 既存試験で内容を変えた箇所（ファイルと理由）

固定試験の原本は `ed4801b6` / 親 `5b7557186` のまま。次の既存試験は、ゲート導入で実際に変わった契約に合わせて期待を直した。試験名は消していない。

| ファイル | 変えた試験 | 理由 |
| --- | --- | --- |
| `src/__tests__/merge-clone.integration.test.ts` | 「未完成cloneに利用者の変更がある場合は再作成せず保持する」 | ゲート下で置換が失敗すると、試行は拒否ではなく失敗結果（`success: false`）で保存される。ユーザーのファイルは従来どおり残る。 |
| `src/__tests__/manager-task-events.test.ts` | 「publishes task setup failures once…」ほか claim／回復の試験 | 保存済み PR merge クローンを含む claim は非同期になり、ゲート下で保存名だけを claim する。回復はまずスナップショットを読み、ゲート下で保存する試験用の差し込みに合わせた。 |
| `src/__tests__/claim-lock-release.pbt.test.ts` | PBT 1・4 | claim が非同期になったため fast-check の性質を async にし、claim 種別は 1 種に固定（merge クローンは非同期経路）。回復の保存は対象名を渡す口に合わせた。 |
| `src/__tests__/it-goal-task-claim.test.ts` | claim を await する 8 件 | claim が同期または Promise を返す契約になり、同期経路の拒否はそのまま、非同期経路は rejection で観測する。 |
| `src/__tests__/it-task-finish-hook.test.ts`, `pending-goal-completion-resend.test.ts`, `runtime-assignment-missing-goal-task.integration.test.ts` | claim 呼び出しの await 化 | 非同期 claim を待って返り値を読む。 |
| `src/__tests__/task-owner-process-identity.test.ts` | 回復の順序・同時変更の 5 件 | 回復はスナップショット→ゲート下で再読→保存の順になり、書込みは 1 回のまま。 |
| `src/__tests__/task-finish-hook-notice.test.ts` | 直接 `takt merge` の却下 hook（12） | 直接入口は予定パスのゲートを先に取り、タスクは prepared で作るため置換経路に入らない。クローンは作られず、失敗は保存され、hook の却下は 1 回報告される。 |

## 確認した限界と申し送り

1. **prepared の親 fsync 未達**: 上記のとおり、ストア API は親ディレクトリの fsync を保証しない。
2. **root が書けない場所**: ゲートファイルを作れない場所では、直接 merge はタスクを作らずに停止し、一括 claim と retry は失敗扱いにしない。作業ツリー内 `takt list` の削除はゲートを作れる場所でのみ動く。
3. **ジャーナルからの自動回復（退避済みの復元・候補掃除）は未実装**: recovery はジャーナルと段階を読んで旧・候補を保全して停止するところまで。設計の回復表の各行は、別候補の試験で実際の停止点を注入して確認する必要がある。
4. **確定段階の独立記録も未実装**: `preparedWritten` の後に `done` を書き、ジャーナルを外す固定版の形を維持した（完了記録は操作 ID で残る）。設計の `confirm` / `committed` を分ける場合は、ジャーナルと保存の対応表を先に更新する。
5. **prepared 値の移管**: 再起動後に新しい実行が書き手になる場合の移管記録は未実装。別実行 ID の true・別操作の true は上書きせず保全して停止する。
6. **リースの同一性**: リースを渡す再入は、同じプロセス内でそのゲートを実際に保持していることを確認する。実行 ID との結び付けは `recordPrMergeClonePreparedForOperation` の照合で行う。

## 固定コミットと枝

- 製品の入力: `5b75571864c74caf42df34f4edc724fc18d2020a`。枝 `j5ik2o/takt-294-clone-swap-prod` は、この入力を親に持つ次の 2 コミットと、その先端の報告書のコミットからなる（報告書のコミットは `git log --oneline -1 -- docs/design/294-clone-swap-product-report.md` で示す）。
  - `12de984b3183b755a539f5812ea31d6d5faa84cf` feat(merge): 製品と分類配線（27 ファイル）
  - `36f9f9fbbee65b672a7e9437e42f445beafd854d` test(merge): 固定試験の調整と 5 件の新規試験（14 ファイル）
- 固定試験の原本: `ed4801b6bbdfc5b2c1a6382cbef4984fd1bd92bf`（`5b7557186` の親、`takt-294-retention-check` の HEAD と同 SHA）。当該枝とツリーは読取りのみ。
