# #256 の設計：CI の回復で、そろっていない証拠を「修正できる」と扱わない

- issue: https://github.com/j5ik2o/takt/issues/256
- 後退を持ち込んだコミット：45a55b83b（形1・形2・形3）、42c6050ef（形4。PR #158、マージは 2e8a5d2f0）。b3924eb2f は形3を配布する YAML の中だけで塞いだ
- 材料：再現の記録 `~/.orca/bots/takt/memory/handoff/256-regression.md`（以下「再現」）、因果の地図 `~/.orca/bots/takt/memory/handoff/769-path-roots.md` の #256 の行、1回目の敵対的な読み `~/.orca/bots/takt/memory/handoff/256-adversarial-read.md`（以下「読み1」）、2回目の敵対的な読み `~/.orca/bots/takt/memory/handoff/256-adversarial-read2.md`（以下「読み2」。重3・中6・軽1）
- 木：統合ブランチ integration/takt-mcp の 54b2f0c13。行番号は 512929bff と同じで、この設計が引くファイルは 512929bff から変わっていない。前の版は f6c0d505b（45a55b83b の親）、本家の main は 1b1e6bb7c
- 版：この版は、読み2でも重い指摘が3件出たので、判定を細かくして通す道を増やす形をやめ、範囲を狭めて書き直したものである。読み1を受けて足した直し（runner の欄の確認、fail-fast の注釈の名前の照合、証拠の3つの分類 `evidence`）は、すべて外した。この版の直しは試作で流していない。本番の直しは muse が 4 の表で書く

## 結論

**ログ本文の無い失敗 job は、どの経路でもいつも証拠不足にする。** 開始前の取り消しと決めて除外する道（`notStarted`）も、fail-fast の取り消しと決めて除外する道（`cancelledBySibling`）も、この直しでは作らない。直しは次の3つで、どれも `src` の中の直しであり、YAML には頼らない。

1. **run の失敗 job をすべて数える。** 読んだ run の失敗 job のうち、どの check も指さなかったものも集め、ログが無ければ不足にする（形1・形4）
2. **ログ本文の無い job を除外しない。** 組み込みの GitHub Provider は `notStarted` と `cancelledBySibling` を付けない。保存と再実行の関所も、この2つの印を読まない。印は `PrCiFailureSchema` から外す（形2・形4・形3）
3. **再開のとき、保存した CI の証拠を使わない。** 結果を復元するときに、`pr_ci_failure` の結果を「証拠不足」の値に置き換える。`collect_ci_failure` より後の step から再開すると、どの経路でも修正にも再実行にも進まずに止まる（読み2の重1）

これで `complete` の意味は前の版 f6c0d505b と同じ「失敗 job のすべてにログ本文がある」に戻る。`complete` が true なら、保存したログは必ず1件以上ある。配布する YAML、利用者の手元にある旧コピーと先端の頃のコピー、指示の facet は、どれも変えずに `complete == false` で止まる。初版で足すとしていた `evidence` の値、YAML の rules の書き換え、指示の facet の書き換え、移行の案内は、どれも要らなくなった。

狭めたことで、3つの形が修正や再実行に進まなくなる（2-5）。開始前の取り消しだけの失敗を外部要因として再実行する形、開始前の取り消しが隣にあっても診断できる失敗を修正する形、fail-fast で取り消された兄弟があっても診断できる失敗を修正する形である。3つとも前の版 f6c0d505b では止まっていたので、前の版と同じに戻る。ただし、今の先端からは、配布する YAML でも後退になる。

**3つ目の形は #126 を戻す。** PR #158 は、#126（取り消された job の空ログで、診断できる失敗が別にあっても CI の回復が止まる）を直したものである。この直しの後、PR #158 の試験 `pr-status.test.ts:487` の入力（job 20 が失敗でログあり、job 22 が実行の途中で fail-fast に取り消されてログが空）は、また `ci_stopped` で止まる（2-5 の3）。1つ目と2つ目の形も、45a55b83b の目的 (a)・(d) と b3924eb2f の目的 (f) を戻す。判定を細かくして3つの形を通し直す作業は、別の issue に切る（2-7）。

Actions のログが無い外部の check を `external` に分ける扱い（45a55b83b の目的 (b)）は残す。これは前の版 f6c0d505b より緩く、外部の check だけを理由には止まらない。本家の main も #2101 で同じ扱いを持ち、#256 が挙げた形には入らないので、この直しの範囲の外に置く。初版の結論の「前の版より緩む入力は無い」は、この点で誤っていた。

### 読み2の指摘の扱い

| 指摘 | 扱い | 書いた所 |
|---|---|---|
| 重1　更新前に保存した証拠で再開すると、旧コピーはログ0件でも修正へ進む | 入れた。復元のときに `pr_ci_failure` の結果を証拠不足の値に置き換える。集め直して続ける形ではなく、証拠不足で止める形を選んだ | 2-4 |
| 重2　runner の空値だけでは、job API の実行記録との矛盾を見つけられない | 範囲を狭めて塞いだ。runner の欄は読まない。開始前と決めてログ不足を除外する道を作らない | 2-2、2-3 |
| 重3　実行途中の取消は、自分の失敗注釈があっても fail-fast で除外できる | 範囲を狭めて塞いだ。注釈は読まない。fail-fast の除外を作らない | 2-2、2-3 |
| 中1　G1 と同種の既存試験が新しい戻り値で落ちる | 当たらない。戻り値に `evidence` を足さないので、`toEqual` の期待は変わらない | 4 の G1 |
| 中2　fail-fast の負例が名前・run・補う巡回を区別しない | 当たらない。fail-fast の照合が無くなる。既存の `:553`・`:683` は期待を変えずに通るが、区別していた条件はもう無い | 4 の G4・G5 |
| 中3　runner の分岐を外しても前の版の設計の R4〜R6 が通る | 当たらない。runner の分岐が無くなる | — |
| 中4　前の版の設計の R17 の入力と表のずれ、R32 の上書きの検出 | 当たらない。`evidence` を上書きする4か所が無くなり、表も作り直した | 4 |
| 中5　コピー済みの調査指示が再実行を塞ぐ | 当たらない。`complete=false` を証拠不足と読む今の指示のままでよい。policy の notStarted の段落は書き換える | 2-6、M6 |
| 中6　ログのある `rerunnable` の意味 | 当たらない。`rerunnable` の分類を作らない | — |
| 軽1　表の件数と既知の穴の説明のずれ | 入れた。表を作り直し、既知の穴を書き直した | 4、`docs/known-gaps.md` |

読み1の指摘のうち、中1（run の job 一覧の網羅）は今も直さない。前の版も同じ一覧に頼っていて後退ではないので、既知の穴に残す。読み1の重1〜重4は、runner の確認、名前の照合、`evidence` の分類で塞いでいたが、この版ではそれらを外し、除外の道そのものを作らないことで塞ぐ。

## 1. 今の動き

### 入力ごとの差

再現の表を、違いを生んだ行と並べ直す。run 10 は conclusion が `failure`、check の URL は `.../actions/runs/10/job/<id>` の形である。調査の判断は `defect` にした。

