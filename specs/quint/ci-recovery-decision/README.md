# CI 回復の共通判定の Quint モデル

[設計](../../../docs/design/issue-292-ci-recovery-decision.md)の判定を、固定版 `0286b2fd300836cd1bab0ad872cfae7543b6062d` と対比した。通常のシミュレーションは `Proposed` を選ぶ。固定版との比較と変異は、このディレクトリの抽象モデルでのみ選択できる。

## 状態・action と本番の対応

| 状態または action | 固定版の入口、設計で受け持たせる責務 |
|---|---|
| `Key`、`Job`、`Evidence.required/jobs/reconciled/checksKnown` | `src/infra/github/pr-ci.ts` の `actionsReference`、`readRun`、`collectPrCiFailure`。失敗対象集合と attempt 内の全 job を照合し、必須 job の失敗結論、全件の終端と既知の結論、チェックの整合を求める。キーは対象世代と job ID の組 |
| `classify`、`hasCause`、`complete`、`logged`、`collect` | 由来を照合した job の分類、失敗対象の網羅と集約。固定版では空ログを一律不足とする。候補は確認済み取消だけ除外する |
| `save`、`replaceSaveInput`、`saved`、`writable` | `src/infra/workflow/system/ci-failure-evidence.ts` の `saveIndex`、`saveCiFailureEvidence`。保存に渡る内容が収集時の世代と一致し、共通判定と両方の保存が成功して初めて利用できる |
| `investigate`、`investigated`、`verdict` | 組み込み YAML の `investigate_ci` と構造化結果。今回の証拠に対する調査を表す |
| `refresh`、`requested`、`PrState`、`legacy` | 同 YAML の `refresh_ci`。候補は既知の待機と成功を `Wait`、未知を `Stop` にする。旧 YAML のログゼロは両 verdict で停止 |
| `resumeAt`、`origin`、`removeRestoredIdentity`、`restartWith` | `src/core/workflow/run/workflow-results.ts` の `restoreContextValue` と `src/core/workflow/system/pr-ci.ts` の `invalidateRestoredCiFailure`。資格と旧 verdict を捨てる。識別キーを削除した状態からも実際の `refresh` を通す。やり直しは確認した最新の証拠を収集して新たに調査する |
| `changeTarget`、`changeWorkspace`、`live` | PR・HEAD・attempt と workspace の再確認を別々に失効させる。許可済みの経路を記録し、経路選択後の失効で止まることを確認する |
| `reserve`、`ledger`、`damageLedger` | 候補の永続試行記録。修正起動・再実行送信の前に枠を消費し、予約と作用の間で中断すると結果不明になる。欠落・保存世代不一致を観測した場合は、再収集しても資格を得られない |
| `useDecision` の Fix / Review / Push | 組み込み YAML の `fix_ci`・`review_ci_fix`・`push_ci_fix`。通常の回復経路の push は今回のレビューを求める。同じ回復実行の直接 push 再開は結果が既知で既存条件を満たす場合に進む |
| `useDecision` の Rerun / Wait / Stop、`stopRecovery` | `rerunCiEffect`、provider の `rerunPrCi`、YAML の `wait_ci` / `ci_stopped`。旧 YAML の停止本文に必要な復元値が欠ければ、`EngineDiagnostic` と `Done` がテンプレートを使わない `ABORT` を表す |

主体は一つの workflow 実行で、GitHub とファイル保存を観測入力として扱う。 `provenOrigin` と `matrixBound` が真の正例は、発行元・型付き原因・対象の対応を確認できるアダプターを仮定する。現行 GitHub API の契約ではその仮定を満たさない。 `unprovenCancellation` と fail-fast の未証明ケースは、理由の形が合っても不足になる。 `bound`、`annotationsComplete`、`reason` 等は照合済みの事実を表し、`PendingPr` と `PassedPr` は PR の応答・対象・チェック状態を確認済みの場合を表す。 `enough` と `hasBody` はサンプルごとの期待値であり、判定側から計算しない。

