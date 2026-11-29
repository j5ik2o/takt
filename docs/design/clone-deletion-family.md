# 作業用クローンの削除の族：clone.ts の `retireClone` を唯一の関所にし、関所は消さない（#284。#230・#269・#270・#271・#272・#281・#282）

- 根の issue：#284。対象：#230・#269・#270・#271・#272・#281・#282。中1件：#230 の残す側の返事 `worktreeKept.path` が後続のクローンを指す（272-outside-repro.md の件1の「別に見つかったこと」）
- 木：統合ブランチ integration/takt-mcp の `54b2f0c13`（`512929bff` の子孫）。行番号はこの木のもの。`512929bff` から `54b2f0c13` までに、この設計に関わるディレクトリ（`src/features/{mcp,merge,tasks,workerPool,web-ui}`、`src/infra/{task,goals}`、`src/core/worker-pool`）で変わったのは7ファイルである。単独の質問の許可範囲の4ファイル（`standaloneInquiryScope.ts`、`standaloneInquiryOperations.ts`、`inquiry-files.ts`、`standalone-inquiries.ts`）と `gitRepositoryDirectory.ts` の追加のほかに、`src/features/mcp/server.ts`（358-370行の3行の置き換え）と `src/features/mcp/schemas.ts`（1行の置き換え）がある。どれも行の数を変えない置き換えか、削除の道の外のファイルなので、この設計が引く行番号は `512929bff` と同じである。`src/infra/config/` は #230 の `15f3413e9` でも `managerConfig.ts` の1行しか変わらないので、3節の行番号は両方の木で同じである
- 取り込む元（枝は変えていない）：#230 は枝 j5ik2o/takt-226-230-design の `15f3413e9`（設計 `docs/design/issue-226-230-manager-merge-safety.md` と、red の T1〜T13、muse の本番の直し）。#272 は枝 j5ik2o/takt-272-design の `a485fc520`（設計 `docs/design/issue-272-cleanup-kept-clones.md`、red の R1〜R23 と muse の M1〜M7 の表。本番の直しは無い）
- 決め：元帥の 11/29 の決め（A）。関所の `retireClone` は「消す」を一切返さない。`preserve_goal_worktree: false` を明示した取り込みでもクローンを残す。消すのは利用者の手だけで、安全に消す道は [#279](https://github.com/j5ik2o/takt/issues/279) で作る。#230 の「数えずに残す」と #272 の「片付けの道具は一切消さない」をそのまま引き継ぐ
- 前の版（`36277894f`）からの直し：敵対的な読み（clone-family-adversarial-read.md。重10・中6・軽1）を受けて、明示の false で消す道を外した。読みの指摘ごとの扱いは5節に1件1行で書いた
- Quint：採らない。予約・排他・世代の遷移を入れない（「Quint」の節）

## 結論

作業用クローンを消す道は、今は少なくとも9つの入口に散っていて、それぞれが別の確認（置き場の境界だけ、`hasUnpublishedPrWork` だけ、何も見ない）をしてから `rmSync` か `cleanupOrphanedClone` を呼ぶ。直すたびに別の入口で同じ穴が見つかったのは、この散らばりが根だからである（#284）。

この設計では、`src/infra/task/clone.ts` に `retireClone` を1つ置き、タスクの作業用クローンを手放すすべての道をそこへ通す。`retireClone` は同期の関数で、Git を呼ばず、待たず、例外を投げず、何も消さない。タスクの記録の `worktree_path` を持ち主の主張とし、枝名の clone meta はその照合にだけ使う。結果は「残した（場所を確かめた）」「残した（場所を確かめられない）」「所有が分からないので残した」と「何も無い」の4つだけで、「消した」は型に無い。

前の版は、取り込みで `preserve_goal_worktree: false` を明示したときだけ、所有と境界を確かめてから消すとしていた。読みで、消す道を残す限り、持ち主・実体・使用中・実行の世代を全部確かめる必要があり、そのたびに穴が出ることが分かった（重1〜5）。そこで、明示の false でも消さない。設定を黙って無視しないように、設定ファイルを読み込むときに、ファイルごとに1回だけ警告を出す（3節）。これで #281（meta をたどって別のタスクのクローンを消す）と、重1〜5 の削除はどれも起きなくなる。

`cleanupOrphanedClone` は呼び出し元が無くなるので消す。`removeClone` は clone.ts の private の小さな関数1つに縮め、作ったばかりのクローンを捨てる3か所だけから呼ぶ。関所を通らない再帰の削除は、ESLint の独自の規則で見つける。許可の単位はファイルでなく、ファイルとそれを囲む名前つきの関数と件数の組にする（4節）。

遠隔の worker（#271）は、同じ「残す」の判定を worker の上で行い、残したことを ack で返す。Web UI（#282）は、クローンを関所に通して残し、中央の run のレポートも消さない。PR は3つに分ける。1つ目に、関所、警告、lint、#230・#272・#270・#269・#281 と中1件を入れる。2つ目が #271、3つ目が #282 で、1つ目の後は間を空けずに続けて出す。1つ目の時点では遠隔と Web UI がまだ消すので、そのことを変更履歴に書く（11節）。その次に #279 を置く（10節）。

## 1. 関所の一覧：作業用クローンと、その中の成果物・run の記録を消す道

`src/` を `rmSync(`、`rm(`、`rmdirSync`、`rimraf`、`rm -rf`、`removeClone(`、`cleanupOrphanedClone(`、`promises.rm` で grep し、`.sh`（`src/core/runtime/presets/`）、`.mjs`、`execFile('rm', …)`、rename で外へ移してから消す形、`git clean`・`reset --hard`・`git remote remove` も見た。作業用クローン、その中の成果物、run の記録、クローンの中の Git の記録に届くものを1件1行にした。provider の一時ディレクトリ、設定の書き出し、パッケージの入れ替えなど、クローンに届かない再帰の削除は表に入れず、4節の許可の一覧に入れる。

`rimraf` と、子プロセスでの `rm` は `src/` に無かった。`reset --hard`（`clone.ts:225,357`）は、同じ呼び出しで作ったばかりのクローンにだけ流れる。

「直した後」の列の「関所の外、別 issue で扱う」は、この設計では変えず、統合ブランチの先端で再現してから別の issue にし、#284 につなぐ道である（12節に案）。

| # | 入口 | 呼ぶ関数 | 今の確認 | 消すもの | issue | 直した後 |
|---|---|---|---|---|---|---|
| 1 | `takt_merge_goal_task`（`preserve_goal_worktree: false`、取り込んだ道と取り込み済みの道） | `goalIntegrationOperations.ts:13-14` → `integration.ts:49-63,76-79,93` → `cleanupOrphanedClone`（`clone.ts:451-481`） | タスクが pending・running でないこと。meta の指す先が置き場の中であること。記録の `worktree_path` との一致は見ない | meta が指すディレクトリ（別のタスクのクローンでも消える）と meta | #230（明示の false）、#281 | `retireClone`。消さない。設定の読み込みで警告を出す（3節） |
| 2 | `takt_merge_goal_task`（既定。#230 の `15f3413e9` の残す側） | `integration.ts` の `keptCloneOutcome` → `inspectKeptCloneLocation(projectDir, branch)` | meta の指す先の境界と名前。記録は見ない | 消さない。返事・作業記録・通知に meta の指す先を書く | 中1件 | `retireClone`。場所は記録の `worktree_path` から取る |
| 3 | `takt_remove_goal_task`（通常のタスク） | `goalTaskRemovalOperations.ts:59` → `deleteTaskResources`（`taskDeleteActions.ts:43-49`）→ `deleteBranch`（`taskBranchLifecycleActions.ts:136-213`）の 144行 `rmSync(worktreePath)` | 結果があるときだけ SHA がゴールに入っているか（35-43行）。結果の無い failed は何も見ない。境界も見ない | 記録の `worktree_path` | #272、#270 | `retireClone` |
| 4 | 同じ、続けて | `deleteBranch` の 156行 `cleanupOrphanedClone` | meta の指す先が置き場の中か | meta が指す別のディレクトリと meta | #270 | 呼ばない。3 の `retireClone` が meta を照合だけに使う |
| 5 | 同じ、記録に `worktree_path` が無いタスク（遠隔のタスクの手元の分を含む） | `deleteBranch` の 197行 `cleanupOrphanedClone` | meta の指す先が置き場の中か | meta が指すディレクトリと meta | #270、#272 | `retireClone`。meta だけが指すクローンは「所有が分からない」 |
| 6 | `takt_remove_goal_task`（PR のマージ用のタスク） | `cleanupBranchIfPresent`（`taskDeleteActions.ts:19-41`）の 31行 `rmSync` | `assertReusableWorktreePath`（境界だけ）。MCP からは `hasUnpublishedPrWork`（27-34行。ignore と stash は見ない） | 記録の `worktree_path` | #272 | `retireClone`。`lstatSync` と `assertReusableWorktreePath` は今のまま残す |
| 7 | `takt_remove_goal_task`（遠隔に割り当てたタスク） | `deleteRemoteTask`（`taskDeletionService.ts:51-66`）→ `remoteWorkerRuntime.ts:76-82` の `workspace remove` → worker の `remoteWorker.ts:110-121` → `remoteTaskExecutor.ts:31-35` `rm(root)` | 何も見ない。予約と ack だけ | worker の `worker-executions/<id>` 全体（クローンと試行の入力・制御・一時の置き場） | #271 | worker が `retireWorkerWorkspace` を呼び、残したことを ack で返す（PR-2）。PR-1 の間は台帳 |
| 8 | `takt_cleanup_tasks`（`all` の組） | `taskCleanupOperations.ts:11-28` → `executeTaskDeletion`（`taskDeleteExecution.ts:10-18`）→ 3〜6 | 何も見ない | 3〜6 と同じ | #272 | 3〜6 と同じ |
| 9 | `takt list` の削除（対話の `deleteTaskByKind`・`deleteConfirmedTasks`、非対話の `--action delete --yes`） | `taskDeleteActions.ts:51-123`、`listNonInteractive.ts:96` → 3〜6 | 何も見ない。確認は `Delete <kind> task "<name>"?` だけ | 3〜6 と同じ | #272 | 3〜6 と同じ |
| 10 | `takt list` の merge（対話の `index.ts:364,430`、非対話の `listNonInteractive.ts:171`） | `mergeBranch`（`taskBranchLifecycleActions.ts:82-132`）の 120行 `cleanupOrphanedClone` | meta の指す先が置き場の中か | meta が指すディレクトリと meta | #272 | `retireClone` |
| 11 | PR のマージ用のタスクの成功（`takt_merge_goal_pr` → daemon のキュー、`takt merge`） | `executePersistedPrMergeTask`（`merge/index.ts:224-236`）の 229行 `rmSync`、続けて `clearCompletedPrMergeWorktree` | `assertReusableWorktreePath` と `hasUnpublishedPrWork`（ignore と stash は見ない）。終了フックより前に消す（`taskExecution.ts:126-129`） | 記録の `worktree_path`（ignore された成果物と stash も） | #269 | `retireClone`。`worktree_path` も残すので、終了フックがクローンを読める |
| 12 | PR のマージ用のタスクの準備のやり直し（準備が済んでいないクローン） | `runPrMergeWorkflow`（`merge/index.ts:296-325`）の 324行 `rmSync` | 変更、ignore されたファイル、`MERGE_HEAD`、手元のコミット、Git の外のファイルが無いこと。stash と HEAD 以外の ref は見ない | 準備の途中で止まったクローン（stash と別の ref も） | 無い | **関所の外、別 issue で扱う**（重6）。PR-1 では変えず、許可の一覧に関数の単位で置く |
| 13 | Web UI の delete と merge（中央の実行） | `task-actions.ts:700-718,885-894` → `cleanupCentralResources`（同 545-566）の 561行 `rm(worktreePath)` と 563行 `removeCloneMeta` | 中央の所有の確認（`assertCentralWorktreeOwnership`）と枝の確認 | 中央の置き場のクローンと中央の meta、`branch -D` | #282、#284 | `retireClone`（中央の置き場と meta の置き場を渡す）。meta も残す（PR-3）。PR-1・PR-2 の間は台帳 |
| 14 | 同じ、続けて | `CentralTaskRepository.deleteTask`（`centralStateRepository.ts:1748-1779`）の 1775行 `rm(runPath)` | `runsDirectory` の中か | `task.runIds` の run のディレクトリ（レポートは中央にだけある） | #282 | 消さない。run の削除の繰り返しを外す（PR-3）。クローンではないので関所には入れない（2.7節） |
| 15 | クローンの作成の失敗（`createSharedClone`・`createSharedCloneAbortable`） | `clone.ts:252,394` の `this.removeClone` | 同じ呼び出しで作ったパス | 作りかけのクローン | 無い | clone.ts の private の `removeFreshCloneTree` を呼ぶ。同一性の保証は別 issue（12節4） |
| 16 | 作成の直後の `onCloneCreated` のコールバックの失敗 | `resolveTask.ts:384` の `removeClone(result.path)` と 385行 `removeCloneMeta` | 同じ呼び出しで作った結果 | 作ったばかりのクローンと meta | 無い | clone.ts の `discardFreshClone(defaultCwd, result)` を呼ぶ。`createSharedClone*` だけが返す型を受ける（2.6節）。同一性の保証は別 issue（12節4） |
| 17 | 作り直しの前の後始末 | `clone-exec.ts:131-147,323-335,547-563` の `cleanupPartialClone` | 作る前の宛先が、無い（`ENOENT`）か空のディレクトリだったこと（`destinationHasContent` が false） | 同じ呼び出しが作り始めた宛先。前から空のディレクトリがあったときはそれも | 無い | 許可の一覧に関数の単位で置く。前からあった空のディレクトリも消すことは台帳（中5） |
| 18 | system の PR の同期 | `system-pr-sync-worktree.ts:31,83` の `removeClone` | 同じ処理で作った一時のクローン | 一時のクローン | 無い | `discardFreshClone` を通せないので（`cloneAndIsolate` を直に呼ぶ）、自分の小さな削除の関数を持ち、許可の一覧に関数の単位で置く |
| 19 | Caccia の一時のクローン | `caccia/index.ts:47-92,334-385` | OS の一時ディレクトリに `mkdtemp` で作った物 | 一時のクローン（エージェントの出力も含む）。push の後だけでなく、初期化の失敗と終了のときにも消す | 無い | 許可の一覧。台帳に、失敗と強制終了でも消すことを書く |
| 20 | ゴールの合流の一時の置き場 | `merge-git.ts:64-65` | 同じ処理で作った一時の置き場 | 一時の置き場 | 無い | 許可の一覧 |
| 21 | 再実行の準備の `.takt` の同期 | `taskRetryPreparation.ts:82-91` → `projectLocalTaktSync.ts:45,331-365` | プロジェクトに無い資源 | クローンの `.takt` の `workflows`・`facets`・`steps`・`quality-gates`（`logs` を含む）・`config.yaml`。両方にある資源でも、クローンにだけある項目 | 無い（230-otherpaths-repro.md の件4c） | **関所の外、別 issue で扱う**（重7）。PR-1 では変えず、許可の一覧に関数の単位で置く |
| 22 | run の文脈の書き出しの失敗 | `taskSpecContext.ts:101-124,140-159`、`goalSpecificationContext.ts:33` | 同じ処理で作ったディレクトリと見なす。再帰の `mkdir` なので、作ったかどうかは見ていない | クローンの中の `.takt/runs/<slug>/context/...` の作りかけ | 無い | 許可の一覧。作った範囲を確かめないことは台帳（中5） |
| 23 | ゴールの削除 | `infra/goals/store.ts:130-145`（`.takt/tmp/deleted-goals/` へ rename してから消す） | ゴールの錠の中 | ゴールのファイル。タスクの記録とクローンには触れない | 無い | 許可の一覧。rename の形は lint に見えない（4.3節） |
| 24 | `takt list` の pull（対話の `index.ts:357-358,423-424`、Web UI の `task-actions.ts:869`） | `taskPullAction.ts:42-70,83-93` が一時の `origin` を足し、`finally` で `git remote remove origin` | 何も見ない。追加に失敗しても外す | クローンにもとからあった `origin` の設定と `refs/remotes/origin/*`（追跡の ref が唯一の参照なら、その履歴） | 無い | **関所の外、別 issue で扱う**（重10）。Git の操作なので lint にも見えない |

表は24行で、作業用クローンかその中身、run の記録、クローンの中の Git の記録に届く道が19行（1〜14、21・22・24、作成の失敗の15・16）、関所の外の一時の物が5行（17〜20、23）である。この族の issue が当たるのは 1〜11・13・14 の13行で、関所の外で別の issue にするのが 12・21・24 の3行である。15・16 の同一性の保証も別の issue（12節4）で扱う。

表に入れなかった、クローンの中の Git の書き換えとタスクの記録の削除は次のとおりである。どれも、この設計では変えない。

- `takt list` の sync の失敗の後の `git merge --abort`（`taskSyncAction.ts:84-119,136-147`、`merge/retry-sync.ts:49-77`）。失敗した同期の分だけを巻き戻す道で、既にあった成果物を失う形は確かめていない
- 新しいクローンの `origin` の削除と、強制の fetch による ref の更新（`clone-exec.ts:184-213,352,587`）。作ったばかりのクローンの初期化である
- クローンの場所で決まるセッションのファイルの削除と、プロジェクト側の `git branch -d/-D`（`taskBranchLifecycleActions.ts:107,148-151,158-197`、`task-actions.ts:563-565,652-669`）。#272 の 3.2節のとおり今のまま。Web UI の `branch -D` が、クローンに無いプロジェクト側の唯一の履歴を消す形は範囲の外である
- ゴールを消すときに、完了したタスクの記録をまとめて外す道（`taskDeletionService.ts:111-120`、`runner.ts:254-255`）。クローンと run は消さないが、残したクローンへの索引は消える（台帳の「場所をたどれない」の行）

## 2. 唯一の関所の形

### 2.1 置き場所と型

`src/infra/task/clone.ts` に、次の型と関数を置く。

```ts
export interface CloneRetirementRequest {
  readonly projectDir: string;
  /** 手放すタスクの記録。呼び出し側が、外す・取り込む記録そのものを渡す */
  readonly task: { readonly name: string; readonly branch?: string; readonly worktreePath?: string };
  /** Web UI の中央の実行だけが渡す。省くと CloneManager.resolveCloneBaseDir と既定の meta の置き場 */
  readonly placement?: { readonly cloneBaseDir: string; readonly metadataDirectory: string };
}

export type CloneRetirement =
  | { readonly outcome: 'none' }
  | { readonly outcome: 'kept';
      readonly location: { readonly verified: true; readonly path: string; readonly name: string } | { readonly verified: false } }
  | { readonly outcome: 'kept-ownership-unknown' };

export function retireClone(request: CloneRetirementRequest): CloneRetirement;
```

前の版の `CloneRemovalPolicy`、`policy`、`removed`、`removalFailed`、`discarded-with-approval` は入れない。どの呼び出し側も、消えた場合の分岐を持たない。「人が破棄を承認した」は #279 で、承認を何で表すかと、それを返す処理と一緒に入れる。成功の分岐を先に置くと、まだ定義していない承認を誤って成功として扱う道ができるからである（読みの上げる点11への反対の読み）。

`retireClone` の中で、ファイルやディレクトリを消す呼び出しは0本にする。`fs.rmSync`・`fs.rm`・`unlinkSync` も、`removeFreshCloneTree` も、`removeCloneMeta` も呼ばない。4.2節の規則の5で、`retireClone` と `retireWorkerWorkspace` の中のこれらの呼び出しを、再帰かどうかによらず報告する。G1 は、どの判定の後も置き場と meta の置き場の中身が呼ぶ前と同じことを見て、規則に見えない形（別の関数を経て消すなど）も落とす。

clone.ts の今の削除と、直した後の形は次のとおりである（`54b2f0c13` を grep した）。

- 再帰の削除は `clone.ts:435`（`removeClone` の中の `fs.rmSync`）の1本だけである。呼ばれるのは、作成の失敗（252・394行）、`cleanupOrphanedClone`（477行）、export の `removeClone`（502行。呼び出し元は `resolveTask.ts:384` と `system-pr-sync-worktree.ts:31,83`）である
- `cleanupOrphanedClone`（451-481行、export は 514-521行）は、呼び出し元（`integration.ts:58`、`taskBranchLifecycleActions.ts:120,156,197`）を全部外すので、関数ごと消す
- `removeClone` は export を外し、`removeFreshCloneTree(clonePath)` という private の小さな関数に名前を変える。中身は 435行の `fs.rmSync` とログだけで、呼ぶのは `createSharedClone` の失敗（252行）、`createSharedCloneAbortable` の失敗（394行）、`discardFreshClone` の3か所だけである。clone.ts に残る再帰の削除は、この関数の中の1本になる
- `removeCloneMeta`（`clone-meta.ts:65-70` の `unlinkSync`、clone.ts の 447行と 510行の包み）は、PR-1 では `discardFreshClone` と Web UI の `task-actions.ts:563` から呼ぶ。Web UI は PR-1 では変えないので、export は PR-1 では残し、563行の呼び出しを外す PR-3 で外す（2.7節）

### 2.2 判定の順

`retireClone` は、1回の同期の呼び出しの中で、次の順に判定する。途中で Git は呼ばず、await もしない。

1. **持ち主の主張を読む。** 記録の `worktreePath` が空でない文字列でなければ、枝名の meta を読む。meta が指す先に何かがあれば `kept-ownership-unknown`、無ければ `none` を返す。記録の無い場所を自分の物とは扱わない
2. **場所があるかを見る。** 記録のパスを `lstatSync` する。`ENOENT` なら `none`（利用者が手で消した後など）。ほかの失敗は「場所を確かめられない」として 4 へ進む
3. **所有を照合する。** 次のどれかが言えれば `kept-ownership-unknown` を返す
   - 枝名の meta があり、その実パスが記録の実パスと違う（#281 の形。meta は後続のクローン B を指している）
   - `tasks.yaml` に、名前の違う別の記録で、`worktree_path` の実パスが同じものがある
   - `tasks.yaml` が読めない、または形が壊れている（照合ができないので所有が分からない側にする）

   meta が無いとき、または壊れていて読めないときは、照合の材料が無いだけとして、記録だけで 4 へ進む。#272 の `inspectKeptClone` は記録だけを見る形で、R1〜R23 の前準備にも meta を置かないものがあるので、その期待を変えない。消す道が無いので、ここで間違えても消える物は無く、場所の行に記録のパスが出るだけである（台帳の「古い記録のパス」の行）。

   `placement` を渡す Web UI の中央の実行では、ほかの記録はプロジェクトの `tasks.yaml` でなく中央の台帳にあり、台帳を読む処理は非同期である。そこで、中央では「別の記録」の照合を行わず、中央の meta の置き場の meta と、中央の所有の確認（`assertCentralWorktreeOwnership`）が先に済んでいることだけを使う
4. **場所を確かめる。** #230 の M5（`inspectKeptCloneLocation`）の5つの確認を使う。入力は meta でなく記録のパスにする
   - 境界：置き場（`placement.cloneBaseDir` か `CloneManager.resolveCloneBaseDir`）の実パスの中にあり、置き場そのものでなく、実パスがディレクトリであること（M5 の1〜4）
   - 名前：置き場からの相対パスが `[A-Za-z0-9._-]` の1〜128字の1つの名前であること（M5 の5）

   両方を満たせば「確かめた」、どちらかを満たさなければ「確かめられない」として `kept` を返す

中身は数えない。Git に保存されていない物を数える形は、#230 の d4199fe69 への読みで数え落としと、数えた物と消す物のずれが出たので戻さない。消さないので、中身で何かを決める場面も無い。`hasUnpublishedPrWork` も、この判定には使わない。

### 2.3 結果の区別と、出す先

場所を出す条件と、出さない物（ファイル名、件数、Git の出力、例外の文）は、#272 の 3.3節と R8〜R11 のとおりに保つ。

| 結果 | 意味 | MCP の返事 | 作業記録・通知・端末 |
|---|---|---|---|
| `none` | 記録の場所に何も無い | 何も足さない | 何も足さない |
| `kept`（確かめた） | 残した。場所は置き場の中の、このタスクの物 | `worktreeKept: { path }`（実パス） | 置き場の中のディレクトリ名（作業記録・通知）か実パス（端末と片付けの返事）を書く |
| `kept`（確かめられない） | 残した。場所を書けない | `worktreeKept: { pathUnverified: true }` | 場所を書かずに、残したことだけを書く |
| `kept-ownership-unknown` | このタスクの物だと言えないので残した。meta が別の場所を指す、別の記録が同じ場所を指す、など | `worktreeKept: { pathUnverified: true, ownershipUnverified: true }` | 場所を書かず、持ち主を確かめられなかったことを書く。meta が指す別のクローンの名前も書かない |

取り込みの返事の `cleanupWarning`（`integration.ts:60-61`。`meta.clonePath` と例外の文をそのまま返していた）は、消す処理が無くなるので返さない。明示の false を書いた利用者では返事の形が変わるので、変更履歴に書く（11節）。

### 2.4 #230・#272 の決めとの関係

- `preserve_goal_worktree` の値は、取り込みの動きに使わない。#230 の M1（`managerConfig.ts:30` の `?? true`）は、`resolveManagerConfig` の戻り値から `preserveGoalWorktree` ごと外す形に組み直す（3.4節）
- 片付けの道具（#272 の3つの道）は残すだけ。`--delete-worktree` も2つ目の確認も作らない
- clone meta には、`discardFreshClone` のほかは触れない（#272 の 3.2節）。片付けで記録を外した後も meta は残る。残った meta は 2.2節の3で「別の記録」としては数えない（記録が無いので）。meta が残っていても、記録の `worktree_path` が別の場所を指す新しいタスクでは、meta の不一致として `kept-ownership-unknown` になる
- セッションのファイル（`.takt/worktree-sessions/`）と枝の扱いは #272 の 3.2節のまま

### 2.5 入口ごとの呼び方

| 入口（1節の #） | 渡す記録 | 結果の使い道 |
|---|---|---|
| 1・2 取り込み | 取り込むタスクの記録（`integrateGoalTask` が読む `task`）。設定の値によらない | #230 の `worktreeKept`、作業記録、通知（7節） |
| 3〜6・8・9 片付け | `deleteTaskResources` が外す記録（`TaskListItem`） | #272 の `worktreeKept`・`keptCloneNotes`、`takt list` の表示 |
| 10 `takt list` の merge | merge する記録 | #272 の場所の行と4行 |
| 11 PR のマージ用のタスクの成功 | 完了を保存した記録 | `takt merge` の端末に場所の行。キューの実行ではログだけ |
| 13 Web UI | 中央の記録。`placement` に中央の置き場と meta の置き場 | Web UI の決まった文（7節） |
| 7 遠隔 | 関所ではなく worker の `retireWorkerWorkspace`（2.8節） | ack と返事 |

取り込みでは、#230 の `keptCloneOutcome` と同じく、取り込みの最後にタスクを読み直し、pending・running なら `retireClone` を呼ばずに何も足さない。取り込んだ道では `mergeGoalBranch` の後、`store.update` の前に1回だけ呼び、その結果で作業記録の一文と通知を組む。取り込み済みの道でも1回だけ呼び、返事にだけ使う。作業記録の保存に失敗しても、消す処理が無いのでクローンは残る。

#272 の設計の `inspectKeptClone(projectDir, task)` は `retireClone` に置き換わる。1件につき1回、記録を外す前に、外すのと同じ記録で呼び、その結果を作業記録・返事・表示に使う、という #272 の 3.6節の決めはそのまま使う。`deleteBranch`・`mergeBranch`・`cleanupBranchIfPresent` からは、消す呼び出しを外し、代わりに呼び出し側が `retireClone` を1回呼ぶ。

### 2.6 タスクのクローンでない削除

`retireClone` には入れない。

- 同期・非同期の作成失敗とコールバック失敗の3経路とも、既存の削除条件と順序を保つ。同一性の保証は12節の別 issue で扱う。作成の失敗（1節の15）は、clone.ts の中で `removeFreshCloneTree` を呼ぶ
- 作成の直後の `onCloneCreated` のコールバックの失敗（16）は、clone.ts に置く `discardFreshClone(defaultCwd: string, result: FreshClone)` を呼ぶ。`FreshClone` は、`createSharedClone`・`createSharedCloneAbortable` の戻り値にだけ付く branded type（区別のための目印の型）で、ほかの場所からは作れない。`discardFreshClone` は `removeFreshCloneTree(result.path)` を呼び、従来どおり `removeCloneMeta(defaultCwd, result.branch)` で meta を外す（呼び出し元から defaultCwd を渡す）。作ってからコールバックが失敗するまでの間に、別のプロセスがそのパスを別の物に入れ替えた場合は見分けられない（台帳）
- 12・21 は、関所の外で別の issue にする（12節）。PR-1 では今のまま、許可の一覧に関数の単位で置く
- 17〜20・22・23 は、lint の許可の一覧に理由と一緒に置く。17 と 22 が作った範囲を確かめないことは台帳に書く（中5）

### 2.7 中央の run のレポートとクローン（#282）

中央の `runs/<runId>/` はクローンの外にあり、clone.ts の関所は持てない。そこで PR-3 で次のようにする。

- `CentralTaskRepository.deleteTask` から run のディレクトリを消す繰り返し（`centralStateRepository.ts:1769-1776`）を外し、Web UI の delete と merge のどちらでも run を残す
- `cleanupCentralResources`（`task-actions.ts:545-566`）から 561行の `rm(worktreePath)` と 563行の `removeCloneMeta` を外し、`retireClone`（中央の置き場と meta の置き場）を呼ぶ。中央の meta は、残したクローンをたどる索引なので残す
- `branch -D`（564-565行）とタスクの記録の削除は今のまま
- 守るのは、消す処理そのものが無いことと、4節の lint（`task-actions.ts` と `centralStateRepository.ts` を許可の一覧から外すので、再帰の削除を書き戻すと報告される）である

delete も残すので、今の確認の文（「所有成果物を削除」）と既存の試験 `web-ui.integration.test.ts:2743-2761` の期待は変わる。消した後の Web UI の表示は、7.2節の確認の文と、成功の後の一覧からタスクが消えることだけで、残した場所は出さない。中央の置き場の場所は、利用者が `takt list` を中央の置き場について使うか、置き場を直に見て探す（台帳の「場所をたどれない」の行）。

### 2.8 遠隔の worker（#271）

worker の上で、関所と同じ「残す」の判定を行ってから ack する。

- clone.ts に `retireWorkerWorkspace(workspaceRoot: string): 'kept' | 'none'` を置く。中身を読まず、消さない。`lstat` で有無だけを見る。`ENOENT` 以外の失敗は例外にする（下の失敗の返事になる）
- `remoteTaskExecutor.ts:31-35` の `operation === 'remove'` は、`rm(root)` の代わりにこれを呼ぶ
- worker から daemon への返事（`remoteProtocol.ts:55-56` の `workspace`）は、成功と失敗を型で分ける。`retirement: z.enum(['kept', 'none']).optional()` を足し、`superRefine` で次を確かめる
  - `operation` が `remove` なら、`cleanupId` は空でない文字列で、`error` と `retirement` のどちらか1つだけを持つ
  - `operation` が `inspect` なら、`retirement` を持たない
- daemon（`remoteWorkerRuntime.ts:205-212`）は、`error` があれば今と同じく何もしない（ホストは今と同じく60秒で失敗し、記録は残り、タイムアウト時に予約を解除する）。`remove` で `retirement` があれば、`exists` によらず project へ `{ kind: 'cleanup', assignment, cleanupId, retained: retirement === 'kept' }` を送る。今の `cleanupId ?? ''` と、`request.operation === 'remove' && request.exists` で返る条件は外す
- daemon から project への `cleanup`（`remoteProtocol.ts:97` の `RemoteProjectRequestSchema`。`strict`）に `retained: z.boolean()` を必須で足す
- `remoteTaskLifecycle.ts:74-79` は、今の `task.deletion?.id !== request.cleanupId` の照合のまま、`deletion` に `remote_ack: true` と `remote_retained: request.retained` を書く。同じ実行・予約の同じ内容の ack は同じ値を書き、内容が異なる再送は後着値で上書きする（台帳）。既存の `sameExecution` と `retryReservation: false` を保つ。別の `cleanupId` の ack は今と同じく捨てる
- `deleteRemoteTask`（`taskDeletionService.ts:51-66`）は、`remote_retained` を戻り値で返す。`removeTaktGoalTask` は、それが true なら返事に `worktreeKept: { remoteWorker: true }` と決まった1文（7節）を足す。パスは worker の上にあり、ホストでは確かめられないので返さない。false（worker に何も無かった）なら何も足さない
- worker は `worker-executions/<id>` の全体（`clone`、`input`、`control`、`tmp`、`attempts/*`）を残す。TAKT が worker に渡す認証情報は環境変数で渡り（`remoteTaskExecutor.ts:73-83`）、TAKT がファイルに書くことは無い。`tmp` はエージェントの子プロセスの `TMPDIR` なので、provider の CLI がそこに何を書くかは確かめていない（台帳）
- `WORKER_PROTOCOL_VERSION` を上げる。メッセージの `envelope` の `protocolVersion` は `z.literal`（`remoteProtocol.ts:46`）なので、古い worker は新しい daemon に接続できず、`remove` を受け取って消すことも無い。古い daemon と新しい worker の組も接続できない。worker と daemon を同時に上げる必要がある

## 3. `preserve_goal_worktree: false` を書いた設定への警告

### 3.1 文面

警告の <source> は固定表示名の `the project .takt/config.yaml` または `the global config file` とする。訳の <設定元> は「プロジェクトの .takt/config.yaml」または「グローバルの設定ファイル」。実際のパスは重複の判定にだけ使う。

```text
TAKT ignores manager.preserve_goal_worktree: false in <source> and keeps goal task work clones after integration. Check the contents before deleting a clone manually. A safe deletion command is planned in #279.
```

日本語の文書には、次の訳を英語の原文と並べて書く。

```text
<設定元> の manager.preserve_goal_worktree: false は効きません。取り込み後も作業用クローンは残ります。手で削除する前に中身を確認してください。安全に削除するコマンドは #279 で計画中です。
```

出すのは英語だけにする。言語の設定（`language`）は、まさに読み込んでいる最中の設定ファイルにあり、プロジェクトの設定に `language` が無いときはグローバルの設定を読まないと決まらないからである。設定の読み込みの中から別の設定を読む道を作らない。今ある設定の警告（`deprecatedAssistantConfig.ts:24-29` の `assistant.gherkin`）も英語だけである。警告の `code` は `TAKT_INEFFECTIVE_CONFIG` にする。

### 3.2 出す場所

新しいファイル `src/infra/config/ineffectivePreserveGoalWorktree.ts` に、次の関数を1つ置く。

```ts
const warnedConfigPaths = new Set<string>();

export function warnIneffectivePreserveGoalWorktree(configPath: string, scope: 'project' | 'global', value: boolean | undefined): void {
  if (value !== false || warnedConfigPaths.has(configPath)) return;
  warnedConfigPaths.add(configPath);
  const source = scope === 'project' ? 'the project .takt/config.yaml' : 'the global config file';
  process.emitWarning(`TAKT ignores manager.preserve_goal_worktree: false in ${source} and keeps goal task work clones after integration. Check the contents before deleting a clone manually. A safe deletion command is planned in #279.`,
    { code: 'TAKT_INEFFECTIVE_CONFIG' });
}
```

呼ぶのは次の2か所だけである。どちらも、形の検査を通った後なので、壊れた設定では警告より先に今と同じ設定の誤りになる。

- プロジェクト：`src/infra/config/project/projectConfig.ts` の `loadProjectConfig`（81行から）。100行の `const parsedConfigResult = ProjectConfigSchema.parse(rawConfig);` の直後に `warnIneffectivePreserveGoalWorktree(configPath, 'project', parsedConfigResult.manager?.preserve_goal_worktree)` を足す。`configPath` は84行の `getProjectConfigPath(projectDir)`
- グローバル：`src/infra/config/global/globalConfigCore.ts` の `GlobalConfigManager.load`（74行から）。104行の `const parsed = GlobalConfigSchema.parse(rawConfig);` の直後に `warnIneffectivePreserveGoalWorktree(configPath, 'global', parsed.manager?.preserve_goal_worktree)` を足す。`configPath` は78行の `getGlobalConfigPath()`

`preserve_goal_worktree` に対応する環境変数は無い（`tracedConfigSchema.ts:301-321` は、`config-env-overrides.ts` の一覧にある鍵にだけ `env` を付け、この鍵は一覧に無い）。`loadProjectConfigTraceState`（`projectConfig.ts:250`）は設定の出どころを見せるための読み込みなので、trace 専用の警告は足さない。本読み込みに入ればその入口の警告が適用される。

### 3.3 1回だけにする仕組み

- 範囲は、1つのプロセスの中の、1つの設定ファイルのパスである。`loadProjectConfig` はキャッシュを持たず、`resolveManagerConfig` のたびに読み直す（daemon の見回りや `builtinProjectRuntime.ts:97,155,218` の呼び出し）。グローバルのキャッシュも、保存のたびに `invalidateCache` で捨てられる。どの読み直しでも、モジュールの `Set` にパスが入っていれば出さない
- プロジェクトとグローバルの両方に false があれば、ファイルごとに1回ずつ、2回出る。固定表示名でプロジェクトとグローバルのどちらを直せばよいかが分かる。複数のプロジェクトのどれかは区別できない
- daemon、MCP サーバー、CLI はそれぞれ別のプロセスなので、それぞれ1回ずつ出る。手編集後は次にファイルを実際に読み直したときに出る。グローバルのキャッシュや snapshot の再利用中は出ない。true に戻してから false に戻しても、もう出ない
- 設定の snapshot（`configSnapshot.ts`。`loadProjectConfig` の82-83行）は、作った設定を使い回すだけで、読み込みを通らないので出さない。manager の会話の snapshot（`conversationPlan.ts:49-51`）は `loadProjectConfig` で作るので、そこで出る。遠隔の実行の snapshot（`remoteExecutionInput.ts:60`）は daemon から受け取った設定で作るので、worker の上では出ない。worker では取り込みが動かないので、出なくても困らない。MCP サーバーの snapshot（`server.ts:193`）の作り方は読んでいない
- 明示の true と、書いていないときは出さない
- 試験では、`vi.resetModules()` で読み込みのモジュールを入れ直し、`Set` を空から始める。本番のコードに試験のための消す関数は置かない

### 3.4 設定の値の扱い

- 設定の形（`config-schemas.ts:181` の `preserve_goal_worktree: z.boolean().optional()`）、型（`config-types.ts:369,468`）、読み込み（`projectConfig.ts:200`、`globalConfigCore.ts:217`）、保存（`projectConfig.ts:337`、`globalConfigSerializer.ts:96`）は変えない。書いたままの設定ファイルが今と同じく読め、保存し直しても値は消えない
- `resolveManagerConfig`（`managerConfig.ts:15-47`）の戻り値から `preserveGoalWorktree` を外す。使うのは `resolveManagerNotificationOptions`（`features/manager/notifications.ts:11,14`）と `goalIntegrationOperations.ts:13-14` だけなので、両方から外す。`integrateGoalTask` の引数 `preserveWorktree` も外す。値を読める道を残すと、後から取り込みにつなぎ直す人が出るからである
- #279 で安全に消す道を作るときに、この設定の意味を決め直す

### 3.5 変える文書

文書を書くのは後の担当である。書く所は次のとおり。行番号は #230 の `15f3413e9` のもの。

| ファイル | 節 | 直すこと |
|---|---|---|
| `docs/configuration.md`・`docs/configuration.ja.md`・`docs/configuration.zh-CN.md` | 設定の表の `manager.preserve_goal_worktree` の行（216・216・209行） | 「互換性のため受理する」と明記し、「`false` は今は効かず、警告を出す。クローンは残る」に書き換える。今の「`false` にすると、中身を確かめずに削除します」を消す |
| 同じ | 「Goal task worktree retention」「ゴールタスクの worktree 保持」「Goal 任务 worktree 保留」の節（631・627・561行から）の、`false` で消す段落と YAML の例（641-649・637-645・571-579行） | 段落を、明示の false でも残すこと、3.1節の警告の文（ja と zh-CN は英語の原文と訳）、消すときは中身を確かめて手で消すこと、#279 は計画中であること、に置き換える。daemon でプロジェクトの警告が出たときは、各プロジェクトの `.takt/config.yaml` を確かめるように案内する。YAML の例は消す。片付けの道具も消さなくなったことを、#272 の M7 の文に合わせて書く。PR のマージ用のタスクのクローンも残ること（#269）を足す |
| `docs/cli-reference.md`・`docs/cli-reference.ja.md`・`docs/cli-reference.zh-CN.md` | 「Manager (experimental)」「manager（実験的）」「manager（实验性）」の節（97・94・92行から） | 取り込みと片付けでクローンを消さないこと、`preserve_goal_worktree: false` を書くと設定の読み込みでプロセスごと・ファイルごとに1回警告が出ること、警告の文、`TAKT_INEFFECTIVE_CONFIG` の code を1段落で足す |
| `CHANGELOG.md`・`docs/CHANGELOG.ja.md` | `[Unreleased]` の `### Changed` | 11節の案 |
| `docs/task-management*.md`、`docs/goal-management.md` | #272 の M7 の所 | #272 の M7 のとおり。明示の false にも触れる所があれば同じ文に合わせる |

