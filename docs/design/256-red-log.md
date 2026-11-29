# #256 の red の記録

- 設計：`docs/design/issue-256-ci-recovery-evidence.md` の 4 の表（R1〜R19、E1〜E15、G1〜G20）
- 本番のコード：統合ブランチ integration/takt-mcp の 54b2f0c13 を取り込んだ b5606262d のまま。この記録を足すコミットは、`src/__tests__/`、`scripts/test-classification.mjs`、`tsconfig.tests.json`、この記録だけを変える
- 実行の仕方：`PATH="$PWD/bin:$PATH" npx vitest run --config <層の設定> <ファイル>`。heavy IT は `PATH="$PWD/bin:$PATH" npm run test:it:heavy:parallel -- <ファイル>`
- gh は偽である（`execFile` か `runPrCommand` の差し替え）。本物の GitHub には要求を送っていない
- red に数えるのは、assert の値の不一致で落ちた試験だけである

## 1. `src/__tests__/pr-status.test.ts`（unit、設定 `vitest.config.ts`）

| 時点 | 走った件数 | 成功 | 失敗 |
|---|---|---|---|
| 変更前（b5606262d） | 88 | 88 | 0 |
| 変更後 | 99 | 84 | 15 |

足した試験は11件（R1〜R10。R6 は2行）。失敗15件の内訳は R が9件、E が6件で、設計が「落ちる」とした集合と一致する。R3・R10 と、G1〜G10 を含む残りの試験は通る。

### 足した試験

足した場所は `開始前取消・外部ステータス・証拠欠落の分離` の中の `runの失敗jobをすべて数え、ログ本文の無いjobを除外しない` である。

| # | 試験の名前 | 今の結果 | 落ちた内容（期待 → 今の値） |
|---|---|---|---|
| R1 | 一覧に出ない失敗jobのログが空なら、そのjob名の項目を足して不完全にする | 落ちる | `complete`：`false` → `true` |
| R2 | 一覧に出ない失敗jobにログがあれば、そのjob名の項目にログを持たせ、指されたcheckの項目には足さない | 落ちる | `e2e` の項目の job：`[{ id: 22, log }]` → `undefined`（項目が無い） |
| R3 | runだけを指すcheckと全jobが一覧にあるcheckでは、補う項目を足さずjobを二重に数えない | 通る（守り） | — |
| R4 | 取り消されてstepが空のjobは、終了コードの注釈があってもログを読み、空なら不完全にする | 落ちる | `complete`：`false` → `true` |
| R5 | 取り消されてstepが空のjobにログがあれば、そのログを証拠にして完全にする | 落ちる | job 87 の `log`：`make: *** [test] Error 2` → 無し |
| R6 | 診断できる失敗の横の取り消されてstepが空のjob（終了コードの注釈がある）は、ログが空なら不完全にする | 落ちる | `complete`：`false` → `true` |
| R6 | 同（注釈が無い） | 落ちる | `complete`：`false` → `true` |
| R7 | 失敗jobが全部stepの空の取り消しでログが無ければ、どのjobもログを読んで不足にする | 落ちる | `complete`：`false` → `true` |
| R8 | fail-fastの注釈が指すjobが一覧に無くても数え、取り消されたjobの空ログも不足にする | 落ちる | `complete`：`false` → `true` |
| R9 | fail-fastの注釈が指すjobにログがあっても、取り消されたjobの空ログは不足にする | 落ちる | `complete`：`false` → `true` |
| R10 | fail-fastの注釈が指すjobが一覧にあれば、その空ログを不足にする | 通る（守り） | — |

### 期待を変えた既存の試験

入力（`install` の引数）は変えていない。`apiCalls()`（`gh api` の呼び出し）の補助を1つ足した。E1〜E5 の6件は、どれも最初の assert の `complete`（期待 `false`、今 `true`）で落ちる。