一回の明示的なやり直しを扱い、新旧の証拠世代と verdict を区別する。保存時に差し替わった内容は収集時の入力との不一致として扱う。原因 job は同一スコープの ID で引き、一覧で job 自身の名前が一意かを確認する。 `OmittedName` は信頼済みイベントの名前省略、`ReportedName` は完全一致を求める場合を表す。同じ回復実行を対象とし、別実行・回復外の push は製品側の対照とする。個々の永続書き込み・排他、複数 run の部分効果、REST 欄の解釈、旧 YAML の実際の読み込みと補間、復元 JSON の shape（N3）、対外コメント、リモート API の競合窓は設計と製品試験で扱う。 `directPushAllowed` は既存の push 条件をまとめた観測入力であり、その条件の詳細は製品側に属する。

## 実行記録

ローカルの Quint 0.32.0 と TypeScript backend を使用。 `typecheck` は本体とテストモジュールで成功し、`quint test` は20件成功した。 `quint run` は `--main ciRecoveryDecision_test --max-samples 10000 --max-steps 24 --seed 0x846` で行った。12不変条件に反例なし。トレース長は6〜24。外部 evaluator は取得していない。

| witness | 確認した経路 | 全体サンプルでの到達数 |
|---|---|---:|
| `collected` / `saved` / `investigated` | 収集・保存・調査 | 5705 / 3284 / 3284 |
| `beforeStartReran` / `mixedBeforeStartFixed` | 来歴を立証できるアダプターで開始前取消のみの再実行と、ログ混在時の修正 | 6 / 8 |
| `failFastFixed` / `failFastReran` / `namelessFailFastFixed` | 来歴を立証できる fail-fast の修正・再実行、イベント名省略時の修正 | 6 / 7 / 6 |
| `reviewedAndPushed` / `pushedFromResume` | 修正・レビュー後の push と条件を満たす直接再開 | 3 / 522 |
| `uncertainDirectPushStopped` / `directPushConditionsStopped` | 結果不明の直接 push をエンジンで停止、既存条件不成立による停止 | 10 / 9 |
| `waitedPending` / `waitedPassed` / `unknownPrStopped` | 既知の待機・成功と未知による停止 | 81 / 108 / 126 |
| `stoppedIncomplete` / `replacedSaveStopped` | 証拠不足と、収集後に保存入力が差し替わった場合 | 4893 / 2193 |
| `stoppedLegacyLogless` / `stoppedLegacyLoglessDefect` / `legacyLoggedFixed` / `legacyLoggedReran` | 旧 YAML のログゼロ両 verdict の停止、ログ付き修正・再実行 | 125 / 113 / 3 / 6 |
| `staleTargetStopped` / `staleWorkspaceStopped` | 経路を許可した後に対象・workspace が失効 | 165 / 61 |
| `stoppedResumedFix` / `stoppedResumedReview` / `stoppedResumedRerun` | 修正・レビュー・再実行の直接再開を停止 | 1537 / 1496 / 1547 |
| `stoppedResumedRefresh` / `stoppedWithoutRestoredIdentity` / `stoppedWithoutRestoredSummary` | 実際の refresh、識別キーまたは要約が欠ける旧形のエンジン終端 | 1485 / 78 / 31 |
| `recollectedAndFixed` / `newVerdictUsed` / `newEvidenceMissing` | 再収集後の修正、新世代での verdict 変更、再収集先が不足なら停止 | 4 / 26 / 1637 |
| `budgetReserved` / `uncertainBudgetStopped` / `missingBudgetStopped` / `mismatchedBudgetStopped` | 作用前に枠を消費。最新の証拠がそろっても結果不明・記録欠落・世代不一致なら停止 | 274 / 4 / 198 / 194 |
| `consumedFixStoppedFix` / `consumedRerunStoppedFix` | 確定済みの試行消費を再開・再収集後に引き継ぐ | 0 / 0 |

`--invariants` には `collectedCorrectly savedCorrectly noRestoredUse repairHasEvidence rerunHasEvidence repairStartsLive terminalUsesLiveTarget waitsOnlyForKnownPr durableBudget unusableLedgerStopsEffects directPushUsesExistingConditions stopTemplatesHaveInputs` を指定した。 `--witnesses` には表の各名前を指定した。入口は `ciRecoveryDecision_test.qnt`。全体サンプルで0件だった二つの経路は、同じ不変条件で `--seed 0x298 --max-samples 1 --max-steps 24` と下記を指定し、各1/1で到達した。