| # | 入力 | 前の版 f6c0d505b（本家の main も同じ） | 先端 512929bff | 違いを生んだ行 |
|---|---|---|---|---|
| 1a | 一覧に job 20 だけがある（ログあり）。同じ run の job 22 も失敗で、ログは空 | complete=false（22 が不足）→ ci_stopped | complete=true。22 のログを読まない → fix_ci | `src/infra/github/pr-ci.ts:191–192`。check は自分が指す job だけを持ち、どの check も指さない 22 はどこからも読まれない |
| 2a | 失敗はこの1件だけ。job 87 が `cancelled`、`steps: []`、注釈は `Process completed with exit code 2.`、ログは空 | complete=false → ci_stopped | complete=true、logCount=0、87 は notStarted。旧コピーは fix_ci、配布する YAML は ci_stopped | `pr-ci.ts:203–206`。`steps: []` だけで、ログも注釈も読まずに notStarted にする。`src/infra/workflow/system/ci-failure-evidence.ts:54–57` はそれを不足に数えない |
| 2c | 2a の job 87 の横に、ログのある失敗 job 20 がある | complete=false → ci_stopped | complete=true、logCount=1 → 旧コピーも配布する YAML も fix_ci | 2a と同じ行 |
| 3 | 失敗 job は全部が開始前の取り消し（21・23、`steps: []`、ログ無し） | complete=false → ci_stopped | complete=true、logCount=0。旧コピーは fix_ci、配布する YAML は ci_stopped | 2a と同じ行に加え、旧コピーの `when(verdict == "defect" && fixRounds < 2)`（f6c0d505b `builtins/ja/workflows/merge-prepare.yaml:171`）。配布する YAML は `:176` の `logCount > 0` で止まる |
| 4a | fail-fast。注釈は「"build" failed」で build 30 を指す。30 は失敗でログは空、一覧に無い。lint 31 は失敗でログあり。test 32 は実行の途中で取り消され、ログは空。一覧は 31 と 32 | complete=false（30・32 が不足）→ ci_stopped | complete=true。32 は cancelledBySibling、30 は読まない → fix_ci | `pr-ci.ts:191–192` に加え、`:69–87` が時間内に終わった失敗の兄弟を全部集め、`:284` は兄弟のどれか1つにログがあれば除外を認める |

対照の 1b（check の URL が run だけ）・1c（20 も 22 も一覧にある）・4b（build 30 も一覧にある）は、前の版も先端も ci_stopped で、後退していない。2b（2a でログがある）は先端でも complete=true だが、ログを読まずに notStarted にするので logCount=0 になり、前の版が持っていた証拠を捨てる。

### 4つの形の根は2つ

1a と 4a は、原因が同じである。45a55b83b は「check は自分が指す job の証拠だけを持つ」と決めた（`pr-ci.ts:188–192`）。これは、1つの job の欠けをすべての check に広げないための直しだった。ところが、run の失敗 job の中に、どの check も指さないものがあると、その job は誰の証拠にもならない。4a では、注釈が指す build 30 がそれに当たる。

2a・2c・3・4a のもう1つの原因は、ログ本文の無い job を、別の材料から「欠けではない」と推して除外していることである。2a・2c・3 は `steps: []` を「開始前」の証明に使う（`pr-ci.ts:203`）。GitHub は、実行した job でも `steps: []` を返すことがある。issue の公開の run（zsh-users/antigen 29348056614）は、`cancelled`・`steps: []` で、注釈は `Process completed with exit code 2.` だった（issue の本文の観測。この設計では取りに行っていない）。4a は、時刻と注釈から fail-fast の取り消しと推し、兄弟のどれか1つのログで除外する（`pr-ci.ts:69–87,284`）。

読み1と読み2は、この推し方を細かくするたびに、推した結論と食い違う材料が同じ応答に残る形を見つけた。runner の欄が空でも実行した step が返る形、fail-fast の注釈があっても同じ job に具体的な失敗の注釈がある形である。そこでこの版では、推して除外すること自体をやめる。

3 には、さらに「欠けは無いがログも無い」証拠を `complete=true` にしている原因がある。b3924eb2f は、配布する YAML の修正の条件に `logCount > 0` を足してこれを止めた。旧コピーの YAML はこの条件を持たないので、ログ0件のまま fix_ci に進む。除外の道が無くなれば、欠けの無い証拠には必ずログがあるので、この原因も消える。

### 3つのコミットが直そうとしたこと

直しで残すものと失うものを、コミットの本文と試験から拾う。

- 45a55b83b：(a) 開始前に取り消された job は、ログが最初から無いので不足に数えない。(b) Actions のログが無い外部の check は `external` に分け、ほかの check を不完全にしない。(c) 1つの job の欠けを、同じ run のすべての check に広げない。(d) `rerun_ci` は notStarted の job にログを求めない。試験は `src/__tests__/pr-status.test.ts:429,440,452,468,715`、`src/__tests__/system-pr-status.test.ts:350,387,397,414`、`src/__tests__/it-merge-workflow-execution.test.ts:1446,1464`。#116 の直しで、Quint の仕様 `specs/quint/ci-failure-evidence/`（daed90c63・5bf4ad2ab）がこの判定を書いている。仕様の試験は、開始前の取り消しの隣の修正を takt #68、開始前の取り消しだけの再実行を takt #49 の例として挙げる（issue の本文は確かめていない）
- b3924eb2f：(e) ログが1件も無い失敗は、欠陥と判断されても修正に進めない。(f) 開始前の取り消しだけの失敗は、外部要因と判断されれば1回だけ再実行する（policy `builtins/ja/facets/policies/merge-ci-recovery.md:7` も「すべて notStarted なら外部要因として扱う」と書く）。試験は `system-pr-status.test.ts:103,378`、`it-merge-workflow-execution.test.ts:1472,1481`
- 42c6050ef：(g) fail-fast で実行の途中に取り消された job は、同じ run の失敗した兄弟のログがあり、fail-fast の注釈があれば、空のログを不足に数えない。#126 の直しである。試験は `pr-status.test.ts:487,510,525,538,553,683`、`system-pr-status.test.ts:434,468`、`it-merge-workflow-execution.test.ts:1488`

この直しの後に残るのは (b)・(c)・(e) で、(a)・(d)・(f)・(g) は失う。(e) は、`complete` が true ならログが1件以上あるので、YAML の `logCount > 0` が無い旧コピーでも成り立つようになる。

## 2. 直し方

### 2-1. run の失敗 job をすべて数える（形1・形4）

`collectPrCiFailure`（`pr-ci.ts:145`）で、読んだ run ごとに「どの check の証拠になったか」を記録する。check の巡回が終わった後、run の失敗 job のうち、どの check の証拠にもならなかったものを、その job の名前を check の名前にした項目として `checks` に足す。ログの読み方は check が指した job と同じにする（2-2）。ログが無ければ `unavailable` に入る。

check の項目に、指していない job を足さないのは、(c) を守るためである。Actions の job の check run は job の名前で出る見込みなので（確かめていない）、一覧に出なかった check を補う形になる。run だけを指す check（1b の形）は、今と同じく run の失敗 job を全部持つので、補う項目は出ない。

実装は、`pr-ci.ts:194–254` の job ごとの処理を、`(checkName, run, key, reference, jobs)` を受ける内側の関数に切り出し、check の巡回と補う巡回の両方から呼ぶ。

補う巡回が見るのは、`gh run view --json jobs` が返した job だけである。応答から job が丸ごと欠けると、補えない。前の版 f6c0d505b も、check ごとに同じ一覧の失敗 job を持たせていたので、一覧の欠けは後退ではない。job の多い run で一覧が全部返るかは確かめておらず、既知の穴に残す。

### 2-2. 組み込みの Provider は、ログ本文の無い job を除外しない（形2・形4）

`collectPrCiFailure` は、失敗 job のすべてについて `--log-failed` を読む。本文があれば証拠にし、空か取得に失敗すれば、今の `pr-ci.ts:226` と同じ `Failed job <id> has no log content`（取得の失敗はその文）で `unavailable` に入れる。これは前の版 f6c0d505b の `pr-ci.ts:96–98` と同じ扱いである。

そのために、次を消す。

- `:203–206` の `cancelled` で `steps` が空の job を notStarted にする分岐
- `:224–245` の空のログを fail-fast の取り消しと推す分岐と、`:282–292` の後から除外を取り消す処理。`pendingSiblingCancellations`・`loggedJobsByRun`・`annotations` のキャッシュもいらなくなる
- 使われなくなる `siblingFailuresDuringCancelledJob`（`:69–87`）、`readJobAnnotations`（`:104–117`）、`hasFailFastCancellationAnnotation`（`:50–56`）、`FAIL_FAST_ANNOTATION_PATTERN`・`NON_FAILING_CANCELLED_STEP_CONCLUSIONS`（`:47–48`）、注釈の schema（`:38–45`）。`RunSchema` の job の `steps`・`startedAt`・`completedAt` も読む所が無くなるので外す。`gh run view --json` の欄の指定は今も `jobs` だけなので変えない