| # | 元の名前と元の assert | 新しい名前と新しい assert | 理由 |
|---|---|---|---|
| E1 | 「開始前に取り消されたjobはログ本文なしでも証拠欠落にせず、未開始として残す」。`complete: true`、`unavailable: []`、21 は `notStarted: true`、`external` 無し、`log` 無し、`logReads()` は `[]` | 「開始前に取り消されたように見えるjobもログを読み、空なら証拠欠落にする」。`complete: false`、`unavailable` は job 21 の `has no log content` の1件、21 に `notStarted` 無し、`external` 無し、`log` 無し、`logReads()` は `[21]` | 設計 2-5 の1・2。開始前と決める道を作らない |
| E2 | 「診断できる失敗は、開始前取消や外部ステータスが混在しても自分の証拠だけで完全になる」。`complete: true`、`unavailable: []`、`unit` は 20 のログ、`macos` の 21 は `notStarted: true`、`external` あり、job は `[[20], [21]]`、`logReads()` は `{20}` | 「開始前取消に見えるjobのログが空なら、診断できる失敗と外部ステータスが混在しても不完全にする」。`complete: false`、`unavailable` は `macos` の 21 の1件、`unit` は 20 のログ、21 に `notStarted` 無し、`external` あり、job は `[[20], [21]]`、`logReads()` は `{20, 21}` | 設計 2-5 の2。外部の check を分ける扱い (b) と、1つの job の欠けを広げない扱い (c) の期待は残した |
| E3（2件） | 「fail-fastで実行途中に取り消されたjobのログが空でも、…一致すれば証拠欠落にしない」。`complete: true`、`unavailable: []`、`unit` は 20 のログ、22 は `cancelledBySibling: true`、`notStarted` 無し、`log` 無し | 「…ログが空なら、同じrunの失敗jobにログがあっても証拠欠落にする」。`complete: false`、`unavailable` は 22 の1件、`unit` は 20 のログ、22 は `{ id, name, url }` だけで `notStarted`・`cancelledBySibling`・`log` 無し、`gh api` の呼び出し無し | 設計 2-5 の3。#126 が戻る |
| E4 | 「取消jobの注釈が100件を超えても、…証拠欠落にしない」。`complete: true`、`unavailable: []`、22 は `cancelledBySibling: true`、注釈の呼び出しが `--paginate`・`--slurp` を持つ | 「取消jobに注釈が何件あっても、注釈を読まずにログの空を証拠欠落にする」。`complete: false`、`unavailable` は 22 の1件、22 に `cancelledBySibling`・`log` 無し、`gh api` の呼び出し無し | 設計 2-5 の3。注釈を読まなくなるので、`--paginate` の期待は消した |
| E5 | 「run単位の失敗チェックに…ログとfail-fast注釈があれば完全になる」。`complete: true`、`unavailable: []`、`CI` の項目は 20 のログと 22 の `cancelledBySibling: true` | 「run単位の失敗チェックにfail-fast取消jobが混在すれば、兄弟失敗のログがあっても不完全にする」。`complete: false`、`unavailable` は `CI` の 22 の1件、`CI` の項目は 20 のログと 22、22 に `cancelledBySibling`・`log` 無し | 設計 2-5 の3 |

### 守りの試験と壊す場所

壊す場所は設計の表のとおりである。R3 の壊し方は、補う巡回がまだ無いので確かめられない。G1〜G10 は、変更後の実行で通ることだけを見た。

| 試験 | 壊す場所 |
|---|---|
| R3 | 直しの後の補う巡回で、既出の job を対象から外す処理を外すと、job が二重に入って落ちる（直しの後に確かめる） |
| R10 | `src/infra/github/pr-ci.ts` の、既出の失敗 job の空のログを不足にする `throw`（今は `:226`）を外すと落ちる |
| G1〜G10 | `外部ステータスだけの失敗は…`、`必要な証跡が実際に不足する場合…`（5行）、`fail-fast条件を満たす取消jobでも…`、`原因不明・条件不一致の実行途中取消…`、`別runの失敗jobは…`、`失敗チェックが…runの失敗jobを証拠にする`（3行）、`/jobs/形式の番号が…`、`ActionsのrunのURLなのに…`、`クエリ文字列に…`、`失敗チェックが成功したjobを指し…` |

G4・G5 は期待を変えずに通る。直しの後は「ログが空」だけで止まるので、元の条件を区別する守りの役は無くなる（設計の G4・G5 の補足のとおり）。

## 2. `src/__tests__/system-pr-status.test.ts`（軽い IT、設定 `vitest.config.it.parallel.ts`）

| 時点 | 走った件数 | 成功 | 失敗 |
|---|---|---|---|
| 変更前（b5606262d） | 57 | 57 | 0 |
| 変更後 | 78 | 57 | 21 |

足した試験は21件（R11・R12・R14 が各1件、R13 が2行、R15 が16行）。失敗21件の内訳は R が13件、E が8件である。

`:103` の試験（G11）が使う workflow の一覧は、R15 でも使うのでファイルの先頭へ移した（名前は `repositoryRoot`・`ciRecoveryWorkflows`）。探し方と assert は変えていない。旧コピーの `refresh_ci` の rules は、f6c0d505b の `builtins/ja/workflows/merge-prepare.yaml` から写し、試験の中の文字列にした。