## 4. 関所を通らない削除を機械で見つける

### 4.1 型と export

- `cleanupOrphanedClone` は消す。`removeClone` は PR-1 で、`removeCloneMeta` は PR-3 で export を外す（2.1節）。clone.ts の外から呼べば、型の検査（`tsc`）で落ちる。今の呼び出し元は `integration.ts:58`、`taskBranchLifecycleActions.ts:120,156,197`、`resolveTask.ts:384-385`、`system-pr-sync-worktree.ts:31,83`（以上 PR-1）、`task-actions.ts:563`（PR-3）で、どれも 2.5節・2.6節・2.7節のとおりに置き換える
- `discardFreshClone` は `FreshClone` の型だけを受ける

### 4.2 ESLint の独自の規則

`scripts/catch-lint-rules.mjs` と同じ形で `scripts/recursive-removal-lint-rules.mjs` を足し、`eslint.config.js` に `takt/recursive-removal-through-gate` を `error` で入れる。対象は `src/**/*.{ts,tsx,mts,mjs,js}` で、`src/infra/task/clone.ts` も外さない。今の `src/` の `.mjs`（`src/infra/deepseek-harness/runtime-state-lock.mjs` など）も入る。

規則が「再帰の削除」として見つけるものは次のとおりである。

1. `node:fs`・`fs`・`node:fs/promises`・`fs/promises` から取った名前を、import の形によらず追う。名前つきの import（`import { rmSync as zap }` の別名も）、名前空間の import（`import * as fs`）、既定の import、その `.promises`、分割代入（`const { rm } = fs.promises`）で取った名前である
2. 1 で追った名前の `rm`・`rmSync`・`rmdir`・`rmdirSync` の呼び出しで、次のどれかに当たるもの
   - 第2引数のオブジェクトに `recursive: true` がある
   - 第2引数があり、文字どおりのオブジェクトでない（変数で渡す）、または spread（`{ ...options }`）を含む
   - 計算されたプロパティで呼ぶ（`fs['rmSync'](...)`）。文字どおりの文字列なら名前を読んで判定し、文字どおりでなければ報告する