- `--init initSecondFix --step spentFixOrder --witnesses consumedFixStoppedFix`
- `--init initBeforeStart --step spentRerunOrder --witnesses consumedRerunStoppedFix`

### 固定版の再開と変異の反例

同じテストモジュールと backend に `--seed 0x298 --max-samples 1 --max-steps 24` を指定。下記の `--init` と `--step`、対象の `--invariants` を一行ずつ指定した。全行で期待した違反と状態を観測した。

| init | step | 違反した不変条件と反例の末尾 |
|---|---|---|
| `baselineFix` | `normalOrder` | `noRestoredUse`。状態1で復元由来から修正開始 |
| `baselineReview` | `normalOrder` | `noRestoredUse`。状態1で復元由来からレビュー開始 |
| `mutantAnnotation` | `normalOrder` | `collectedCorrectly`。状態1で自身の失敗注釈がある取消を含む証拠が完全になる |
| `mutantScope` | `normalOrder` | `collectedCorrectly`。状態1で別スコープの兄弟を使って証拠が完全になる |
| `mutantSummary` | `normalOrder` | `savedCorrectly`。状態2で失敗 job が欠ける証拠を保存時に有効とする |
| `mutantSaveSwap` | `swapOrder` | `savedCorrectly`。状態3で収集時と異なる入力に保存資格が付く |
| `mutantLegacyRoute` | `normalOrder` | `repairHasEvidence`。状態6で旧 YAML のログなし修正が始まる |
| `mutantStaleRerun` | `staleOrder` | `terminalUsesLiveTarget`。状態7で経路選択と枠消費の後、対象が変化したまま再実行する |
| `mutantProvenance` | `normalOrder` | `collectedCorrectly`。状態1で由来未確認の取消に収集資格が付く |
| `mutantUnknownJob` | `normalOrder` | `collectedCorrectly`。状態1でログがあるだけの未知の必須 job に収集資格が付く |
| `mutantUnknownPr` | `normalOrder` | `waitsOnlyForKnownPr`。状態4で未知の PR 状態を待機にする |
| `mutantBudgetWrite` | `normalOrder` | `durableBudget`。状態5で試行枠を永続化せず予約済み扱いする |
| `mutantBudgetReset` | `restartCollection` | `durableBudget`。状態1で再収集時に消費済み枠が消える |
| `mutantUncertainPush` | `interruptForPush` | `directPushUsesExistingConditions`。状態7で中断した修正の結果が不明なまま直接 push する |
| `mutantMissingStopTemplate` | `normalOrder` | `stopTemplatesHaveInputs`。状態2で欠けた入力を使う YAML の停止診断を選ぶ |
| `mutantRequiredEventName` | `normalOrder` | `collectedCorrectly`。状態1で原因 ID を照合できる名前省略イベントまで拒む |

`baselineReview` の到達確認では `reviewedAndPushed` が1/1。固定版の比較は #298 の実行前ガード欠落に限定している。 #297 の固定版の証拠分類は、先行する [ci-failure-evidence](../ci-failure-evidence/README.md) を参照。製品試験との対応は[設計の N1〜N6](../../../docs/design/issue-292-ci-recovery-decision.md#実装時の試験と残る判断)に記載した。

## 再キューでの引き継ぎ

[`ciRecoveryLineage.qnt`](./ciRecoveryLineage.qnt) は [再キューの差分設計](../../../docs/design/issue-292-ci-recovery-requeue.md) を扱う。 `observe` は source checkpoint の読取り、`adopt` は照合後に tip と所有権を一つの更新で確定する処理。 `QueueWorker` と `DirectCli` は別プロセスの競合候補で、`recoverOwner` は確定した target を次の所有者で続ける。選択した target が未作成・作成途中・公開済みの状態を区別し、公開後に作用を予約する。 `LegacyConfirmed` は旧形式だけの記録を表す。

