# 作業用クローンの削除の族：clone.ts の `retireClone` を唯一の関所にする（#284。#230・#269・#270・#271・#272・#281・#282）

- 根の issue：#284。対象：#230・#269・#270・#271・#272・#281・#282。中1件：#230 の残す側の返事 `worktreeKept.path` が後続のクローンを指す（272-outside-repro.md の件1の「別に見つかったこと」）
- 木：統合ブランチ integration/takt-mcp の `54b2f0c13`（`512929bff` の子孫）。この設計の枝は j5ik2o/takt-clone-family-design。行番号はこの木のもの。`512929bff` から `54b2f0c13` までに、この設計に関わるディレクトリ（`src/features/{mcp,merge,tasks,workerPool,web-ui}`、`src/infra/{task,goals}`、`src/core/worker-pool`）で変わったのは7ファイルである。単独の質問の許可範囲の4ファイル（`standaloneInquiryScope.ts`、`standaloneInquiryOperations.ts`、`inquiry-files.ts`、`standalone-inquiries.ts`）と `gitRepositoryDirectory.ts` の追加のほかに、`src/features/mcp/server.ts`（358-370行の3行の置き換え）と `src/features/mcp/schemas.ts`（1行の置き換え）がある。どれも行の数を変えない置き換えか、削除の道の外のファイルなので、この設計が引く行番号は `512929bff` と同じである
- 取り込む元（枝は変えていない）：#230 は枝 j5ik2o/takt-226-230-design の `15f3413e9`（設計 `docs/design/issue-226-230-manager-merge-safety.md` と、red の T1〜T13、muse の本番の直し）。#272 は枝 j5ik2o/takt-272-design の `a485fc520`（設計 `docs/design/issue-272-cleanup-kept-clones.md`、red の R1〜R23 と muse の M1〜M7 の表。本番の直しは無い）
- 決め：元帥の 11/29 の決め。直す順を族の単位にし、clone.ts の削除を唯一の関所にする。既定は消さない。#230 の「数えずに残す」と #272 の「片付けの道具は一切消さない」を引き継ぐ。消すのは今の決めで消すと決まっている道（`preserve_goal_worktree: false` を明示した取り込み）だけ
- Quint：採らない。関所は1回の同期の呼び出しの中で判定と削除を終え、並んで動く処理との順番を新しく持たない（8節の後の「Quint」）

## 結論

作業用クローンを消す道は、今は少なくとも9つの入口に散っていて、それぞれが別の確認（置き場の境界だけ、`hasUnpublishedPrWork` だけ、何も見ない）をしてから `rmSync` か `cleanupOrphanedClone` を呼ぶ。直すたびに別の入口で同じ穴が見つかったのは、この散らばりが根だからである（#284）。

この設計では、`src/infra/task/clone.ts` に `retireClone` を1つ置き、タスクの作業用クローンを手放すすべての道をそこへ通す。`retireClone` は同期の関数で、Git を呼ばず、待たず、例外を投げない。タスクの記録の `worktree_path` を持ち主の主張とし、枝名の clone meta はその照合にだけ使う。結果は「残した（場所を確かめた）」「残した（場所を確かめられない）」「所有が分からないので残した」「消した」の4つと「何も無い」で返す。「人が破棄を承認した」（`discarded-with-approval`）は結果の型に入れるが、作る道をどこにも置かない（#279）。

消すのは、取り込みで `preserve_goal_worktree: false` を明示したときだけである。そのときも、記録の `worktree_path` と meta の指す先が同じ実体で、置き場の中のディレクトリで、ほかのタスクの記録がその場所を指しておらず、同じ枝で pending・running のタスクが無いことを、関所の中で確かめてから消す。どれかが言えなければ消さずに残す。これで #281（meta をたどって別のタスクのクローンを消す）と、中1件（残す側の返事が別のクローンを指す）が同じ処理で塞がる。

`removeClone` と `cleanupOrphanedClone` は clone.ts の外へ出さない。関所を通らない再帰の削除は、ESLint の独自の規則で見つける。規則は `src/` の中の再帰の削除をすべて報告し、理由を書いた許可の一覧にあるファイルだけを通す。一覧の各行に今も再帰の削除があることも試験で確かめる。

遠隔の worker（#271）は、同じ「既定は残す」の判定を worker の上で行い、消さずに残したことを ack で返す。プロトコルの版を上げ、古い worker は daemon に接続できないようにする。Web UI（#282）は、クローンを関所に通して残し、中央の run のレポートも消さない。

PR は3つに分ける。1つ目に、関所、lint、#230・#272・#270・#269・#281 と中1件を入れる。#230 と #272 は片方だけ出さない。2つ目が #271、3つ目が #282 である。1つ目の後に残る遠隔と Web UI の道は、lint の許可の一覧に issue の番号つきで残り、2つ目と3つ目でその行を消す。どの先端でも、今より消える物が増える形にはならない。

## 1. 関所の一覧：作業用クローンと、その中の成果物・run の記録を消す道

`src/` を `rmSync(`、`rm(`、`rmdirSync`、`rimraf`、`rm -rf`、`removeClone(`、`cleanupOrphanedClone(`、`promises.rm` で grep し、`.sh`（`src/core/runtime/presets/`）、`.mjs`、`execFile('rm', …)`、rename で外へ移してから消す形、`git clean`・`reset --hard` も見た。作業用クローン、その中の成果物、run の記録に届くものを1件1行にした。provider の一時ディレクトリ、設定の書き出し、パッケージの入れ替えなど、クローンに届かない再帰の削除は表に入れず、3節の許可の一覧に入れる。

`rimraf` と、子プロセスでの `rm` は `src/` に無かった。`reset --hard`（`clone.ts:225,357`）は、同じ呼び出しで作ったばかりのクローンにだけ流れる。