3. `rimraf` の import
4. 子プロセスでの削除。`execFile`・`execFileSync`・`spawn`・`spawnSync` で第1引数が `'rm'` のもの、第1引数が `'sh'`・`'bash'`・`'zsh'` で文字どおりの引数が下の正規表現に当たるもの、`exec`・`execSync` で文字どおりの文字列かテンプレートの文字の部分が下の正規表現に当たるもの。正規表現は `/\brm\s+(?:-\w*[rR]\w*|--recursive)\b/` で、`rm -rf`・`rm -fr`・`rm -R`・`rm --recursive` に当たる
5. clone.ts の中の決まった関数の決まりを破る呼び出し。`retireClone` と `retireWorkerWorkspace` の中の、1 で追った名前の `rm`・`rmSync`・`rmdir`・`rmdirSync`・`unlink`・`unlinkSync` の呼び出し（再帰かどうかによらない）と、`removeFreshCloneTree`・`removeCloneMeta`・`CloneManager` の `removeCloneMeta` の呼び出し。`removeFreshCloneTree` を `createSharedClone`・`createSharedCloneAbortable`・`discardFreshClone` の3つの外から呼ぶ呼び出し（clone.ts の中でも報告する）

規則5の違反は許可件数にかかわらず報告する。それ以外の再帰でない削除（`rmSync(file)`、`rmSync(file, { force: true })`、`unlinkSync`、中身の無いディレクトリの `rmdirSync(dir)`）は報告しない。