注釈の API と job の API は、どちらも呼ばない。読み1の中3（注釈を読む権限が無い環境）と読み2の重2・重3は、読まないことで当たらなくなる。

2b（`steps: []` で、ログあり）は、前の版と同じく、そのログを証拠にする。先端の頃のように証拠を捨てることは無くなる。

### 2-3. システムの側でも、ログ本文の無い job を除外しない（形3と旧コピー）

`fetchPrCiFailure` を持つ Provider は今は組み込みの GitHub だけだが、試験や手で作った値が2つの印を持って入ってくる。システムの側でも印を読まないようにする。

- `PrCiFailureSchema`（`src/core/workflow/system/pr-ci.ts:13–19`）の job から `notStarted` と `cancelledBySibling` を外す。`z.object` は知らない項目を捨てて parse するので、印を持った値も通り、印だけが消える。消えた job は、ログ本文が無ければ次の保存で不足になる
- 使われなくなる `ciFailureRunsWithLogs`（`:43–49`）を消す
- 保存（`saveIndex`、`ci-failure-evidence.ts:54–61`）の、notStarted と cancelledBySibling を不足に数えない2つの分岐を消す。ログ本文の無い job は、すべて `Failed job log is missing` で `unavailable` に入る。`complete` の式（`:83`）は変えない。入力の `complete` が false なら false のまま、`unavailable` が増えれば false になる
- 調査の prompt（`ci-failure-evidence.ts:126–136`）から、`not started jobs=`・`cancelled by sibling jobs=` の件数と、2つの注記を外す。`external` の件数と注記は残す
- `details`（`system-pr-ci.ts:110–116`）から、2つの印を外す
- 再実行の関所 `rerunCiEffect`（`system-pr-ci.ts:143–150`）は、どの job にもログ本文があることを求める。`:147` と `:148` の2行を消せばよい
- `rerunPrCi`（`pr-ci.ts:311`）は変えない。前の版と同じく `complete` と `unavailable` を見る。呼ぶのは `rerunCiEffect` の後だけである

この後、保存を通った証拠で `complete` が true なら、`checks` が1つ以上あり、どの check にも job があり、どの job も保存したログを持つ。つまり `logCount` は1以上になる。旧コピーの YAML（defect の行に `logCount` が無い形）でも、`complete == false` の行が、ログ0件の証拠をすべて止める。読み1の重3（保存が捨てたログで修正に進む）と重4（保存が Provider の `complete: false` を取り消す）も、今の `:83` の式のまま当たらない。保存はログ本文のある job をすべて保存し、入力の `complete` を引き継ぐからである。

### 2-4. 再開のとき、保存した CI の証拠を使わない（読み2の重1）

再開すると、`WorkflowResultsStore.initialize`（`src/core/workflow/run/workflow-results.ts:66–72`）が、前の実行で保存した context・effect・structured の結果をそのまま state に戻す。`collect_ci_failure` の後の step（`investigate_ci`・`refresh_ci`・`fix_ci`・`review_ci_fix`・`push_ci_fix`・`rerun_ci`）から再開すると、`collect_ci_failure.failure` は集め直されない。更新の前の版が保存した値（たとえば 3 の `complete: true, logCount: 0`）を戻すと、旧コピーの `refresh_ci` は修正へ進む。

そこで、復元のときに、`pr_ci_failure` の結果を証拠不足の値に置き換える。

- `src/core/workflow/system/pr-ci.ts` に `invalidateRestoredCiFailure(value: unknown): unknown` を足す。前の値から `number`・`headSha`・`fixRounds`・`rerunCount`・`recoveryError` だけを引き継ぎ、次の値を返す
  - `complete: false`、`checks: []`、`logCount: 0`。`external` は持たない
  - `unavailable: [{ name: 'CI', reason: 'CI evidence saved before the resume is not reused' }]`
  - `promptEvidence`：`CI evidence saved before the resume is not reused for PR #<number>, HEAD <headSha>. Return insufficient_evidence; do not rerun CI.`（保存の失敗のときの `system-pr-ci.ts:106` と同じ書き方）
  - `details`：`unavailable` と `recoveryError` だけを持つ JSON
  - `number` か `headSha` を読めなければ、その結果は復元しない。後の参照は「値が無い」エラーで止まる
- `WorkflowResultsStore.initialize` で context を戻すとき（`:69`）、その scope の名前の step が `this.config` にあり、その step の `systemInputs` に `type: pr_ci_failure` の入力があれば、その入力の `as` の値を `invalidateRestoredCiFailure` で置き換えてから戻す。ほかの scope と、effect・structured の結果は今のまま戻す

再開した step ごとの行き先は次のとおりである。行き先は rules と effect の関所を読んで決めたもので、流していない。

| 再開した step | 行き先 |
|---|---|
| `wait_ci`・`collect_ci_failure` | `collect_ci_failure` が実行され、証拠を集め直して上書きする |
| `investigate_ci` | prompt が `insufficient_evidence` を返すよう求める。その後の `refresh_ci` は `complete == false` で `ci_stopped` に進む |
| `refresh_ci` | 旧コピーも先端の頃のコピーも配布する YAML も、`complete == false` で `ci_stopped` に進む |
| `rerun_ci` | `rerunCiEffect` が `complete` を見て拒み、`success: false` で `collect_ci_failure` に進み、集め直す。拒んだ effect も `rerun_ci` の結果として残り、`resolvePrCiFailure` は `rerunCount` に数える（`system-pr-ci.ts:53–56`）。そのため、集め直した後の `refresh_ci` は `rerunCount > 0` の行（ja の merge-prepare の `:174`）で `ci_stopped` に進む |
| `fix_ci`・`review_ci_fix` | 指示の facet（`merge-ci-fix.md:6`、`merge-ci-review.md:7`）が `complete=false` を証拠不足と読むので、エージェントが証拠不足を報告して止まる見込み。システムの関所ではない |
| `push_ci_fix` | 止めない。前の実行でレビューが承認した修正を push し、`caccia` から新しい CI を待つ。修正に進むと決めたのは更新の前の版で、この直しでは取り消さない |

値を消さずに置き換えるのは、消すと `refresh_ci` の rules が `Missing workflow state scope` のエラーで止まり、`ci_stopped` の停止コメントも理由も残らないからである。

置き換えは、保存した値をどの版が作ったかを問わない。この版が保存した値でも、再開では使わない。版の印を足して「この版の値なら使う」とすると、読み2が見つけたように、印の付け方と照合が新しい穴になるからである。`collect_ci_failure` より後の step から再開すると、`push_ci_fix` を除いて、修正にも再実行にも進まずに止まる。重1の決まりのうち、集め直して続ける形ではなく、証拠不足で止める形を選んだことになる。続けたいときは、run を最初からやり直せば `collect_ci_failure` が新しく集める。

`resolvePrCiFailure` の HEAD が変わったときの分岐（`system-pr-ci.ts:67–73`）は、前の `collect_ci_failure.failure` を読み、`complete: false` にして使う。復元で置き換えた値もこの分岐に入りうるが、`number` と `headSha` は残しているので、今と同じく `complete: false` で止まる。

### 2-5. 狭めたことで失う形と、前の版での扱い

