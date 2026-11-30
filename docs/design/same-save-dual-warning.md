# 同じ保存の manager 通知失敗と終了フック未実行を1行にまとめる（#188・#200）

ローカル実行と daemon worker pool の claim/setup で、同じタスクの同じ保存に対して manager への通知と終了フックの呼び出しが両方失敗したら、内訳を含む警告を1行出す。ローカルでは stderr に、worker pool では daemon の既存診断ログに届ける。初回は実行開始前の保存を対象とし、読めないタスク内容の保存も含める。

独立レビューを受け、改訂前の枝 `j5ik2o/takt-188-dual-warning`（`294f0e593`）を残し、設計と既存 red を別のローカル枝に移した。着手時のフォーク `integration/takt-mcp` は `c1e225e3253e42159607875b9fb7e291afdf7032`。リモートとローカルの追跡 ref は、項目581の調査で固定した SHA と一致した。この SHA を新しい枝の基点とした。以下の既存実装の行番号もこの SHA を指す。以前の設計 `8a33773e4` と red `e0149299` は `e626fcce3` を基点とする。[#188](https://github.com/j5ik2o/takt/issues/188)・[#200](https://github.com/j5ik2o/takt/issues/200)・[#193](https://github.com/j5ik2o/takt/pull/193)

## #193 で worker pool にも通知とフックが入った

| 実行経路 | 保存後の通知 | 終了フック |
| --- | --- | --- |
| ローカルの claim | `claimTasksWithGoalCompletions` が保存済み状態をタスクごとに受け、`publishSetupFailure` が失敗時に `warn()` で stdout に出す（[claimTasks.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/features/tasks/execute/claimTasks.ts#L34) の34–59・142–149行） | `claimAvailableTasks` が保存済み状態の配列を渡す（[parallelExecution.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/features/tasks/execute/parallelExecution.ts#L331) の345–348行）。`runTaskFinishHooksForStates` は config 読み失敗の対象全件、または起動時に例外になったタスク名と最初の理由を stderr の1行にまとめる（[taskFinishHook.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/features/tasks/execute/taskFinishHook.ts#L281) の281–309行） |
| worker pool の組み込み start・遠隔 claim | `BuiltinProjectRuntime` が内容不読・setup 失敗を保存し、`saveCompletion` から同じ `publishSetupFailure` を呼ぶ（[builtinProjectRuntime.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/features/workerPool/builtinProjectRuntime.ts#L169) の169–176・196–200・235–265行）。#235 で消えた runtime 割り当ての保存もここに加わった | `scheduleFinishHook` は保存1件ごとに `[task]` を渡す。同じ関数が子の stderr に警告する。start/remote の返事はフック完了を待たず、runtime の `close` が実行中のフックを待つ（同ファイル207–215・317–326行） |

保存には `run_slug: setup-<uuid>` と `completion_publication_pending: true` が付く。ローカルでは同じ `store.update` に複数件が入っても、保存後の callback は1件ずつ呼ばれる。組み込み start と遠隔 claim も保存できた状態を渡す。[taskLifecycleService.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/infra/task/taskLifecycleService.ts#L324) の324–375・489–495行。

daemon は `BuiltinProjectHost` を作り、子が `BuiltinProjectRuntime` を実行する。現行の host は子 stdout を破棄し、子 stderr の末尾8 KiBを異常終了診断用に保持する。正常稼働中はその stderr を利用者へ転送しない。#200 の「worker pool の扱いが設計にない」という指摘は残っていたが、通知とフックの実装は #193 で入っている。[runDaemon.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/features/daemon/runDaemon.ts#L201) の201–208行、[子のエントリーポイント](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/app/worker-pool-project/index.ts#L7) の7–34行、[projectHost.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/infra/worker-pool/projectHost.ts#L21) の21–39行。

## 照合する単位は1プロジェクトの1タスクの1保存

保存済みの `TaskState.name` と `TaskState.runSlug` の組で照合する。保留の寿命は、ローカルなら1回の claim とそれに続くフック呼び出し、worker pool なら1回の `saveCompletion` から対応するフック処理の終了までとする。保存前のタスク、別タスク、別試行、daemon による再送を照合に使わない。配列をコピーしても結果は同じになるよう、保留を関数の引数で明示的に渡す。

| 保存後の結果 | 出力 |
| --- | --- |
| 通知失敗とフック未実行が同じ保存で起きた | 両方の理由を含む警告1行。ローカルは stderr、worker pool は host の daemon 診断 |
| 通知だけ失敗した | その保存の既存の manager 警告を1行。ローカルも worker pool 子も既存の `warn()` を使う |
| フックだけ呼べなかった | 既存のフック警告を使う。ローカルは呼び出し単位で集め、名前の重複を除いて先頭10件と残り件数を出す。worker pool 子は保存1件の stderr |
| 通知とフックの呼び出しに失敗がなかった | この設計による警告は出さない。フック未設定もここに含む |

同じ呼び出しに両方失敗の保存が N 件あれば N 行になる。片側だけの保存が混在しても出力の規則は保存ごとに適用する。フックだけの集約には、両方失敗として処理済みの名前や理由を入れない。残ったフック失敗の先頭の理由を使う。manager 通知だけが N 件なら従来どおり N 行になる。

### runner の起動結果でフック未実行を判定する

実行ファイルが存在しないと、子は `spawn` イベントを出さずに `error`（ENOENT）を通知する。現行の `runBoundedCommand` はこのエラーを `result.error` に入れて resolve する。終了処理で kill に失敗した場合も同じ欄に入るので、`result.error`、`exitCode: null`、ENOENT のいずれか単独では未起動と判定できない。[bounded-command-runner.ts:54–56,87–115,144–164](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/shared/utils/bounded-command-runner.ts#L54)

runner は子の `spawn` を観測し、その前に受けた子の起動エラーを結果上で明示する。同期的な `spawn` 例外も起動を試みた箇所で識別し、例外を伝える既存の契約は保つ。任意の reject を未起動の証拠にしない。config が読めずに呼び出せなかった場合と、runner が起動前の失敗と識別した場合を集約候補にする。起動後の非0終了、時間切れ、終了処理失敗は従来のフック失敗表示を使う。起動前でも中止や時間切れだけで起動失敗と推定しない。

`callHook` は単独表示を出す前に判定結果を `runTaskFinishHooksForStates` へ渡す。照合した保存では集約行だけを選ぶ。通知が成功した保存では、実際の ENOENT が現在出している単独表示を本数・出力先とともに引き継ぐ。既存の config 読み例外・起動例外の単独表示も残す。ローカルで残った複数の未実行警告をまとめる場合は、そのグループの先頭の理由と最大10名を使う。`runTaskFinishHooksForStates` は保存済み状態を受け取り、`tasks.yaml` を再読しない。[taskFinishHook.ts:159–190,281–309](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/features/tasks/execute/taskFinishHook.ts#L159)

### フックの受領時に保留を一度だけ渡す

1. **保存側が保留を作る。** ローカルでは `claimAvailableTasks` が claim 前に保留を用意し、`claimTasksWithGoalCompletions` の保存後 callback で記録する。worker pool では `saveCompletion` が保存1件分を用意する。`publishSetupFailure` は通知例外を捕捉し、既存の構造化ログを残したうえで、保存の識別子と従来の manager 警告に必要な情報を返す。照合する呼び出し元がない場合や `runSlug` がない場合は従来の警告をその場で出す。
2. **フック処理が受け取った時点で所有が移る。** ローカルはフック呼び出しが保留を受領した時点、pool はスケジュールされたフック処理が保留を受領した時点で、受け取った側だけが保留を回収する。pool では受領と `pendingHooks` の登録を同期的に確定した後に `hooks` IPC を送る。ローカルの claim や pool のスケジュールが受領前に例外になった場合は、保存側の `finally` が残りを従来の manager 警告として1回ずつ出す。受領後に `hooks` の送信で例外が起きても所有を戻さず、すでに始まった処理は `pendingHooks` に残す。この経路の `hooks` 送信では、同期例外と callback error を通常応答から隔離する。
3. **フック側が照合して回収する。** フックを呼べなかった状態と保留を保存ごとに照合し、対応する保留を消費してから集約行を出す。未設定、対象0件、起動後の失敗、正常終了、照合前の例外で残った保留は、受領した側の `finally` で消費して manager 警告を出す。出力の失敗で消費済みの保留を戻さない。pool はフック結果も警告の送達も待たずに start/remote の応答を返し、runtime の `close` が登録済みの処理を待つ。

`publishAndClearPendingMark` で初回通知が失敗すると、保存時に書いた再送印がその時点では残る。daemon は再送一巡で、削除保護中なら保留し、ゴールが消失または完了済みなら印だけを消す。対象のゴールが継続中なら通知を試みる。フックが終わるまでの間に通知済みになる場合もある。警告は初回の失敗と保存時の再送印を伝え、将来の配信や出力時点の印の有無を約束しない。印を消す操作だけが失敗した場合は通知成功で、既存の警告を出す。再送処理は照合用の保留を作らず、フックも集約 IPC も再実行しない。[goalCompletionPublication.ts:34–47](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/infra/task/goalCompletionPublication.ts#L34)、[pendingGoalTaskCompletions.ts:23–58](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/features/daemon/pendingGoalTaskCompletions.ts#L23)

### 集約した警告を daemon の既存診断に届ける

子は集約警告を既存のプロジェクト IPC に型付きの自発通知として1回送る。`ProjectReplySchema` に通知種別を追加し、host は `finished` や `hooks` と同様、リクエストIDに対応する応答を探す前に処理する。警告用の送信で同期例外や callback error が起きても警告の送信処理内で扱い、通常応答の送信失敗を扱う `stop()` は呼ばない。受信した警告の出力失敗で pending の応答や次の inspect を失敗させない。到達可否が不明なときの再送は行わず、同じ警告を子 stderr に重ねて書かない。host では `reportDaemonError` を1回呼んで daemon stderr に1行を出し、既存の `DaemonLogger` に同じ内容を1レコード残す。ログが書けるとき、常駐・自動起動で利用者が確認する先は `$TAKT_CONFIG_DIR/daemon-logs/*.json`（既定は `~/.takt/daemon-logs/*.json`）の `message`。診断レコードは非同期で書く。書き込み失敗は既存の診断経路で扱い、同期的な出力例外は通知を処理する分岐で捕捉する。応答処理の失敗として host を閉じる分岐には渡さない。[projectProtocol.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/core/worker-pool/projectProtocol.ts#L21) の21–39行、[projectHost.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/infra/worker-pool/projectHost.ts#L45) の45–55行、[diagnostics.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/infra/daemon/diagnostics.ts#L17) の17–23行、[runDaemon.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/features/daemon/runDaemon.ts#L329) の329–330行。

片側だけの警告は現行の出力先と本数を引き継ぐ。このため worker pool で片側だけが失敗した場合、子の警告が通常稼働中の daemon 診断に新たに出ることはない。host の打ち切り警告は、終了待ちが5秒に達しても子が終了せず、受信済みの `hooks` 通知に実行中のフック名がある場合に出る（`projectHost.ts` 113–127行）。判定前の打ち切りは新しい集約を生成しない。強制終了や IPC 切断では、打ち切り警告と、判定・送達が済んでいない集約行の記録を保証しない。正常終了までに受信した集約は1回処理し、終了診断の子 stderr に同じ行を残さない。

1行にタスク名、両方の失敗理由、保存時に記録した再送印、フックは再試行しないことを書く。起動失敗の理由は固定の `could not start` とし、実行ファイル名、引数、起動エラーの原文、スタックを新しい警告や IPC に載せない。config 読み失敗は `could not read project configuration` とする。manager の理由は既存の `sanitizeSensitiveText` で伏せ、完成した行にも `sanitizeSensitiveText` と `sanitizeTerminalText` を適用する。子が送るのは表示用の行だけで、host でも診断直前に同じ処理を適用する。

ログの上限は、伏せと制御文字の処理を終えた `message` 全体で UTF-8 16 KiB。長いタスク名と可変の理由を文字の途中で切らずに短縮し、両方の失敗を示す見出しと固定説明は残す。子で送信前に上限を適用し、host の出力でも守る。16 KiB 以内でも同時32書き込みの上限やストレージ障害で記録できない場合がある。daemon stderr とログの成功件数は別々に数える。[logger.ts:13–21](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/infra/daemon/logger.ts#L13)

```text
Saved task "goal-task" in .takt/tasks.yaml. Initial manager notification failed (ENOSPC). A notification retry mark was recorded at save time. Task finish hook was not run (could not start). The hook will not be retried.
```

## 遠隔終端と通常完了は後続に置く

| 経路 | 同じ保存を確認できる条件 | 後続に置く理由 |
| --- | --- | --- |
| 遠隔 worker の finish/fail（#193 の W6） | 同じ割り当ての新しい終端レコードが書かれ、通知と `onTerminal` がそのレコードを使う。renew、古い実行からの要求、保存を伴わない重複は対象外（[remoteTaskLifecycle.ts](https://github.com/j5ik2o/takt/blob/c1e225e3253e42159607875b9fb7e291afdf7032/src/infra/task/remoteTaskLifecycle.ts#L134) の134–195行） | 専用の通知失敗処理が infra にある。そこで保存と通知失敗を一緒に callback へ渡す変更と、遠隔の再送・応答の検証が必要になる。初回で作る保存1件分の処理は再利用できる |
| ローカル・組み込み worker の通常のゴール完了（#216、#193 の W5） | `withTaskFinishHook` が検出した新しい終端状態と、その後に `publishTaskCompletion` が通知する保存が一致する場合。`tasks.yaml` 再読に失敗して保存を特定できない場合や、別試行へすり替わった場合は照合の対象外とし、後続の red で確かめる（`taskExecution.ts` 124–129行、`taskFinishHook.ts` 193–229・332–359行、`parallelExecution.ts` 491–502行、`builtinProjectRuntime.ts` 269–279行、`claimTasks.ts` 94–134行） | フックが通知より先に動く。#216 の再送印を含む通常完了の契約を守りつつ、結果が指す保存とフック側の保存を照合する設計が必要になる |

中断回復と消失 run の調停は通知側、中止ゴールの pending 保存と公開後の `pr_failed` → `completed` はフック側の処理を対象とする既存の経路であり、この変更の対象外。

この文書で、worker pool を対象に含める範囲と出力先を明記したので、設計レビューで合意できれば #200 の未記載は解消する。#188 の claim/setup の受け入れ条件は初回実装と red の通過で満たす。#188 全体を閉じるには、遠隔終端と通常完了を実装するか、それらを別件に切り出して初回の受け入れ範囲を確定する必要がある。

## 既存 red を維持し、worker pool の応答と到達先を検査する

統合先端で前回確認した既存の通常試験は7ファイル98件。unit 32件、通知再送の light IT 18件、フック通知の対象指定 Heavy IT 26件、worker pool 完了通知の対象指定 Heavy IT 22件。この設計改訂では通常試験の前回結果を参照する。

元の `e0149299` の red と、`8a33773e4` で改訂した red の試験ファイルを、新しい枝と同じ固定 SHA の隔離コピーでそれぞれ実行した。元の red は1件中1件が警告2本を観測して失敗した。移植した red は3件中3件が警告本数の期待で失敗した。単独の両方失敗は合計2本（期待1本）、両方失敗2件は stdout 2本（期待0本）、混在は stdout 2本（期待1本）。移植したファイルの内容は改訂前の枝と同一。既存 red はローカルの2関数を直接呼び、例外の注入で未起動を表している。実装時に共通 fixture を明示的な保留の受け渡しと runner の未起動判定へつなぎ、保存・出力・件数の期待は維持する。[same-save-dual-warning.test.ts](../../src/__tests__/same-save-dual-warning.test.ts#L92)

| 追加する red | 判定点 | 対応する本番関数 |
| --- | --- | --- |
| ローカルの本番 claim で両方失敗・manager のみ・フックのみが混在 | 保存ごとの件数とフック単独の集約を確認。配列をコピーしても結果が同じ。同名別試行を対応づけず、残ったフックだけの先頭理由と先頭10名を表示 | `claimAvailableTasks`、`claimTasksWithGoalCompletions`、`runTaskFinishHooksForStates` |
| 実在しないフックと通知失敗 | 一時ディレクトリの存在しない実行ファイルを実際に指定する。runner を reject させるモックを使わず、起動前のエラーから集約1行になり、初回通知失敗と固定の起動失敗理由を含むことを確認 | `runBoundedCommand`、`callHook`、`runTaskFinishHooksForStates` |
| 片側だけ失敗する場合と起動後の失敗 | 通知成功＋不存在フックは既存単独表示1回。通知失敗＋フック成功・未設定は既存 manager 警告1回。起動済みの非0、時間切れ、終了処理失敗は従来の表示を使い、通知失敗が重なっても集約しない。pool の片側失敗は自発 IPC 0通 | `publishSetupFailure`、`runBoundedCommand`、`callHook`、`scheduleFinishHook` |
| 保留の移譲と pool の非同期応答 | 受領前の例外、対象0、slug なしで保留を残さず従来の manager 警告1回。slug なしのフック失敗は従来の単独表示。組み込み start と遠隔 claim で内容不読・setup 失敗を分担し、フック処理をゲートする。ゲート中に declined/null が返り、manager 単独警告と集約 IPC は0。受領・登録後の `hooks` 送信が同期例外または callback error になっても同じ順で進む。解放後のフック処理1回と集約通知1通、`close` の待機を確認 | `claimAvailableTasks`、`saveCompletion`、`scheduleFinishHook`、`BuiltinProjectRuntime.close`。既存 worker pool 完了通知 IT の fixture |
| 再送と印の消去 | 集約時に照合した保存を特定し、初回通知失敗で保存時の印があること、継続中のゴールで再送一巡後にイベント1件と印の除去があることを確認。先に再送が済んでも文面は初回の事実を述べ、フック・保留・集約 IPC は増えない。印消去だけの失敗は既存の通知済みの警告で、集約しない | `publishAndClearPendingMark`、`publishPendingGoalTaskCompletions`、`runTaskFinishHooksForStates` |
| host の既存診断への到達と失敗の隔離 | 子の生存中に自発 IPC 1通、daemon stderr 1行、書き込み成功時の JSON 1件を別々に確認。子の stdout/stderr に集約行がなく、長い名前・理由を伏せた後も UTF-8 16 KiB 以下で固定説明と両理由が残る。子の送信の同期例外と callback error、host の出力例外の後も通常応答と次の inspect が通る。終了診断と打ち切り警告は別に件数を確認 | 子の通知送信、`ProjectReplySchema`、`BuiltinProjectHost`、`reportDaemonError`、`DaemonLogger` |

初回は保存・印・イベント同一性・lease・応答の順序を引き継ぐので、Quint の新規モデルは不要。これらの遷移を変える案に広がった場合は、既存の `specs/quint/worker-pool-completion-publication` と `specs/quint/normal-completion-publication` の該当遷移を再確認する。
