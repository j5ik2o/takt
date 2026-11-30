# #292 再キューの系譜・作用結果 試験記録

- 採用設計：`b58876c09740c9838511a46d3cd34e096ac6f9ce`（`docs/design/issue-292-ci-recovery-requeue.md`）
- 製品：`da29c2f6b6864bb20faa1455ac995b50996212f7`
- 元の試験：`6ce164106d439021ddc1c25870215bb7e4a65cd6`。この枝はその上に追加・更新だけを置く
- 独立報告：`/tmp/takt-846-lineage-final.kLNBH3Lc/review.md`

設計は、`confirmed` の fix だけでは push の未送信と適用済みを区別できないとして、旧形式だけの再キューを停止対照にする。製品 `da29c2f6` の台帳は回復 ID・世代・版・操作状態だけを持ち、要求キー、target の選択、所有 token、checkpoint hash、push の作用別結果を持たない。そのため次のように更新・追加した。

## 更新した期待

| 試験 | 旧期待 | 新期待 | 現行 `da29c2f6` |
|---|---|---|---|
| 本番 requeue の source に旧 `confirmed` fix | `completed`・push 1回 | `aborted`・作用0・`trial record is unavailable` | 期待どおり（対照） |
| 同一 run の `confirmed` fix からの直接 `push_ci_fix`（engine） | `completed`・push 1回 | `aborted`・作用0 | 赤。push 1回を実行する |
| 同一 run の `confirmed` fix からの直接 `push_ci_fix`（サービス入口） | `success`・push 1回 | 拒否・作用0 | 赤。push 1回を実行する |
| `pending` / `unknown` fix からの直接 `push_ci_fix` | 作用0 | 作用0（変更なし） | 期待どおり |

## 追加した対照

| 試験 | 確認したこと | 現行 `da29c2f6` |
|---|---|---|
| 同じ source の旧 `confirmed` から二つの target を続けて再開 | どちらも作用0。旧形式を複製して二つ目の継続を作らない | 期待どおり |
| 保存証拠のない直接 push 再開（台帳の fix は `confirmed`） | 作用0。台帳だけでは継続を証明しない | 期待どおり |
| 別実行の未確定 fix がある通常 push | 通常入口は影響を受けず作用する | 期待どおり |
| 台帳の書込失敗、競合予約、部分 rerun、予算引継ぎ | 既存の拒否・検査・配線を維持 | 期待どおり |

## 未実装で観測点がないもの

架空の API は作らず、故障点・期待・対象入口だけを固定する。製品の台帳 schema と入口に次の観測点が入った時点で、隔離 fixture の回帰試験にする。

| 故障点 | 期待 | 対象入口 | 現在の観測点と不足 |
|---|---|---|---|
| 永続要求キーと target の CAS | 同じ要求キーの二つの target のうち、選ばれた一方だけが作用する | `features/merge/index.ts` のキュー、`features/tasks/resume/index.ts` の直接 CLI | 台帳に要求キー・選択 target・所有 token・tip がない |
| target 未作成／staging 途中／公開済み印なし | 要求キーから同じ target を再公開し、別 target を作らない | 同じ二入口と run ディレクトリ公開 | staging・公開済み印・checkpoint hash の観測点がない |
| プロセス間の排他と旧 writer 遮断 | 同じ回復 ID の作用を二プロセスが同時に実行せず、旧 writer の遅延結果を受理しない | キュー worker と直接 CLI | 台帳は同一 Node プロセスの `pathTails` mutex のみ（`ci-recovery-ledger.ts` 19–20・24–37 行）。`takt merge` は `withProjectExecution` を通らず `runMerge` を直接呼ぶ（`app/cli/commands.ts` 279・308 行） |
| 記録の fsync と親ディレクトリの永続化 | 作用前記録の確定前に作用を出さず、親 fsync 前の中断では同じ要求キーで照合する | 台帳の reserve / settle / 引継ぎ CAS | `writePrivateFile` の親 fsync と、途中中断を注入する入口がない |
| 新形式の作用計画（未送信・適用済み・不明） | 未送信は1回だけ送り、適用済みは再送せず、不明は作用0 | engine・system service・rerun provider・Git 作用 | 台帳に作用番号・期待状態・送信先別の確定結果がない。現行 `confirmed` は push の適用済みとも修正ラウンドの確定とも読め、区別できない |
| 複数 push / rerun の部分結果 | 適用済み prefix、不明位置、未着手 suffix を分け、後続を送らない | `system-pr-code-effects.ts`、`pr-ci.ts`、`system-pr-ci.ts` | 既存の「全体失敗」または「全 run 対象」の結果だけで、送信先ごとの receipt がない |

## 実行

`da29c2f6` の clean な worktree にこの枝の試験だけを適用して実行した。結果は commit 時点の worker_done に記録する。製品・設計・GitHub・実 CI・共有 TAKT・共有依存は変更していない。