| # | 失う形 | 当たる入力 | 直した後 | 前の版 f6c0d505b | 確かめた所 |
|---|---|---|---|---|---|
| 1 | 開始前の取り消しだけの失敗を、外部要因と判断して1回再実行する（(d)・(f)） | 3、および 3 の job に runner が割り当てられていない形 | 判断が `external` でも `ci_stopped` | `complete=false` で `ci_stopped` | 再現の 3 の対で、前の版は `complete=false`。前の版の `refresh_ci` は `complete == false` の行が `external` の行より前にある（f6c0d505b `merge-prepare.yaml:167–174`）ので、判断を問わず止まる。`external` の判断では流していない |
| 2 | 開始前の取り消しが隣にあっても、診断できる失敗を修正に進める（(a)） | 2c、および `pr-status.test.ts:452` の入力 | `ci_stopped` | `complete=false` で `ci_stopped` | 再現の 2c の対 |
| 3 | fail-fast で取り消された兄弟があっても、診断できる失敗を修正に進める（(g)。#126） | `pr-status.test.ts:487` の入力。job 20 が失敗でログあり、job 22 が `cancelled` で step は `success`・`cancelled`・`skipped`、時刻は 20 の完了を含み、fail-fast の注釈があり、`--log-failed` が空 | `ci_stopped` | 22 が不足で `ci_stopped` | 再現の 4a の対で、前の版は 32 を不足にした。この入力そのものは再現の表に無い。f6c0d505b の `pr-ci.ts:96–98` は空のログを例外なく不足にし、45a55b83b の試験 `pr-status.test.ts:387`（「実行途中で取り消されたjobのログが空」の行）も 42c6050ef の前から不完全を期待している |

3つとも、前の版では止まっていたので、後退を塞いだうえで前の版と同じになる。今の先端では、1 は配布する YAML でも再実行に進み、2 と 3 は修正に進むので、今の動きからは後退である。旧コピーと先端の頃のコピーでも同じく止まる。手元の YAML を写し直しても戻らない。止めるのはシステムの側だからである。

#126 が戻る入力は、PR #158 の試験の名前で言えば次のとおりである。

- `pr-status.test.ts:487`（2つの順序）、`:510`（注釈が100件を超える形）、`:525`（run だけを指す check）。どれも `complete: false` になり、job 22 が `unavailable` に入る
- `system-pr-status.test.ts:434`。Provider が `cancelledBySibling` を付けて返しても、印は捨てられ、job 22 が不足になり、再実行も拒む
- `it-merge-workflow-execution.test.ts:1488`。修正に進まず `ci_stopped` で止まる

一方、`pr-status.test.ts:538`（取り消された job の `--log-failed` に本文がある形）は、今と同じくそのログを証拠にして修正に進む。これは 42c6050ef の前からの動きである。

#126 の本文は GitHub から取っていない。題と重さは、項目の記録（`~/.orca/bots/takt/memory/bug-mode-table-20261129.md:21`。「診断できる失敗が別にあっても証拠不足で止まり、修正に進めない」、中）と、PR #158 の試験の名前で確かめた。#126 を開き直すか、新しい issue にして #256 につなぐかは、中将が決める。

### 2-6. 配布する YAML・指示・文書

配布する6つの YAML と `.takt/workflows/merge-review-fix-simple-thread-gate.yaml` の rules は変えない。`complete == false` で止める行と、defect の行の `logCount > 0` は、どちらも今のまま止める役を持つ。`system-pr-status.test.ts:103` の期待も変わらない。

指示の facet（`merge-ci-investigate.md:5`、`merge-ci-fix.md:6`、`merge-ci-review.md:7`。en・ja）も変えない。`complete=false` を証拠不足と読む今の文が、この直しの意味と合う。読み2の中5（利用者がコピーした調査指示が再実行を塞ぐ）は、再実行の例外を作らないので当たらない。

policy `merge-ci-recovery.md`（en・ja）の4段落目は、notStarted の説明と「失敗したjobがすべてnotStartedなら外部要因として扱う」を外し、「ログ本文の無い失敗 job は、開始前の取り消しでも、兄弟の失敗による取り消しでも、証拠の欠けとして扱う」に替える。`external` の文は残す。印はもう出ないので、残しても害は無いが、エージェントに無い場合の判断を求める文になるからである。

`docs/workflows.ja.md:1375` の `pr_ci_failure` の段落（`docs/workflows.md`、`docs/workflows.zh-CN.md` の同じ段落も）は、次のように書き換える。

- notStarted と cancelledBySibling の文を消し、「読んだ run の失敗 job は、どの check も指さないものも証拠に入り、ログ本文が無ければ `unavailable` に入る」と書く
- `complete` が true なのは、失敗 job のすべてにログ本文があるときだけだと書く
- 再開すると、保存した失敗の証拠は使わず、`complete` が false の値に置き換わると書く

### 2-7. 別の issue に切るもの

判定を細かくして、2-5 の3つの形を通し直す作業は、別の issue（中将が起票）に切る。#126 が戻るので、#126 の戻りも同じ issue にまとめてよい。題の案は次のとおりである。

- 「マージの workflow の CI の回復で、開始前の取り消しと fail-fast の取り消しを、確かめられたときだけ除外する（#256 で外した #116・#126 の形を戻す）」

中身は、読み1と読み2で見つかった条件をすべて満たす判定である。開始前の取り消しは、runner の欄だけでなく、同じ job の API の応答に実行した step が無いことと、fail-fast 以外の失敗の注釈が無いことを確かめる。fail-fast の除外は、注釈の名前を同じ run・attempt の job に1つだけ照らし合わせ、取り消された job 自身に具体的な失敗の注釈が無いことを確かめる。本物の GitHub の runner の欄と注釈の名前の形を確かめてから書く。この版で外した `evidence` の3つの分類と、job ごとの証拠を判別できる型にする整理も、この issue に入れる。

### 2-8. 入力 × 判断 × YAML の表

R15・R17・R19 が期待する行き先である。旧コピーは f6c0d505b の `builtins/ja/workflows/merge-prepare.yaml`、配布する YAML は今の同じファイルで、先端の頃のコピーも配布する YAML と同じ行き先になる。最新の CI が同じ HEAD で失敗済みで、修正・再実行とも初回とする。行き先は、直した後の証拠を rules に当てて読んだもので、流していない。

| # | 入力 | 直した後の証拠 | defect：旧コピー / 配布する YAML | external：旧コピー / 配布する YAML |
|---|---|---|---|---|
| 1a | 再現のとおり | complete=false（22 が不足） | ci_stopped / ci_stopped | ci_stopped / ci_stopped |
| 1b・1c | 再現のとおり | complete=false | 同上 | 同上 |
| 2a | 再現のとおり | complete=false（87 が不足） | 同上 | 同上 |
| 2b | 再現のとおり | complete=true、logCount=1（87 のログ） | fix_ci / fix_ci | rerun_ci / rerun_ci |
| 2c | 再現の本文と付録の両方 | complete=false（87 が不足） | ci_stopped / ci_stopped | ci_stopped / ci_stopped |
| 3 | 再現のとおり | complete=false（21・23 が不足） | 同上 | 同上 |
| 4a | 再現のとおり | complete=false（30 と 32 が不足） | 同上 | 同上 |
| 4b | 再現のとおり | complete=false | 同上 | 同上 |
| #126 | `pr-status.test.ts:487` の入力 | complete=false（22 が不足） | 同上 | 同上 |
| 5 | Provider が `complete: true` で notStarted の job だけを返す（R11） | complete=false、logCount=0 | 同上 | 同上 |
| 6 | Provider が `complete: true` で、ログのある job と cancelledBySibling の job を返す（R12） | complete=false、logCount=1 | 同上 | 同上 |
| 7 | Provider が `notStarted: true` と本文のある `log` を持つ job 1件を返す（R14） | complete=true、logCount=1 | fix_ci / fix_ci | rerun_ci / rerun_ci |
| 8 | Provider が `complete: false`、`unavailable: []` で、ログのある job を返す（読み1の重4） | complete=false、logCount=1 | ci_stopped / ci_stopped | ci_stopped / ci_stopped |
| 9 | 先端の頃に保存した 3 の値から `refresh_ci` で再開する（R17 の1） | complete=false、logCount=0（再開の理由） | 同上 | 同上 |
| 10 | ログのある `complete: true` の保存値から `refresh_ci` で再開する（R17 の2） | complete=false、logCount=0（再開の理由） | 同上 | 同上 |

2b と 7 が修正や再実行に進むのは、失敗 job のすべてにログ本文があるからで、前の版と同じである。

## 3. 旧コピーの workflow の YAML