| # | 入口 | 呼ぶ関数 | 今の確認 | 消すもの | issue | 直した後 |
|---|---|---|---|---|---|---|
| 1 | `takt_merge_goal_task`（`preserve_goal_worktree: false`、取り込んだ道と取り込み済みの道） | `goalIntegrationOperations.ts:13-14` → `integration.ts:49-63,76-79,93` → `cleanupOrphanedClone`（`clone.ts:451-481`） | タスクが pending・running でないこと。meta の指す先が置き場の中であること。記録の `worktree_path` との一致は見ない | meta が指すディレクトリ（別のタスクのクローンでも消える）と meta | #230（明示の false）、#281 | `retireClone`（消してよい道）。2節の5つを確かめて消す |
| 2 | `takt_merge_goal_task`（既定。#230 の `15f3413e9` の残す側） | `integration.ts` の `keptCloneOutcome` → `inspectKeptCloneLocation(projectDir, branch)` | meta の指す先の境界と名前。記録は見ない | 消さない。返事・作業記録・通知に meta の指す先を書く | 中1件 | `retireClone`（残す）。場所は記録の `worktree_path` から取る |
| 3 | `takt_remove_goal_task`（通常のタスク） | `goalTaskRemovalOperations.ts:59` → `deleteTaskResources`（`taskDeleteActions.ts:43-49`）→ `deleteBranch`（`taskBranchLifecycleActions.ts:136-213`）の 144行 `rmSync(worktreePath)` | 結果があるときだけ SHA がゴールに入っているか（35-43行）。結果の無い failed は何も見ない。境界も見ない | 記録の `worktree_path` | #272、#270 | `retireClone`（残す） |
| 4 | 同じ、続けて | `deleteBranch` の 156行 `cleanupOrphanedClone` | meta の指す先が置き場の中か | meta が指す別のディレクトリと meta | #270 | 呼ばない。3 の `retireClone` が meta を照合だけに使う |
| 5 | 同じ、記録に `worktree_path` が無いタスク（遠隔のタスクの手元の分を含む） | `deleteBranch` の 197行 `cleanupOrphanedClone` | meta の指す先が置き場の中か | meta が指すディレクトリと meta | #270、#272 | `retireClone`（残す）。meta だけが指すクローンは「所有が分からない」 |
| 6 | `takt_remove_goal_task`（PR のマージ用のタスク） | `cleanupBranchIfPresent`（`taskDeleteActions.ts:19-41`）の 31行 `rmSync` | `assertReusableWorktreePath`（境界だけ）。MCP からは `hasUnpublishedPrWork`（27-34行。ignore と stash は見ない） | 記録の `worktree_path` | #272 | `retireClone`（残す）。`lstatSync` と `assertReusableWorktreePath` は今のまま残す |
| 7 | `takt_remove_goal_task`（遠隔に割り当てたタスク） | `deleteRemoteTask`（`taskDeletionService.ts:51-66`）→ `remoteWorkerRuntime.ts:76-82` の `workspace remove` → worker の `remoteWorker.ts:110-121` → `remoteTaskExecutor.ts:31-35` `rm(root)` | 何も見ない。予約と ack だけ | worker の `worker-executions/<id>` 全体（クローンと試行の入力・制御・一時の置き場） | #271 | worker が `retireWorkerWorkspace`（残す）を呼び、残したことを ack で返す（PR-2） |
| 8 | `takt_cleanup_tasks`（`all` の組） | `taskCleanupOperations.ts:11-28` → `executeTaskDeletion`（`taskDeleteExecution.ts:10-18`）→ 3〜6 | 何も見ない | 3〜6 と同じ | #272 | 3〜6 と同じ |
| 9 | `takt list` の削除（対話の `deleteTaskByKind`・`deleteConfirmedTasks`、非対話の `--action delete --yes`） | `taskDeleteActions.ts:51-123`、`listNonInteractive.ts:96` → 3〜6 | 何も見ない。確認は `Delete <kind> task "<name>"?` だけ | 3〜6 と同じ | #272 | 3〜6 と同じ |
| 10 | `takt list` の merge（対話の `index.ts:364,430`、非対話の `listNonInteractive.ts:171`） | `mergeBranch`（`taskBranchLifecycleActions.ts:82-132`）の 120行 `cleanupOrphanedClone` | meta の指す先が置き場の中か | meta が指すディレクトリと meta | #272 | `retireClone`（残す） |
| 11 | PR のマージ用のタスクの成功（`takt_merge_goal_pr` → daemon のキュー、`takt merge`） | `executePersistedPrMergeTask`（`merge/index.ts:224-236`）の 229行 `rmSync`、続けて `clearCompletedPrMergeWorktree` | `assertReusableWorktreePath` と `hasUnpublishedPrWork`（ignore と stash は見ない）。終了フックより前に消す（`taskExecution.ts:126-129`） | 記録の `worktree_path`（ignore された成果物と stash も） | #269 | `retireClone`（残す）。`worktree_path` も残すので、終了フックがクローンを読める |
| 12 | PR のマージ用のタスクの準備のやり直し（準備が済んでいないクローン） | `runPrMergeWorkflow`（`merge/index.ts:296-325`）の 324行 `rmSync` | 変更、ignore されたファイル、`MERGE_HEAD`、手元のコミット、Git の外のファイルが無いこと。stash と HEAD 以外の ref は見ない | 準備の途中で止まったクローン | 無い（台帳） | 関所の外。許可の一覧に入れ、stash を見ないことを台帳に書く（2.6節） |
| 13 | Web UI の delete と merge（中央の実行） | `task-actions.ts:700-718,885-894` → `cleanupCentralResources`（同 545-566）の 561行 `rm(worktreePath)` | 中央の所有の確認（`assertCentralWorktreeOwnership`）と枝の確認 | 中央の置き場のクローンと中央の meta、`branch -D` | #282、#284 | `retireClone`（残す。中央の置き場と meta の置き場を渡す）（PR-3） |
| 14 | 同じ、続けて | `CentralTaskRepository.deleteTask`（`centralStateRepository.ts:1748-1779`）の 1775行 `rm(runPath)` | `runsDirectory` の中か | `task.runIds` の run のディレクトリ（レポートは中央にだけある） | #282 | 消さない。run の削除の繰り返しを外す（PR-3）。クローンではないので関所には入れない（2.7節） |
| 15 | クローンの作成の失敗（`createSharedClone`・`createSharedCloneAbortable`） | `clone.ts:252,394` の `this.removeClone` | 同じ呼び出しで作ったパス | 作りかけのクローン | 無い | clone.ts の中のまま |
| 16 | 作成の直後の `onCloneCreated` のコールバックの失敗 | `resolveTask.ts:384` の `removeClone(result.path)` と `removeCloneMeta` | 同じ呼び出しで作った結果 | 作ったばかりのクローンと meta | 無い | clone.ts の `discardFreshClone(result)` を呼ぶ。`createSharedClone*` だけが返す型を受ける（2.6節） |
| 17 | 作り直しの前の後始末 | `clone-exec.ts:143-147` `cleanupPartialClone` | 作る前に宛先が無かったこと（`ENOENT`） | 同じ呼び出しが作り始めた宛先 | 無い | 許可の一覧 |
| 18 | system の PR の同期 | `system-pr-sync-worktree.ts:31,83` の `removeClone` | 同じ処理で作った一時のクローン | 一時のクローン | 無い | `discardFreshClone` を通せないので（`cloneAndIsolate` を直に呼ぶ）、許可の一覧。`removeClone` の代わりに自分の `rmSync` を持つ |
| 19 | Caccia の一時のクローン | `caccia/index.ts:52,87` | OS の一時ディレクトリに `mkdtemp` で作った物 | 一時のクローン（エージェントの出力も含む） | 無い | 許可の一覧。上げる点の10 |
| 20 | ゴールの合流の一時の置き場 | `merge-git.ts:64-65` | 同じ処理で作った一時の置き場 | 一時の置き場 | 無い | 許可の一覧 |
| 21 | 再実行の準備の `.takt` の同期 | `taskRetryPreparation.ts:82-91` → `projectLocalTaktSync.ts:45,331-365` | プロジェクトに無い資源 | クローンの `.takt` の `workflows`・`facets`・`steps`・`quality-gates`（`logs` を含む）・`config.yaml` | 無い（230-otherpaths-repro.md の件4c、中） | 関所の外。許可の一覧と台帳 |
| 22 | run の文脈の書き出しの失敗 | `taskSpecContext.ts:123,159`、`goalSpecificationContext.ts:33` | 同じ処理で作ったディレクトリ | クローンの中の `.takt/runs/<slug>/context/...` の作りかけ | 無い | 許可の一覧 |
| 23 | ゴールの削除 | `infra/goals/store.ts:130-145`（`.takt/tmp/deleted-goals/` へ rename してから消す） | ゴールの錠の中 | ゴールのファイル。タスクの記録とクローンには触れない | 無い | 許可の一覧。rename の形は lint に見えない（3.3節） |

表は23行で、作業用クローンかその中身、または run の記録に届く道が18行（1〜14、21〜22、と作成の失敗の15・16）、関所の外の一時の物が5行（17〜20、23）である。この族の issue が当たるのは 1〜11・13・14 の13行である。

## 2. 唯一の関所の形

### 2.1 置き場所と型

`src/infra/task/clone.ts` に、次の型と関数を置く。

```ts
export type CloneRemovalPolicy =
  | 'keep'                        // 既定。どの入口もこれ
  | 'remove-after-integration';   // 取り込みで preserve_goal_worktree: false を明示したときだけ

export interface CloneRetirementRequest {
  readonly projectDir: string;
  /** 手放すタスクの記録。呼び出し側が、外す・取り込む記録そのものを渡す */
  readonly task: { readonly name: string; readonly branch?: string; readonly worktreePath?: string };
  readonly policy: CloneRemovalPolicy;
  /** Web UI の中央の実行だけが渡す。省くと CloneManager.resolveCloneBaseDir と既定の meta の置き場 */
  readonly placement?: { readonly cloneBaseDir: string; readonly metadataDirectory: string };
}

export type CloneRetirement =
  | { readonly outcome: 'none' }
  | { readonly outcome: 'kept'; readonly location: { readonly verified: true; readonly path: string; readonly name: string } | { readonly verified: false };
      readonly removalFailed?: true }
  | { readonly outcome: 'kept-ownership-unknown' }
  | { readonly outcome: 'removed' }
  | { readonly outcome: 'discarded-with-approval' }; // #279。今は返す道が無い（上げる点の11）

export function retireClone(request: CloneRetirementRequest): CloneRetirement;
```

