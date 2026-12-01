# #292 CI 回復の製品回帰試験（項目846）

- 設計・Quint：`95222b8f0f2e9bb1a72291941bf447f256b63b87`（`docs/design/issue-292-ci-recovery-decision.md` と `specs/quint/ci-recovery-decision/` の4ファイル）を、統合 `177bf36062075547bafe2827f4df131e9a459bc7` にそのまま取り込んだ。取り込みコミットは `ce224985e7bf20be35358d31e824fd96ac71ab6d` で、blob は取得元と一致する
- 製品コード、設計、Quint、`builtins/`、GitHub、実 CI、共有 TAKT は変えていない。push と投稿もしていない
- 実行は隔離した `mkdtemp` の下だけで、実アカウント・実設定・実際の副作用を使っていない。`gh` は `runPrCommand` の差し替えである。Git の一時リポジトリは使っていない
- red に数えるのは、assert の値の不一致、または設計が止めるとした場所でエンジンが解決しない試験だけである

## 1. 追加した試験と実行結果

| ファイル（層） | 走った件数 | 成功 | 失敗 | 追加分 |
|---|---|---|---|---|
| `src/__tests__/ci-recovery-292.test.ts`（軽い IT。新規） | 10 | 7 | 3 | 10件（N5 の3件が red、7件は対照） |
| `it-merge-workflow-execution.test.ts -t '#292'`（heavy 並列） | 7 | 1 | 6 | 7件（6件が red、1件は対照） |
| `pr-status.test.ts`（unit） | 100 | 100 | 0 | 1件（対照。既存99件も成功） |

`ci-recovery-292.test.ts` は `scripts/test-classification.mjs` の `fileSystemIntegrationTestFiles` と `tsconfig.tests.json` に足した。`npm run build` の後に `tsc --noEmit -p tsconfig.tests.json` は成功している。

## 2. 追加した red（現行版で意図した判定に落ちる）

### N1 旧保存からの `fix_ci` 直接再開

| 試験 | 期待 | 現行 |
|---|---|---|
| 旧コピーで保存ログと欠陥を含むrunをfix_ciから直接再開すると、プロンプト・修正・push・再実行の前に停止する | `aborted`、`fix_ci` のプロンプト無し、`commit_and_push` 無し、再実行無し | `completed`。修正エージェントを起動して push する |

### N2 旧保存からの `review_ci_fix`・`push_ci_fix` 直接再開

| 試験 | 期待 | 現行 |
|---|---|---|
| APPROVEを返すstubでもreview_ci_fixから直接再開すると、レビュー起動とpushの前に停止する | `aborted`、レビュー起動無し、`commit_and_push` 無し | `completed`。APPROVE を受けて push する |
| 試行記録の無い旧保存からpush_ci_fixを直接再開すると、作用の結果を確定できないためcommit_and_pushの前に停止する | `aborted`、`commit_and_push` 無し | `completed`。そのまま push する |

### N3 欠落参照がある停止の終端

旧コピーの `refresh_ci` から再開し、`ci_stopped` の本文が使う参照を欠けさせた3通りを見る。期待は、補間の例外ではなく、エンジンが次の固定文を実行結果へ記録して終端 `ABORT` になることである。コメント送信と後続作用は無い。

`CI 回復を停止しました。再開に必要な証拠または調査結果がありません。`

| 試験 | 期待 | 現行 |
|---|---|---|
| 復元したfailureを削除した | `aborted` と固定文 | `aborted`。理由は `Step execution failed: Missing workflow state value "context.collect_ci_failure.failure.complete"` |
| 調査要約だけを欠いた | `aborted` と固定文 | `aborted`。理由は `Missing workflow state value "structured.investigate_ci.summary"` |
| failureと調査要約の両方を欠いた | `aborted` と固定文 | 上と同じ `context.collect_ci_failure.failure.complete` の欠落 |

3件ともコメントと後続作用は無い。現行版は `refresh_ci` の rules または `ci_stopped` の本文補間で例外になり、設計が求める診断へ置き換わっていない。

### N5 一覧・結論・完了を確認できない証拠

`ci-recovery-292.test.ts` の3件。いずれも job のログはあるが、同じ run の別 job のログで穴を埋めてはならない場面である。

| 試験 | 期待 | 現行 |
|---|---|---|
| jobを指すcheckのjobが一覧に無ければ、同じrunの別jobのログで代用しない | `complete: false` と `unavailable` | `complete: true` |
| 結論を認識できないjobは、ログがあっても不足にする | `complete: false` | `complete: true` |
| attemptの一覧に未完了のjobがあれば、ほかの失敗jobのログで不足を埋めない | `complete: false` | `complete: true` |

## 3. 追加した対照（現行版で通る）

