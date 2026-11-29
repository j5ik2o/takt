# #256 の red の記録

- 設計：`docs/design/issue-256-ci-recovery-evidence.md` の 4 の表（R1〜R19、E1〜E15、G1〜G20）
- 本番のコード：統合ブランチ integration/takt-mcp の 54b2f0c13 を取り込んだ b5606262d のまま。この記録を足すコミットは、`src/__tests__/`、`scripts/test-classification.mjs`、`tsconfig.tests.json`、この記録だけを変える
- 実行の仕方：`PATH="$PWD/bin:$PATH" npx vitest run --config <層の設定> <ファイル>`。heavy IT は `PATH="$PWD/bin:$PATH" node scripts/run-heavy-it-parallel.mjs <ファイル>`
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