`removeClone`（`clone.ts:432-441,502-504`）と `cleanupOrphanedClone`（同 451-481,514-521）は export を外し、`CloneManager` のメソッドも private にする。クローンを消す `fs.rmSync` は、clone.ts の中で `retireClone`、`discardFreshClone`、作成の失敗の3か所からだけ呼ぶ1つの private の関数にまとめる。

`policy` を呼び出し側が選べるのは、取り込みの1か所だけである。`remove-after-integration` を渡せるのは `integrateGoalTask` だけにし、ほかの入口は `keep` を固定で渡す。3節の lint で、`remove-after-integration` の文字列が `integration.ts` の外に出たら報告する。

### 2.2 判定の順

`retireClone` は、1回の同期の呼び出しの中で、次の順に判定する。途中で Git は呼ばず、await もせず、別の関数から確かめた結果を受け取ることもしない。272-keep-check.md の重2（確かめた相手を削除の側へ渡していない）は、確認と削除を同じ関数の同じ呼び出しに入れることで生まれなくする。

1. **持ち主の主張を読む。** 記録の `worktreePath` が空でない文字列でなければ、枝名の meta を読む。meta が指す先に何かがあれば `kept-ownership-unknown`、無ければ `none` を返す。記録の無い場所を自分の物とは扱わない
2. **場所があるかを見る。** 記録のパスを `lstatSync` する。`ENOENT` なら `none`（利用者が手で消した後など）。ほかの失敗は「場所を確かめられない」として 4 へ進む
3. **所有を照合する。** 次のどれかが言えれば `kept-ownership-unknown` を返す
   - 枝名の meta があり、その実パスが記録の実パスと違う（#281 の形。meta は後続のクローン B を指している）
   - `tasks.yaml` に、名前の違う別の記録で、`worktree_path` の実パスが同じものがある
   - `policy` が `remove-after-integration` で、同じ枝を持つ別の記録が pending か running である
   - `tasks.yaml` が読めない、または形が壊れている（どちらも、照合ができないので所有が分からない側にする）

   `placement` を渡す Web UI の中央の実行では、ほかの記録はプロジェクトの `tasks.yaml` でなく中央の台帳にあり、台帳を読む処理は非同期である。そこで、中央では「別の記録」の照合を行わず、中央の meta の置き場の meta と、中央の所有の確認（`assertCentralWorktreeOwnership`）が先に済んでいることだけを使う。中央の道は `keep` だけなので、照合を省いても消える物は無く、場所を書くかどうかだけに効く
4. **場所を確かめる。** #230 の M5（`inspectKeptCloneLocation`）の5つの確認を、2つに分けて使う。入力は meta でなく記録のパスにする
   - 境界：置き場（`placement.cloneBaseDir` か `CloneManager.resolveCloneBaseDir`）の実パスの中にあり、置き場そのものでなく、実パスがディレクトリであること（M5 の1〜4）。これは消してよいかの条件にも使う
   - 名前：置き場からの相対パスが `[A-Za-z0-9._-]` の1〜128字の1つの名前であること（M5 の5）。これは作業記録と通知（Slack にも送る）に名前を書いてよいかだけの条件で、消してよいかには使わない
   境界と名前の両方を満たせば「確かめた」、どちらかを満たさなければ「確かめられない」
5. **消すかを決める。** `policy` が `keep` なら `kept` を返す。`remove-after-integration` で、4 の境界を満たし、3 で所有が言えたなら、そのディレクトリを消し、meta を読み直してまだ同じ実パスを指しているときだけ meta を外し、`removed` を返す。名前の条件は見ないので、置き場の2段下に作られたクローン（`worktree` に置き場の中のパスを指定したタスク）も、今と同じく消える。境界を満たさなければ消さずに `kept`（確かめられない）を返す。消す途中で失敗したら `kept` に `removalFailed` を付けて返す。部分的に消えていることがある

中身は数えない。Git に保存されていない物を数える形は、#230 の d4199fe69 への読みで数え落としと、数えた物と消す物のずれが出たので戻さない。明示の false で消すときも中身は見ない。false を書いた人は消えることを選んだと読む、という #230 の 3.2節の決めを引き継ぐ。

`hasUnpublishedPrWork` は、削除の条件にしない。因果の地図（769-path-roots.md の4節の表）は「`hasUnpublishedPrWork` を内容確認の部品にする」と書くが、既定は残すので、消すかを中身で決める場面が無い。中身で決める形は「数えずに残す」と食い違う（上げる点の1）。

### 2.3 結果の区別と、出す先

| 結果 | 意味 | MCP の返事 | 作業記録・通知・端末 |
|---|---|---|---|
| `none` | 記録の場所に何も無い | 何も足さない | 何も足さない |
| `kept`（確かめた） | 残した。場所は置き場の中の、このタスクの物 | `worktreeKept: { path }`（実パス） | 置き場の中のディレクトリ名（作業記録・通知）か実パス（端末と片付けの返事）を書く |
| `kept`（確かめられない） | 残した。場所を書けない | `worktreeKept: { pathUnverified: true }` | 場所を書かずに、残したことだけを書く |
| `kept-ownership-unknown` | このタスクの物だと言えないので残した。meta が別の場所を指す、別の記録が同じ場所を指す、など | `worktreeKept: { pathUnverified: true, ownershipUnverified: true }` | 場所を書かず、持ち主を確かめられなかったことを書く。meta が指す別のクローンの名前も書かない |
| `removed` | 明示の false で消した | 何も足さない（今と同じ） | 何も足さない（今と同じ） |
| `discarded-with-approval` | #279 で作る。今は返らない | — | — |
| `kept` に `removalFailed` | 消そうとして失敗した | `cleanupWarning: { reason: "The work clone could not be removed and was kept." }`。`path` は「確かめた」ときだけ | 何も足さない（今と同じ） |

今の `cleanupWarning` は `meta.clonePath` と例外の文をそのまま返す（`integration.ts:60-61`）。直した後は、確かめた場所と決まった文だけにする。

### 2.4 #230・#272 の決めとの関係

- 既定は `preserve_goal_worktree: true`（#230 の M1、`managerConfig.ts:30` の `?? true`）。設定を書かない人の取り込みは `keep`
- 片付けの道具（#272 の3つの道）は `keep` 固定。`--delete-worktree` も2つ目の確認も作らない
- clone meta は、消した場合を除いて触れない（#272 の 3.2節）。片付けで記録を外した後も meta は残る。残った meta は 2.2節の3で「別の記録」としては数えない（記録が無いので）。meta が残っていても、記録の `worktree_path` が別の場所を指す新しいタスクの取り込みでは、meta の不一致として `kept-ownership-unknown` になる
- セッションのファイル（`.takt/worktree-sessions/`）と枝の扱いは #272 の 3.2節のまま

### 2.5 入口ごとの呼び方

| 入口（1節の #） | 渡す記録 | `policy` | 結果の使い道 |
|---|---|---|---|
| 1・2 取り込み | 取り込むタスクの記録（`integrateGoalTask` が読む `task`） | 明示の false なら `remove-after-integration`、それ以外は `keep` | #230 の `worktreeKept`、作業記録、通知（6節） |
| 3〜6・8・9 片付け | `deleteTaskResources` が外す記録（`TaskListItem`） | `keep` | #272 の `worktreeKept`・`keptCloneNotes`、`takt list` の表示 |
| 10 `takt list` の merge | merge する記録 | `keep` | #272 の場所の行と4行 |
| 11 PR のマージ用のタスクの成功 | 完了を保存した記録 | `keep` | `takt merge` の端末に場所の行。キューの実行ではログだけ |
| 13 Web UI | 中央の記録。`placement` に中央の置き場と meta の置き場 | `keep` | Web UI の決まった文（6節） |
| 7 遠隔 | 関所ではなく worker の `retireWorkerWorkspace`（2.8節） | 残す | ack と返事 |