| 分類 | 試験 | 確認したこと |
|---|---|---|
| N3 | 必要な参照がそろった停止は既存のci_stoppedでコメントして終端する | 参照が全部そろえばコメント1件で `aborted`。停止コメントの経路を壊さない |
| N3 | 復元した pr_ci_failure の形（2件） | `number`/`headSha` を読めない値は削除できる。ログ・checks・external を捨て、`details` は `unavailable` と `recoveryError` だけ。`insufficient_evidence` と表示用の試行数を残す |
| N4 | 開始前取消に見えるjobは注釈があってもログが空なら不足にし、除外の印を付けない | GitHub 由来を立証できない開始前取消は `complete: false`。`notStarted` などを付けない |
| N4 | 実行途中取消の注釈が兄弟の失敗と一致しても、ログが空なら不足にする | fail-fast に見える取消も、GitHub の注釈だけでは不足 |
| N5 | runだけを指すcheckは、そのattemptの失敗job全件を評価する | run 参照の check で job 20・22 の両方を評価 |
| N5 | jobを指すcheckが扱わない失敗jobも、同じrunの完全な一覧から補う | 未対応 job を別 check として補う |
| N5 | PRのHEADまたは終了済み失敗を確認できなければ、jobのログがあっても不足にする | PR 状態が不明なら `complete: false` |
| N6 | 複数runの途中で送信結果が不明になれば、残りのrunを送らず全対象と失敗を返す（`pr-status.test.ts`） | 3 run の2件目で結果不明。3件目を送らない |

既存の #256 の対照も流した。`ci-recovery-regression-256.test.ts` 44件、`system-pr-status.test.ts` 78件、`pr-status.test.ts` 99件、`workflow-resume-results.integration.test.ts -t '再開では'` 2件、`it-merge-workflow-execution.test.ts -t '#256'` 5件、通常の修正・レビュー・push の12件、`releaseVerificationWiring.test.ts` 98件はすべて成功した。通常のレビュー後 push と、旧コピーのログ付き `fix_ci` の経路はこの12件と #256 の対照で維持されている。`ci-recovery-292.test.ts` を含む `releaseVerificationWiring.test.ts` は単独で成功した。

## 4. 作成できず、残した境界

次の境界は製品側の契約がまだ無い。試験を弱めたり、推測した API に合わせたりせず、実装が入った時点で追加する。

1. **試行台帳の書込失敗・排他**: 回復実行 ID、世代、版、消費数、終端結果を永続化する台帳が無い。書込失敗で起動・送信しないこと、排他的更新、部分再実行で残りを止めることを、隔離 fixture で検査する。現行の `stepIterations` は再開の保存対象ではない
2. **同一実行の結果不明からの `push_ci_fix` 停止と、結果が既知の直接再開**: 台帳の予約と終端結果が無いため、「予約済みで結果不明」と「未予約」を区別できない。旧保存の push 停止は red にしたが、同一実行の不明記録と既知結果の正例は台帳の実装後になる
3. **別実行の不明記録と無関係な通常 push の対照**: 回復実行 ID で台帳を引く契約が無い。別実行の記録を混ぜる形を作れない
4. **修正枠の再収集後の引き継ぎ**: `fixRounds` は `push_ci_fix` の実行回数から作り、保存されない。再収集後も枠を引き継ぐこと、旧値の `fixRounds`/`rerunCount` を消費の証明に使わないことは台帳の実装後になる
5. **N3 の試行記録なし・実行 ID/世代不一致・未確定結果・既消費枠の復元**: いずれも台帳の契約が無い
6. **N4/N5 の信頼済み取消の正例と抽象アダプターの負例**: 型付きの取消イベント、matrix・原因 job・開始前終端の根拠を供給元から検証する契約が無い（設計19行）。イベント名省略時の原因 ID と一覧の一意名、名前一致、同名複数、別 run/attempt、自身の失敗注釈、兄弟ログ無しの各条件は、その契約の実装後に追加する。現行の GitHub アダプターは両除外を無効にしており、今回の対照はその不足側だけを見ている
7. **新旧 YAML の共通判定経路**: 新 YAML の `refresh_ci` はまだ `logCount` と旧 rules で選ぶ。共通判定が `complete: false` と `logCount > 0` を同時に返す場合の停止は、判定の実装後になる

## 5. 変更したファイル

- `docs/design/issue-292-ci-recovery-decision.md`（取得元 `95222b8f0` のまま）
- `specs/quint/ci-recovery-decision/README.md`、`ciRecoveryDecision.qnt`、`ciRecoveryDecision_test.qnt`（同上）
- `src/__tests__/ci-recovery-292.test.ts`（新規）
- `src/__tests__/it-merge-workflow-execution.test.ts`（`#292` の describe を追加）
- `src/__tests__/pr-status.test.ts`（3 run の部分再実行の対照を追加）
- `scripts/test-classification.mjs`、`tsconfig.tests.json`（新規 IT の登録）
- この記録