### 足した試験

| # | 試験の名前 | 今の結果 | 落ちた内容（期待 → 今の値） |
|---|---|---|---|
| R11 | Providerが完全と返しても、notStartedの印だけでログの無いjobは不足証拠にし、印を索引にもpromptにも残さない | 落ちる | `complete`：`false` → `true`（`logCount` は 0） |
| R12 | Providerが完全と返しても、cancelledBySiblingの印を持つログの無いjobは兄弟のログがあっても不足証拠にする | 落ちる | `complete`：`false` → `true`（`logCount` は 1） |
| R13 | 完全と書かれたnotStartedの印を持つjobだけの証拠を直に渡しても、ログの無いjobがあれば再実行しない | 落ちる | `success`：`false` → `true` |
| R13 | 同（ログのあるjobとcancelledBySiblingの印を持つjob） | 落ちる | `success`：`false` → `true` |
| R14 | 本文のあるlogを持つjobは、notStartedの印があっても印を捨ててログを保存し完全にする | 落ちる | `logCount`：`1` → `0` |

R15（`%s証拠は、判断が%sなら%sのrefresh_ciで%sへ進む`、16行）。旧コピーで `ci_stopped` を期待する行は、一致した条件が `complete == false` の行であることも見る。「配布するYAML」の行は、見つけた7つの workflow の全部を比べる。

| 入力（Provider の戻り値） | 判断 | YAML | 期待 | 今の値 |
|---|---|---|---|---|
| notStarted だけでログ無し | defect | 旧コピー | `ci_stopped` | `fix_ci`（落ちる） |
| 同 | defect | 配布する YAML | `ci_stopped` | `ci_stopped`（通る。`logCount > 0` が止める） |
| 同 | external | 旧コピー | `ci_stopped` | `rerun_ci`（落ちる） |
| 同 | external | 配布する YAML | `ci_stopped` | `rerun_ci`（落ちる） |
| ログのある job と cancelledBySibling の job | defect | 旧コピー | `ci_stopped` | `fix_ci`（落ちる） |
| 同 | defect | 配布する YAML | `ci_stopped` | `fix_ci`（落ちる） |
| 同 | external | 旧コピー | `ci_stopped` | `rerun_ci`（落ちる） |
| 同 | external | 配布する YAML | `ci_stopped` | `rerun_ci`（落ちる） |
| notStarted の印と本文のある log | defect | 旧コピー | `fix_ci` | `fix_ci`（通る） |
| 同 | defect | 配布する YAML | `fix_ci` | `ci_stopped`（落ちる。印を見てログを捨て、`logCount` が 0） |
| 同 | external | 旧コピー・配布する YAML | `rerun_ci` | `rerun_ci`（2行とも通る） |
| 印の無いログ1件 | defect・external | 旧コピー・配布する YAML | `fix_ci`・`rerun_ci` | 期待どおり（4行とも通る。対照） |

### 期待を変えた既存の試験

入力は変えていない。古い印を持つ job は、Provider が古い値を返す形として残した。