#272 の設計の `inspectKeptClone(projectDir, task)` は `retireClone({ ..., policy: 'keep' })` に置き換わる。1件につき1回、記録を外す前に、外すのと同じ記録で呼び、その結果を作業記録・返事・表示に使う、という #272 の 3.6節の決めはそのまま使う。`deleteBranch`・`mergeBranch`・`cleanupBranchIfPresent` からは、消す呼び出しを外し、代わりに呼び出し側が `retireClone` を1回呼ぶ。

### 2.6 タスクのクローンでない削除

`retireClone` には入れない。入れると、中身を調べてから消す形を関所に持ち込むことになり、2.2節の「数えない」と食い違うからである。

- 作成の失敗（1節の15）は clone.ts の中のまま
- 作成の直後の `onCloneCreated` のコールバックの失敗（16）は、clone.ts に置く `discardFreshClone(result: FreshClone)` を呼ぶ。`FreshClone` は、`createSharedClone`・`createSharedCloneAbortable` の戻り値にだけ付く branded type（区別のための目印の型）で、ほかの場所からは作れない。実行の時には何も確かめず、呼べる場所を型で限るだけである
- 17〜20・22・23 は、lint の許可の一覧に理由と一緒に置く
- 12（準備のやり直し）は、今の確認のまま許可の一覧に置き、stash と HEAD 以外の ref を見ないことを台帳に書く。準備が済む前に止まったクローンの中身は、`cloneAndIsolate` と準備の手順が作った物に限られる。消さずに残す形にすると、止まった準備を自動でやり直せなくなる（上げる点の2）

### 2.7 中央の run のレポート（#282）

中央の `runs/<runId>/` はクローンの外にあり、clone.ts の関所は持てない。そこで PR-3 で、`CentralTaskRepository.deleteTask` から run のディレクトリを消す繰り返し（`centralStateRepository.ts:1769-1776`）を外し、Web UI の delete と merge のどちらでも run を残す。守るのは、消す処理そのものが無いことと、3節の lint（`centralStateRepository.ts` を許可の一覧から外すので、再帰の削除を書き戻すと報告される）である。delete も残すので、今の確認の文（「所有成果物を削除」）と既存の試験 `web-ui.integration.test.ts:2743-2761` の期待は変わる（上げる点の7）。

### 2.8 遠隔の worker（#271）

worker の上で、関所と同じ「既定は残す」の判定を行ってから ack する。

- clone.ts に `retireWorkerWorkspace(workspaceRoot: string): 'kept' | 'none'` を置く。中身を読まず、消さない。`lstat` で有無だけを見る
- `remoteTaskExecutor.ts:31-35` の `operation === 'remove'` は、`rm(root)` の代わりにこれを呼ぶ
- worker の返事（`remoteProtocol.ts:55-56` の `workspace`）に `retirement: z.enum(['kept', 'none'])` を足し、`operation` が `remove` のときは必須にする（`superRefine` で確かめる）。版を上げるので、`retirement` の無い `remove` の返事を出す worker は接続できない
- daemon（`remoteWorkerRuntime.ts:205-212`）は、`remove` の返事なら `exists` によらず cleanup の要求を出す。`remoteTaskLifecycle.ts:74-79` は `deletion` に `remote_ack: true` と `remote_retained: retirement === 'kept'` を書く。今の `request.operation === 'remove' && request.exists` で返る条件は外す。外さないと、残した worker の返事で ack が書かれず、ホストは60秒で失敗する
- `deleteRemoteTask`（`taskDeletionService.ts:51-66`）は、`remote_retained` を戻り値で返す。`removeTaktGoalTask` は、それが true なら返事に `worktreeKept: { remoteWorker: true }` と決まった1文（6節）を足す。パスは worker の上にあり、ホストでは確かめられないので返さない
- worker は `worker-executions/<id>` の全体（`clone`、`input`、`control`、`tmp`、`attempts/*`）を残す。TAKT が worker に渡す認証情報は環境変数で渡り（`remoteTaskExecutor.ts:73-83`）、TAKT がファイルに書くことは無い。ただし、`tmp` はエージェントの子プロセスの `TMPDIR` なので、provider の CLI がそこに何を書くかは確かめていない（上げる点の6）
- `WORKER_PROTOCOL_VERSION` を上げる。メッセージの `envelope` の `protocolVersion` は `z.literal`（`remoteProtocol.ts:46`）なので、古い worker は新しい daemon に接続できず、`remove` を受け取って消すことも無い。古い daemon と新しい worker の組も接続できない。worker と daemon を同時に上げる必要がある（上げる点の6）

## 3. 関所を通らない削除を機械で見つける

### 3.1 型と export

- `removeClone`・`cleanupOrphanedClone` を export しない。clone.ts の外から呼べば、型の検査（`tsc`）で落ちる。今の呼び出し元は `integration.ts:58`、`taskBranchLifecycleActions.ts:120,156,197`、`resolveTask.ts:384`、`system-pr-sync-worktree.ts:31,83` で、どれも 2.5節・2.6節のとおりに置き換える
- `discardFreshClone` は `FreshClone` の型だけを受ける
- `CloneRemovalPolicy` の `remove-after-integration` を `integration.ts` の外で書いたら、次の lint で報告する

### 3.2 ESLint の独自の規則

`scripts/catch-lint-rules.mjs` と同じ形で `scripts/recursive-removal-lint-rules.mjs` を足し、`eslint.config.js` の `src/**/*.{ts,tsx}` の段に `takt/recursive-removal-through-gate` を `error` で入れる。

規則が報告するもの：

1. `rmSync`・`rm`・`rmdirSync`・`rmdir` の呼び出しで、名前の呼び出しでも、`fs.`・`fsp.`・`promises.` を前に付けた呼び出しでも、引数に `recursive: true` を持つもの。第2引数が文字どおりのオブジェクトでないもの（変数で渡すもの）も報告する
2. `rimraf` の import
3. `execFile`・`execFileSync`・`spawn`・`spawnSync` で、第1引数が `'rm'`、または `exec`・`execSync` で、文字どおりの文字列が `/\brm\s+-\w*r/` に当たるもの
4. `'remove-after-integration'` の文字どおりの文字列が `src/infra/goals/integration.ts` と `src/infra/task/clone.ts` の外にあるもの

`src/infra/task/clone.ts` は対象の外にする。ほかのファイルは、規則の設定に書いた許可の一覧（ファイルのパスと理由）にあるときだけ通す。報告の文は「作業用クローンを消すなら、src/infra/task/clone.ts の retireClone を通してください。一時の置き場を消すなら、scripts/recursive-removal-lint-rules.mjs の許可の一覧に、消す物と理由を書いてください。」にする。

許可の一覧は、1節の grep で出た再帰の削除のうち、クローンに届かないものと、1節の12・17〜23のファイルである。PR-1 の時点では、まだ寄せていない入口の3ファイルも、issue の番号を理由に入れる。

| ファイル | 理由 | 消える時 |
|---|---|---|
| `src/features/workerPool/remoteTaskExecutor.ts` | #271。worker の作業場所の削除（PR-2 で外す） | PR-2 |
| `src/features/web-ui/task-actions.ts` | #282・#284。Web UI のクローンの削除（PR-3 で外す） | PR-3 |
| `src/infra/task/centralStateRepository.ts` | #282。中央の run の削除（PR-3 で外す） | PR-3 |
| `src/features/merge/index.ts` | 準備が済む前に止まった PR のクローンの作り直し（324行）。成功の後の削除（229行）は PR-1 で外す | 残す |
| `src/infra/task/clone-exec.ts`、`src/infra/workflow/system/system-pr-sync-worktree.ts`、`src/features/caccia/index.ts`、`src/infra/goals/merge-git.ts` | 同じ処理で作った一時のクローンと置き場 | 残す |
| `src/infra/task/projectLocalTaktSync.ts`、`src/features/tasks/execute/taskSpecContext.ts`、`src/features/tasks/execute/goalSpecificationContext.ts`、`src/infra/goals/store.ts` | クローンの `.takt` の同期、作りかけの run の文脈、ゴールのファイル | 残す |
| ほかの `src/infra/{devin,copilot,claude,providers,deepseek-harness,managed-providers,formal-spec,config,progress-notes,service,worker-pool}`、`src/infra/task/{enqueueService,companion-git-diff-reader}.ts`、`src/features/{config,repertoire,exec,interactive,workflowAuthoring}`、`src/features/tasks/{githubImages,orderRevision}.ts`、`src/features/tasks/execute/workflowExecutionBundle.ts`、`src/shared/utils/private-file.ts`、`src/commands/repertoire/{add,remove}.ts` | provider・設定・パッケージ・画像・一時ファイルの置き場。どれもクローンに届かない | 残す |