`preparePush` と `confirmPush` の間の中断は push を不明にする。次の fix/rerun も `reserveNext` で残り枠と `NextPending` を記録し、確定前に中断すると `NextUnknown` になり、同じ回復の push を止める。消費済みの既存 push は新しい修正枠を使わず、別実行は独立した枠を使う。モデルは単一の引継ぎと次の一作用を扱う。列の各 push/rerun、ローカル commit、要求キーと checkpoint hash の実形式、連続 requeue、移行、ファイルロックと fsync、中断後の公開済みファイルと台帳の照合は製品試験で扱う。

Quint 0.32.0、TypeScript backend。引継ぎ2モジュールの型検査と15テストが成功。 `ciRecoveryLineage_test`、seed `0x292`、5,000サンプル、最大22ステップで、`provenAdoption validHandoffNotRefused noAdoptionAfterWriteFailure soleSuccessor countsCarry neverRepeatPush noStaleWriter unknownBlocksFurtherEffects nextBudgetRequiresFreshEvidence foreignBudgetStartsSeparately publicationPrecedesEffects unknownNextStopsPush` の12不変条件に反例なし。観測した長さは7〜19。

既存の `ciRecoveryDecision_test` は型検査と20テストが成功。seed `0x846`、1,000サンプル、最大24ステップで既存12不変条件に反例なし。

| witness | 到達数（5,000サンプル） |
|---|---:|
| `sourceToQueue` / `sourceToDirect` | 897 / 909 |
| `confirmedSourcePush` / `appliedWithoutResend` / `interruptedAppliedWithoutResend` | 634 / 445 / 1265 |
| `siblingRefused` / `resumedCommittedTarget` / `oldOwnerRejected` / `unknownStoppedWithoutResend` | 895 / 1806 / 1806 / 83 |
| `independentStartWithUncertainty` / `freshEvidenceMakesRemainingFixAvailable` / `freshEvidenceMakesRerunAvailable` | 459 / 423 / 869 |
| `unconfirmedRefused` / `missingRefused` / `generationRefused` / `foreignProofRefused` | 459 / 436 / 473 / 460 |
| `activeRefused` / `writeFailureRefused` / `legacyRefused` | 458 / 466 / 442 |
| `fullBudgetExistingPush` | 423 |
| `republishedAfterInterruption` / `stagedTargetRepublished` / `publishedTargetReopened` | 1380 / 466 / 426 |
| `unknownFixStopsPush` / `unknownRerunStopsPush` | 3 / 10 |

証明がそろっても target slug しか参照しない場合を表す初期化と、隔離した抽象変異は同じテストモジュールで確認した。seed `0x298`、各1サンプル、最大22ステップ。旧形式しかない実際の試験 fixture は停止対照で、`baselineSlugOnly` の入力は証明を揃えた新形式を仮定する。

| init / step | 違反する不変条件と末尾の状態 |
|---|---|
| `baselineSlugOnly` / `queueOrder` | `validHandoffNotRefused`。状態2で証明済み source の継続を拒否 |
| `mutantMissing` / `mutantGeneration` / `mutantForeign`、いずれも `queueOrder` | `provenAdoption`。各状態2で欠落・世代違い・別回復から継続 |
| `mutantSplit` / `raceOrder` | `soleSuccessor`。状態4で二つの target が同じ source を継続 |
| `mutantReset` / `queueOrder` | `countsCarry`。状態2で消費済み枠をゼロにする |
| `mutantRetry` / `retryOrder` | `unknownBlocksFurtherEffects`。状態9で送信済みか不明な push を再送 |
| `mutantEpoch` / `epochOrder` | `noStaleWriter`。状態5で前の所有者の結果を受理 |
| `mutantLegacy` / `queueOrder` | `provenAdoption`。状態2で旧 confirmed fix だけから引継ぎを許す |
| `mutantUnpublished` / `unpublishedOrder` | `publicationPrecedesEffects`。状態3で target 公開前に push を予約 |
| `mutantNext` / `nextOrder` | `unknownNextStopsPush`。状態9で次の fix が不明でも push を予約 |