| # | 元の名前と元の assert | 新しい名前と新しい assert | 理由と、今の落ち方 |
|---|---|---|---|
| E6 | 「診断できるjobのログだけを保存し、未開始jobと外部チェックを不足証拠にせず…」。`complete: true`、`unavailable: []`、prompt に `not started jobs=1`・`unavailable=0` と `notStarted` の注記、索引の 21 は `notStarted: true`、`details` の 21 は `notStarted: true` | 「…外部チェックは区別して渡し、ログの無いjobは印があっても不足証拠にする」。`complete: false`、`unavailable` は `macos` の 21 の `Failed job log is missing`、prompt に `complete=false`・`unique job logs=1`・`external checks=1`・`unavailable=1` と external の注記、`not started` と `notStarted` の注記は無し、索引の 21 は `logPath: null` で印無し、`details` の 21 も印無し。`external` の期待は残した | 設計 2-3。`complete`：`false` → `true` |
| E7（2行） | `complete: true`、`logCount` は 1 と 0 | `complete: false`、`logCount` は 1 と 0 のまま | 設計 2-3。`complete`：`false` → `true` |
| E8 | 「未開始jobと外部チェックがない証拠のprompt…」。`not started jobs=0`・`cancelled by sibling jobs=0`・`external checks=0` を持ち、`notStarted`・`cancelledBySibling` を持たない | 「外部チェックがない証拠のprompt…」。`external checks=0` を持ち、`not started jobs`・`cancelled by sibling jobs`・`notStarted`・`cancelledBySibling` を持たない | 設計 2-3。`not started jobs` が残っている |
| E9（2行） | 「外部要因と判断された%sの証拠は再実行できる」。`success: true`、`rerunPrCi` を1回 | 「外部要因と判断されても、%sの証拠は再実行しない」。`success: false`、`rerunPrCi` を呼ばない | 設計 2-5 の1。`success`：`false` → `true` |
| E10 | `unavailable` は `unit` の1件。再実行を2回とも拒む | `unavailable` は `unit` と `macos` の2件。再実行を2回とも拒むのは同じ | 設計 2-3。今は `unit` の1件だけ |
| E11 | 「兄弟jobの失敗で取り消されたjobを不足証拠にせず…再実行も許可する」。`complete: true`、`logCount: 1`、prompt に `cancelled by sibling jobs=1` と注記、索引の 22 は `cancelledBySibling: true`、`success: true` で `rerunPrCi` を1回 | 「…ログが無ければ不足証拠にして再実行しない」。`complete: false`、`logCount: 1`、`unavailable` は `e2e` の 22、prompt に件数と注記が無い、索引と `details` の 22 は印無し、`success: false` で `rerunPrCi` を呼ばない | 設計 2-5 の3（#126 が戻る）。`complete`：`false` → `true` |

### 守りの試験と壊す場所

| 試験 | 壊す場所 |
|---|---|
| G11（`保存したjobログがあるときだけ欠陥の修正へ進む`） | 配布する YAML の defect の行の `logCount > 0` を外す |
| G12〜G19 | 設計の表のとおり。変更後の実行で通ることだけを見た |
| R15 の「印の無いログ1件」の4行と、印と本文のある log の通る3行 | 通す道の対照。ログのある証拠まで止める直しをすると落ちる |

## 3. 再開・merge の実行・集め方から rules まで

| ファイル（層と設定） | 時点 | 走った件数 | 成功 | 失敗 |
|---|---|---|---|---|
| `workflow-resume-results.integration.test.ts`（heavy 並列） | 変更前 | 69 | 69 | 0 |
| 同 | 変更後 | 71 | 69 | 2 |
| `it-merge-workflow-execution.test.ts`（heavy 並列） | 変更前 | 463 | 463 | 0 |
| 同 | 変更後 | 468 | 440 | 28 |
| `ci-recovery-regression-256.test.ts`（新。軽い IT） | 変更後 | 44 | 17 | 27 |
| `releaseVerificationWiring.test.ts`（分類に足した後、単独） | 変更後 | 98 | 98 | 0 |

- `it-merge-workflow-execution.test.ts` の468件の実行の後に、E12・E15 の件数の assert を証拠の要約行に当てる形へ直した。直した後は、`-t` で E12〜E15・G16・R17・R18 の35件を流し直し、失敗28件と成功7件が変わらないことを見た（残りの433件は飛ばした）。要約行の取り出しは、通る試験1本（6件）に一時的な assert を足して確かめ、その assert は戻した
- 分類は `scripts/test-classification.mjs` の `fileSystemIntegrationTestFiles` に R19 のファイルを足し、`tsconfig.tests.json` にも足した
- 旧コピーの YAML は `src/__tests__/fixtures/ci-recovery-256-old-copy-merge-prepare.yaml` に置いた。f6c0d505b の `builtins/ja/workflows/merge-prepare.yaml` と同じ blob（8abc96f903cdf82c7cf1247e019a483a08f81131）である。R17・R18 は、これを一時の project の `.takt/workflows/` へ写して読む
- `harness` には、任意の `workflowPath`（読む workflow のファイル）と `resume`（保存結果と再開する step）を足した。設計が確かめていないとした「保存結果からの再開」と「旧コピーを最後まで流すこと」は、どちらも持てた（R18 の対照が `completed` で通る）

### 足した試験