許可の単位は、ファイル全体ではなく「ファイル」「それを囲む名前つきの関数」「その関数の中の件数」の組にする。囲む関数の名前は、いちばん近い関数宣言・メソッド・関数を入れた変数の名前とする。名前の無い場所（モジュールの最上位や、名前の無い関数だけに囲まれた所）の削除は、許可の一覧に入れられず、名前つきの関数に移す。規則は、許可の一覧の各行について、その関数の中の件数が一覧の件数と同じときだけ通す。同じ関数に2本目を足しても、同じファイルの別の関数に足しても報告される。前の版の「ファイルに1件以上あれば通す」では、`merge/index.ts` の324行が残る限り、229行の削除を書き戻しても通ってしまった（中1）。

作業用クローンを消してよいのは、clone.ts の `removeFreshCloneTree` だけである。許可の一覧の行は `{ file: 'src/infra/task/clone.ts', function: 'removeFreshCloneTree', count: 1, reason: '…' }` で、`retireClone` は一覧に無いので、中に削除を書けば報告される。

報告の文は「作業用クローンを手放すなら、src/infra/task/clone.ts の retireClone を通してください。クローンを消してよいのは、作ったばかりのクローンを捨てる removeFreshCloneTree だけです。一時の置き場を消すなら、scripts/recursive-removal-lint-rules.mjs の許可の一覧に、ファイル・関数・件数と、消す物の理由を書いてください。」にする。

### 4.3 許可の一覧

一覧の行は muse が機械的に作る。一覧を空にして規則を `src/` に流し、報告の1件ごとに、ファイル・囲む関数・件数を行にする。理由は、表のファイルに当たる行の文をそのまま使う。括弧で関数を限った行（`clone.ts` の `removeFreshCloneTree`、`merge/index.ts` の `runPrMergeWorkflow`）では、その関数の外の報告を一覧に入れない。そうした報告や、表にないファイルの報告が出たら、muse は止めて設計に返す。

| ファイル | 理由（一覧にそのまま書く文） | 消える時 |
|---|---|---|
| `src/infra/task/clone.ts`（`removeFreshCloneTree` だけ） | 同じ呼び出しで作ったばかりのクローンを捨てる | 残す |
| `src/features/workerPool/remoteTaskExecutor.ts` | #271。worker の作業場所の削除 | PR-2 |
| `src/features/web-ui/task-actions.ts` | #282・#284。Web UI のクローンの削除 | PR-3 |
| `src/infra/task/centralStateRepository.ts` | #282。中央の run の削除 | PR-3 |
| `src/features/merge/index.ts`（`runPrMergeWorkflow` の324行だけ） | 重6。準備が済む前に止まった PR のクローンの作り直し。別の issue で直す | 別の issue |
| `src/infra/task/projectLocalTaktSync.ts` | 重7。再実行の準備の `.takt` の同期。別の issue で直す | 別の issue |
| `src/infra/task/clone-exec.ts`、`src/infra/workflow/system/system-pr-sync-worktree.ts`、`src/features/caccia/index.ts`、`src/infra/goals/merge-git.ts` | 同じ処理で作った一時のクローンと置き場 | 残す |
| `src/features/tasks/execute/taskSpecContext.ts`、`src/features/tasks/execute/goalSpecificationContext.ts`、`src/infra/goals/store.ts` | 作りかけの run の文脈、ゴールのファイル | 残す |
| `src/infra/{devin,copilot,claude,providers,deepseek-harness,managed-providers,formal-spec,config,progress-notes,service,worker-pool}/**`、`src/infra/task/{enqueueService,companion-git-diff-reader}.ts`、`src/features/{config,repertoire,exec,interactive,workflowAuthoring}/**`、`src/features/tasks/{githubImages,orderRevision}.ts`、`src/features/tasks/execute/workflowExecutionBundle.ts`、`src/shared/utils/private-file.ts`、`src/commands/repertoire/{add,remove}.ts` | provider・設定・パッケージ・画像・一時ファイルの置き場。クローンに届かない | 残す |

`54b2f0c13` で `recursive` と `rm` を同じ行に持つのは45ファイルの67行だった。`recursive` を持たない `rmSync`・`rmdirSync` の呼び出しも grep で見た。表の行に当たらないファイル（`managerImageAttachments.ts:138`、`infra/goals/events.ts:63`、`updateNotifierCache.ts:42`、`workflow-results.ts:128` の `rmSync(p, { force: true })`、`project-execution-lock.ts:160` の `rmdirSync(directory)`）は、どれも文字どおりのオブジェクトで再帰を持たないか引数が1つなので、報告されない。再帰でない行と、`recursive: true` を別の行に書いた呼び出しが混ざるので、一覧の行の数とは一致しない。#269 の229行（`executePersistedPrMergeTask`）は PR-1 で外すので、一覧に入らない。

### 4.4 lint の試験と、見えない所

`src/__tests__/recursiveRemovalLint.test.ts`（unit。ESLint の `RuleTester` と `ESLint` クラスを使う）で、次を確かめる。

