# #241 の確認：4件とも #174 で直っており、統合ブランチの先端では起きない

- 対象：[j5ik2o/takt#241](https://github.com/j5ik2o/takt/issues/241)（[j5ik2o/takt#164](https://github.com/j5ik2o/takt/pull/164) の後の設計レビューで見つかった4件）
- 確かめた木：統合ブランチ `integration/takt-mcp` の先端 `274dbf02a`
- 比べた木：#164 のマージ `44eefd3b0`

## 結論

4件はどれも [j5ik2o/takt#174](https://github.com/j5ik2o/takt/pull/174)（マージ `657f16ad6`、2026-11-27）で直っている。項目1〜3は、統合ブランチの先端でレビューの Probe 1〜5 と同じ形を mock provider で流すと、どれも再現しない。同じ Probe を `44eefd3b0` で流すとどれも再現するので、Probe は穴を見分けられている。項目4は Probe ではなく、Quint の壊した版で確かめた。先端の `visitsBounded` はその壊した版を違反として返し、#164 の形はそれを通してしまう（1節の終わりと3節）。

#241 が「今の統合ブランチ」として挙げる `4ad87f64e` にも、`657f16ad6` はすでに入っている。issue は1回目のレビュー（`DESIGN-REVIEW.md`）だけを引いて立てられた。そのあとの2回目のレビュー（`DESIGN-REVIEW-2.md`）は #174 の設計を見て「条件つきでよい（中1件）」とし、その中1件を直した設計を3回目のレビュー（`DESIGN-REVIEW-3.md`）が「よい」としている。

このため、この文書は直しの設計ではなく、確認の記録である。直しの設計は `docs/design/step-loop-guard.md` の追いの PR の節にある。red のテスト（Sonnet）・本番の直し（muse）・利用者向けの文書（Opus）は、どれも頼むものが無い。Quint だけは、項目4の確認をリポジトリの中で流し直せるように、壊した版を1つ足した。

## 1. 今の動き

### 先端のコード

| # | 先端の該当箇所 | 何をしているか |
|---|---|---|
| 1 | `builtins/ja/workflows/development-core.yaml:218-219`、`builtins/en/workflows/development-core.yaml:207-208`、`src/core/workflow/engine/cycle-detector.ts:99-104` | `[replan, peer-review]` の monitor に `min_trigger_visits: 2` を付けた。`CycleDetector` は、cycle の最後の step（`peer-review`）がこの engine で2回完了するまで発火しない。完了の数（`completedCounts`）は judge の後の `reset()` でも消えない。 |
| 2 | `src/core/workflow/engine/WorkflowRunLoop.ts:1214` | `stepVisitRecordCompletion` の直後、`cycleDetectorRecordAndCheck` の前に、遷移先の `stepVisitCheckEntry` を見る。上限に達していれば、どの monitor の judge も呼ばず、次の反復の始めの `checkEntry`（`:862-864`）で `loop_detected` と `Visit limit reached` で止まる。ただし、今の step が `stop_on_repeated_verdict` で前回と同じ rule に一致したときは、その前の `stepVisitRecordCompletion`（`:1208-1211`）が `No progress` の理由で先に止める。この場合は次の反復に進まず、理由は `Visit limit reached` にならない。 |
| 3 | `src/core/workflow/engine/step-visit-guard.ts:39-42` | `matchedRuleIndex === undefined` なら `lastRuleIndex` を消してから返す。`system` の step の timeout は `SystemStepExecutor.ts:256,271` で `matchedRuleIndex` を `undefined` にし、`WorkflowEngineStepCoordinator.ts:448` で `wait.on_timeout` へ進む。 |
| 4 | `specs/quint/step-loop-guard/stepLoopGuard.qnt:144` | `visitsBounded` は `completedVisits <= startedVisits and startedVisits <= MAX_VISITS`。`CycleDetector`・3つの `loop_monitors`・`LoopMonitorJudgeRunner` の `reset()` は `replanMonitor.qnt` がモデルに持つ。 |

`docs/workflows.{md,ja.md,zh-CN.md}` の `min_trigger_visits` と `development-core` の説明（`docs/workflows.md:1116,1147`、`docs/workflows.ja.md:1115,1143`、`docs/workflows.zh-CN.md:949,973`）も、「`peer-review` が2回完了してから judge を呼ぶ」に直っている。

### Probe の作り（流し直す人のために）

- 場所：`git archive 274dbf02a` を scratchpad に展開した木（比べる側は `git archive 44eefd3b0`）。`node_modules` は lockfile が先端と同じ別の作業ツリーから写した。リポジトリの作業ツリーには何も足していない。
- 試験の形：`src/__tests__/development-core-replan-guard.integration.test.ts` と同じ作りの vitest ファイルを1つ置き、`npx vitest run --config vitest.config.ts` で流した。
  - `runAgent`・`runReportPhase`・`runStatusJudgmentPhase` を `vi.mock` で差し替え、`provider: 'mock'` で動かす。
  - `runStatusJudgmentPhase` は step の名前ごとの列から label を返す。`_loop_judge_*` には、決めた judge の label を毎回返す。
  - builtin の `development-core.yaml` を `loadWorkflowFromFile` で読み、root の engine として流した。
- P5 だけは `SystemStepExecutor` を `vi.mock` で差し替えた。`run()` は、呼ばれた順に「rule 0 に一致」か「`systemWaitTimeout: true`」を返す。
  - workflow は2 step。`poll` は `kind: system`、`stop_on_repeated_verdict: true`、`rules: [when(true) → work]`、`wait.on_timeout: work`。`work` は `poll` へ戻る。
- 記録したもの：`step:start` の順、judge が動いた時点の `peer-review` の完了回数、`workflow:abort` の理由と `kind`。

### 流した結果

| Probe | 入力 | 先端 `274dbf02a` | #164 `44eefd3b0` |
|---|---|---|---|
| P1（項目1） | `plan → write_tests → implement(need_replan) → replan → implement → peer-review → replan → …`。judge は毎回「同じ指摘の繰り返し → ABORT」 | judge は `peer-review` の2回目の完了の後に1回動き、そこで止まる | judge は `peer-review` の1回目の完了の後に動き、そこで止まる（誤発火） |
| P2（項目1） | P1 の最初の `implement` を `ABORT → replan` にしたもの | 2回目の後に発火（P1 と同じ） | 1回目の後に発火（P1 と同じ） |
| P3（項目1） | `initialStep: replan` から `replan → implement → peer-review → replan → …`。judge は ABORT | 2回目の後に発火 | 1回目の後に発火 |
| P4a（項目2） | `.takt/config.yaml` で `workflow_overrides.steps.replan.max_visits: 1`。2回目の `peer-review → replan`。judge は ABORT | judge は0回。`kind: loop_detected`、理由は `Visit limit reached: step "replan" already completed 1 times (max_visits: 1); stopping instead of another lap.`（`step-visit-guard.ts:28`） | judge が1回動く。`kind: step_transition`、理由は `Workflow aborted by step transition`（上限の理由が消える） |
| P4b（項目2） | 既定の `max_visits: 4`。judge は毎回「新しい差分がある → replan」 | judge は3回（`peer-review` の完了 2・3・4 回目の後）。`iteration` は19 | judge は4回（2・3・4・5 回目の後）。`iteration` は20。最後の1回は上限で止まる直前の余分な呼び出し |
| P5（項目3） | `poll` の結果を `rule 0 → timeout → rule 0 → rule 0` の順にする | `poll` の4回目（連続した2回目の rule 0）で `No progress` | `poll` の3回目（timeout を挟んだ rule 0）で `No progress`（誤停止） |

P1〜P4b は日本語版と英語版の builtin の `development-core.yaml` の両方で流し、結果は同じだった。P5 は builtin を使わず、1節の「Probe の作り」に書いた `poll` と `work` の2 step の workflow で流した。

項目4は Quint の実行で確かめた（3節）。先端の `visitsBounded` は `<= MAX_VISITS` に締まっており、`checkEntry` に当たる比較を1つずらした壊した版を `visitsBounded` は違反として返す。#164 の形（`<= MAX_VISITS + 1`）は、その壊した版を通してしまう。

## 2. 直し方

4件とも直っているので、この issue の範囲から外す。#174 の直しは次のとおりで、設計は `docs/design/step-loop-guard.md` の追いの PR の節（1.〜3.、中-1 の判断）にある。

- 項目1：`threshold: 1` と `ignore_steps: [implement]` はそのまま残し、`loop_monitors[].min_trigger_visits` を新しく足した。builtin の `[replan, peer-review]` には `2` を付けた。キーを書かない monitor の動きは変わらず、このキーより前の TAKT はキーを無視する。
- 項目2：遷移先が `max_visits` に達していれば、`CycleDetector` と judge を飛ばす。「上限は judge より強い」を契約にし、judge の rule に逃げ道がある workflow でも上限で止まる。このことは `docs/workflows.*.md` に書いてある。
- 項目3：`matchedRuleIndex === undefined` なら `lastRuleIndex.delete(step.name)` する。
- 項目4：`visitsBounded` を締め、`replanMonitor.qnt` に `development-core` の5 step、3つの monitor、`CycleDetector`、judge を入れた。

### 既存の試験が直しを守っているか

先端の写しで直しを1つずつ外し、関係する既存の試験6ファイルを流した。外す前は 145 件すべて通る（unit 4 ファイル 45 件、heavy IT 2 ファイル 100 件）。

| 外したもの | 落ちた試験 |
|---|---|
| `cycle-detector.ts` の `minTriggerVisits` の判定 | `cycle-detector.test.ts` 3件、`development-core-replan-guard.integration.test.ts` 8件 |
| `WorkflowRunLoop.ts:1214` の `stepVisitCheckEntry` の囲い | `workflow-run-loop-cycle-order.test.ts` 1件、`engine-loop-monitors.test.ts` 1件、`development-core-replan-guard.integration.test.ts` 8件 |
| `step-visit-guard.ts` の `lastRuleIndex.delete` | `step-visit-guard.test.ts` 1件、`step-visit-guard.pbt.test.ts` 1件 |
| ja・en の YAML の `min_trigger_visits: 2` | `development-core-replan-guard.integration.test.ts` 8件 |

4つとも、既存の試験で落ちる。

## 3. Quint

### 決めたこと

- `CycleDetector` と `loop_monitors` は、#174 で `replanMonitor.qnt` に入っている。足すものは無い。
- 項目4の確認をリポジトリの中で流し直せるように、`stepLoopGuard.qnt` に壊した版を1つ足した。
  - `CODE = "mutantEntryOffByOne"`：直した版の `checkEntry` に当たる比較を `counted > MAX_VISITS` にずらしたもの。
  - `visitsBoundedLoose`：#164 の形（`completedVisits <= MAX_VISITS + 1`）。`safety` には入れない。
  - `mutantEntryOffByOneTest`（`stepLoopGuard_test.qnt`）：`MAX_VISITS = 2` で3回目の visit が始まり、`visitsBounded` は破れ、`visitsBoundedLoose` は保たれることを確かめる。
- `iterationEntryOrder.qnt` は [j5ik2o/takt#176](https://github.com/j5ik2o/takt/issues/176) の分なので、範囲の外とした。

### (a) 壊した版で不変条件が違反を返す

Quint 0.32.0。先端の写しで流した。

| 項目 | 壊した版 | 不変条件 | 結果 |
|---|---|---|---|
| 1 | `beforeFollowup`（`replan` から再開） | `noJudgeOnFirstPeerReview` | 違反 |
| 1 | `beforeFollowupFromPlan`（`implement → replan` を通る） | `noJudgeOnFirstPeerReview` | 違反 |
| 1 | `mutantMinTrigger1` | `noJudgeOnFirstPeerReview` | 違反 |
| 1 | `mutantMinTrigger3`（発火が遅すぎる） | `judgeFiresWhenDue` | 違反（`noJudgeOnFirstPeerReview` だけでは違反なし） |
| 2 | `beforeFollowupFromPlan` | `noJudgeWhenNextAtVisitLimit` | 違反 |
| 2 | `beforeFollowupMax3`（`[replan, implement]` の側） | `noJudgeWhenNextAtVisitLimit` | 違反 |
| 2 | `judgeBeforeLimitWithEscape`（上限でも judge を呼ぶ案） | `limitBeatsJudge` | 違反 |
| 3 | `pr164Version` | `stopOnRepeatNeedsRepeat` | 違反 |
| 4 | `mutantEntryOffByOne`（今回足した） | `visitsBounded`、`safety` | 違反（`visitsBoundedLoose` は違反なし） |
| ― | `firstVersion`（再試行も数える） | `retriesFree` | 違反 |

直した版の `currentCode`・`currentCodeWithoutRepeat`（`stepLoopGuard.qnt`）と `fixedMonitor`・`fixedMonitorMax1`・`fixedMonitorMax3`・`fixedMonitorWithEscape`（`replanMonitor.qnt`）は、`safety` を2万標本で違反なしで通る。witness の割合は README の記録と同じ値になった。シナリオテストは `stepLoopGuard_test.qnt` が6 module 10件、`replanMonitor_test.qnt` が8 module 17件、すべて通る。

### (b) 各 action が実行で1回は起きる

`quint run --mbt --n-traces=200` で ITF を書き出し、`mbt::actionTaken` を数えた。

| model | action ごとの回数（200 trace の全状態） |
|---|---|
| `currentCode`（20手） | `init` 200、`enter` 597、`complete` 130、`completeWithoutRule` 146、`finish` 136、`stutter` 2991 |
| `fixedMonitorWithEscape`（45手） | `init` 200、`enterStep` 587、`retryStep` 435、`completeNonTerminal` 393、`completeTerminal` 182、`stutter` 7403 |

すべての action が起きている。状態の多くは、run が終わった後の `stutter` である。`completeNonTerminal` の中の枝（judge が続ける・ABORT する・逃げる、上限で止まる、`implement → replan` の後や再開の後に judge が動く）が起きることは、`witnessJudgeFired`・`witnessJudgeEscaped`・`witnessAbortedAtLimit`・`witnessJudgeAfterImplementReplan`・`witnessJudgeAfterResumeAtReplan`・`witnessJudgeAfterResumeAtPeerReview`・`witnessOtherJudgeFired` で確かめた。`fixedMonitor` と `fixedMonitorWithEscape` では、どの witness も 0.49%〜7.33% の trace で起きた。

### (c) モデルと本番の対応

| モデル | 本番 |
|---|---|
| `stepLoopGuard.qnt` の `counted`・`completedVisits` | `StepLoopGuard.completedVisits`（`step-visit-guard.ts:19`） |
| `lastVerdict`（`NO_VERDICT = -1`） | `StepLoopGuard.lastRuleIndex`（`:20`）。キーが無い状態が `NO_VERDICT` に当たる |
| `startedVisits` | 本番に無い数。`checkEntry` で止まらず、再試行でもなかった反復の数 |
| `enter(isRetry)` | `checkEntry`（`:23`）。呼ぶのは `WorkflowRunLoop.ts:862`。再試行（blocked、quality gate の失敗、rate-limit の fallback、`requiresUserInput`）は `recordCompletion` の前に `continue` する |
| `complete(verdict)` | `recordCompletion(step, index)`。呼ぶのは `WorkflowRunLoop.ts:1208` |
| `completeWithoutRule` | `recordCompletion(step, undefined)`。`wait.on_timeout` の経路（`SystemStepExecutor.ts:256,271` → `WorkflowEngineStepCoordinator.ts:448`） |
| `finish` | `handleTerminalTransition`（`WorkflowRunLoop.ts:1195-1206`）。`recordCompletion` の前で終わる |
| `StoppedAtLimit`・`StoppedOnRepeat` | `abortWorkflow(deps, 'loop_detected', …)`（`:864`・`:1210`） |
| `replanMonitor.qnt` の `history` | `CycleDetector.history`（`cycle-detector.ts:32`） |
| `peerReviewCompletions` | `CycleDetector.completedCounts.get('peer-review')`（`:34`） |
| `replanStarted`・`replanCompleted` | `replan` の `StepLoopGuard` の数 |
| `cycleTriggered`・`otherTriggered` | `CycleDetector.checkMonitor`。YAML の順に見て、最初に発火した monitor を返す（`recordAndCheck`） |
| `completeNonTerminal` の `skipMonitors` | `WorkflowRunLoop.ts:1214` の `stepVisitCheckEntry(getStep(nextStep)) === undefined` |
| judge の後の `history' = []` | `LoopMonitorJudgeRunner` の `resetCycleDetector()` → `CycleDetector.reset()` |
| `JudgeChoice` | judge の rule の行き先。LLM の判断は非決定の選択で置き換えた |
| `isValidNonTerminalEdge`・`canComplete`・`canNaturalAbort` | `development-core.yaml` の rules |

### (d) CAP・手数と、見られないもの

- `quint run` は無作為の標本で、すべての状態は尽くしていない。標本は2万、手数は `stepLoopGuard.qnt` が20、`replanMonitor.qnt` が30〜45。
- `MAX_VISITS` は 1・3・4（`stepLoopGuard.qnt` は 2・3・5）、`VERDICTS` は `{0, 1}` の2値、monitor は `development-core` の3つだけ。
- 見られないもの：
  - judge の中の LLM の判断（非決定の選択にした）
  - parallel の sub-step と、`workflow_call` の子 engine の中
  - config を読むときの上書きの優先順位
  - `runSingleWorkflowIterationCore` の経路（`CycleDetector` を呼ばない）
  - `development-core` 以外の builtin の monitor

## 4. red のテスト（Sonnet への頼み）

なし。4件とも先端で再現しないので、red にできる試験が無い。直しを外すとどれも既存の試験で落ちることは、2節の表で確かめた。既存の試験は変えない。

付け足すなら1つだけ候補がある（任意、優先度は低い）。項目3の直しを外すと落ちるのは unit と PBT だけで、engine を通した試験は無い。P5 の形を `src/__tests__/engine-loop-monitors.test.ts` か `system-step-wait.test.ts` の近くに置けば、`SystemStepExecutor` の timeout から `WorkflowRunLoop` までの経路も守れる。今は頼まない。

## 5. 本番の直し（muse への頼み）

なし。builtin の YAML と利用者向けの文書（`docs/workflows.*.md`、`builtins/skill*/references/yaml-schema.md`、CHANGELOG）も #174 で直っているので、Opus が書く分も無い。

## 6. 上流 nrslib/takt（記録だけ）

上流の `main`（`1b1e6bb7c`、2026-11-28）を見た。

- `StepLoopGuard`（`step-visit-guard.ts`）、`max_visits`、`stop_on_repeated_verdict`、`min_trigger_visits` は無い。そのため項目2・3の穴は無い。
- `development-core.yaml` に `loop_monitors` は無い。`loop_monitors` を持つ builtin は remediation 系・review-fix 系・audit 系などで、`threshold` はどれも3か4。`threshold: 1` の monitor が無いので、項目1の穴も builtin には無い。
- `specs/quint/` は無いので、項目4も無い。
- ただし `CycleDetector` には同じ性質がある。上流の `CycleDetector` は、cycle の先頭の step にどこから入ったかを区別せず、run の始めや再開から履歴を数える。そのため、利用者が `threshold: 1` と `ignore_steps` を書いた monitor を作れば、項目1と同じ形の誤発火が起きうる。上流には `min_trigger_visits` が無いので、これを避ける設定も無い。

## 上げる点

1. #241 は閉じてよい。Sonnet と muse の工程は要らない。閉じるときは [j5ik2o/takt#174](https://github.com/j5ik2o/takt/pull/174) と、この文書へのリンクを添える。
2. Quint に `mutantEntryOffByOne` と `visitsBoundedLoose` を足した。項目4の確認を、リポジトリの中で流し直すための最小の追加である。`visitsBoundedLoose` は `safety` に入れていない。
3. 項目3の直しを engine を通して守る試験は無い（4節）。今は頼まないが、必要なら Sonnet に頼める。
4. 上流でも、利用者が `threshold: 1` と `ignore_steps` を組み合わせれば、項目1と同じ形になりうる（6節）。上流に `min_trigger_visits` を持ち込むかは、別に決める。

## 確かめていないこと

- `44eefd3b0` の Probe は、先端と同じ `node_modules` で流した。2つの木の `package-lock.json` には差がある。
- P5 は `SystemStepExecutor` を差し替えて流した。timeout で `matchedRuleIndex` が `undefined` になること（`SystemStepExecutor.ts:256,271`）は、コードを読んで確かめただけである。
- Probe は root の engine でだけ流し、`workflow_call` の子としては流していない。既存の `development-core-replan-guard.integration.test.ts` は両方を持つ。
- Probe の試験ファイルは scratchpad に置いたので、残らない。1節の「Probe の作り」から作り直せる。
- 本物の provider での judge の動き（誤った ABORT の割合、費用）は見ていない。
- `iterationEntryOrder.qnt` の `quint run` は、この確認では流していない（#176 の分）。
- 直しを外す変異の4本は、関係する6ファイルの試験だけで流した。全体の `npm test`・`npm run test:it` は流していない。
- Quint は `quint run` の無作為の標本と `quint test` だけで、`quint verify` は流していない。
- 上流で「利用者が `threshold: 1` と `ignore_steps` を書けば同じ形になりうる」は、コードを読んでの推定で、上流の木では流していない。