| # | 試験の名前 | 件数 | 今の結果と落ちた内容（期待 → 今の値） |
|---|---|---|---|
| R16 | 再開では、%s完全な保存済みCI証拠を使わず、pr_ci_failureの結果だけを証拠不足の値に置き換える | 2行 | 2行とも落ちる。`collect_ci_failure.failure` が保存した値のまま（`complete`：`false` → `true`、`checks`：`[]` → 保存した checks） |
| R17(1)(2) | %sを持つrunをrefresh_ciから再開すると、欠陥の判断でも修正へ進まずci_stoppedで停止する | 2行 | 2行とも落ちる。`status`：`aborted` → `completed` |
| R17(3) | 配布するYAMLで、ログのある保存結果を持つrunをrerun_ciから再開すると、再実行せず証拠を集め直して停止する | 1 | 落ちる。`rerunPrCi`：呼ばない → 1回呼ぶ |
| R18 | 旧コピーの新しいrunでは、notStartedだけの証拠は欠陥の判断でもci_stoppedで停止する | 1 | 落ちる。`status`：`aborted` → `completed` |
| R18 の対照 | 対照として、旧コピーの新しいrunでログのある証拠と欠陥の判断はfix_ciへ進む | 1 | 通る（守り） |
| R19 | %sの入力は、判断が%sなら%sのrefresh_ciで%sへ進む | 44行 | 27行が落ちる（下の表） |

R17・R18 の4件は最初の assert で落ちるので、後ろの assert（通った step の並び、コメント1件、証拠の取り直し）が通る形かは、入力を一時的に差し替えて確かめた。保存結果の `complete` を `false` にし（R17）、R18 の本体から旧コピーの指定を外す（配布する YAML は今も `logCount > 0` で止まる）と、`-t '#256'` の5件が全部通った。差し替えは戻した。

R18 は、設計の1項目を本体と対照の2つの試験に分けた（run が一時の project を共有できないため）。本体は `refresh_ci` の次が `ci_stopped` であることも見る。

R19 の「配布するYAML」は、設計 2-8 の定義のとおり今の `builtins/ja/workflows/merge-prepare.yaml` である（配布する7つの全部は R15 が見る）。各欄は「期待 → 今の値」で、✓ は今も期待どおりの行である。

| 入力 | defect・旧コピー | defect・配布する YAML | external・旧コピー | external・配布する YAML |
|---|---|---|---|---|
| 1a | `ci_stopped` → `fix_ci` | `ci_stopped` → `fix_ci` | `ci_stopped` → `rerun_ci` | `ci_stopped` → `rerun_ci` |
| 1b・1c | ✓ | ✓ | ✓ | ✓ |
| 2a | `ci_stopped` → `fix_ci` | ✓ | `ci_stopped` → `rerun_ci` | `ci_stopped` → `rerun_ci` |
| 2b | ✓ | `fix_ci` → `ci_stopped` | ✓ | ✓ |
| 2c（注釈あり・なし） | `ci_stopped` → `fix_ci` | `ci_stopped` → `fix_ci` | `ci_stopped` → `rerun_ci` | `ci_stopped` → `rerun_ci` |
| 3 | `ci_stopped` → `fix_ci` | ✓ | `ci_stopped` → `rerun_ci` | `ci_stopped` → `rerun_ci` |
| 4a | `ci_stopped` → `fix_ci` | `ci_stopped` → `fix_ci` | `ci_stopped` → `rerun_ci` | `ci_stopped` → `rerun_ci` |
| 4b | ✓ | ✓ | ✓ | ✓ |
| #126 | `ci_stopped` → `fix_ci` | `ci_stopped` → `fix_ci` | `ci_stopped` → `rerun_ci` | `ci_stopped` → `rerun_ci` |

### 期待を変えた既存の試験

E12〜E15 は言語2つと workflow 3つの `describe.each` の中にあるので、各6件、合わせて24件である。24件とも `status`（期待 `aborted`、今 `completed`）で落ちる。入力は変えていない。停止は、既存の `expectStopped(h, 0, 0)`（`aborted`、`merge_pr` 無し、コメント1件とその中身）で見る。

調査の指示の facet は `complete=false` という文字を持つので、prompt 全体に `complete=false` があるかを見ても何も確かめられない。E12・E15 の件数は、証拠の要約行（`PR #…; HEAD …;` の行）に当てる。