- 過去の実際の形が報告されること。`rmSync(task.worktreePath, { recursive: true, force: true })`（`taskDeleteActions.ts:31`、`merge/index.ts:229`）、`rmSync(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })`（`taskBranchLifecycleActions.ts:144`）、`await rm(root, { recursive: true, force: true })`（`remoteTaskExecutor.ts:34`）、`await rm(worktreePath, { recursive: true, force: true })`（`task-actions.ts:561`）、`await rm(runPath, { recursive: true, force: true })`（`centralStateRepository.ts:1775`）
- 変異の形が報告されること。`import { rmSync as zap } from 'node:fs'` の `zap(p, { recursive: true })`、`fs.promises.rm(p, { recursive: true })`、`import { promises } from 'fs'` の `promises.rm`、`const { rm } = fsp` の `rm`、`fs['rmSync'](p, { recursive: true })`、`fs[name](p, opts)`、変数で渡した options、`{ ...opts }`、`execFileSync('rm', ['-rf', p])`、`execFile('sh', ['-c', 'rm -rf x'])`、`spawnSync('bash', ['-c', 'rm --recursive x'])`、`execSync('rm -R x')`、`` execSync(`rm -fr ${p}`) ``、`.mjs` のファイルの `rmSync`、`rimraf` の import
- 許可しないもの：許可した関数に2本目を足した形、許可したファイルの別の関数に足した形、`retireClone` の中に足した形、名前の無い関数の中の削除。`retireClone` か `retireWorkerWorkspace` の中の `unlinkSync(p)`・`rmSync(p)`・`removeCloneMeta(...)`・`removeFreshCloneTree(p)`、clone.ts の別の関数からの `removeFreshCloneTree(p)`。どれも報告される
- 報告しないもの：`rmSync(path, { force: true })`、`unlinkSync(path)`、`rmdirSync(dir)`
- 今の `src/` に規則を当てると、報告が0件になること（許可の一覧の行だけが通り、ほかに報告が無い）
- 許可の一覧の各行で、関数の中の件数が一覧の件数とちょうど同じであること。直して削除が無くなったのに一覧に残った行も落ちる。PR-2・PR-3 で一覧の行を消し忘れると、この試験が落ちる

規則に見えない物は次のとおりである。台帳にも書いた。

- `src/__tests__/`（`eslint.config.js` の `ignores`）と、`scripts/`・`e2e/`・`tools/`
- シェル。`src/core/runtime/presets/*.sh`、builtins の手順の中のコマンド、品質ゲートのコマンドのように利用者が設定に書くコマンド、文字どおりでない文字列を渡す `exec`
- 任意のエージェントの実行。エージェントが Bash で打つ `rm -rf` は、#230 の M4 と #272 の 3.5節の指示の文だけが守り、実行の時に止める仕組みは無い
- rename で外へ移してから消す形（`infra/goals/store.ts:138-141` の形）。移した先の削除は報告されるが、移すこと自体は見えない
- 許可した関数に任意のパスを渡す呼び出し。許可した関数の中の件数は数えるが、その関数を別の所から呼ぶことは、規則の5の `removeFreshCloneTree` のほかは見ない。ほかの許可した関数は、一覧に行を足すときの読みで見る
- `retireClone` から、規則の5に名前の無い clone.ts の別の関数を経て消す形。G1 の、呼ぶ前と後で中身が同じことの確認だけが守る
- `git clean`、`git reset --hard`、`git worktree remove`、`git stash drop`、`git remote remove`、`git merge --abort` などの Git の削除と書き換え。1節の24行目がこれに当たる

## 5. 敵対的な読みの指摘の扱い

関所の外に残る削除の6つは、次のように分けた。

| 道 | 分け方 | 理由 |
|---|---|---|
| 作成の失敗の後始末（中5。1節の15〜17・22） | 台帳 | 作った印を持つには作成のときの同一性が要り、予約と世代の設計になる |
| PR のクローンの準備のやり直し（重6。`merge/index.ts:324`） | 別の issue | 直すには準備の手順の作り直しが要り、族の関所とは別の変更になる |
| 再実行の準備の同期（重7） | 別の issue | 配る設定とクローン固有の出力を分ける変更で、クローンの手放し方とは別 |
| 一覧の pull の `origin`（重10） | 別の issue | Git の remote の扱いで、関所にも lint にも入らない |
| 遠隔（重8） | この設計で塞ぐ（PR-2）。PR-1 の間は台帳 | 2.8節 |
| Web UI（重9） | この設計で塞ぐ（PR-3）。PR-1・PR-2 の間は台帳 | 2.7節 |

| 指摘 | 扱い |
|---|---|
| 重1 記録と meta が同じパスでも消せる範囲が広すぎる | (A) で塞がる。取り込みの `cleanupIntegratedTaskClone` の `cleanupOrphanedClone`（`integration.ts:58` → `clone.ts:477` → 435行）が無くなり、記録と meta が同じパスでもただのディレクトリを消さない。残す側で古い記録のパスを場所として出す半分は台帳 |
| 重2 削除の対象と別のタスクが親子のパスにあると両方消える | (A) で塞がる。前の版の 2.2節の5で書いた `retireClone` の中の再帰の削除が無く、`clone.ts:435` を呼ぶのは作ったばかりのクローンを捨てる3か所だけ |
| 重3 取り込みの間に同じタスクが再実行されると、古い試行の判断で新しい作業を消せる | (A) で塞がる。取り込みの末尾の削除（`integration.ts:49-63` の道）が無くなる。読み直しの後に pending・running なら何も足さない形は #230 のまま |
| 重4 確かめた実体と消した実体がずれる | 関所の半分は (A) で塞がる。`retireClone` は消さず、確かめた結果を場所の行に使うだけである。作ったばかりのクローンを捨てる `discardFreshClone` の半分は台帳（12節の4） |
| 重5 明示の false で終了フックが使っている間に消せる | (A) で塞がる。明示の false の取り込みが `cleanupOrphanedClone` を呼ばなくなる。台帳の「終了フックの途中でも消せる」の行は消した |
| 重6 PR のクローンの準備のやり直しが stash と別の ref を消す | この設計の範囲の外。1節の12行目に「関所の外、別 issue で扱う」と印を付け、別の issue の案を12節に書いた。統合ブランチの先端での再現は別の担当 |
| 重7 再実行の準備の同期が品質ゲートの記録を消す | この設計の範囲の外。1節の21行目に印を付け、12節に案を書いた |
| 重8 PR-2 までは遠隔の片付けが作業場所全体を消す | 台帳に書き、PR-1 の変更履歴の案（11節）に書いた。PR-2 は PR-1 の後に間を空けずに出す（9節）。PR-2 の G7 で、古い版の worker と daemon が実際の接続で拒まれ、`remove` が届かないことを見る |
| 重9 PR-3 までは Web UI の merge と delete が中央の run も消す | 台帳に書き、PR-1 の変更履歴の案に書いた。PR-3 は PR-2 に続けて出す。G9 で merge と delete のそれぞれで別の run のレポートが残ることを見る |
| 重10 一覧の pull がもとからの origin と追跡の ref を消す | この設計の範囲の外。1節の24行目として足して印を付け、12節に案を書いた |
| 中1 ファイル単位の lint の許可と検出の漏れ | 直した。許可をファイル・関数・件数の組にし、クローンを消してよいのは `removeFreshCloneTree` 1つにした。別名の import、`fs.promises.rm`、計算されたプロパティ、spread、`execFile('sh', …)`、`rm --recursive`、`.mjs` を変異の試験に入れた。シェル、rename、Git、任意のエージェントの実行は lint の外と書いた（4節） |
| 中2 遠隔の結果を渡す型と失敗の扱い | 直した。worker の返事で `error` と `retirement` のどちらか1つだけにし、daemon から project への `cleanup` に `retained` を必須で足した。`cleanupId` を必須にし、同じ ack の2回目は同じ値を書くだけにした（2.8節） |
| 中3 部分的な削除と完全な保持を同じ文で返す | (A) で要らなくなる。`removalFailed` と `cleanupWarning` を返す道（前の版の 2.3節の最後の行）が無い |
| 中4 残した成果物までたどる索引 | #272 の R8〜R11 の形は変えない。所有が分からないとき、遠隔、中央では場所を返さないので、記録を外した後にたどれないことがある。台帳に書き、#279 で一覧の道を作るときに扱う |
| 中5 作成の失敗と run の文脈の後始末が、作った範囲を確かめていない | 台帳に回した。作った印を持つ条件はこの設計に入れない。前からあった空のディレクトリと、作ってから捨てるまでの間に入れ替わった物を見分けるには、作成のときの同一性を持つ必要があり、それは予約と世代の設計になるからである。1節の17行目の今の確認の書き方（`ENOENT` だけでなく空のディレクトリも）は直した |
| 中6 PR-1 の直後に使える操作と、保存の順 | 直した。非対話の `takt list` で、完了した PR のマージ用のタスクには `--action delete` だけを許し、`diff`・`sync`・`try`・`merge` は決まった文で断る。対話の画面がもとから `Delete record` だけなので、それにそろえる（6.4節）。取り込みの保存の順の半分は (A) で要らなくなる |
| 軽1 台帳と規則の書き方 | 直した。9節の表の「1つだけ入ったときに残る道」を、後に続く PR 待ちの #271・#282 だけに絞った。lint の例は、報告するもの・しないもの・許可しないものに分けた（4.4節）。見積もりは9節の1か所にまとめた |

読みの「上げる点14件への反対の読み」の扱いは次のとおりである。1は 6.4節で決めた。2は重6として別の issue に出したので、前の版の上げる点の2は外した。3は中6で決めた。4・12・14は (A) で前提が無くなった。5は 2.2節の3で、meta が無いか壊れているときは記録だけで判定し、消さないので消える物は無いとした。6は台帳。7は中4。8は G7 と G3 で、場所を出す判断と ack の伝達を別々に見る。9は中1。10は台帳の Caccia の行に、失敗と強制終了でも消すことを足した。11は 2.1節。13は9節で出し直した。

## 6. #230（`15f3413e9`）と #272（`a485fc520`）から使う所と組み直す所

### 6.1 設計と本番の直し

| 元 | そのまま使う | 組み直す |
|---|---|---|
| #230 M1（`managerConfig.ts:30` の `?? true`） | — | `resolveManagerConfig` の戻り値から `preserveGoalWorktree` を外す（3.4節） |
| #230 M2（`integration.ts` の `cleanupIntegratedTaskClone`・`keptCloneOutcome`） | 作業記録の一文と長さの確保（`integratedSummaryText`）、取り込み済みの道で記録を足さないこと、`store.update` を1回にすること、読み直しで pending・running なら何も足さないこと | 両方の道を `retireClone` の1回の呼び出しにする。`cleanupIntegratedTaskClone`、`cleanupOrphanedClone` と `loadCloneMeta` の import、`preserveWorktree` の引数と分岐を外す。結果の3つを 7節の文に当てる |
| #230 M3（`notifications.ts`、`labels_{ja,en}.yaml`） | 確かめたとき・確かめられないときの2つの文と、一文の分を先に取る形 | 所有が分からないときの文を1つ足す（7節） |
| #230 M4（manager の指示と MCP の説明） | 取り込みはクローンを残す、`worktreeKept` が返ったクローンは manager が消さない、通知を重ねない、決まった一文 | 5か所の文の「既定では」「by default」「By default」を外す。取り込みは設定によらず残すからである。`15f3413e9` では、`builtins/ja/facets/instructions/manager.md:31` と `knowledge/manager.md:32` の「takt_merge_goal_task は既定では作業用クローンを残し」、`builtins/en/facets/{instructions,knowledge}/manager.md:31,32` の「keeps the work clone by default」、`src/features/mcp/server.ts:447` の「By default it keeps the task work clone」にある。MCP の説明は現行の全文を T12 の保持の文面に置き換える。`takt_remove_goal_task` の文は #272 の 3.5節の文に置き換える（#272 の付録のとおり） |
| #230 M5（`inspectKeptCloneLocation(projectDir, branch)`） | 境界・ディレクトリ・名前の5つの確認 | 入力を meta から記録のパスに変え、`retireClone` の中の判定の4つ目にする。export しない。中1件はここで塞がる |
| #230 の文書（`docs/configuration*.md`、変更履歴） | 既定で残すこと、`worktreeKept` の条件 | 明示の false でも残すことと警告（3.5節）。false で消える物の段落は消す |
| #230 の台帳（`15f3413e9` の `docs/known-gaps.md` に足した「manager の合流と作業用クローンの片付け」の節、13行） | approve の行、手で書いた `merge.prepare_workflow` の行 | `takt list` と MCP の2つが消す行と、明示の false の行は外す。この枝の台帳の節（「台帳」の節）と1つの節に合わせる |
| #272 2.1節〜3.1節（消す呼び出しを外す） | 外す4か所と、`cleanupBranchIfPresent` の `lstatSync`・`assertReusableWorktreePath` を残すこと | 外した所に、呼び出し側から `retireClone` を1回呼ぶ。`inspectKeptClone` は作らない |
| #272 3.2節（周りの物） | そのまま。meta には触れない | — |
| #272 3.3節（返事と表示の文、決まった失敗の文、i18n の鍵） | 断りの文と R8 は6.4節に合わせる | 所有が分からないときの場所の行を1つ足す（鍵 `taskDeletion.worktreeKeptOwnershipUnverified`） |
| #272 3.4節（作業記録） | そのまま | 所有が分からないときの一文を足す |
| #272 3.5節（指示と MCP の説明） | そのまま | — |
| #272 3.6節（呼ぶ所と、`takt_cleanup_tasks` の一度に外す件数） | そのまま | 場所の確認の関数の名前が `retireClone` に変わるだけ |
| #272 4節（#230 と1つの PR） | そのまま | 9節の PR-1 に入れる |
| #272 6.2節（手で片付ける案内） | そのまま | #269 で残す PR のクローンと、明示の false で残すクローンも案内の対象に足す |
| #272 2.4節（外した2件） | — | 件1は #281、件2は #282 として、この設計の中で扱う |