直しは、旧コピーの YAML を変えずに塞ぐ。旧コピーの `refresh_ci` が読むのは `complete`・`rerunCount`・`fixRounds` と調査の判断だけで（f6c0d505b `merge-prepare.yaml:167–175`）、修正に進む前の関所は `complete == false` の1行しかない。2-3 で、`complete` が true なら保存したログが必ずあるので、その1行が 2-8 の止まる入力のどれでも `ci_stopped` に送る。再開のときも、2-4 で `complete` が false の値に置き換わるので、同じ1行で止まる。

手元の YAML の2つの形（旧コピーは defect の行に `logCount` が無い形、先端の頃のコピーは `logCount > 0` がある形）は、どちらも配布する YAML と同じ動きになる。どちらも 3 の再実行（2-5 の1）を失うが、配布する YAML も同じく失うので、写し直しても戻らない。移行の案内は要らない。

## 4. red（Sonnet）と muse の表

### red の決まり

- 集め方の試験は `pr-status.test.ts` の `開始前取消・外部ステータス・証拠欠落の分離`（`:362`）の `install` と `logReads` を使い、GitHubProvider の `execFile` を差し替える。注釈の API と job の API を呼ばないことは、`execFile` の呼び出しに `api` が無いことで見る
- 5つの形を、本物の集め方から rules まで通して確かめる試験（R19）は、再現の付録の vitest と同じ層に置く。`runPrCommand` を差し替え、`collectPrCiFailure` → `saveCiFailureEvidence` → rules の評価の順に呼ぶ。`system-pr-status.test.ts` と `it-merge-workflow-execution.test.ts` は `fetchPrCiFailure` を差し替えるので、2-1・2-2 を外しても落ちない
- 経路の試験は `system-pr-status.test.ts` に置く。旧コピーの `refresh_ci` の rules は、`builtins/` から読まず、試験の中に文字列の定数として持つ（f6c0d505b の `builtins/ja/workflows/merge-prepare.yaml` の `refresh_ci`）。配布する YAML は、今の `:103` と同じく `builtins/` と `.takt/workflows/` から探す。rules は `evaluateWhenExpression`（`src/core/workflow/evaluation/when-evaluator.ts`）で上から評価する
- Provider が古い印を返す形の入力（`notStarted: true` など）は、試験の中にそのまま残す。印を schema から外すと、型を付けた object literal の中では余分な項目の型エラーになることがある。そのときは変数に出すか、`as` で古い Provider の値として渡す
- 足した試験と変えた試験は `tsconfig.tests.json` に入れる。IT を足したら、そのファイルを単独で流し、`releaseVerificationWiring.test.ts` も単独で流す
- 「今のコード」は 54b2f0c13 での結果の見込みで、流していない

### red が足す試験

項目は R1〜R19 の19ある。`it.each` で行を展開する項目（R6・R13・R15・R16・R17・R19）があるので、実行件数は項目数より多い。今のコードで通る項目は R3・R10 の2つで、直しの一部を外すと落ちることで役に立つ。ほかの17は今のコードで落ちる。

| # | ファイル | 何を確かめるか | 今のコード | 本番のどこを外せば落ちるか |
|---|---|---|---|---|
| R1 | `pr-status.test.ts` | 1a：check は job 20 だけを指し、同じ run の job 22 が失敗でログが空。`complete: false`、`unavailable` に job 22 の URL、`checks` に名前 `e2e` の項目があり job 22 を持つ。`logReads()` に 22 がある | 落ちる | 2-1 の補う巡回 |
| R2 | 同上 | 1a で job 22 にもログがある。`complete: true`、`e2e` の項目が job 22 のログを持つ。`unit` の項目は job 20 だけ | 落ちる | 2-1。補った job を check の項目に足すと (c) の期待が落ちる |
| R3 | 同上 | 1b・1c の対照。1b は `unit` が job 20・22 を持ち、補う項目が無い。1c は項目が2つのまま。どちらも `complete: false` | 通る | 巡回そのものを外しても通る。既出の job を補う対象から外す処理を外すと、job が二重に入って落ちる |
| R4 | 同上 | 2a：job 87 が `cancelled`・`steps: []`、注釈 `Process completed with exit code 2.`、ログが空。`complete: false`、87 が `unavailable` に入り `notStarted` を持たない、`logReads()` に 87、`api` の呼び出しが無い | 落ちる | 2-2 の notStarted の分岐を消すこと |
| R5 | 同上 | 2b：R4 でログがある。87 がログを持ち、`complete: true` | 落ちる | 同上。ログを読まずに notStarted にすると落ちる |
| R6 | 同上 | 2c の2行。(1) 87 に exit code 2 の注釈、(2) 87 に注釈が無い（再現の付録の形）。どちらも 87 の横にログのある job 20。`complete: false`、87 が不足、`logReads()` に 87 | 落ちる | 同上 |
| R7 | 同上 | 3：job 21・23 がどちらも `cancelled`・`steps: []`・ログが空。`complete: false`、21・23 が不足、`logReads()` に 21・23 | 落ちる | 同上 |
| R8 | 同上 | 4a：再現の 4a の入力。`complete: false`、`unavailable` に job 30 と 32、`build` の項目が job 30 を持つ。32 に `cancelledBySibling` が無い。`api` の呼び出しが無い | 落ちる | 2-1 と、2-2 の fail-fast の分岐を消すこと |
| R9 | 同上 | 4a で build 30 にもログがある。`complete: false`、`build` の項目が 30 のログを持ち、32 だけが不足 | 落ちる | 2-2 の fail-fast の分岐。補う巡回のログで除外が成り立つ形なので、分岐を残すと落ちる |
| R10 | 同上 | 4b の対照。`complete: false`、job 30 が不足 | 通る | 既出の失敗 job の空のログを不足にする処理を外すと落ちる |
| R11 | `system-pr-status.test.ts` | Provider が `complete: true` で、`notStarted: true` の job 1件だけを返す。`resolveSystemInput` が `complete: false, logCount: 0` を返し、`unavailable` に `Failed job log is missing`。canonical と view の manifest の job が `logPath: null` で `notStarted` を持たない。`details` にも prompt にも notStarted が出ない | 落ちる | 2-3 の schema と保存の分岐の両方を戻すと落ちる。片方だけ戻しても、もう片方が止めるので通る |
| R12 | 同上 | Provider が `complete: true` で、ログのある job 20 と、`cancelledBySibling: true` の job 22 を同じ run で返す。`complete: false, logCount: 1`、22 が不足、manifest と `details` と prompt に cancelledBySibling が出ない | 落ちる | R11 と同じ |
| R13 | 同上 | `rerunCiEffect` に直に渡して拒み、`rerunPrCi` を呼ばない2行：(1) `complete: true`・`unavailable: []` で notStarted の job だけ、(2) `complete: true`・`unavailable: []` で、ログのある job と cancelledBySibling の job。判断は `external` | 落ちる | 2-3 の schema と関所の2行の両方を戻すと落ちる。片方だけなら、parse で印が消えるか、関所がログを求めるので通る |
| R14 | 同上 | Provider が `notStarted: true` と本文のある `log` を持つ job 1件を返す。印は消え、ログは保存され、`complete: true, logCount: 1`。manifest の job は `logPath` を持ち `notStarted` を持たない | 落ちる | 2-3 の schema と保存の分岐の両方を戻すと、印を見てログを捨てるので落ちる |
| R15 | 同上 | 経路の表：R11・R12・R14 の Provider の戻り値と、混在の無いログ1件の証拠を `fetchPrCiFailure` で返し、判断 `defect`・`external` × 旧コピー・配布する YAML で評価し、2-8 の表の行き先になる | 落ちる | 2-3。旧コピーの行は、`complete` だけで止まることを見る |
| R16 | `workflow-resume-results.integration.test.ts` | `collect_ci_failure.failure` に先端の頃の 3 の値（`complete: true, logCount: 0`、notStarted の job 2件）を持つ保存結果から復元する。復元した値が `complete: false`、`checks: []`、`logCount: 0`、`unavailable` に再開の理由、`promptEvidence` に `insufficient_evidence` を持ち、`number`・`headSha`・`fixRounds`・`rerunCount` は前の値のまま。2行目に、ログのある job だけを持つ `complete: true, logCount: 1` の保存結果も、同じく置き換わることを見る。ほかの scope（`wait_ci`・`refresh_ci`）と effect・structured の結果は変わらない。対照に、`pr_ci_failure` の入力を持たない step の scope は、同じ形の値でもそのまま戻る | 落ちる | 2-4 の復元の置き換え。step の名前でなく値の形で置き換える変更は、対照で落ちる。ログの無い値だけを置き換える変更は、2行目で落ちる |
| R17 | `it-merge-workflow-execution.test.ts` | 再開の3行。(1) 旧コピーの `merge-prepare.yaml`（f6c0d505b の写しを fixture に置く）で、R16 の1行目の保存結果と判断 `defect` を持つ run を `refresh_ci` から再開する。`ci_stopped` に進み、aborted になり、`agent:fix_ci` を呼ばず、`rerunPrCi` を呼ばず、コメントを1件出す。(2) 配布する YAML で、R16 の2行目の保存結果（ログのある `complete: true`）と判断 `defect` を持つ run を `refresh_ci` から再開する。(1) と同じく止まる。(3) 配布する YAML で、R16 の2行目の保存結果と判断 `external` を持つ run を `rerun_ci` から再開する。`rerunPrCi` を呼ばず、`fetchPrCiFailure` が再開の後にもう一度呼ばれ、最後は `ci_stopped` で aborted になる | 落ちる | 2-4。(2)・(3) はログのある保存結果を使うので、2-3 の関所では止まらず、置き換えを外したときだけ修正や再実行に進んで落ちる。`harness`（`:179`）が保存結果からの再開と workflow のパスの指定を持てるかは確かめていない。持てなければ、(1)・(2) とも「`agent:fix_ci` も `rerunPrCi` も呼ばない」だけを見て、残りは確かめていないことに書く |
| R18 | 同上 | 旧コピーの YAML で、notStarted だけの証拠（差し替えた `fetchPrCiFailure` は `complete: true` を返す）と判断 `defect` の新しい run が、`refresh_ci` から `ci_stopped` に進み、aborted になり、`agent:fix_ci` を呼ばず、コメントを1件出す。対照に、同じ旧コピーでログのある証拠と判断 `defect` の run が `fix_ci` に進む | 落ちる | 2-3。対照と通った step を見るので、旧コピーが別の理由で止まっても通らない。旧コピーの YAML が今の harness で最後まで流れるかは確かめていない |
| R19 | `ci-recovery-regression-256.test.ts`（新。保存の場所に一時のディレクトリを使うので軽い IT。`scripts/test-classification.mjs` の `fileSystemIntegrationTestFiles` に足す） | 再現の付録の vitest を試験にしたもの。2-8 の表の 1a〜4b と #126 の行を、判断 `defect`・`external` × 旧コピー・配布する YAML で評価し、表の行き先になる | 落ちる | 2-1〜2-3 のどれか。集め方が既に `complete: false` を返す入力では、保存の分岐だけを戻しても行き先が変わらないことがある。保存だけの保証は R11〜R14・R18 が持つ |

