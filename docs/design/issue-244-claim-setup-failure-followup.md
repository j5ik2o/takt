# #244：#235 の追いの点検で見つかった中3・軽2 の再現と重さ

[#244](https://github.com/j5ik2o/takt/issues/244) の5件のうち、重いもの（秘密が漏れる・データを失う・許可の範囲の外に届く・守りを素通りする）は0件だった。そのため、この文書は直しの設計ではない。再現の結果と重さを決めた根拠を残す。5件はどれも `docs/known-gaps.md` に1行ずつ足し、その箇所を次に触るときに直す。

点検の表（bug-mode-table-20261129.md）は中3 を「重いの疑い (b) データを失う」としていた。再現の結果、中3 で失われるデータは無いと分かったので、疑いを解いて中とする（2節）。

調べた版は統合ブランチ integration/takt-mcp の先端 `274dbf02a`（#235 の直し、[PR #242](https://github.com/j5ik2o/takt/pull/242) のマージ）である。

## 1. 中1〜3 は3件とも先端で再現する

再現には、使い捨ての作業ツリーに置いた試験を1本使った。試験は `src/__tests__/it-worker-pool-runtime.test.ts` の #235 の節（R1〜R8）と同じ準備で、一時の HOME と mock provider を使う。この試験はリポジトリに入れていない。障害は3件とも試験の中から差し込んだ。差し込み方は各項に書く。入力と出力の対は付録にある。

### 中1：保存の後にロックの解放が失敗すると、通知と終了フックが出ない

`withGoalExecutionLock` を包み、元の処理が返った直後に1回だけ `EIO` の例外を投げるようにした。`tasks.yaml` に failed を書いた後の、`goal-execution.lock` の解放の失敗に当たる。本物の解放の処理は壊していない。

builtin の `start` も remote の `claim` も、例外を呼び出し元へ返した。記録は failed で保存され、印（`completion_publication_pending`）も残った。manager への通知は0件で、終了フック（`runTaskFinishHooksForStates`）は呼ばれなかった。

- 原因：`failGoalTaskSetup`（`src/infra/task/taskLifecycleService.ts:344–366`）は、ロックの処理が投げると保存した状態を返せない。そのため、呼び出し元の `saveCompletion`（`src/features/workerPool/builtinProjectRuntime.ts:175,196–200,249–251`）に届かない。builtin の catch は `acquisitionFailed`（同 `:81–84`）で、取得の失敗でない例外は投げ直す。project host はその例外を `error` の応答にするだけで、止まりはしない（`src/app/worker-pool-project/index.ts:34`）。
- 後で戻るもの：通知は、印が残るので daemon の出し直し（`src/features/daemon/watchSource.ts:154–178`、`pendingGoalTaskCompletions.ts:23–58`）が送るはずだ。これはコードを読んで判断したもので、試験では確かめていない。終了フックは出し直しの対象に無いので、戻らない。
- 重さ：中。タスクの記録は正しく保存される。失うのは、利用者が設定した終了フックの1回の実行だけである。

### 中2：確かめ直しで runtime.yaml を読めなくても、名前が戻ったときと同じ応答になる

R2・R8 と同じく、`failGoalTaskSetup` の直前で runtime.yaml を書き換えた。中身は構文の壊れた YAML（`provider: [unterminated`）と、名前を戻した元の YAML の2通りである。builtin の preflight は、R8 と同じ選択のエラーを投げるスタブを使った。

builtin はどちらも `{ kind: 'declined' }` を返し、remote はどちらも `{ kind: 'claim', assignment: null }` を返した。タスクは pending のままで、通知も無かった。呼び出し元からは2つを見分けられない。

- 原因：`runtimeAssignmentUnavailableReason`（`src/features/tasks/execute/runtimeAssignmentGuard.ts:29–33`）は、そのタスクの名前についての選択のエラーでない例外を `undefined` にする。
- 重さ：中。壊れた runtime.yaml のまま次の claim が来ると、preflight や `prepareInput` が同じ読み込みの例外を投げる。builtin は今の preparation failure の扱いになり、remote は例外を呼び出し元へ返す。どちらも記録を書き換えず、タスクを実行へ渡さない。この流れはコードを読んで判断したもので、試験では確かめていない。

### 中3：同じ名前の別の記録を failed にしうる

次の3つの場面を作った。

1. builtin の preflight の間に、最初のタスク（ゴール A、割り当て `vanished`）を `runner.deleteTask` で消し、同じ文面のタスクをゴール B に `addTask` で足した。名前の採番（`taskRecordMutations.ts:193–201`）は今ある名前だけを避けるので、同じ名前になる。B の割り当ては、`vanished`（選べない）と `keep`（選べる）の2通りにした。
2. builtin の preflight の間に、同じ記録へ w2 の再試行の予約（`remote_assignment.retryReservation: true`）を足した。予約は試験の中で組み立てた値で、本物の remote の実行から作ったものではない。
3. remote の w1 の claim で、`failGoalTaskSetup` の直前に、同じ記録へ w2 の予約を足した。比べるため、最初から w2 の予約が付いた記録を、持ち主の w2 が claim する場面も流した。

結果は次のとおり。

- 場面 1 で B の割り当てが選べないとき、B の記録が failed になった。通知は B のゴールに1件届き、終了フックも B について1回出た。B の割り当てが選べるときは、B は pending のまま残り、通知もフックも出なかった。
- 場面 2 では記録が failed になり、`remote_assignment`（持ち主 w2、`workLocation`、`retryReservation: true`）はそのまま残った。この記録を `requeueTask` で pending に戻すと、予約も付いたまま戻った。
- 場面 3 で古い w1 の claim が書いた記録は、持ち主 w2 が自分で claim したときの記録と、`run_slug` と時刻のほかは同じだった。通知はどちらも1件だった。

点検の指摘のとおり、保存のときに照らし合わせるのはタスクの名前だけで、最初に確かめた記録とは照らし合わせていない。

## 2. 中3 で失われるデータは無い

`failGoalTaskSetup` は、ロックの中で見つけた今の記録について条件を全部確かめ直す（`taskLifecycleService.ts:348–357`）。pending であること、削除の予約が無いこと、ゴールが一時停止でも中止でもないことを見る。理由の文も、最初の記録ではなく今の記録の `runtime_assignment` から作る（`:356`、`runtimeAssignmentUnavailableReason(this.cwd, task)`）。そのため、古い claim が failed にするのは、その時点で自分の割り当てを選べない、まだ動いていないゴールタスクだけである。同じ時点でその記録自身の claim が来れば、同じ処理で同じ形の failed を書く。場面 3 の比べ方は、このことを示している。

failed にしたときに消えるものも、記録自身の claim が消すものと同じである。

- 記録は `buildTerminalTaskRecord` で元の記録を広げて作る。そのため、`remote_assignment`（持ち主、作業場所、予約）は残る（場面 2・3 で確かめた）。ゴール、文面、ブランチも、同じ作りなので残る（コードを読んで判断した）。
- 再開の位置（`start_step`、`resume_point`、`restart_point` など）は、残る場合と消える場合がある。pending の記録には `run_slug` が無いので、`readTerminalRetryMetadata`（`taskLifecycleService.ts:658–660`）は `hasInheritedRetryCheckpoint`（`:933–940`）だけで決める。`resume_mode` があり、再開の位置のどれかがあれば残す。それ以外は `clearRetryMetadata`（`taskRecordMutations.ts:204–216`）が消す。この扱いは #235 の setup の失敗の経路すべてに共通で、古い claim でも記録自身の claim でも、同じ記録には同じ結果になる。古い claim のせいで余分に消えるものは無い。
- failed の記録は `requeueTask` で pending に戻せる。予約も残る（場面 2）。remote の作業場所を消すのは削除の予約（`cleanupId`）だけで（`src/features/workerPool/remoteWorkerRuntime.ts:76–83`）、failed にしただけでは消さない。

残る違いは時機と、claim の持ち主の取り違えである。builtin の通常の claim は `remote_assignment` のある記録を取らない（`taskLifecycleService.ts:421`）。それでも、w2 の予約が付いた記録を builtin が failed にしうる（場面 2）。また、利用者が runtime.yaml を直す前に、その記録が本来の claim より早く failed になりうる。どちらも、記録自身の claim でいずれ起きる結果が早まるだけで、古い claim のために戻せない形で何かを失うものではない。よって中とする。

## 3. 直しの設計は書かない。Quint も足さない

重いものが無いので、直しの設計、red の試験、本番の直しは、この issue では作らない。Sonnet と muse に頼むものは無い。5件の直し方は、点検の記録と #244 の本文にある「推す直し」を、known-gaps の各行から引ける。

#235 の Quint（`specs/quint/runtime-assignment-claim/`）は変えない。変える状態遷移が無いからである。モデルはタスク1件の記録を持ち、J5 `failsOnlyPending` は「ロックの中でまだ pending の記録だけを failed にする」ことを見る。記録の入れ替えは、ロックの中で見る pending の記録が別のものに替わるだけで、J5 とは食い違わない。中3 を直すとき（known-gaps の行を次に触るとき）には、記録の識別情報を変数に足し、入れ替えの action を入れるかを、その設計で決め直す。

## 4. known-gaps.md に足した行

`docs/known-gaps.md` の「割り当てを失った goal タスクの setup の失敗」の表に、次の5行を足した。

- 中1：保存の後のロックの解放の失敗で、その場の通知と終了フックが出ない。
- 中2：確かめ直しで runtime.yaml を読めなくても、名前が戻ったときと同じ応答になる。
- 中3：保存のときにタスクの名前だけで照らし合わせ、同じ名前の別の記録を failed にしうる。
- 軽1：理由の文を伏せる処理を、R1〜R11 が直に確かめていない。
- 軽2：同じ割り当てを失ったタスクを1件ずつ failed にするので、キュー全体の読み書きが O(F×N) になる。

軽1・軽2 は再現していない。どちらも試験の不足と性能の問題で、重さの線の4つに当たらないことがコードから明らかだからである。

## 付録：再現の入力と出力

試験は `274dbf02a` の使い捨ての作業ツリーで、`vitest.config.it.heavy.parallel.ts`、`--maxWorkers=1` で流した。9件とも通り、次の出力を得た。時刻と `setup-` の UUID は省いた。runtime.yaml の割り当ては、R1〜R8 と同じ `keep` と `vanished` である。

| 場面 | 入力 | 出力 |
| --- | --- | --- |
| 中1 builtin | 割り当て `vanished` が消えた goal タスクを `start`。preflight は選択のエラーを投げる。ロックの処理の直後に `EIO` を1回投げる | `start` が `EIO` で reject。記録は failed で印あり。通知0件、フック0回、fatal 0回 |
| 中1 remote | 同じタスクを w1 で `claim`。ロックの処理の直後に `EIO` を1回投げる | `remote` が `EIO` で reject。記録は failed で印あり。通知0件、フック0回 |
| 中2 builtin | 名前が消えた状態で `start`。確かめ直しの直前に runtime.yaml を壊す／元に戻す | どちらも `{ kind: 'declined' }`、pending、通知0件、fatal 0回 |
| 中2 remote | 同じことを w1 の `claim` で行う | どちらも `{ kind: 'claim', assignment: null }`、pending、通知0件 |
| 中3 builtin 入れ替え（B は `vanished`） | preflight の間に A を `deleteTask` し、同じ文面を B に `addTask` | `declined`。B の記録が failed。通知は B のゴールに1件、フック1回 |
| 中3 builtin 入れ替え（B は `keep`） | 同じ入れ替えで、B の割り当てを選べる | `declined`。B は pending、通知0件、フック0回 |
| 中3 builtin 予約 | preflight の間に同じ記録へ w2 の予約を足す | `declined`。failed で `remote_assignment`（w2、`work-w2`、予約あり）が残る。`requeueTask` で予約付きの pending に戻る |
| 中3 remote 古い claim | w1 の claim の保存の直前に、同じ記録へ w2 の予約を足す | `assignment: null`。failed、予約は残る。通知1件 |
| 中3 remote 持ち主の claim | 最初から w2 の予約が付いた記録を w2 が claim | `assignment: null`。failed、予約は残る。通知1件。古い claim の結果と同じ |