### 6.2 #230 の red（T1〜T13）

`15f3413e9` の試験の前準備 `saveTaskClone`（`it-goal-mcp.test.ts:1064-1076`、`a28d5f3e3`）は、記録の `worktree_path` と meta を同じパスにする。そのため、記録から場所を取っても、ほとんどの行の期待は変わらない。

| # | 扱い | 理由 |
|---|---|---|
| T1（設定の既定） | 組み直す。`resolveManagerConfig` の戻り値に `preserveGoalWorktree` が無いことと、プロジェクトとグローバルに true・false・書かないを置いた5通りで設定が今と同じく読めることを見る | 3.4節 |
| T2〜T4（取り込んだ道・偽の Webhook・取り込み済みの道） | そのまま | 記録と meta が同じパス |
| T5（明示の false で消える） | 書き換える。プロジェクトとグローバル、取り込んだ道と取り込み済みの道の4通りで、明示の false でもクローン・mp4・meta のファイルの中身が残り、返事の `worktreeKept` が既定と同じ形で、`cleanupWarning` が無く、作業記録と通知の一文が既定と同じになる | (A) |
| T6（明示の true） | そのまま。警告が出ないことを G10 で見る | — |
| T7（手で消したクローン） | そのまま | 記録のパスに何も無いので `none` |
| T8（元の4種類の入力） | 組み直す | 今の形のうち「置き場の親」「置き場の中の普通のファイル」「外を指すリンク」は meta だけを書き換え、記録は正しいクローンを指す。直した後は meta の不一致として `ownershipUnverified` が付く。記録のパスを書き換える5つの形（置き場の親、普通のファイル、外を指すリンク、許可外の名前、5つ目は置き場の2段下の実ディレクトリ。meta を記録にそろえ、場所の判定まで通す）と、meta だけを書き換える3つの形（所有が分からない）に分ける |
| T9（中身の無いクローン） | そのまま | — |
| T10（上限近くの目的文） | そのまま。所有が分からない一文でも1件足す | 一文の長さが変わる |
| T11（通知の本文） | 足す | 所有が分からない文の日英 |
| T12（MCP の説明） | #272 の付録のとおり組み直す。merge の説明の期待から「By default」を外す | remove の半分を #272 の R20 に置き換える。6.1節の M4 の行 |
| T13（manager の指示） | 両言語の instruction と knowledge の期待から「既定では」「by default」を外す | 6.1節の M4 の行 |

### 6.3 #272 の red（R1〜R23）

| # | 扱い | 理由 |
|---|---|---|
| R1・R2・R4〜R7・R9〜R11・R13〜R16・R18〜R23 | そのまま | 3〜6・8〜10 の道は残すだけなので、#272 の期待と同じ結果になる |
| R3（meta だけが別のクローンを指す failed） | 組み直す | クローン・別のクローン・meta がどれも変わらない期待はそのまま。返事の `worktreeKept` が `{ pathUnverified: true, ownershipUnverified: true }` になり、`keptCloneNotes` の先頭が所有が分からない行になる |
| R8（MCP の断りの文） | 一部を組み直す | 未公開の作業がある場合の断りの文を6.4節の文にする |
| R12（`takt list --yes`） | 一部を組み直す | 317行の meta だけのタスクで、場所の行の代わりに所有が分からない行が出る（2.2節の1） |
| R17（`deleteBranch`・`mergeBranch` が消さない） | 組み直す | `cleanupOrphanedClone` が無くなるので、モックで「呼ばない」を見る期待は外す。本物のクローンと meta を置いて残ることを見る半分を残す |

### 6.4 決めた細かい所

- **PR のマージ用のタスクの断りの文。** 未公開の作業があるときの MCP の文と R8 の期待を同時に `PR merge task has unpublished changes. Use discardUnmerged to remove the task record. The local work clone is kept.` に更新する。
- **完了した PR のマージ用のタスクに許す操作。** #269 の直しの後は、完了した PR のマージ用のタスクも `worktree_path` を持ち続ける。対話の `takt list`（`index.ts:325-335`）は、もとから `Delete record` だけを出す。非対話（`listNonInteractive.ts:152-173`）は今は `diff`・`sync`・`try`・`merge`・`delete` を受けるので、完了したタスクの `data.merge_task` が true なら、`delete` 以外を `info('PR merge tasks support only --action delete.')` と終了コード1で断る。対話の画面の `Clone cleanup pending: <path>` と `Remove this task and any remaining clone` は、#272 の 3.3節のとおり `Work clone: <path>`（確かめたときだけ）と `Remove this task record; the work clone is kept` にする
- **meta が無いか壊れているとき。** 記録だけで判定する（2.2節の3）

## 7. 返事と表示と通知の文

場所を書くのは、`retireClone` が「確かめた」と返したときだけである。ファイル名、件数、Git の出力、例外の文は、どの文にも入れない。

### 7.1 今までの設計の文（そのまま使う）

#230（`15f3413e9`、作業記録は英語、通知は日英）：

| 所 | 確かめた | 確かめられない |
|---|---|---|
| 作業記録 | ` Kept its work clone <name> in the worktree directory; check its contents before deleting it.` | ` Kept its work clone, but could not verify its location, so the location is not recorded.` |
| 通知（ja） | 作業用クローンは、置き場の {name} に残しています。中身を確かめてから消してかまいません。 | 作業用クローンの場所を確かめられなかったので、場所は書かずに、消さずに残したまま記録しました。 |
| 通知（en） | Its work clone is kept as {name} in the worktree directory. You may delete it after checking its contents. | TAKT could not verify the work clone's location, so it kept the clone and recorded this without the location. |

#272（`a485fc520`。MCP は英語、`takt list` は日英）：

| 所 | ja | en |
|---|---|---|
| 確かめた | 作業用クローンは消さずに残しました: {path} | Kept the work clone without deleting it: {path} |
| 確かめられない | 作業用クローンは消さずに残しました。置き場の中だと確かめられなかったので、場所は出していません。 | Kept the work clone without deleting it. Its location could not be verified inside the worktree directory, so it is not shown. |

消す前に確かめる4行（`git -C <clone> status --short`、`stash list`、`status --short --ignored`、`branch --no-merged HEAD`）と、失敗の決まった文、MCP の説明の文は、#272 の 3.3節と 3.5節のとおりに使う。

### 7.2 足す文

| 所 | ja | en |
|---|---|---|
| 所有が分からない：作業記録（英語だけ） | — | ` Kept a work clone, but could not confirm that it belongs to this task, so the location is not recorded.` |
| 所有が分からない：通知（`manager.notificationIntegratedCloneKeptOwnershipUnverified`） | 作業用クローンがこのタスクの物だと確かめられなかったので、場所は書かずに、消さずに残したまま記録しました。 | TAKT could not confirm that the work clone belongs to this task, so it kept the clone and recorded this without the location. |
| 所有が分からない：片付けと `takt list` の場所の行（`taskDeletion.worktreeKeptOwnershipUnverified`、MCP の `keptCloneNotes`） | 作業用クローンは消さずに残しました。このタスクの物だと確かめられなかったので、場所は出していません。 | Kept the work clone without deleting it. It could not be confirmed as this task's clone, so its location is not shown. |
| 明示の false の警告（3.1節） | 文書だけ | 設定の読み込みで1回 |
| #269：`takt merge` の端末（`merge.prClonePreserved`。確かめられない・所有が分からないときは上の行の文を使う） | PR の作業用クローンは消さずに残しました: {path} | Kept the PR work clone without deleting it: {path} |
| 中6：非対話の `takt list` で PR のマージ用のタスクに `delete` 以外を指定した | — | `PR merge tasks support only --action delete.` |
| #271：遠隔のタスクの `takt_remove_goal_task` の `keptCloneNotes`（PR-2） | — | `The work clone is kept in the remote worker's workspace. Check its contents on the worker before deleting it.` |
| #282：Web UI の delete の確認（PR-3。`web-ui/public/i18n.js:355`） | このタスクの記録を削除しますか？作業用クローンと run のレポートは残ります。 | Delete this task record? Its work clone and run reports are kept. |
| #282：Web UI の merge の確認（同 358行） | このブランチを merge してタスクの記録を削除しますか？作業用クローンと run のレポートは残ります。 | Merge this branch and delete the task record? Its work clone and run reports are kept. |

所有が分からないときも、消す前に確かめる4行は出す。ただし `<clone>` に当てはまる場所を出していないので、利用者は `takt list` や `takt_list_tasks` の一覧で、外す前の記録を見て場所を探すことになる（#272 の上げる点の1と同じ。台帳の「場所をたどれない」の行）。

## 8. red（Sonnet）と muse の表

### 8.1 red

#230 と #272 の表の行は 6.2節・6.3節のとおりに引き継ぐ。足すのは次の G1〜G11 である。文は全体の一致で比べ、クローンが残ることは置いたファイルの中身の一致で見る。新しいファイルは `tsconfig.tests.json` に足し、`scripts/test-classification.mjs` の層に入れ、`releaseVerificationWiring.test.ts` を単独で流す。