### 期待を変える既存の試験

どれも、2-5 の3つの形を失うことによる。守る目的のうち残るもの（(b)・(c)・(e)、ログを読む範囲、外部の check の扱い）は期待に残す。

| # | 試験 | 元の期待 | 新しい期待 | 理由 |
|---|---|---|---|---|
| E1 | `pr-status.test.ts:429`「開始前に取り消されたjobはログ本文なしでも証拠欠落にせず、未開始として残す」 | job 21（`cancelled`・`steps: []`）だけで、`complete: true`、`unavailable: []`、21 は notStarted、log 無し、external 無し、`logReads()` は `[]` | `complete: false`、`unavailable` に job 21 の `has no log content`、21 は `notStarted` を持たない、log 無し、external 無し、`logReads()` は `[21]`。名前を「開始前に取り消されたように見えるjobもログを読み、空なら証拠欠落にする」に替える | 2-5 の1・2。開始前と決める道を作らない |
| E2 | `pr-status.test.ts:452`「診断できる失敗は、開始前取消や外部ステータスが混在しても自分の証拠だけで完全になる」 | `complete: true`、`unavailable: []`、`unit` が 20 のログ、`macos` が 21 の notStarted、external あり、check ごとの job は `[[20], [21]]`、`logReads()` は `{20}` | `complete: false`、`unavailable` に job 21、`unit` が 20 のログ（`macos` の 21 は印を持たない）、external あり、check ごとの job は `[[20], [21]]`、`logReads()` は `{20, 21}`。名前を「開始前取消に見えるjobのログが空なら、診断できる失敗と外部ステータスが混在しても不完全にする」に替える | 2-5 の2。(b) と (c) の期待は残す |
| E3 | `pr-status.test.ts:487`（2つの順序）「fail-fastで実行途中に取り消されたjobのログが空でも…証拠欠落にしない」 | `complete: true`、`unavailable: []`、`e2e` の 22 が `cancelledBySibling` | `complete: false`、`unavailable` に job 22、22 は `cancelledBySibling` も `notStarted` も持たない、`unit` は 20 のログ、`api` の呼び出しが無い。名前を「fail-fastで実行途中に取り消されたjobのログが空なら、同じrunの失敗jobにログがあっても証拠欠落にする」に替える | 2-5 の3。#126 が戻る |
| E4 | `pr-status.test.ts:510`「取消jobの注釈が100件を超えても…証拠欠落にしない」 | `complete: true`、22 が `cancelledBySibling`、注釈の呼び出しが `--paginate`・`--slurp` を持つ | `complete: false`、22 が不足、`api` の呼び出しが無い。`--paginate` の期待は消す。名前を「取消jobに注釈が何件あっても、注釈を読まずにログの空を証拠欠落にする」に替える | 2-5 の3。注釈を読まなくなる |
| E5 | `pr-status.test.ts:525`「run単位の失敗チェックにfail-fast取消jobが混在しても…完全になる」 | `complete: true`、`CI` の項目が 20 のログと 22 の `cancelledBySibling` | `complete: false`、`CI` の項目が 20 のログと印の無い 22、`unavailable` に 22。名前を「run単位の失敗チェックにfail-fast取消jobが混在すれば、兄弟失敗のログがあっても不完全にする」に替える | 2-5 の3 |
| E6 | `system-pr-status.test.ts:350`「診断できるjobのログだけを保存し、未開始jobと外部チェックを不足証拠にせず…」 | `complete: true`、`unavailable: []`、prompt に `not started jobs=1` と notStarted の注記、索引の 21 が `notStarted: true`、`details` の 21 が notStarted | `complete: false`、`unavailable` に `macos` の 21 の `Failed job log is missing`、prompt に `complete=false`・`unique job logs=1`・`external checks=1` と external の注記があり、`not started` の件数と notStarted の注記が無い。索引の 21 は `logPath: null` で印が無い。`details` の 21 も印が無い。名前を「診断できるjobのログだけを保存し、外部チェックは区別して渡し、ログの無いjobは印があっても不足証拠にする」に替える | 2-3。(b) の期待は残す |
| E7 | `system-pr-status.test.ts:378`（2行）「…保存ログ件数を返す」 | 1行目（混在）`complete: true, logCount: 1`。2行目（notStarted だけ）`complete: true, logCount: 0` | 1行目 `complete: false, logCount: 1`。2行目 `complete: false, logCount: 0` | 2-3。`logCount` が保存したログの件数であることは残す。混在の入力は notStarted の job を持つので、1行目も不完全になる |
| E8 | `system-pr-status.test.ts:387`「未開始jobと外部チェックがない証拠のpromptには区別の注記を足さない」 | prompt に `not started jobs=0`・`cancelled by sibling jobs=0`・`external checks=0` があり、notStarted と cancelledBySibling の文字が無い | `external checks=0` があり、`not started jobs`・`cancelled by sibling jobs`・`notStarted`・`cancelledBySibling` の文字が無い。名前を「外部チェックがない証拠のpromptには区別の注記を足さない」に替える | 2-3。件数の項目を消す |
| E9 | `system-pr-status.test.ts:397`（2行）「外部要因と判断された%sの証拠は再実行できる」 | どちらも `success: true`、`rerunPrCi` を1回呼ぶ | どちらも `success: false`、`rerunPrCi` を呼ばない。名前を「外部要因と判断されても、%sの証拠は再実行しない」に替える | 2-5 の1。(d)・(f) を失う。外部要因の再実行そのものは `:520`（外部の check が混ざった証拠の再実行）と、R15 の 2-8 の表の 7 の行が守る |
| E10 | `system-pr-status.test.ts:414`「実行されたjobのログが欠けていれば、未開始jobが隣にあっても不完全のまま再実行しない」 | `unavailable` が `unit` の1件だけ（`toMatchObject` は配列の長さも見る） | `unavailable` に `unit` と `macos` の2件。再実行を2回とも拒むことは残す | 2-3。notStarted の job も不足になり、件数が増える |
| E11 | `system-pr-status.test.ts:434`「兄弟jobの失敗で取り消されたjobを不足証拠にせず…再実行も許可する」 | `complete: true, logCount: 1`、prompt に `cancelled by sibling jobs=1` と注記、索引の 22 が `cancelledBySibling`、再実行を1回呼ぶ | `complete: false, logCount: 1`、`unavailable` に `e2e` の 22、prompt に件数と注記が無い、索引の 22 は印が無い、再実行は `success: false` で呼ばない。名前を「兄弟jobの失敗で取り消されたjobも、ログが無ければ不足証拠にして再実行しない」に替える | 2-5 の3。#126 が戻る |
| E12 | `it-merge-workflow-execution.test.ts:1446`「開始前取消と外部ステータスが混在しても診断できた欠陥はci_stoppedへ落ちず修正へ進む」 | completed、エージェントは investigate・fix・review、prompt に `complete=true` と `not started jobs=1`、索引の job が `[[true,false]],[[false,true]]` | aborted、`agent:fix_ci` を呼ばない、コメント1件、prompt に `complete=false` と `external checks=1`、索引の `unavailable` に job 90。名前を「開始前取消に見えるjobのログが無ければ、診断できた欠陥があっても修正へ進まず停止する」に替える | 2-5 の2 |
| E13 | `it-merge-workflow-execution.test.ts:1464`「…外部要因の判断は1回の再実行へ進む」 | completed、`rerunPrCi` を1回呼ぶ | aborted、`rerunPrCi` を呼ばない、`agent:fix_ci` を呼ばない。名前を「開始前取消に見えるjobのログが無ければ、外部要因の判断でも再実行しない」に替える | 2-5 の1 |
| E14 | `it-merge-workflow-execution.test.ts:1481`「開始前取消だけの失敗は、外部要因と判断されれば1回の再実行へ進む」 | completed、`rerunPrCi` を1回呼ぶ | aborted、`rerunPrCi` を呼ばない、コメント1件。名前を「開始前取消だけの失敗は、外部要因と判断されても再実行せず停止する」に替える | 2-5 の1 |
| E15 | `it-merge-workflow-execution.test.ts:1488`「fail-fastによる実行途中取消が混在しても、診断できた欠陥はci_stoppedへ落ちず修正へ進む」 | completed、エージェントは investigate・fix・review、prompt に `complete=true` と `cancelled by sibling jobs=1` | aborted、`agent:fix_ci` を呼ばない、コメント1件、prompt に `complete=false`。名前を「fail-fastによる実行途中取消のログが無ければ、診断できた欠陥があっても修正へ進まず停止する」に替える | 2-5 の3。#126 が戻る |