最後の行は、muse が実際に lint を流して出たファイルを1行ずつに分け、理由を書く。数は grep から見て30前後と見込むが、数えていない（確かめていないこと）。

### 3.3 lint の試験と、見えない所

`src/__tests__/recursiveRemovalLint.test.ts`（unit。ESLint の `RuleTester` と `ESLint` クラスを使う）で、次を確かめる。

- 過去の実際の形が報告されること。`rmSync(task.worktreePath, { recursive: true, force: true })`（`taskDeleteActions.ts:31`、`merge/index.ts:229`）、`rmSync(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })`（`taskBranchLifecycleActions.ts:144`）、`await rm(root, { recursive: true, force: true })`（`remoteTaskExecutor.ts:34`）、`await rm(worktreePath, { recursive: true, force: true })`（`task-actions.ts:561`）、`await rm(runPath, { recursive: true, force: true })`（`centralStateRepository.ts:1775`）、`fs.rmSync(clonePath, { ... })`、変数で渡した options、`execFileSync('rm', ['-rf', p])`、`'remove-after-integration'` を書いた別のファイル
- 許可しないもの：`rmSync(path, { force: true })`（再帰でない）、clone.ts の中の削除
- 今の `src/` に規則を当てると、報告が許可の一覧のファイルだけに出ること
- 許可の一覧の各ファイルが、今も1件以上報告されること。直して再帰の削除が無くなったのに一覧に残った行は落ちる。PR-2・PR-3 で一覧の行を消し忘れると、この試験が落ちる

規則に見えない物は次のとおりである。台帳にも書いた。

- `src/__tests__/`（`eslint.config.js` の `ignores`）
- シェル（`src/core/runtime/presets/*.sh`、builtins の手順の中のコマンド、エージェントが Bash で打つ `rm -rf`）。エージェントの Bash は、#230 の M4 の指示の文だけが守る
- rename で外へ移してから消す形（`infra/goals/store.ts:138-141` の形）。移した先の `rmSync` は報告されるが、移すこと自体は見えない
- 許可したファイルの中に、任意のパスを受けて再帰で消す関数を書き、別のファイルから呼ぶ形。許可の一覧を足すときの読みで見る
- `git clean`、`git reset --hard`、`git worktree remove`、`git stash drop` などの Git の削除。今の `src/` で再帰の削除に当たるのは、新しいクローンの `reset --hard` だけだった

## 4. 各 issue の塞がり方

| issue | 今 | 直した後 |
|---|---|---|
| #230 | 既定の false で、取り込みの後にクローンと ignore された成果物・run の記録が消える | 既定の true で `retireClone`（`keep`）を通る。数えずに残し、確かめた場所だけを返事・作業記録・通知に書く（#230 の `15f3413e9` の形。場所は記録から取る） |
| #230 の明示の false | meta をたどって、中身を確かめずに消す | `retireClone`（`remove-after-integration`）。記録・meta・境界・ほかの記録・同じ枝の動いているタスクを確かめてから消す。言えなければ残す。中身は見ない（今と同じ） |
| #269 | PR のマージ用のタスクの成功で、終了フックの前に ignore された成果物と stash ごと消す | `retireClone`（`keep`）。`clearCompletedPrMergeWorktree` も呼ばないので、`worktree_path` が残り、終了フックが `TAKT_FINISH_WORKTREE_PATH` でクローンを読める |
| #270 | 結果の無い failed のクローンと、meta が指す別のクローンを消す | 3〜5 の道が `retireClone`（`keep`）だけを呼ぶ。記録は外れ、クローンは残る。meta が指す別のクローンには触れない。結果の無い failed の記録を `discardUnmerged` なしで外してよいかは、#272 の 5節のとおり #270 に残る問いで、この設計では決めない |
| #271 | worker が作業場所を中身ごと再帰で消してから ack する | worker が `retireWorkerWorkspace` で残し、`retirement: 'kept'` を返す。daemon が ack を書き、ホストは記録を外して `worktreeKept: { remoteWorker: true }` を返す。古い worker はプロトコルの版で接続できない（PR-2） |
| #272 | 取り込みで残したクローンを、`takt_remove_goal_task`・`takt_cleanup_tasks`・`takt list` の削除と merge が消す | 4つの道が `retireClone`（`keep`）だけを呼ぶ。#272 の `a485fc520` の返事・表示・作業記録・件数の決めをそのまま使う |
| #281 | 明示の false の取り込みが、枝名の meta をたどって、同じ枝の running の別タスクのクローンを消す | 2.2節の3で、meta の実パスが記録の実パスと違うので `kept-ownership-unknown`。どちらのクローンも消さない。同じ枝で running のタスクがいることでも同じ結果になる |
| 中1件（残す側の `worktreeKept.path` が後続のクローンを指す） | `inspectKeptCloneLocation` が枝名の meta を読む | 場所を記録の `worktree_path` から取り、meta が違う場所を指せば所有が分からないとして場所を出さない。後続のクローンの名前は返事・作業記録・通知に出ない |
| #282 | Web UI の delete と merge が中央の run のレポートを消す。クローンも消す | クローンは `retireClone`（`keep`、中央の置き場）で残し、run の削除を外す（PR-3） |

272-outside-repro.md の2件は、ここで扱う。件1（明示の false が別のクローンを消す）は #281 の行で塞ぐ。件1の再現の 1b の「置き場の中のクローンでないただのディレクトリも消える」は、記録の `worktree_path` がそのディレクトリを指し、meta も同じ所を指すときだけ消える形に狭まる。そのタスク自身が自分の場所として記録した所なので、消してよい側とした。件2（Web UI）は #282 の行で塞ぐ。

## 5. #230（`15f3413e9`）と #272（`a485fc520`）から使う所と組み直す所

### 5.1 設計と本番の直し