| # | ファイル（層） | 確かめること | PR |
|---|---|---|---|
| G1 | `clone-retirement.test.ts`（新。light IT。一時のディレクトリに本物の置き場・meta・`tasks.yaml`） | 2.2節の判定を1件に1つの条件だけを違えて1行ずつ。記録のパスも meta も無い（`none`）、記録のパスが無く meta だけ（`kept-ownership-unknown`）、記録のパスに何も無い（`none`）、`lstat` が `ENOENT` 以外で失敗（確かめられない）、meta が別の場所（所有が分からない）、meta が無い（記録で判定）、meta のファイルが壊れている（記録で判定）、別の記録が同じ実パス（所有が分からない）、`tasks.yaml` が壊れている（所有が分からない）、置き場の外、普通のファイル、外を指すリンク、範囲の外の名前、置き場の2段下（以上は確かめられない）、置き場の1段下の本物（確かめた）、置き場の中の親子のパスに A と別の枝の B を置いて A を手放す（A は確かめた）。どの行でも例外を投げず、台帳と置き場の外の目印も前後で比較し、置き場と meta の置き場の中のファイルとディレクトリの一覧と中身が、呼ぶ前と後でバイト単位で同じ | PR-1 |
| G2 | `it-goal-mcp.test.ts`（heavy 並列） | #281：`preserve_goal_worktree: false` を書き、同じ枝の後続のタスク B のクローンを `createSharedClone` で作ってから A を取り込む。B を running にした形と completed にした形の2つで、A と B のクローン、B のコミットしていないファイル、meta が残り、返事が `{ pathUnverified: true, ownershipUnverified: true }` で、`cleanupWarning` が無い。272-outside-repro.md の 1a の手順 | PR-1 |
| G3 | 同じ | 中1件：既定の設定で G2 と同じ形を作って取り込む。返事・作業記録・通知・偽の Webhook のどれにも B の名前とパスが無く、所有が分からない文と全体で一致する。A のクローンが残ることは、返事とは別の期待で見る | PR-1 |
| G4 | `merge-clone.integration.test.ts`（heavy） | #269：`until: prepare` と `merge` のそれぞれで、ignore された mp4 と stash を置いた PR のクローンが成功の後も残り、記録の `worktree_path` が残り、終了フックが `TAKT_FINISH_WORKTREE_PATH` でクローンと mp4 を見る。`takt merge` を本物のコマンドの解析から通し、端末に `merge.prClonePreserved` の行が出る。230-otherpaths-repro.md の件1の手順 | PR-1 |
| G5 | `recursiveRemovalLint.test.ts`（新。unit） | 4.4節の6つ | PR-1 |
| G6 | `clone.test.ts` ほか、`removeClone`・`cleanupOrphanedClone` を import している試験（`runAllTasks-concurrency`、`it-system-pr-sync-effects`、`cli-worktree`、`system-pr-sync-worktree`、`goal-integration-state`、`clone-metadata-central`、`system-step-services`、`taskBranchLifecycleActions`） | 同期・非同期の作成中に従来の後始末に入る失敗をそれぞれ起こし、従来と同じ対象が消えることを見る。新規作成後の実際のコールバックを失敗させた場合も、元と同じく対象パスと枝名の meta が消える。G6 の対象は移設前後の動作の一致だけとする | PR-1 |
| G7 | `it-worker-pool-remote.test.ts`（heavy） | #271：遠隔のタスクを `takt_remove_goal_task` で外すと、worker の `worker-executions/<id>/clone` と mp4 が残り、記録が外れ、返事に `worktreeKept: { remoteWorker: true }` と決まった文がある。60秒待たずに返る。作業場所が無い worker では `worktreeKept` が付かない。worker の `lstat` を失敗させると ack が書かれず、待機中は記録と予約が残り、タイムアウト後は記録だけが残る。同じ ack をもう一度送っても記録は変わらない。版の違う envelope で実際のソケットに接続すると拒まれ、`workspace remove` が worker に届かない（新しい daemon と古い worker、古い daemon と新しい worker の2組） | PR-2 |
| G8 | `remote-protocol.test.ts` か同等の unit | worker の `workspace` の返事で、`remove` に `error` と `retirement` の両方・どちらも無い・`cleanupId` が無い形、`inspect` に `retirement` がある形が拒まれる。`cleanup` の要求で `retained` が無い形が拒まれる。正しい inspect と remove の kept・none・error は受理する | PR-2 |
| G9 | `web-ui.integration.test.ts`（既存の 2743-2761行を置き換え） | #282：Web UI の delete と merge のそれぞれで、別々の run を持つタスクを作り、中央のクローンとコミット済みのファイル、中央の meta、それぞれの `runs/<runId>/reports/review.md` が残り、タスクの記録が外れる。確認の文が 7.2節と一致し、ブラウザ側の確認の呼び出しにその文が渡る。272-outside-repro.md の件2の手順 | PR-3 |
| G10 | `preserve-goal-worktree-warning.test.ts`（新。light IT。一時のプロジェクトとグローバルの設定ファイル） | プロジェクトに false を書いて `loadProjectConfig` を2回呼ぶと、`TAKT_INEFFECTIVE_CONFIG` の警告が1回だけ出て、文が 3.1節の英語の文（設定元の固定表示名を入れる）と全体で一致する。グローバルの false でも、キャッシュを捨てて読み直して1回だけ。両方に false なら、異なる固定表示名で各1回。実際の設定パスと別の設定値に異なる目印を置き、警告を受けるプロセスの標準エラー全体にどちらも現れないことを確かめる。true と書かないときは0回。`resolveManagerConfig` を何回呼んでも増えない。各ケースは `vi.resetModules()` から始める | PR-1 |
| G11 | `listNonInteractive-completedActions.test.ts` | 中6：完了した PR のマージ用のタスク（`worktree_path` があるクローンつき）に `--action sync`・`try`・`merge`・`diff` を指定すると、決まった文が出て終了コードが1で、実 CLI の引数解析から通し、対象記録とクローンの履歴・作業ツリー、root の ref・HEAD・作業ツリーが変わらない。読み取りだけの一覧、delete プレビューと実行、通常の completed タスクの4操作は従来どおり通る。`--action delete --yes` は記録を外し、クローンが残る | PR-1 |

red の件数は、#230 の T1〜T13 の13件（組み直し T1・T8・T12・T13、書き換え T5、足し T10・T11）、#272 の R1〜R23 の23件（組み直し R3・R8・R12・R17）、足す G1〜G11 の11件で、合わせて47件である。前の版の45件から、G10（警告）と G11（PR のマージ用のタスクの操作）の2件が増えた。前の版で明示の false の削除を前提にしていた T5、G1 の「消す」「meta の書き換え」「消す途中の失敗」の3行、G2 は、残すことを確かめる形に書き換えた。

### 8.2 muse

| # | ファイル | 直すこと | 外すと落ちる red | PR |
|---|---|---|---|---|
| K1 | `src/infra/task/clone.ts` | `retireClone`、`discardFreshClone`、`removeFreshCloneTree`。`cleanupOrphanedClone` を消し、`removeClone` の export を外す。#230 の M5 を判定の4つ目に組み直す | G1・G3・G6・T7・T8、R1・R5・R12 | PR-1 |
| K2 | `src/infra/goals/integration.ts`、`src/infra/config/managerConfig.ts`、`src/features/manager/notifications.ts`、`src/features/mcp/goalIntegrationOperations.ts` | #230 の M1・M2 を `retireClone` の呼び出しで組み直し、`preserveGoalWorktree` と `preserveWorktree` を外す（3.4節） | T1〜T10、G2・G3 | PR-1 |
| K3 | `src/infra/goals/notifications.ts`、`src/shared/i18n/labels_{ja,en}.yaml` | #230 の M3 と、7.2節の所有が分からない文、`merge.prClonePreserved`、`taskDeletion.worktreeKeptOwnershipUnverified` | T11、R23、G3 | PR-1 |
| K4 | `src/features/tasks/list/{taskBranchLifecycleActions,taskDeleteActions,taskDeleteExecution,index,listNonInteractive}.ts` | #272 の M2・M3。消す呼び出しを外し、`retireClone` を1回呼ぶ。6.4節の非対話の断りと対話の文 | R1〜R4・R9・R12〜R19・R22、G11 | PR-1 |
| K5 | `src/features/mcp/{goalTaskRemovalOperations,goalWrite,taskCleanupOperations}.ts` | #272 の M4・M5 | R1〜R11・R22 | PR-1 |
| K6 | `src/features/merge/index.ts`、`src/features/tasks/execute/resolveTask.ts`、`src/infra/workflow/system/system-pr-sync-worktree.ts` | #269：229-231行の削除と `clearCompletedPrMergeWorktree` を `retireClone` に置き換え、`takt merge` で場所の行を出す。384-385行は `discardFreshClone`。PR の同期は自分の小さな削除の関数を持つ | G4・G6 | PR-1 |
| K7 | `builtins/{ja,en}/facets/{instructions,knowledge}/manager.md`、`src/features/mcp/{server,goalTaskRemovalSchemas,schemas}.ts` | #230 の M4 と #272 の M6。6.1節の M4 の行の5か所から「既定では」「by default」を外す | T12・T13、R20・R21 | PR-1 |
| K8 | `scripts/recursive-removal-lint-rules.mjs`（新）と `.d.mts`、`eslint.config.js` | 4.2節の規則と、4.3節の手順で作る許可の一覧 | G5 | PR-1 |
| K9 | 3.5節の表のファイル | #230 の文書と #272 の M7。3.5節の表のとおり | 無い。書く人が一時のリポジトリで道を流して確かめる | PR-1 |
| K10 | `src/features/workerPool/{remoteTaskExecutor,remoteWorker,remoteWorkerRuntime}.ts`、`src/core/worker-pool/remoteProtocol.ts`、`src/infra/task/{remoteTaskLifecycle,taskDeletionService,taskRecordSchemas}.ts`、`src/infra/task/clone.ts`（`retireWorkerWorkspace`）、K5 の遠隔の返事 | 2.8節。許可の一覧から `remoteTaskExecutor.ts` の行を外す | G7・G8 | PR-2 |
| K11 | `src/features/web-ui/task-actions.ts`、`src/infra/task/centralStateRepository.ts`、`web-ui/public/i18n.js`、`src/infra/task/clone.ts`（`removeCloneMeta` の export） | 2.7節。563行の `removeCloneMeta` を外してから、`removeCloneMeta` の export を外す。許可の一覧から2ファイルの行を外す | G9 | PR-3 |
| K12 | `src/infra/config/ineffectivePreserveGoalWorktree.ts`（新）、`src/infra/config/project/projectConfig.ts`、`src/infra/config/global/globalConfigCore.ts` | 3.2節の関数と2か所の呼び出し。パスは重複判定専用 | G10 | PR-1 |

muse は12件で、PR-1 が10件、PR-2 と PR-3 が1件ずつである。

### 8.3 読みの「muse に残る判断」を決めた所

muse は決まった設計を当てるだけにする。読みが挙げた K1〜K12 の判断は、次のとおり設計で決めた。muse に残る判断は無い。

| muse | 決めたこと |
|---|---|
| K1 | 所有の判定は 2.2節の3つの条件だけ。meta が無いか壊れているときは記録で判定する。親子のパス・実行の世代・排他・異常終了・削除の失敗は、消さないので要らない。G1 は1件に1つの条件だけを違える |
| K2 | 取り込みの最後に読み直して pending・running なら何も足さない。`retireClone` は `store.update` の前に1回。作業記録の保存に失敗してもクローンは残る。明示の false で消す順は無い（2.5節） |
| K3 | `takt merge` の端末の行は G4 で本物のコマンドから見る。通知に名前を出すのは「確かめた」ときだけ。直す前に書いた作業記録と通知は書き換えない |
| K4 | クローンを残すこと、枝とセッションの今の扱い、記録を外すことは別の結果として #272 のとおり。非対話の完了した PR のマージ用のタスクは `delete` だけ（6.4節） |
| K5 | 断りの文は記録を外すと明記する（6.4節）。遠隔は PR-2 まで台帳。一度に外す件数と R8〜R11 の返事の形は #272 のまま |
| K6 | 準備のやり直しの削除は別の issue。`FreshClone` は呼べる場所を型で限り、meta は従来どおり枝名で外す。実体の入れ替わりは台帳 |
| K7 | manager は `worktreeKept` が返ったクローンを消さない、という指示の文だけで守る。実行の時に止める仕組みは無く、台帳と 4.4節に書いた |
| K8 | 許可はファイル・関数・件数の組。対象は `.ts`・`.tsx`・`.mts`・`.mjs`・`.js`。Git とシェルは lint の外。policy の文字列の規則は、policy が無いので作らない |
| K9 | 3.5節の表のファイルと節。zh-CN も入れる。PR-1・PR-2・PR-3 の案内は、それぞれの PR の変更履歴に書く（11節）。残したクローンを探す方法は #272 の 6.2節の案内のまま |
| K10 | 2.8節の型・失敗・再送・版の決め |
| K11 | 中央の meta と枝は 2.7節。レポートの索引は作らず、台帳。消した後の表示は 7.2節の確認の文だけ |
| K12 | 固定表示名と警告文は3.1節。重複判定は読み込んだパス文字列単位とし、キャッシュや標準エラーの配送は変えない。 |

## 9. 大きさと PR の分け方

相対の大きさは、1・2・3・5・8 で数える。基準は #272 の直しを3とする。#272 の直しは、`a485fc520` で閉じた設計のとおりに、MCP の2つの道具と `takt list` の3つの道から消す呼び出しを外し、場所の確認を1つ足し、返事と表示の文を決まった物にする作業で、red が23件、muse が7件である。#272 の本番の直しはまだ入っていないので、基準にしているのは設計の大きさである（上げる点の4）。手を動かして済んだ物として、#230 の muse の直し（`15f3413e9`。red 13件、本番の直し5ファイル）も並べ、これを2とみる。

| PR | 入れる物 | 大きさ | 根拠 | 1つだけ入ったときに残る道 |
|---|---|---|---|---|
| PR-1 | 関所（K1）、#230 の組み直し（K2・K3・K7・K9 の分）、#272（K4・K5）、#270・#281・中1件（K1 の判定）、#269（K6）、lint（K8）、警告（K12） | 8 | #272 の3に、#230 の組み直し（T の5行と M1・M2 の分岐の削除）、判定の関数と G1、lint の規則と変異の試験と許可の一覧、#269 と G4、警告と G10、非対話の断りと G11 が足される。どれも1未満から1ほどで、合わせて9前後になるので8とした。前の版の6より大きいのは、lint の許可を関数の単位にしたことと、警告と G10・G11 を足したからである。明示の false の削除と所有の確かめが無くなった分は小さくなった | 遠隔（#271）と Web UI（#282）が今のまま消す。lint の許可の一覧に issue の番号つきで3ファイルが残り、台帳と変更履歴にも書く |
| PR-2 | #271（K10） | 3 | 5つのファイルの型と処理を変えるのは #230 の直しと同じくらいだが、版の違う worker と daemon を実際のソケットでつなぐ heavy の試験（G7）が足されるので、2より大きい | Web UI が今のまま消す |
| PR-3 | #282（K11） | 2 | 2つの道と中央の繰り返し、i18n の2文、既存の試験の置き換え（G9） | 後に続く PR は無い。関所の外で別の issue にする 12・21・24 の道は残る。15・16 の同一性の保証も別の issue（12節4）で扱う |