入力は変えない。古い印を持つ入力は、Provider が古い値を返す形として残す。

### 期待を変えずに残す試験

変えずに通ることを、直しの後に確かめる。この版の直しでは流していない。目的の (a)〜(g) は 1 の「3つのコミットが直そうとしたこと」の記号である。

| # | 試験 | 名前 | 守る目的 | 補足 |
|---|---|---|---|---|
| G1 | `pr-status.test.ts:440` | 外部ステータスだけの失敗は証拠欠落と区別して記録し、診断可能にはしない | (b) | `toEqual` の戻り値に項目を足さないので、そのまま通る |
| G2 | `pr-status.test.ts:468` | 必要な証跡が実際に不足する場合（%s）は、診断できる失敗が隣にあっても不完全にする | (c) の裏 | 5行とも今と同じく止まる。「実行途中で取り消されたjobのログが空」の行は #126 の前の動きそのものである |
| G3 | `pr-status.test.ts:538` | fail-fast条件を満たす取消jobでも--log-failedに本文があればログを保持する | ログを読む範囲 | 注釈を読まなくなるが、期待は注釈に触れない |
| G4 | `pr-status.test.ts:553` | 原因不明・条件不一致の実行途中取消（%s）は証拠欠落として止める | (g) の裏 | 期待は変わらず通るが、区別していた条件（run の結論、時刻、注釈の種類、注釈の取得の失敗）はもう判定に無い。どの行も「ログが空」だけで止まるので、守りとしての役は無くなる。消さずに残し、別の issue で判定を戻すときの負例にする |
| G5 | `pr-status.test.ts:683` | 別runの失敗jobは取消jobのfail-fast根拠にしない | (g) の裏 | G4 と同じく、ログが空だけで止まる |
| G6 | `pr-status.test.ts:715` | 失敗チェックが%s場合はrunの失敗jobを証拠にする | (c) の代わりの job | そのまま |
| G7 | `pr-status.test.ts:727` | /jobs/形式の番号が別の失敗jobのdatabaseIdと偶然一致しても、そのjobだけの証拠にしない | b3924eb2f | そのまま |
| G8 | `pr-status.test.ts:735` | ActionsのrunのURLなのに読めない形のCheckRunは、外部チェックにせず証拠欠落として止める | b3924eb2f | そのまま |
| G9 | `pr-status.test.ts:746` | クエリ文字列にActionsのrunのパスを含むだけの外部URLは、外部チェックのまま扱う | (b) | そのまま |
| G10 | `pr-status.test.ts:755` | 失敗チェックが成功したjobを指し、runに失敗jobが1つもなければ成功扱いにせず不完全にする | (c) | そのまま |
| G11 | `system-pr-status.test.ts:103` | %s は保存したjobログがあるときだけ欠陥の修正へ進む | (e) | YAML を変えないので、そのまま |
| G12 | `system-pr-status.test.ts:468` | 同じrunに兄弟失敗ログがないcancelledBySiblingだけの証拠は不完全のまま再実行しない | (g) の裏 | 理由は「印を捨てた後のログの欠け」に変わるが、期待は `reason: expect.any(String)` なので通る |
| G13 | `system-pr-status.test.ts:492–531` | 外部の失敗チェックを含む証拠の3件 | (b) | そのまま。`:520` は外部要因の再実行が通ることを守る |
| G14 | `system-pr-status.test.ts:732` | 判断が%sなら再実行を拒否する | 再実行の関所 | そのまま |
| G15 | `system-pr-status.test.ts:740` | %sではCI再実行を開始しない | 再実行の関所 | そのまま |
| G16 | `it-merge-workflow-execution.test.ts:1472` | 開始前取消だけでログが1件もなければ、欠陥と判断されても修正へ進まず停止する | (e) | 止まる理由が `logCount > 0` から `complete == false` に移るが、期待は止まることだけを見る |
| G17 | `system-pr-status.test.ts:234–302` | Git ignore の拒否、jobログの書込の失敗、索引の保存の失敗、view を作れない場合に、証拠を不完全にして再実行を拒む | 保存の失敗の関所 | そのまま |
| G18 | `system-pr-status.test.ts:305–337` | clone 側の既存 log が symlink のとき、取得した失敗 job にログが欠けるときに、不完全にして理由を索引に残す | 保存の失敗の関所 | そのまま |
| G19 | `system-pr-status.test.ts:691–729` | 再実行済み、二周目、HEAD の変化、HEAD の取得の失敗で再実行を拒む | 再実行の関所 | そのまま |
| G20 | `workflow-resume-results.integration.test.ts` の既存の試験 | 再開で保存結果を戻す | 再開 | `pr_ci_failure` の入力を持つ step を使わない試験は、置き換えの影響を受けない。使う試験があれば red が確かめ、期待を変えるなら E の表に足す |