| 元 | そのまま使う | 組み直す |
|---|---|---|
| #230 M1（`managerConfig.ts:30` の `?? true`） | そのまま | — |
| #230 M2（`integration.ts` の `cleanupIntegratedTaskClone`・`keptCloneOutcome`） | 作業記録の一文と長さの確保（`integratedSummaryText`）、取り込み済みの道で記録を足さないこと、`store.update` を1回にすること | 消す側と残す側の両方を `retireClone` の1回の呼び出しにする。`cleanupOrphanedClone` と `loadCloneMeta` を `integration.ts` から外す。結果の4つを 6節の文に当てる |
| #230 M3（`notifications.ts`、`labels_{ja,en}.yaml`） | 確かめたとき・確かめられないときの2つの文と、一文の分を先に取る形 | 所有が分からないときの文を1つ足す（6節） |
| #230 M4（manager の指示と MCP の説明） | 取り込みは既定でクローンを残す、`worktreeKept` が返ったクローンは manager が消さない、通知を重ねない、決まった一文 | `takt_remove_goal_task` の文は #272 の 3.5節の文に置き換える（#272 の付録のとおり） |
| #230 M5（`inspectKeptCloneLocation(projectDir, branch)`） | 境界・ディレクトリ・名前の5つの確認 | 入力を meta から記録のパスに変え、`retireClone` の中の判定の4つ目にする。export しない。中1件はここで塞がる |
| #230 の文書（`docs/configuration*.md`、変更履歴） | 既定の変更、`worktreeKept` の条件、明示の false で消える物 | 明示の false でも、所有を確かめられないときは残すことを足す |
| #230 の台帳（`15f3413e9` の `docs/known-gaps.md` に足した「manager の合流と作業用クローンの片付け」の節、13行） | approve の行、手で書いた `merge.prepare_workflow` の行 | `takt list` と MCP の2つが消す行は外す。明示の false の行は、所有の照合を入れた形に書き直す。この枝の台帳の節（「台帳」の節）と1つの節に合わせる |
| #272 2.1節〜3.1節（消す呼び出しを外す） | 外す4か所と、`cleanupBranchIfPresent` の `lstatSync`・`assertReusableWorktreePath` を残すこと | 外した所に、呼び出し側から `retireClone`（`keep`）を1回呼ぶ。`inspectKeptClone` は作らない |
| #272 3.2節（周りの物） | そのまま。meta には触れない | — |
| #272 3.3節（返事と表示の文、決まった失敗の文、i18n の鍵） | そのまま | 所有が分からないときの場所の行を1つ足す（鍵 `taskDeletion.worktreeKeptOwnershipUnverified`） |
| #272 3.4節（作業記録） | そのまま | 所有が分からないときの一文を足す |
| #272 3.5節（指示と MCP の説明） | そのまま | — |
| #272 3.6節（呼ぶ所と、`takt_cleanup_tasks` の一度に外す件数） | そのまま | 場所の確認の関数の名前が `retireClone` に変わるだけ |
| #272 4節（#230 と1つの PR） | そのまま | 8節の PR-1 に入れる |
| #272 6.2節（手で片付ける案内） | そのまま | #269 で残す PR のクローンも案内の対象に足す |
| #272 2.4節（外した2件） | — | 件1は #281、件2は #282 として、この設計の中で扱う |

### 5.2 #230 の red（T1〜T13）

`15f3413e9` の試験の前準備 `saveTaskClone`（`it-goal-mcp.test.ts:1064-1076`、`a28d5f3e3`）は、記録の `worktree_path` と meta を同じパスにする。そのため、記録から場所を取っても、ほとんどの行の期待は変わらない。

| # | 扱い | 理由 |
|---|---|---|
| T1（設定の既定） | そのまま | 設定の読み込みは変えない |
| T2〜T4（取り込んだ道・偽の Webhook・取り込み済みの道） | そのまま | 記録と meta が同じパス |
| T5（明示の false で消える） | そのまま通る。期待に「meta のファイルが無い」と「タスクの枝が残る」を足す | 記録と meta が一致し、同じ枝で動くタスクが無い |
| T6（明示の true） | そのまま | — |
| T7（手で消したクローン） | そのまま | 記録のパスに何も無いので `none` |
| T8（場所を確かめられない記録の5つの形） | 組み直す | 今の形のうち「置き場の親」「置き場の中の普通のファイル」「外を指すリンク」は meta だけを書き換え、記録は正しいクローンを指す。直した後は meta の不一致として `ownershipUnverified` が付く。記録のパスを書き換える5つの形（場所を確かめられない）と、meta だけを書き換える3つの形（所有が分からない）に分ける |
| T9（中身の無いクローン） | そのまま | — |
| T10（上限近くの目的文） | そのまま。所有が分からない一文でも1件足す | 一文の長さが変わる |
| T11（通知の本文） | 足す | 所有が分からない文の日英 |
| T12（MCP の説明） | #272 の付録のとおり組み直す | remove の半分を #272 の R20 に置き換える |
| T13（manager の指示） | そのまま | — |

### 5.3 #272 の red（R1〜R23）

| # | 扱い | 理由 |
|---|---|---|
| R1・R2・R4〜R11・R13〜R16・R18〜R23 | そのまま | 3〜6・8〜10 の道は `keep` なので、#272 の期待と同じ結果になる |
| R3（meta だけが別のクローンを指す failed） | 組み直す | クローン・別のクローン・meta がどれも変わらない期待はそのまま。返事の `worktreeKept` が `{ pathUnverified: true, ownershipUnverified: true }` になり、`keptCloneNotes` の先頭が所有が分からない行になる |
| R12（`takt list --yes`） | 一部を組み直す | 317行の meta だけのタスクで、場所の行の代わりに所有が分からない行が出る（2.2節の1） |
| R17（`deleteBranch`・`mergeBranch` が消さない） | 組み直す | `cleanupOrphanedClone` が export されないので、モックで「呼ばない」を見る期待は外す。本物のクローンと meta を置いて残ることを見る半分を残す |

### 5.4 2つの枝の扱い

実装の枝は統合ブランチの先端から作り、j5ik2o/takt-226-230-design（`15f3413e9`）をマージしてから、この設計の組み直しを上に積む。j5ik2o/takt-272-design は文書だけなのでマージしない。#272 の設計の文書は、その枝に経緯として残す。red と muse はこの文書の表に従う。

## 6. 返事と表示と通知の文

場所を書くのは、`retireClone` が「確かめた」と返したときだけである。ファイル名、件数、Git の出力、例外の文は、どの文にも入れない。

### 6.1 今までの設計の文（そのまま使う）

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

### 6.2 足す文

| 所 | ja | en |
|---|---|---|
| 所有が分からない：作業記録（英語だけ） | — | ` Kept a work clone, but could not confirm that it belongs to this task, so the location is not recorded.` |
| 所有が分からない：通知（`manager.notificationIntegratedCloneKeptOwnershipUnverified`） | 作業用クローンがこのタスクの物だと確かめられなかったので、場所は書かずに、消さずに残したまま記録しました。 | TAKT could not confirm that the work clone belongs to this task, so it kept the clone and recorded this without the location. |
| 所有が分からない：片付けと `takt list` の場所の行（`taskDeletion.worktreeKeptOwnershipUnverified`、MCP の `keptCloneNotes`） | 作業用クローンは消さずに残しました。このタスクの物だと確かめられなかったので、場所は出していません。 | Kept the work clone without deleting it. It could not be confirmed as this task's clone, so its location is not shown. |
| 明示の false で消せなかった：`cleanupWarning.reason` | — | `The work clone could not be removed and was kept.` |
| #269：`takt merge` の端末（`merge.prClonePreserved`。確かめられない・所有が分からないときは上の行の文を使う） | PR の作業用クローンは消さずに残しました: {path} | Kept the PR work clone without deleting it: {path} |
| #271：遠隔のタスクの `takt_remove_goal_task` の `keptCloneNotes`（PR-2） | — | `The work clone is kept in the remote worker's workspace. Check its contents on the worker before deleting it.` |
| #282：Web UI の delete の確認（PR-3。`web-ui/public/i18n.js:355`） | このタスクの記録を削除しますか？作業用クローンと run のレポートは残ります。 | Delete this task record? Its work clone and run reports are kept. |
| #282：Web UI の merge の確認（同 358行） | このブランチを merge してタスクの記録を削除しますか？作業用クローンと run のレポートは残ります。 | Merge this branch and delete the task record? Its work clone and run reports are kept. |

所有が分からないときも、消す前に確かめる4行は出す。ただし `<clone>` に当てはまる場所を出していないので、利用者は `takt list` や `takt_list_tasks` の一覧で、外す前の記録を見て場所を探すことになる（#272 の上げる点の1と同じ）。

## 7. red（Sonnet）と muse の表

### 7.1 red

#230 と #272 の表の行は 5.2節・5.3節のとおりに引き継ぐ。足すのは次の G1〜G9 である。文は全体の一致で比べ、クローンが残ることは置いたファイルの中身の一致で見る。新しいファイルは `tsconfig.tests.json` に足し、`scripts/test-classification.mjs` の層に入れ、`releaseVerificationWiring.test.ts` を単独で流す。