| # | 元の名前と元の assert | 新しい名前と新しい assert | 理由 |
|---|---|---|---|
| E12 | 「開始前取消と外部ステータスが混在しても…修正へ進む」。`completed`、agent は investigate・fix・review、`rerunPrCi` 無し、prompt に `complete=true`・`unique job logs=1`・`not started jobs=1`・`external checks=1`・`unavailable=0`、索引の `unavailable` は空、`external` あり、job は `[[true,false]],[[false,true]]`（ログの有無、notStarted の印） | 「開始前取消に見えるjobのログが無ければ…停止する」。停止、agent は investigate だけ、`rerunPrCi` 無し、要約行に `complete=false`・`unique job logs=1`・`external checks=1`・`unavailable=1`、prompt に `not started jobs` 無し、索引の `unavailable` は `macos` の job 90、`external` あり、job は `[[true,false]],[[false,false]]` | 設計 2-5 の2 |
| E13 | 「…外部要因の判断は1回の再実行へ進む」。`completed`、`rerunPrCi` 1回、`agent:fix_ci` 無し、investigate が `rerun_ci` より先 | 「…外部要因の判断でも再実行しない」。停止、`rerunPrCi` 無し、`rerun_ci` の effect 無し、`agent:fix_ci` 無し、investigate は呼ぶ | 設計 2-5 の1 |
| E14 | 「…外部要因と判断されれば1回の再実行へ進む」。`completed`、`rerunPrCi` 1回、`agent:fix_ci` 無し | 「…外部要因と判断されても再実行せず停止する」。停止、`rerunPrCi` 無し、`rerun_ci` の effect 無し、`agent:fix_ci` 無し | 設計 2-5 の1 |
| E15 | 「fail-fastによる実行途中取消が混在しても…修正へ進む」。`completed`、agent は investigate・fix・review、`rerunPrCi` 無し、prompt に `complete=true`・`unique job logs=1`・`cancelled by sibling jobs=1`・`unavailable=0`、索引の `unavailable` は空、job は `[[true,false]],[[false,true]]` | 「fail-fastによる実行途中取消のログが無ければ…停止する」。停止、agent は investigate だけ、`rerunPrCi` 無し、要約行に `complete=false`・`unique job logs=1`・`unavailable=1`、prompt に `cancelled by sibling jobs` 無し、索引の `unavailable` は `e2e` の job 91、job は `[[true,false]],[[false,false]]` | 設計 2-5 の3（#126 が戻る） |

### 守りの試験と壊す場所

| 試験 | 壊す場所（変更後の実行で通ることだけを見た。壊して落ちることは実測していない） |
|---|---|
| G16（`開始前取消だけでログが1件もなければ…停止する`、6件） | 今は配布する YAML の `logCount > 0`、直しの後は `complete == false` の行も止める。両方を外すと落ちる |
| G20（再開の既存の69件） | `pr_ci_failure` の入力を持つ step の保存結果を使う既存の試験は無い。`merge-prepare` を使う1組（`:1568`）が保存するのは、その step より前の結果だけである |
| R18 の対照 | ログのある証拠まで止める直し |
| R16 の対照（`keep_copy`、effect・structured、`wait_ci`・`refresh_ci`） | 値の形で置き換える直し、effect・structured まで置き換える直し |

## 4. 合計と型の検査

| | 走った件数 | 成功 | 失敗 |
|---|---|---|---|
| 変更前（4ファイル） | 677 | 677 | 0 |
| 変更後（5ファイル） | 760 | 667 | 93 |

- 失敗93件は、R の55件と E の38件である。項目で数えると、R は R3・R10 を除く17項目が落ち、E は E1〜E15 の全部が落ちる
- `tsc --noEmit -p tsconfig.tests.json` と `tsc --noEmit -p tsconfig.type-contracts.json` は成功（先に `npm run build`）
- eslint は `src/__tests__/` を対象外にしているので、試験には掛かっていない
- unit・軽い IT・heavy の全件の実行はしていない。流したのは上の6ファイルだけである

## 5. 設計の表に無く、試験を書いていないもの

- 設計 2-4 のうち R16 の表に無い決まり：`recoveryError` を引き継ぐ、`external` を持たない、`details` は `unavailable` と `recoveryError` だけ、`number` か `headSha` が読めない値は復元しない
- 設計 2-8 の表の8（Provider が `complete: false`、`unavailable: []` でログのある job を返す）：R15 の入力の一覧に無い
- 設計 2-4 の表の `investigate_ci`・`fix_ci`・`review_ci_fix`・`push_ci_fix` からの再開：R17 の3行に無い
- M8（Quint の仕様）：試験ではないので書いていない

`src/__tests__` と `e2e` を `notStarted|cancelledBySibling|not started jobs|cancelled by sibling` で調べた。当たるのは、この作業で変えた4つの試験ファイルだけで、E の表の外に古い印に頼る試験は見つからなかった。`collect_ci_failure` より後の step から再開する試験も、足した R16・R17 のほかに見つからなかった（`startStep`・`start_step` の指定を調べた）。