### muse に頼む本番の直し

| # | ファイル | 直すこと | 通す試験 |
|---|---|---|---|
| M1 | `src/core/workflow/system/pr-ci.ts` | `PrCiFailureSchema` の job から `notStarted`・`cancelledBySibling` を外し、`ciFailureRunsWithLogs` を消す（2-3）。`invalidateRestoredCiFailure` を足す（2-4） | R11〜R14、R16 |
| M2 | `src/infra/github/pr-ci.ts` | job ごとの処理を内側の関数に切り出し、補う巡回を足す（2-1）。notStarted の分岐、fail-fast の推定と除外、注釈を読む関数、使われなくなる schema と定数を消す（2-2） | R1〜R10、R19、E1〜E5 |
| M3 | `src/infra/workflow/system/ci-failure-evidence.ts` | `saveIndex` の2つの分岐を消し、prompt の件数と注記を外す（2-3） | R11、R12、R14、E6〜E8、E10、E11 |
| M4 | `src/infra/workflow/system/system-pr-ci.ts` | `details` の印を外し、`rerunCiEffect` の関所の2行を消す（2-3） | R13、E9、E11 |
| M5 | `src/core/workflow/run/workflow-results.ts` | 復元のときに、`pr_ci_failure` の入力を持つ step の結果を `invalidateRestoredCiFailure` で置き換える（2-4） | R16、R17 |
| M6 | `builtins/{en,ja}/facets/policies/merge-ci-recovery.md` | 4段落目の notStarted の文を、ログ本文の無い失敗 job は証拠の欠けとする文に替える（2-6） | — |
| M7 | `docs/workflows.md`、`docs/workflows.ja.md`、`docs/workflows.zh-CN.md` | `pr_ci_failure` の段落を 2-6 のとおりに書き換える | — |
| M8 | `specs/quint/ci-failure-evidence/ciFailureEvidence.qnt`、`ciFailureEvidence_test.qnt`、`README.md` | `fixedCode` の `isComplete` で `NotStarted` を `Missing` と同じに扱い、`rerunNeedsActionsJob` と `incompleteStopIsJustified` から `NotStarted` を外す。`mixedWithNotStartedReachesFixTest`・`notStartedOnlyReachesRerunTest` は、止まることを確かめる試験に替える。witness の `rerunReachedForNotStartedOnly` は消す。README の不変条件と witness の表も合わせる | `quint test` と `quint run`（README の手順） |

M8 は vitest の外で、README の手順で流す。M6 と M7 には試験を付けない。印はもう出ないので、文が古いままでもエージェントに無い場合を説明するだけで、経路は変わらないからである。

`docs/known-gaps.md` の #256 の行は、この設計で書き直した。

## 5. 本家の main（1b1e6bb7c）

記録だけにする。本家の main は、前の版と同じ止め方を持っている。`collectPrCiFailure`（`src/infra/github/pr-ci.ts:96–98`）は、check ごとに run の失敗 job を全部持たせ、`:115` で空のログを不足にし、`:144` で `checks.length > 0 && unavailable.length === 0` を `complete` にする。notStarted も、check ごとの job の絞り込みも無い。#2101 の `external` の扱いはあるが、5つの入力の結果を変えない。本家の YAML は `complete == false` で止まり、`defect && fixRounds < 2` で修正に進む形（`builtins/ja/workflows/merge-prepare.yaml:170–175`）で、旧コピーと同じである。

そのため、5つの入力はどれも本家の main では止まり、この後退は本家に無い。この直しの後のフォークは、2-1 の補う巡回と 2-4 の再開の扱いを除けば、CI の証拠の判定で本家の main と同じ止め方になる。45a55b83b・42c6050ef・b3924eb2f を本家に出し直す準備（本家へのドラフト F1）をどう扱うかは、6 で上げる。

## 6. 決めたこと・上げる点

1. **範囲を狭めた。** 読み2でも重い指摘が出たので、判定を細かくする形をやめ、ログ本文の無い失敗 job をいつも証拠不足にした。前の版より止まり方が緩くなる判定は、CI の証拠の中には作らない。ただし `external` の分離は前の版より緩く、範囲の外として残す
2. **3つの形を失う（2-5）。** 前の版でも止まっていたので、前の版と同じになる。今の先端からは、配布する YAML でも後退である
3. **#126 が戻る（2-5）。** 戻る入力は `pr-status.test.ts:487,510,525`、`system-pr-status.test.ts:434`、`it-merge-workflow-execution.test.ts:1488` の入力である。#126 を開き直すか新しい issue にするかは中将が決める
4. **再開では、保存した CI の証拠をどの版のものでも使わない（2-4）。** 値を消さず、証拠不足の値に置き換えて `ci_stopped` の停止コメントを残す。`push_ci_fix` からの再開は止めない。`fix_ci`・`review_ci_fix` からの再開はエージェントの指示に頼る
5. **YAML と指示の facet は変えない。** `complete` の意味が前の版に戻るので、旧コピーも先端の頃のコピーも配布する YAML も同じ動きになる。移行の案内は要らない
6. **既存の試験の期待を15件変える（E1〜E15）。** どれも 2-5 の3つの形を失うことによる。G4・G5 は期待を変えずに通るが、区別していた条件が判定から消えるので、守りとしての役は無くなる
7. **判定を細かくする形は別の issue に切る（2-7）。**
8. **run の job 一覧の網羅は直さない。** 前の版も同じ一覧に頼っていて、後退ではない。既知の穴に残した
9. **`docs/known-gaps.md` の #256 の行を書き直した。** 失う3つの形を1行ずつ、再開の扱い、run の job 一覧の網羅、の5行である
10. **本家へのドラフト F1 の扱いを上げる。** F1 は 45a55b83b・42c6050ef・b3924eb2f を本家に出す準備で、この直しの後は、そのうち (a)・(d)・(f)・(g) の形がフォークから無くなる。2-7 の issue を待つか、残る (b)・(c)・(e) だけで出すか、出さないかは中将が決める
11. **Quint の仕様を、この直しに合わせて書き換える（M8）。** 今の `specs/quint/ci-failure-evidence/` の直した後の形は、notStarted を欠けに数えず、`incompleteStopIsJustified` が「notStarted が隣にあることは止める理由にならない」と書く。この直しの後は、この不変条件が成り立たない

## 7. 確かめていないこと

- この版の直しの試作。2-4 と 2-8 の表の行き先は、rules と effect の関所を読んで決めた。R1〜R19 の「今のコード」の列も、流していない見込みである
- 2-5 の1の `external` の判断での前の版の行き先。再現の表は判断 `defect` だけで流しており、前の版の rules の順序から読んだ
- #126 と #116 の本文。GitHub に要求を送らない決まりのため、項目の記録と PR #158・45a55b83b の試験の名前で確かめた
- `it-merge-workflow-execution.test.ts` の `harness` が、保存結果からの再開と旧コピーの workflow のパスの指定を持てるか（R17・R18）
- `fix_ci`・`review_ci_fix` から再開したとき、エージェントが置き換えた証拠で実際に証拠不足を報告するか
- `workflow-resume-results.integration.test.ts` の既存の試験に、`pr_ci_failure` の入力を持つ step を使うものがあるか（G20）
- 本物の GitHub の run。issue の公開の run（zsh-users/antigen 29348056614）は取りに行っていない
- `gh run view --json jobs` が、job の多い run（100件を超えるもの）で全部の job を返すか。返さないと、2-1 の補う巡回が job を見落とす
- muse の直しの後の緑。本番のコードは書かない決まりなので、R1〜R19、E1〜E15、G1〜G20 の緑は直しの後に確かめる