| # | ファイル（層） | 確かめること | PR |
|---|---|---|---|
| G1 | `clone-retirement.test.ts`（新。light IT。一時のディレクトリに本物の置き場・meta・`tasks.yaml`） | 2.2節の判定を1行ずつ。記録のパスが無い、meta だけ、記録のパスに何も無い、meta が別の場所、別の記録が同じ場所、同じ枝で running の記録、置き場の外、普通のファイル、外を指すリンク、範囲の外の名前、`keep` で確かめた、`remove-after-integration` で消す（meta を外す）、消す直前に meta が別の場所に書き換わっている（meta を外さない）、消す途中の失敗（`removalFailed`）。どの行でも例外を投げない | PR-1 |
| G2 | `it-goal-mcp.test.ts`（heavy 並列） | #281：明示の false で、同じ枝の後続のタスク B を running にし、B のクローンを `createSharedClone` で作ってから A を取り込む。A と B のクローンと B のコミットしていないファイルが残り、返事が `{ pathUnverified: true, ownershipUnverified: true }`。272-outside-repro.md の 1a の手順 | PR-1 |
| G3 | 同じ | 中1件：既定の設定で G2 と同じ形を作って取り込む。返事・作業記録・通知・偽の Webhook のどれにも B の名前とパスが無く、所有が分からない文と全体で一致する | PR-1 |
| G4 | `merge-clone.integration.test.ts`（heavy） | #269：`until: prepare` と `merge` のそれぞれで、ignore された mp4 と stash を置いた PR のクローンが成功の後も残り、記録の `worktree_path` が残り、終了フックが `TAKT_FINISH_WORKTREE_PATH` でクローンと mp4 を見る。230-otherpaths-repro.md の件1の手順 | PR-1 |
| G5 | `recursiveRemovalLint.test.ts`（新。unit） | 3.3節の4つ | PR-1 |
| G6 | `clone.test.ts` ほか、`removeClone`・`cleanupOrphanedClone` を import している試験（`runAllTasks-concurrency`、`it-system-pr-sync-effects`、`cli-worktree`、`system-pr-sync-worktree`、`goal-integration-state`、`clone-metadata-central`、`system-step-services`、`taskBranchLifecycleActions`） | export を外した後に、作成の失敗と一時のクローンの削除が今と同じく消すことを、公開の関数（`createSharedClone`・`discardFreshClone`・PR の同期）を通して確かめる形に直す | PR-1 |
| G7 | `it-worker-pool-remote.test.ts`（heavy） | #271：遠隔のタスクを `takt_remove_goal_task` で外すと、worker の `worker-executions/<id>/clone` と mp4 が残り、記録が外れ、返事に `worktreeKept: { remoteWorker: true }` と決まった文がある。60秒待たずに返る | PR-2 |
| G8 | `remote-protocol.test.ts` か同等の unit | 版の違う worker の接続が拒まれる。`retirement` の無い `remove` の返事が形の検査で拒まれる | PR-2 |
| G9 | `web-ui.integration.test.ts`（既存の 2743-2761行を置き換え） | #282：Web UI の delete と merge の後に、中央のクローンとコミット済みのファイル、`runs/<runId>/reports/review.md` が残り、タスクの記録が外れる。確認の文が 6.2節と一致する。272-outside-repro.md の件2の手順 | PR-3 |

red の件数は、#230 の T1〜T13 の13件（組み直し T8・T12、足し T5・T10・T11）、#272 の R1〜R23 の23件（組み直し R3・R12・R17）、足す G1〜G9 の9件で、合わせて45件である。

### 7.2 muse

| # | ファイル | 直すこと | 外すと落ちる red | PR |
|---|---|---|---|---|
| K1 | `src/infra/task/clone.ts` | `retireClone`、`discardFreshClone`、`removeClone`・`cleanupOrphanedClone` の export を外す。#230 の M5 を判定の4つ目に組み直す | G1・G3・T7・T8、R1・R5・R12 | PR-1 |
| K2 | `src/infra/goals/integration.ts`、`src/infra/config/managerConfig.ts` | #230 の M1・M2 を `retireClone` の呼び出しで組み直す | T1〜T10、G2・G3 | PR-1 |
| K3 | `src/infra/goals/notifications.ts`、`src/shared/i18n/labels_{ja,en}.yaml` | #230 の M3 と、6.2節の所有が分からない文、`merge.prClonePreserved`、`taskDeletion.worktreeKeptOwnershipUnverified` | T11、R23、G3 | PR-1 |
| K4 | `src/features/tasks/list/{taskBranchLifecycleActions,taskDeleteActions,taskDeleteExecution,index,listNonInteractive}.ts` | #272 の M2・M3。消す呼び出しを外し、`retireClone`（`keep`）を1回呼ぶ | R1〜R4・R9・R12〜R19・R22 | PR-1 |
| K5 | `src/features/mcp/{goalTaskRemovalOperations,goalWrite,taskCleanupOperations}.ts` | #272 の M4・M5 | R1〜R11・R22 | PR-1 |
| K6 | `src/features/merge/index.ts`、`src/features/tasks/execute/resolveTask.ts`、`src/infra/workflow/system/system-pr-sync-worktree.ts` | #269：229-231行の削除と `clearCompletedPrMergeWorktree` を `retireClone`（`keep`）に置き換え、`takt merge` で場所の行を出す。384行は `discardFreshClone`。PR の同期は自分の `rmSync` を持つ | G4・G6 | PR-1 |
| K7 | `builtins/{ja,en}/facets/{instructions,knowledge}/manager.md`、`src/features/mcp/{server,goalTaskRemovalSchemas,schemas}.ts` | #230 の M4 と #272 の M6 | T12・T13、R20・R21 | PR-1 |
| K8 | `scripts/recursive-removal-lint-rules.mjs`（新）と `.d.mts`、`eslint.config.js` | 3.2節の規則と許可の一覧 | G5 | PR-1 |
| K9 | `docs/configuration*.md`、`docs/task-management*.md`、`docs/cli-reference*.md`、`docs/goal-management.md`、`CHANGELOG.md`、`docs/CHANGELOG.ja.md` | #230 の文書と #272 の M7。#269 で PR のクローンが残ること、明示の false でも所有を確かめられなければ残すことを足す | 無い。書く人が一時のリポジトリで道を流して確かめる | PR-1 |
| K10 | `src/features/workerPool/{remoteTaskExecutor,remoteWorker,remoteWorkerRuntime}.ts`、`src/core/worker-pool/remoteProtocol.ts`、`src/infra/task/{remoteTaskLifecycle,taskDeletionService,taskRecordSchemas}.ts`、`src/infra/task/clone.ts`（`retireWorkerWorkspace` の中身）、K5 の遠隔の返事 | 2.8節。許可の一覧から `remoteTaskExecutor.ts` を外す | G7・G8 | PR-2 |
| K11 | `src/features/web-ui/task-actions.ts`、`src/infra/task/centralStateRepository.ts`、`web-ui/public/i18n.js` | 2.7節。許可の一覧から2ファイルを外す | G9 | PR-3 |

muse は11件で、PR-1 が9件、PR-2 と PR-3 が1件ずつである。

## 8. 大きさと PR の分け方

相対の見積もりは、#245 の直しを3としたときに、全体で9とみる。因果の地図の見積もり（8）より1大きい。差は、lint の規則と許可の一覧、遠隔のプロトコルの版を上げること、Web UI の run を族に入れたことである。

| PR | 入れる物 | 大きさ | 1つだけ入ったときに残る道 |
|---|---|---|---|
| PR-1 | 関所（K1）、#230（K2・K3・K7・K9 の分）、#272（K4・K5）、#270・#281・中1件（K1 の判定）、#269（K6）、lint（K8） | 6 | 遠隔（#271）と Web UI（#282）が今のまま消す。lint の許可の一覧に issue の番号つきで3ファイルが残り、台帳にも書く。今より消える物は増えない |
| PR-2 | #271（K10） | 2 | Web UI が今のまま消す |
| PR-3 | #282（K11） | 1 | 無い |

