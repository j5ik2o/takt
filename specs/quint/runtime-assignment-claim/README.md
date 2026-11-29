# runtime-assignment-claim（#235）

保存した runtime の割り当ての名前が、キューに積んだ後で runtime.yaml から消えたときの、ゴールタスク 1 件の claim を書いたモデル。claim するのは、daemon の builtin worker と remote worker の 2 つで、どちらも同じプロジェクトの `BuiltinProjectRuntime` の中で動く。設計は `docs/design/issue-235-runtime-assignment-claim.md`。

claim は、記録を読み（`begin`）、名前を解決して running を書く（`prepare`）。名前が無ければ、ロックの中で名前を確かめ直して setup の失敗を書き（`record`）、manager に通知する（`publish`）。runtime.yaml はどの手の間でも書き換わる（`vanish`・`restore`）。通知はディスクが埋まると失敗し（`diskFills`）、daemon は印のある記録を出し直す（`daemonResend`）。

## 版

- `classify`：この設計。名前の解決そのものが、タスクの名前の `RuntimeAssignmentSelectionError` を投げたら、setup の失敗として記録する。
- `current`：4ad87f64e。何もしない。remote はタスクを pending のまま返し、builtin は project host を止める。
- `precheck`：採らない案。claim の初めに `runtimeAssignmentUnavailableReason` で確かめ、名前が無ければ記録する。後で解決が投げたときは今と同じ。
- `broken*`：`classify` を 1 か所ずつ壊した版（`NoRecheck`：ロックの中で確かめ直さない、`NoMark`：印を付けない、`RemoteOnly`：builtin を直さない、`NoPendingCheck`：ロックの中で pending かを見ない）。

## 流し方

```sh
quint typecheck runtimeAssignmentClaim.qnt
# 全部の状態を TLC で調べる（版ごと・不変条件ごとに 1 本ずつ。同時に流すと TLC の作業ファイルがぶつかる）
quint verify runtimeAssignmentClaim.qnt --main classify --backend tlc --invariant safety
quint verify runtimeAssignmentClaim.qnt --main precheck --backend tlc --invariant noSilentRetry
quint verify runtimeAssignmentClaim.qnt --main brokenNoPendingCheck --backend tlc --invariant failsOnlyPending
# 遷移と、不変条件が見る状態に届くこと
quint run runtimeAssignmentClaim.qnt --main classify --max-samples 20000 --max-steps 16 --seed 0x2a --invariant safety \
  --witnesses wRecord wRecordSkipped wPublish wPublishFails wRunning wPrepareThrows wResend wRacedThenFailed \
  wBuiltinRecordsWhileRemotePrepares wRemoteRecordsWhileBuiltinPrepares wFailedOnlyMarked wFailedDelivered wRestoredKeepsPending \
  wSkippedAfterOtherClaim
```

結果の表は設計の文書の「Quint」の節にある。quint 0.32.0、TLC は quint に同梱のもの。`quint verify` が作る `_apalache-out/` はコミットしない。

## 書き方の注意

履歴の値を `x' = x or (cond)` と書くと、TLA+ への訳が `x' := x \/ (cond)` になり、`cond` が真のとき TLC が `x'` を決めずに「Successor state is not completely specified」で止まる。このモデルでは `x' = if (cond) true else x` と書いた。

## 見ていないもの

- 実行が始まった後の失敗（builtin で preflight の後に名前が消え、`taskExecution.ts:126` の解決が投げる形）。通常の完了として failed に記録され、通知も出る（設計の「今の動き」に、使い捨ての試験で確かめた結果がある）。#216 のモデル `normal-completion-publication/` の範囲。
- daemon が印を消し切ること。#170 のモデル `goal-task-completion-publication/` の範囲。
- 名前の解決のほかの失敗（`prepareInput` の `Remote task workflow is missing` など）。今のまま投げる。
- `--runtime-assignment` を付けて起動した daemon の場合。project host の子は起動時の指定を受け取らないので、daemon の claim では常にタスクの名前で解決する（設計の 2 節の「判定」）。そのため、この場合を分けていない。
- claim の場で知らせることと、終了フック。`publish` を飛ばしても、印が残り daemon が出し直すので `safety` は通る。設計の R1 と R10 が見る。
- remote worker の接続が切れた後の再接続と、2 つ目以降のタスク。