全体で13とみる。前の版は #245 の直しを3として全体を9としていたが、基準を #272 に替えたので、数どうしは比べられない。

PR-1 の中は、#272 の 4節の順に積む。#230 の `15f3413e9` のマージ → K1 → K12 → K2・K3 → K4・K5・K7 → K6 → K8 → K9 の順で、#272 の R22（取り込みの後に各片付けの道具を呼ぶ）が #230 だけの途中のコミットで落ちることを、#272 の設計のとおり確かめる。統合ブランチにはマージのコミットで入れ、先端が途中のコミットを指さないようにする。

#269 を含む PR-1、遠隔の作業場所を保護する PR-2、Web UI のクローンとレポートを保護する PR-3 を、この順で間を空けずに出す。

## 10. この後

PR-1・PR-2・PR-3 の次に、[#279](https://github.com/j5ik2o/takt/issues/279)（安全に消す道）の順を上げて置く。この族の後は、取り込み・片付け・PR のマージ・遠隔・Web UI のどれでもクローンが消えず、置き場がふくらみ続けるからである。12節の4つの別の issue は、#279 と並べて、再現ができたものから直す。

## 11. 変更履歴の案

PR-1 の `CHANGELOG.md`（`[Unreleased]` の `### Changed`）：

```markdown
- `manager.preserve_goal_worktree: false` no longer deletes a goal task's work clone after `takt_merge_goal_task` integrates it (#284, #230, #281). TAKT keeps the clone, including ignored outputs, uncommitted changes, and `.takt/runs` records, and returns `worktreeKept` as it does by default. The response no longer contains `cleanupWarning`. When a project or global config file sets `false`, TAKT prints a `TAKT_INEFFECTIVE_CONFIG` warning once per process for that file. To delete a kept clone, check its contents and delete it by hand; a safe deletion path is planned in #279.
- `takt_remove_goal_task`, `takt_cleanup_tasks`, and `takt list` delete and merge remove only the task record and keep the local work clone (#272, #270). A successful PR merge task also keeps its work clone, so the finish hook can read it (#269). For completed PR merge tasks, non-interactive list rejects diff, sync, try and merge with exit code 1.
- Not yet changed in this release: removing a task assigned to a remote worker still deletes the worker's execution workspace, including its clone (#271). Web UI delete and merge still delete the central work clone and the central run reports (#282).
```

PR-1 の `docs/CHANGELOG.ja.md`：

```markdown
- `manager.preserve_goal_worktree: false` を書いていても、`takt_merge_goal_task` で取り込んだ後にゴールのタスクの作業用クローンを消さなくなりました (#284, #230, #281)。ignore された成果物、コミットしていない変更、`.takt/runs` の記録ごとクローンを残し、既定のときと同じく `worktreeKept` を返します。応答に `cleanupWarning` は入りません。プロジェクトかグローバルの設定ファイルに `false` があると、ファイルごとにプロセスで1回、`TAKT_INEFFECTIVE_CONFIG` の警告を出します。残したクローンを消すときは、中身を確かめてから手で消してください。安全に消す道は #279 で作ります。
- `takt_remove_goal_task`、`takt_cleanup_tasks`、`takt list` の削除と merge は、タスクの記録だけを外し、手元の作業用クローンを残すようになりました (#272, #270)。PR のマージ用のタスクが成功したときもクローンを残すので、終了フックがクローンを読めます (#269)。完了した PR マージタスクに非対話の一覧から diff・sync・try・merge を指定すると終了コード1で断ります。
- このリリースではまだ変わっていないこと：遠隔の worker に割り当てたタスクを外すと、worker の作業場所をクローンごと消します (#271)。Web UI の delete と merge は、中央の作業用クローンと中央の run のレポートを消します (#282)。
```

PR-2 と PR-3 では、それぞれ3つ目の項目から自分の分を消し、`### Changed` に「遠隔の worker は作業場所を残し、古い worker は接続できない（worker と daemon を同時に上げる）」「Web UI の delete と merge はクローンと run のレポートを残す」を足す。

## 12. 別の issue の案

どれも、統合ブランチの先端で再現してから j5ik2o/takt に立て、本文の先頭に「根の issue：#284」と書く。再現は別の担当が、一時の HOME と一時の Git リポジトリ（`GIT_ALLOW_PROTOCOL=file`）で行う。

1. **PR のマージ用のタスクの準備のやり直しが、stash と HEAD 以外の ref ごとクローンを消す（重6）。** `runPrMergeWorkflow`（`merge/index.ts:296-325`）の324行は、変更・ignore されたファイル・`MERGE_HEAD`・手元のコミットが無ければ、準備が済んでいないクローンを再帰で消して作り直す。stash にだけある編集と、別のローカルの ref は見ない。直し方の案は、ディレクトリがあれば残し、作り直すなら別の専有のパスで準備して記録を切り替える。再現は、stash だけ、別の ref だけ、Git の確認の間の書き込みの3つを分ける
2. **再実行の準備の `.takt` の同期が、品質ゲートの記録とクローンにだけある資源を消す（重7）。** `sync_project_local_takt_on_retry`（既定 true）で、`projectLocalTaktSync.ts:331-365` がクローンの `.takt` の資源を再帰で消す。`quality-gates/logs` も消える。直し方の案は、配る設定とクローン固有の出力を分け、少なくとも `quality-gates/logs` を同期の削除から外す。再現は、プロジェクトに同じ名前の資源がある形と無い形の2つ
3. **`takt list` の pull が、クローンにもとからあった `origin` と追跡の ref を消す（重10）。** `taskPullAction.ts:42-70,83-93` は固定の名前 `origin` で一時の remote を足し、足すのに失敗しても `finally` で `git remote remove origin` を流す。直し方の案は、この呼び出しが足せた専用の remote だけを外すか、設定を変えずに URL から fetch する。再現は、`origin` と追跡の ref を持つクローンで、足すのを失敗させる

4. **クローン作成失敗時の後始末が、同じパスに置き直された別のディレクトリを消す。** 根は #284。同期作成・非同期作成・作成直後のコールバックの失敗を個別に起こし、後始末の直前に元のディレクトリを移動して同じパスに別の目印を置く。置換先と元の meta の扱いを記録し、元の実体を保証できない場合は後始末を控える条件をこの issue で設計する。

## Quint

採らない。この設計は、予約・排他・実行の世代の遷移を入れない。関所は1回の同期の呼び出しで判定を終え、何も消さない。前の版で並んで動く処理との順番が問題になったのは、明示の false の削除と終了フックの間、確かめてから消すまでの間の meta と記録の書き換え、取り込みの間の再実行で、どれも消す道を外したので起きない。遠隔の ack は、今の `cleanupId` の照合のまま、書く値を1つ足すだけである。作ったばかりのクローンを捨てる間の入れ替わり（中5）は、同一性を持つ設計にせず、台帳に回した。fcac7ae5b のモデル（#230 の前の版）は、錠と rename の形のためのもので、この形には当てはまらない。

## 台帳

`docs/known-gaps.md` の「作業用クローンの削除の族（#284）」の節を直した。明示の false の2行（終了フックの途中で消せる、確かめてから消すまでの間の書き換え）は (A) で起きなくなったので消した。重6・重7・重10 の行には別の issue で扱う印を付け、重8・重9 の行には PR-1 の変更履歴に書くことを足した。中4・中5・重1 の残す側の半分・遠隔の `tmp`・lint に見えない形の行を足した。#230 の枝（`15f3413e9`）が足した「manager の合流と作業用クローンの片付け」の節と、#272 の枝（`a485fc520`）が足した「作業用クローンの片付けの道具（#272）」の節は、この枝には無い。実装の枝で #230 の枝をマージしたときに、6.1節の表のとおり、この節に合わせて1つにする。2回目の読みで残った重1・中1〜4・中6を台帳に6行足した。

## 上げる点

前の版の上げる点のうち、1（`hasUnpublishedPrWork` の断りの文）は 6.4節で決めた。2（準備のやり直しを残す理由）は重6として別の issue にしたので外した。4・11・12・14 は (A) で前提が無くなった。3・5・6・7・8・9・10・13 は、下の新しい点と5節・台帳に入れた。新しい点は次のとおりである。

1. **明示の false を書いた利用者の振る舞いが変わる。** 取り込みの後もクローンが残り、置き場がふくらむ。返事の `cleanupWarning` も無くなる。手で消すか #279 を待つことになる。警告はプロセスごと・ファイルごとに1回なので、長寿命プロセスでは最初にそのパスの明示の false を読み込んだときに出る
2. **警告は英語だけで出す。** 言語の設定は読み込んでいる最中の設定にあり、読み込みの中から別の設定を読む道を作らないためである。日本語の文は文書にだけ載る。警告の文は、試験で全体を比べる（G10）
3. **`resolveManagerConfig` から `preserveGoalWorktree` を外す。** 設定の形と保存には残すので、書いたままのファイルは読める。値を読める関数が無くなるので、#279 でこの設定に意味を戻すなら、つなぎ直す必要がある
4. **見積もりの基準の #272 の直しは、本番のコードがまだ無い。** 任せられた基準は #272 の直しだったが、済んでいるのは設計までなので、設計の大きさ（red 23件・muse 7件）を3とした。手を動かして済んだ #230 の直しを2として並べた
5. **作業用の枝の名前。** 任せられた枝 j5ik2o/takt-clone-family-design は、同じ先端（`36277894f`）で stingray の作業ツリーに取り出されていて、この作業ツリーでは取り出せない。そこで j5ik2o/takt-clone-family-design-a を同じ先端から作り、1コミットを足した。元の枝は動かしていない
6. **lint の許可を関数の単位にすると、名前の無い場所の削除を名前つきの関数に移す手間が PR-1 に入る。** 何か所あるかは、muse が一覧を空にして規則を流すまで分からない
7. **完了した PR のマージ用のタスクで、非対話の `diff` も断る。** 対話の画面にそろえたためで、今 `diff` を使っている台本があれば終了コード1になる
8. **23行の表に「3つの道を足す」は、重6 が12行目、重7 が21行目にもとからあったので、2行は印を付け直し、重10 だけを24行目として足した**

## 確かめていないこと

- 本番のコードも試験も書いていない。試作もしていない。2節〜4節の形は、`54b2f0c13` と `15f3413e9` のコードを読んだことだけによる
- 1節の行番号は `54b2f0c13` で読んだ。再現は 230-otherpaths-repro.md（`15aa25e36`）と 272-outside-repro.md（`512929bff`・`15f3413e9`・本家 main `1b1e6bb7c`）、読みの記録のままで、この木では流していない
- 遠隔のタスクの記録の `worktree_path` の扱い。手元のタスクは、実行を始めたとき（`taskLifecycleService.ts:845`）と終わったとき（同 744・778・882行）に `worktree_path` を書くことを読んで確かめた。遠隔のタスクは手元にクローンが無く、2.8節の道を通るので、関所の判定には入らない
- 4.2節の規則を実際に書いて `src/` に流していない。名前の無い場所の削除が何か所あるか、許可の一覧が何行になるかは分からない。`RuleTester` の使い方と、`eslint.config.js` に独自の規則を並べられることは、`catch-lint-rules.mjs` の形から推しただけ
- MCP サーバーの設定の snapshot（`server.ts:193`）が `loadProjectConfig` を通って作られるか
- `process.emitWarning` の警告が、daemon の起動の形（端末から、manager から自動で）で利用者に見える所に出るか。MCP サーバーでは標準エラーに出る
- `WORKER_PROTOCOL_VERSION` を上げたときに、接続の拒否がどの文で利用者に見えるか
- Web UI の確認の文が `i18n.js` のほかに無いこと。英語の確認の文の今の形（355・358行の英語側）は読んでいない
- `takt merge`（`merge/index.ts:94-100`）の端末で、場所の行を出す所が成功の表示の後に置けること
- `discardFreshClone` を `resolveTask.ts:384` に当てたときに、`createSharedCloneAbortable` の戻り値の型が `onCloneCreated` のコールバックまで届くこと
- 本家の main での同じ形