PR-1 の中は、#272 の 4節の順に積む。#230 の `15f3413e9` のマージ → K1 → K2・K3 → K4・K5・K7 → K6 → K8 → K9 の順で、#272 の R22（取り込みの後に各片付けの道具を呼ぶ）が #230 だけの途中のコミットで落ちることを、#272 の設計のとおり確かめる。統合ブランチにはマージのコミットで入れ、先端が途中のコミットを指さないようにする。

PR-1 が大きすぎて分けるなら、#269（K6 のうち `merge/index.ts`）だけを PR-1b として後に出せる。PR-1b が入る前は、PR のマージ用のタスクの成功の道が今のまま消すだけで、#230 だけ・#272 だけの木はできない。PR-1b の前は、許可の一覧の `merge/index.ts` の理由に #269 を書く。#230 と #272 は PR-1 から分けない。

PR-2 と PR-3 は、どちらが先でもよい。どちらも PR-1 の後に出す。先に出すと `retireClone` が無いからである。

## Quint

採らない。関所は1回の同期の呼び出しで判定と削除を終え、確認と削除の間に別の処理を待たない。並んで動く処理との順番を持つのは、明示の false の削除と終了フックの間（台帳）と、遠隔の ack の予約だけで、前者は今と同じ、後者は ack を書く条件を1つ足すだけである。fcac7ae5b のモデル（#230 の前の版）は、錠と rename の形のためのもので、この形には当てはまらない。

## 台帳

`docs/known-gaps.md` に「作業用クローンの削除の族（#284）」の節を足した。#230 の枝（`15f3413e9`）が足した「manager の合流と作業用クローンの片付け」の節と、#272 の枝（`a485fc520`）が足した「作業用クローンの片付けの道具（#272）」の節は、この枝には無い。実装の枝で #230 の枝をマージしたときに、5.1節の表のとおり、この節に合わせて1つにする。

## 上げる点

1. **`hasUnpublishedPrWork` を削除の条件にしなかった。** 因果の地図の4節の表は「`hasUnpublishedPrWork` を内容確認の部品にする」と書く。既定は残すので、中身で消すかを決める場面が無く、使うと「数えずに残す」と食い違う。`takt_remove_goal_task` で PR のマージ用のタスクを外すときの `hasUnpublishedPrWork` の断り（`goalTaskRemovalOperations.ts:27-34`）は、消さなくなった後も今のまま残る。断りの文は「破棄するなら discardUnmerged を」と言うが、指定しても何も消えない。文を変えるか、断り自体を外すかは決めていない
2. **準備が済む前に止まった PR のクローンの作り直し（`merge/index.ts:324`）は、関所に入れずに消すまま残した。** 今の確認は stash と HEAD 以外の ref を見ない。残す形にすると、止まった準備を自動でやり直せなくなる。台帳に1行書いた
3. **#269 の直しで、PR のマージ用のタスクのクローンがすべて残る。** `clearCompletedPrMergeWorktree` を呼ばなくなるので、完了した PR のタスクは `worktree_path` を持ち続け、`takt list` の対話の画面では `Work clone: <path>`（#272 の文）が出る。置き場は、取り込みと片付けの分に加えて、PR のマージの分もふくらむ。手で消す案内（#272 の 6.2節）に PR のクローンを足す
4. **所有の照合で、同じ `worktree_path` を持つ別の記録を「所有が分からない」とした。** TAKT 自身はこの形を作らない。再実行・requeue・instruct は同じ名前の記録を書き換え（`taskLifecycleService.ts:845,882`、`taskRetryPreparation.ts:82-91`）、新しい記録を足す所（同 166・184・292行）は、PR のマージ用のタスクの新しいパス（166行）のほかは `worktree_path` を写さない。この形になるのは、利用者が `tasks.yaml` を手で書いたときだけで、そのときは明示の false でも消えずに残る
5. **明示の false の利用者で、記録に `worktree_path` の無い古いタスクは、消えずに残る。** 今は meta だけで消している。所有を言えないので残す側に変えた。利用者向けの文書と変更履歴に書く
6. **遠隔の worker は、作業場所をいつまでも残す。** worker のディスクが増え続け、消すのは worker の上の手だけになる。プロトコルの版を上げるので、daemon と worker を同時に上げないと、遠隔の実行そのものが止まる。古い worker が消し続ける形を避けるために、こちらを選んだ。版を上げずに、`retirement` の無い返事を受けた daemon が ack を書かない形もあるが、その場合は古い worker がもう消した後になる。worker の `tmp` は残るので、provider の CLI が一時のファイルに認証の情報を書くなら、それも残る
7. **Web UI の delete でも、中央の run のレポートを消さなくした。** 今の delete の確認の文と既存の試験は、run を消すことを意図している。merge だけ残す形もあるが、「既定は消さない」と #272 の「片付けは記録だけを外す」に合わせた。中央の run は、手で消すまで増え続ける
8. **MCP の返事に `ownershipUnverified` と `remoteWorker` を足す。** #230 の `worktreeKept` の形が増える。manager の指示の文（#230 の M4）は「`worktreeKept` が返ったクローンは消さない」なので、形が増えても指示は同じでよいとした
9. **lint の許可の一覧が30前後のファイルになる見込み。** 一覧を足すときの読みが守りの一部になる。テストのファイル、シェル、rename、Git の削除は規則に見えない（3.3節）
10. **Caccia の一時のクローンは、エージェントの出力ごと消すまま残した。** OS の一時ディレクトリに `mkdtemp` で作り、PR へ push した後に消す物で、タスクのクローンではないとした。ignore された出力を残したい使い方があるかは調べていない
11. **「人が破棄を承認した」の結果は、型にだけ入れた。** `discarded-with-approval` を `CloneRetirement` に入れ、返す道をどこにも置かない。呼び出し側は、この結果を「消えた」と同じに扱う分岐を持つ。#279 で安全に消す道を作るときに、この結果を返す処理と、承認を何で表すかを決める
12. **明示の false で消すときも、中身は見ない。** #230 の決めを引き継いだ。ignore された成果物、コミットしていない変更、run の記録、stash は、所有の照合を通れば消える
13. **見積もりが因果の地図より1大きい。** 遠隔のプロトコルの版と Web UI の run を族に入れた分である
14. **明示の false で、記録と meta が同じ所を指していれば、クローンでないただのディレクトリも消す。** 272-outside-repro.md の 1b の形のうち、そのタスク自身が自分の場所として記録した所は、消してよい側にした。`.git` がディレクトリとしてあること（`lstat`）を消す条件に足せば、クローンでないディレクトリは残せる。足すと、`.git` を消してしまったクローンも残る

## 確かめていないこと

- 本番のコードも試験も書いていない。試作もしていない。2節の形は、`54b2f0c13` と `15f3413e9` のコードを読んだことだけによる
- 1節の行番号は `54b2f0c13` で読んだ。再現は 230-otherpaths-repro.md（`15aa25e36`）と 272-outside-repro.md（`512929bff`・`15f3413e9`・本家 main `1b1e6bb7c`）の記録のままで、この木では流していない
- 遠隔のタスクの記録の `worktree_path` の扱い。手元のタスクは、実行を始めたとき（`taskLifecycleService.ts:845`）と終わったとき（同 744・778・882行）に `worktree_path` を書くことを読んで確かめた。遠隔のタスクは手元にクローンが無く、2.8節の道を通るので、関所の判定には入らない
- 3.2節の規則を実際に書いて `src/` に流していない。許可の一覧のファイルの数は見込みである。`RuleTester` の使い方と、`eslint.config.js` に独自の規則を2つ並べられることは、`catch-lint-rules.mjs` の形から推しただけ
- `WORKER_PROTOCOL_VERSION` を上げたときに、接続の拒否がどの文で利用者に見えるか
- Web UI の確認の文が `i18n.js` のほかに無いこと。英語の確認の文の今の形（355・358行の英語側）は読んでいない
- `takt merge`（`merge/index.ts:94-100`）の端末で、場所の行を出す所が成功の表示の後に置けること
- `discardFreshClone` を `resolveTask.ts:384` に当てたときに、`createSharedCloneAbortable` の戻り値の型が `onCloneCreated` のコールバックまで届くこと
- 本家の main での同じ形
