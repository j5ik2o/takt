# #256 の設計：CI の回復で、そろっていない証拠を「修正できる」と扱わない

- issue: https://github.com/j5ik2o/takt/issues/256
- 後退を持ち込んだコミット：45a55b83b（形1・形2・形3）、42c6050ef（形4。PR #158、マージは 2e8a5d2f0）。b3924eb2f は形3を配布する YAML の中だけで塞いだ
- 材料：再現の記録 `~/.orca/bots/takt/memory/handoff/256-regression.md`（以下「再現」）、因果の地図 `~/.orca/bots/takt/memory/handoff/769-path-roots.md` の #256 の行
- 木：統合ブランチ integration/takt-mcp の 512929bff（512929bffb6e1f96c4327349e8f95610ab8f007a）。行番号はこの木のもの。前の版は f6c0d505b（45a55b83b の親）、本家の main は 1b1e6bb7c
- 試作：使い捨ての clone（scratchpad の中、`GIT_ALLOW_PROTOCOL=file`）で、2 の直しを手早く書いて流した。リポジトリには入れていない。本番の直しは muse が 4 の表で書く

## 結論

**後退を塞ぐ直しは3つで、どれも `src` の中、システムの側で効く。** YAML に頼らないので、利用者の手元にある旧コピーの workflow でも塞がる。

1. **run の失敗 job をすべて数える。** 読んだ run の失敗 job のうち、どの check も指さなかったものも集め、ログが無ければ不足にする（形1・形4）
2. **`steps: []` だけで「開始前」と決めない。** 取り消された job の注釈を読み、fail-fast 以外の `failure` の注釈があれば、実行した job としてログを読む。ログが無ければ不足にする（形2）
3. **証拠を3つに分け、`complete` は「修正できる」だけを表す。** システムが証拠を `fixable`（欠けが無く、ログが1件以上）・`rerunnable`（欠けは無いがログが0件）・`insufficient`（欠けがある）に分け、`complete` を `fixable` のときだけ true にする（形3と旧コピー）。配布する YAML と再実行の関所は、新しい値 `evidence` を読み、`rerunnable` の再実行を続けて通す

試作で再現の入力を流すと、形1〜4の5つの入力（1a・2a・2c・3・4a）は、旧コピー・先端の YAML・直した YAML のどれでも `ci_stopped` に進んだ。ただし 2c は、再現の本文のとおり job 87 に `exit code 2` の注釈がある形で流した。再現の付録の試しの 2c は注釈を渡しておらず、その入力は直した後も修正に進む。45a55b83b の試験 `pr-status.test.ts:452` と同じ形なので、こちらを正しい動きとした（2-6、6 の1）。45a55b83b が通したかった形（開始前の取り消しが隣にあっても、診断できる失敗は修正へ進む）と、b3924eb2f が守った形（開始前の取り消しだけで外部要因なら1回だけ再実行する）は、直した YAML でそのまま通る。

型を地図の推す形まで整理する作業（job ごとの証拠を判別できる型にする、`logCount` をなくす、fail-fast の注釈の名前を照らし合わせる）は、後退を塞ぐのに要らないので、別の issue に切る（2-6）。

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

1a と 4a は、原因が同じである。45a55b83b は「check は自分が指す job の証拠だけを持つ」と決めた（`pr-ci.ts:188–192`）。これは、1つの job の欠けをすべての check に広げないための直しだった。ところが、run の失敗 job の中に、どの check も指さないものがあると、その job は誰の証拠にもならない。4a では、注釈が指す build 30 がそれに当たる。42c6050ef の兄弟の除外は、31 のログで 32 を除外できると判断するが、30 を読まないので、30 の欠けに気づかない。

2a・2c・3 の原因は、`steps: []` を「開始前」の証明に使っていることである（`pr-ci.ts:203`）。GitHub は、実行した job でも `steps: []` を返すことがある。issue の公開の run（zsh-users/antigen 29348056614）は、`cancelled`・`steps: []` で、注釈は `Process completed with exit code 2.` だった（issue の本文の観測。この設計では取りに行っていない）。

3 には、もう1つ原因がある。「欠けは無いがログも無い」証拠を `complete=true` にしていることである。b3924eb2f は、配布する YAML の修正の条件に `logCount > 0` を足してこれを止めた。旧コピーの YAML はこの条件を持たないので、ログ0件のまま fix_ci に進む。

### 2つのコミットが直そうとしたこと

直しで壊さないものを、コミットの本文と試験から拾う。

- 45a55b83b：(a) 開始前に取り消された job は、ログが最初から無いので不足に数えない。(b) Actions のログが無い外部の check は `external` に分け、ほかの check を不完全にしない。(c) 1つの job の欠けを、同じ run のすべての check に広げない。(d) `rerun_ci` は notStarted の job にログを求めない。試験は `src/__tests__/pr-status.test.ts:429,440,452,468,715`、`src/__tests__/system-pr-status.test.ts:350,387,397,414`、`src/__tests__/it-merge-workflow-execution.test.ts:1446,1464`
- b3924eb2f：(e) ログが1件も無い失敗は、欠陥と判断されても修正に進めない。(f) 開始前の取り消しだけの失敗は、外部要因と判断されれば1回だけ再実行する（policy `builtins/ja/facets/policies/merge-ci-recovery.md:7` も「すべて notStarted なら外部要因として扱う」と書く）。試験は `system-pr-status.test.ts:103,378`、`it-merge-workflow-execution.test.ts:1472,1481`
- 42c6050ef：(g) fail-fast で実行の途中に取り消された job は、同じ run の失敗した兄弟のログがあり、fail-fast の注釈があれば、空のログを不足に数えない。試験は `pr-status.test.ts:487,510,525,538,553,683`、`system-pr-status.test.ts:434,468`、`it-merge-workflow-execution.test.ts:1488`

## 2. 直し方

### 2-1. run の失敗 job をすべて数える（形1・形4）

`collectPrCiFailure`（`pr-ci.ts:145`）で、読んだ run ごとに「どの check の証拠になったか」を記録する。check の巡回が終わった後、run の失敗 job のうち、どの check の証拠にもならなかったものを、その job の名前を check の名前にした項目として `checks` に足す。ログの読み方と除外の判断は、check が指した job と同じにする。ログが無ければ `unavailable` に入る。

check の項目に、指していない job を足さないのは、(c) を守るためである。Actions の job の check run は job の名前で出る見込みなので（確かめていない）、一覧に出なかった check を補う形になる。run だけを指す check（1b の形）は、今と同じく run の失敗 job を全部持つので、補う項目は出ない。

実装は、`pr-ci.ts:194–276` の job ごとの処理を、`(checkName, run, key, reference, jobs)` を受ける内側の関数に切り出し、check の巡回と補う巡回の両方から呼ぶ。補う巡回で得たログも `loggedJobsByRun` に入れてから、`:282` の兄弟の除外の確認を流す。試作では、この順で、4a の 30 が不足になり、32 の除外は 31 のログで認められた。

### 2-2. `steps: []` だけで「開始前」と決めない（形2）

`conclusion` が `cancelled` で `steps` が空の job は、次の順で扱う。

1. job の注釈を読む（`readJobAnnotations`。`pr-ci.ts:104`。キャッシュは今の `annotations` を使う）。読めなければ、その job を不足にする
2. `annotation_level` が `failure` の注釈のうち、fail-fast の注釈（`FAIL_FAST_ANNOTATION_PATTERN`、`pr-ci.ts:48`）でないものが1つも無ければ、notStarted にする。ログは読まない
3. それ以外は、実行した job として、ほかの job と同じくログを読む。ログがあれば証拠にし、空なら不足にする

注釈の文言の一覧は作らない。GitHub の取り消しの注釈の文言は、この設計では確かめられない（本物の GitHub に要求を送らない）。そこで、判定に使う文言を、コードに今ある fail-fast の文言だけにした。見知らぬ `failure` の注釈がある開始前の取り消しは、不足として止まる。止まる側に倒れるので、前の版より緩むことはない。

2b（`steps: []` で、注釈が `exit code 2`、ログあり）は、3 の手順でログを読むので、前の版と同じく、そのログを証拠にする。注釈の無い開始前の取り消しは、今と同じくログを読まない。そのため、`pr-status.test.ts:429` の `logReads()` が `[]` であることは保てる。

### 2-3. 証拠を3つに分け、`complete` を「修正できる」に戻す（形3と旧コピー）

`src/core/workflow/system/pr-ci.ts` に、証拠の中身だけから分類を返す純粋な関数を置く。

```ts
export type CiFailureEvidence = 'fixable' | 'rerunnable' | 'insufficient';

export function classifyCiFailureEvidence(failure: Pick<PrCiFailure, 'checks' | 'unavailable'>): CiFailureEvidence;
```

- `insufficient`：`checks` が空、`unavailable` が空でない、job の無い check がある、または、ログも notStarted も（同じ run にログのある）cancelledBySibling も持たない job がある
- `fixable`：それ以外で、ログのある job が1つ以上ある
- `rerunnable`：それ以外（欠けは無いが、ログが0件）

この関数を、証拠の完全さを決める3か所で使う。今は3か所が別々に決めている。

| 場所 | 今 | 直した後 |
|---|---|---|
| `pr-ci.ts:299`（集め終わり） | `checks.length > 0 && unavailable.length === 0` | `classifyCiFailureEvidence(result) === 'fixable'` |
| `ci-failure-evidence.ts:83`（保存の後） | `failure.complete && unavailable.length === 0 && checks.length > 0` | `classifyCiFailureEvidence({ checks: failure.checks, unavailable }) === 'fixable'`。manifest に `evidence` も書く |
| `system-pr-ci.ts:108`（system input の戻り値） | `complete` と `logCount` を返す | `evidence: classifyCiFailureEvidence(failure)` を足す。`logCount` は残す（先端の頃に写した YAML が読む） |

`ci-failure-evidence.ts:83` は、入力の `failure.complete` を使わず、中身から決め直す。`saveIndex` は canonical と view で2回呼ばれ（`:122–125`）、2回目は1回目の結果を受ける。`rerunnable` の `complete` は false なので、`failure.complete` を条件に入れると、2回目で `insufficient` に落ちる。

`complete` が false でも `unavailable` が空、という組が、`rerunnable` で新しく生まれる。今のコードは「`complete` が false なら何かが欠けている」と読む所が2つある（下の 2-4）。

調査の prompt（`ci-failure-evidence.ts:136`）には `evidence=<値>` を足す。`rerunnable` のときは、注記に「ログが1件も無いので、修正の根拠にはならない。notStarted だけなら外部要因として再実行を判断できる」を足す。

### 2-4. 再実行の関所は `evidence` で通す

再実行の関所は2つある。どちらも、今は `complete` が true であることを求める。

- `rerunCiEffect`（`system-pr-ci.ts:143–151`）：今の条件を、`classifyCiFailureEvidence(failure)` が `insufficient` なら拒む形に置き換える。HEAD の一致（`run.headSha !== failure.headSha`）はそのまま残す。job ごとのログの確認は、分類の関数に移る
- `rerunPrCi`（`pr-ci.ts:311`）：同じく分類で拒む

あわせて、両方で `failure.complete !== (分類 === 'fixable')` の証拠を拒む。effect の `failure` は workflow の参照から渡るので、`complete` と中身が食い違う値は、手で作った値か壊れた値である。`system-pr-status.test.ts:740` の `incomplete-evidence`（中身は修正できる形で、`complete` だけ false）は、この食い違いで今と同じく拒まれる。試作でもこの行は通った。

### 2-5. 配布する YAML・指示・文書

配布する6つの YAML（`builtins/{en,ja}/workflows/merge-prepare.yaml`、`merge-review-fix.yaml`、`merge-review-fix-simple.yaml`）と、リポジトリの `.takt/workflows/merge-review-fix-simple-thread-gate.yaml` の `refresh_ci` の rules を、次のように変える（ja の merge-prepare なら `:172` と `:176`）。

```yaml
      - condition: when(context.collect_ci_failure.failure.evidence == "insufficient")
        next: ci_stopped
      - condition: when(context.collect_ci_failure.failure.rerunCount > 0)
        next: ci_stopped
      - condition: when(structured.investigate_ci.verdict == "defect" && context.collect_ci_failure.failure.evidence == "fixable" && context.collect_ci_failure.failure.fixRounds < 2)
        next: fix_ci
      - condition: when(structured.investigate_ci.verdict == "external")
        next: rerun_ci
```

`complete == false` の行を `evidence == "insufficient"` に替えないと、`rerunnable` が修正の前に止まり、(f) の再実行が消える。

指示の facet は、`complete=false` を「証拠不足」と読むように書いている（`builtins/ja/facets/instructions/merge-ci-investigate.md:5`、`merge-ci-fix.md:6`、`merge-ci-review.md:7`。en も同じ）。このままでは、`rerunnable` の証拠を見た調査が `insufficient_evidence` を返し、再実行に進まない。3つとも「`evidence=insufficient` か参照できなければ証拠不足」に替え、investigate には「`evidence=rerunnable` は修正の根拠にならない。notStarted だけなら policy のとおり外部要因として判断する」を足す。policy `merge-ci-recovery.md`（en・ja）の notStarted の段落にも、`steps: []` でも `failure` の注釈がある job は notStarted にしないことと、`evidence` の3つの値を書く。

`docs/workflows.ja.md:1375` の `pr_ci_failure` の段落（`docs/workflows.md`、`docs/workflows.zh-CN.md` の同じ段落も）に、`evidence` の3つの値、`complete` が `fixable` のときだけ true になること、どの check も指さない失敗 job も証拠に入ること、notStarted の新しい条件を書く。`logCount` の「builtin の workflow は1件以上のときだけ修正へ進む」は、「`evidence` が `fixable` のときだけ」に替える。

### 2-6. 入力 × 判断 × YAML の表

試作で、再現の vitest をそのまま流し、ルールを3つの YAML で評価した。旧コピーは f6c0d505b の `builtins/ja/workflows/merge-prepare.yaml`、先端の頃のコピーは 512929bff の同じファイル、直した YAML は 2-5 の形である。

| # | 直した後の証拠 | defect：旧コピー / 先端の頃 / 直した YAML | external：旧コピー / 先端の頃 / 直した YAML |
|---|---|---|---|
| 1a | insufficient（22 が不足） | ci_stopped / ci_stopped / ci_stopped | ci_stopped / ci_stopped / ci_stopped |
| 1b・1c | insufficient | 同上 | 同上 |
| 2a | insufficient（87 が不足） | 同上 | 同上 |
| 2b | fixable（87 のログ） | fix_ci / fix_ci / fix_ci | rerun_ci / rerun_ci / rerun_ci |
| 2c（87 に exit code 2 の注釈） | insufficient | ci_stopped / ci_stopped / ci_stopped | ci_stopped / ci_stopped / ci_stopped |
| 2c（87 に注釈が無い） | fixable（87 は notStarted） | fix_ci / fix_ci / fix_ci | rerun_ci / rerun_ci / rerun_ci |
| 3 | rerunnable | ci_stopped / ci_stopped / ci_stopped | ci_stopped / ci_stopped / **rerun_ci** |
| 4a | insufficient（30 が不足） | ci_stopped / ci_stopped / ci_stopped | ci_stopped / ci_stopped / ci_stopped |
| 4b | insufficient | 同上 | 同上 |

旧コピーと先端の頃のコピーが3で再実行しないのは、`complete == false` の行が再実行の前にあるからで、前の版と同じ動きである。

再現の 2c は、表の「注釈が無い」行の入力で流していた（再現の付録の vitest は、2c に `annotations` を渡していない）。本文の 2c は「2a の job 87 の横に」なので、job 87 には `exit code 2` の注釈がある。注釈の無い 2c は、45a55b83b の試験 `pr-status.test.ts:452` と同じ形で、(a) が通したかった形そのものなので、修正に進むのを正しい動きとした（6 の上げる点1）。

### 2-7. 変わる既存の試験

試作で、`pr-status.test.ts`・`system-pr-status.test.ts`・`it-merge-workflow-execution.test.ts` を流した。`it-merge-workflow-execution.test.ts` は、CI の回復の試験に絞って流し（付録）、落ちたものは無かった。ほかに YAML の rules や `pr_ci_failure` の値を読む試験を `src/__tests__` と `e2e` で探すと、`merge-schema.test.ts` だけが見つかったが、読むのは入力の形だけで、この直しで変わらない。落ちたのは次の試験で、どれも、目的を保ったまま期待の値を変える。

| 試験 | 今の期待 | 変える期待 | 守る目的 |
|---|---|---|---|
| `pr-status.test.ts:429` | 開始前の取り消しだけで `complete: true` | `complete: false`。`unavailable` は空、job は notStarted、`logReads()` は `[]` のまま | (a)：不足に数えない。ログ0件で修正しない (e) をシステムの側に移した |
| `system-pr-status.test.ts:103`（7つの YAML） | defect の行に `logCount > 0` | defect の行に `evidence == "fixable"`、止める行に `evidence == "insufficient"`、`complete == false` の行が無い | (e)・(f) |
| `system-pr-status.test.ts:378` の2行目 | notStarted だけで `complete: true, logCount: 0` | `complete: false, evidence: 'rerunnable', logCount: 0` | (e) |

`pr-status.test.ts:452`（混在で `complete: true`）、`:468`（欠けが隣にあれば不完全）、`:487`〜`:755` の fail-fast と URL の試験は、試作でそのまま通った。`system-pr-status.test.ts:397` の2行目（notStarted だけの証拠を外部要因で再実行する）も通った。この試験は `resolveSystemInput` の戻り値をそのまま effect に渡すので、`complete: false` になっても、中身と食い違わない。`:740` も通った。

### 2-8. 別の issue に切るもの

地図の推す「CI の証拠の型に修正可能・再実行可能・証拠不足を持たせ、そろわない場合をシステムの側で拒む」のうち、拒む所は 2-3 と 2-4 で入る。残る型の整理は、後退を塞ぐのに要らないので、次の内容で別の issue にする。

- job ごとの証拠を、`log`・`notStarted`・`cancelledBySibling`・欠け、を判別できる1つの型にする。今は任意の項目3つと `unavailable` の両方に書くので、読む側が組み合わせを解釈し直している
- 証拠を check ごとでなく run ごとに持つ。2-1 の補う項目は、check ごとの持ち方に合わせた継ぎで、run ごとに持てば要らない
- fail-fast の注釈が名指す job と、除外の根拠にする兄弟を照らし合わせる（`pr-ci.ts:48,69–87,284`）。2-1 の後は、名指された job が失敗していれば必ず読まれるので、欠けを見逃すことは無いが、除外の根拠は名指された job でなく、時間内に終わった別の兄弟でもよいままである
- 旧コピーが無くなった後、YAML の側から `complete` と `logCount` を外し、`evidence` だけにする

## 3. 旧コピーの workflow の YAML

直しは、旧コピーの YAML を変えずに塞ぐ。旧コピーの `refresh_ci` が読むのは `complete`・`rerunCount`・`fixRounds` と調査の判断だけで（f6c0d505b `merge-prepare.yaml:167–175`）、修正に進む前の関所は `complete == false` の1行しかない。2-3 で、`complete` を「修正できる」ときだけ true にするので、その1行が5つの入力のどれでも ci_stopped に送る（2-6 の表）。

旧コピーで変わることは2つある。

- 開始前の取り消しだけの失敗（3）は、外部要因と判断されても再実行しない。前の版と同じ動きで、止まる側に倒れる。再実行が欲しい利用者は、2-5 の rules に写し直す
- 先端の頃に写した YAML（`logCount > 0` を持つ形）も、同じく止まる。`logCount` は 2-3 で残すので、参照のエラーにはならない

指示の facet を利用者が写して使っている場合、写した指示は `complete=false` を証拠不足と読む。`rerunnable` の証拠でも調査は `insufficient_evidence` を返しうるが、それも止まる側である。

## 4. red（Sonnet）と muse の表

### red の決まり

- 集め方の試験は `pr-status.test.ts` の `開始前取消・外部ステータス・証拠欠落の分離`（`:362`）の `install` と `logReads` を使い、GitHubProvider の `execFile` を差し替える。注釈は `install` の5番目の引数で渡す
- 5つの形を、本物の集め方から旧コピーの rules まで通して確かめる試験（R23）は、再現の付録の vitest と同じ層に置く。`runPrCommand` を差し替え、`collectPrCiFailure` → `saveCiFailureEvidence` → rules の評価の順に呼ぶ。`system-pr-status.test.ts` と `it-merge-workflow-execution.test.ts` は `fetchPrCiFailure` を差し替えるので、2-1 と 2-2 を外しても落ちない
- 経路の試験は `system-pr-status.test.ts` に置く。旧コピーと先端の頃の `refresh_ci` の rules は、`builtins/` から読まず、試験の中に文字列の定数として持つ（f6c0d505b と 512929bff の `builtins/ja/workflows/merge-prepare.yaml` の `refresh_ci`）。配布する YAML は、今の `:103` と同じく `builtins/` と `.takt/workflows/` から探す。rules は `evaluateWhenExpression`（`src/core/workflow/evaluation/when-evaluator.ts`）で上から評価する
- 足した試験と変えた試験は `tsconfig.tests.json` に入れる。分類の関数の新しい試験ファイルは unit に入る。IT を足したら、そのファイルを単独で流し、`releaseVerificationWiring.test.ts` も単独で流す

| # | ファイル | 何を確かめるか | 今のコード | 本番のどこを外せば落ちるか |
|---|---|---|---|---|
| R1 | `pr-status.test.ts` | 1a：check は job 20 だけを指し、同じ run の job 22 が失敗でログが空。`complete: false`、`unavailable` に job 22 の URL、`checks` に名前 `e2e` の項目があり job 22 を持つ。`logReads()` に 22 がある | 落ちる | 2-1 の補う巡回 |
| R2 | 同上 | 1a で job 22 にもログがある。`complete: true`、`e2e` の項目が job 22 のログを持つ。`unit` の項目は job 20 だけ | 落ちる | 2-1。補った job を check の項目に足すと (c) の期待が落ちる |
| R3 | 同上 | 1b・1c の対照。1b は `unit` が job 20・22 を持ち、補う項目が無い。1c は項目が2つのまま。どちらも `complete: false` | 通る | 補う巡回が、run だけを指す check が持った job を二重に足さない |
| R4 | 同上 | 2a：`cancelled`・`steps: []`・注釈 `Process completed with exit code 2.`・ログが空。`complete: false`、job 87 に `notStarted` が無く、`unavailable` に 87 | 落ちる | 2-2 の手順2 |
| R5 | 同上 | 2b：R4 でログがある。job 87 がログを持ち、`notStarted` が無い。`complete: true` | 落ちる | 2-2 の手順3 |
| R6 | 同上 | 2c：R4 の job 87 の横に、ログのある job 20。`complete: false` | 落ちる | 2-2 の手順2 |
| R7 | 同上 | `cancelled`・`steps: []` で、注釈の取得が `HTTP 403` で失敗する。job が不足になり、`complete: false` | 落ちる | 2-2 の手順1 |
| R8 | 同上 | `cancelled`・`steps: []` で、注釈が fail-fast の文言だけ（queue の中で fail-fast に取り消された matrix の job）。notStarted になり、ログを読まない | 通る | 手順2 で fail-fast の注釈を除かない |
| R9 | 同上 | 3：job 21・23 がどちらも `cancelled`・`steps: []`・注釈なし。`complete: false`、`unavailable` は空、両方 notStarted、`logReads()` は `[]` | 落ちる | 2-3 の `pr-ci.ts:299` |
| R10 | 同上 | 4a：再現の 4a の入力。`complete: false`、`unavailable` に job 30、`build` の項目が job 30 を持つ | 落ちる | 2-1 |
| R11 | 同上 | 4a で build 30 にもログがある。`complete: true`、`build` の項目が 30 のログを持ち、32 は `cancelledBySibling` | 落ちる | 2-1 と、補った job のログを `loggedJobsByRun` に入れる順 |
| R12 | 同上 | 4b の対照。`complete: false`、job 30 が不足 | 通る | — |
| R13 | `ci-failure-evidence-classification.test.ts`（新。unit） | `classifyCiFailureEvidence` が、ログが1件ある混在で `fixable`、notStarted だけで `rerunnable`、cancelledBySibling だけ（同じ run にログ無し）で `insufficient`、`unavailable` が空でなければ `insufficient`、`checks` が空で `insufficient`、job の無い check で `insufficient` を返す | 落ちる（関数が無い） | 2-3 |
| R14 | `system-pr-status.test.ts` | `resolveSystemInput` が、混在の証拠で `complete: true, evidence: 'fixable', logCount: 1`、notStarted だけで `complete: false, evidence: 'rerunnable', logCount: 0` を返す。今の `:378` を置き換える | 落ちる | 2-3 の `system-pr-ci.ts` と `ci-failure-evidence.ts:83` |
| R15 | 同上 | `saveCiFailureEvidence` を canonical と view が別の場所になる形で呼び、notStarted だけの証拠が2回目の保存の後も `rerunnable` のまま。manifest に `evidence` がある | 落ちる | `ci-failure-evidence.ts:83` が入力の `complete` を条件に入れる |
| R16 | 同上 | 調査の prompt に `evidence=rerunnable` と、rerunnable の注記がある。混在では `evidence=fixable` で、rerunnable の注記が無い | 落ちる | 2-3 の prompt |
| R17 | 同上 | 経路の表：R1・R4・R6・R9・R10 の証拠（`checks` の形を `fetchPrCiFailure` の戻り値にする）と、2b・注釈の無い 2c・混在の証拠を、判断 `defect`・`external` × 旧コピー・先端の頃・配布する YAML のすべてで評価し、2-6 の表の行き先になる | 落ちる | 2-3 と 2-5 の rules（集め方は差し替えるので、2-1・2-2 は R23 が受け持つ） |
| R18 | 同上 | 配布する YAML と `.takt/workflows` の YAML の defect の行が `evidence == "fixable"` を持ち、`evidence == "insufficient"` で止める行があり、`failure.complete == false` の行が無い。今の `:103` を置き換える | 落ちる | 2-5 |
| R19 | 同上 | `rerunCiEffect` に、notStarted だけで `complete: false` の証拠を直に渡し、判断 `external` なら再実行する。今の `:397` の2行目は残す | 落ちる | 2-4 |
| R20 | 同上 | `rerunCiEffect`：notStarted だけなのに `complete: true` の証拠と、中身は修正できるのに `complete: false` の証拠を拒み、`rerunPrCi` を呼ばない | 落ちる（前者を通す） | 2-4 の食い違いの確認 |
| R21 | `pr-status.test.ts` | `rerunPrCi`：notStarted だけで `complete: false` の証拠で `gh run rerun --failed` を呼ぶ。`unavailable` のある証拠では呼ばない | 落ちる | `pr-ci.ts:311` |
| R22 | `it-merge-workflow-execution.test.ts` | 旧コピーの `merge-prepare.yaml`（f6c0d505b の写しを試験の fixture に置く）で、notStarted だけの証拠と判断 `defect` の run が aborted になり、`agent:fix_ci` を呼ばず、コメントを1件出す。`harness`（`:179`）は `builtins/<言語>/workflows/<名前>.yaml` を読むので、workflow のパスを渡せるようにする。差し替えた `fetchPrCiFailure` が `complete: true` を返しても、保存の後に分類し直すので止まる | 落ちる | 2-3 の `ci-failure-evidence.ts:83`。旧コピーの YAML が今の harness で最後まで流れるかは確かめていない |
| R23 | `ci-recovery-regression-256.test.ts`（新。保存の場所に一時のディレクトリを使うので軽い IT。`scripts/test-classification.mjs` の `fileSystemIntegrationTestFiles` に足す） | 再現の付録の vitest を試験にしたもの。1a・2a・2c（注釈あり）・3・4a と、対照の 1b・1c・2b・2c（注釈なし）・4b を、判断 `defect`・`external` × 旧コピー・先端の頃・配布する YAML で評価し、2-6 の表の行き先になる | 落ちる | 2-1・2-2・2-3 のどれか |

数は足す試験が23件で、今のコードで落ちるものが20件、今も通り、直しの一部を外すと落ちるものが3件（R3・R8・R12）ある。2-7 の3件の既存の試験は、R9・R14・R18 で置き換える。

### 守りとして残す試験

変えずに通ることを、直しの後に確かめる。試作では、下のすべてが通った。目的の (a)〜(g) は 1 の「2つのコミットが直そうとしたこと」の記号である。

| # | 試験 | 名前 | 守る目的 |
|---|---|---|---|
| G1 | `pr-status.test.ts:440` | 外部ステータスだけの失敗は証拠欠落と区別して記録し、診断可能にはしない | (b) |
| G2 | `pr-status.test.ts:452` | 診断できる失敗は、開始前取消や外部ステータスが混在しても自分の証拠だけで完全になる | (a)・(b)・(c) |
| G3 | `pr-status.test.ts:468` | 必要な証跡が実際に不足する場合（%s）は、診断できる失敗が隣にあっても不完全にする | (c) の裏 |
| G4 | `pr-status.test.ts:487` | fail-fastで実行途中に取り消されたjobのログが空でも、同じrunの失敗jobと時系列・fail-fast注釈が一致すれば証拠欠落にしない（%s） | (g) |
| G5 | `pr-status.test.ts:510` | 取消jobの注釈が100件を超えても、後続ページのfail-fast注釈まで辿って証拠欠落にしない | (g) |
| G6 | `pr-status.test.ts:525` | run単位の失敗チェックにfail-fast取消jobが混在しても、兄弟失敗のログとfail-fast注釈があれば完全になる | (g) |
| G7 | `pr-status.test.ts:538` | fail-fast条件を満たす取消jobでも--log-failedに本文があればログを保持する | (g) |
| G8 | `pr-status.test.ts:553` | 原因不明・条件不一致の実行途中取消（%s）は証拠欠落として止める | (g) の裏 |
| G9 | `pr-status.test.ts:683` | 別runの失敗jobは取消jobのfail-fast根拠にしない | (g) |
| G10 | `pr-status.test.ts:715` | 失敗チェックが%s場合はrunの失敗jobを証拠にする | (c) の代わりの job |
| G11 | `pr-status.test.ts:727` | /jobs/形式の番号が別の失敗jobのdatabaseIdと偶然一致しても、そのjobだけの証拠にしない | b3924eb2f |
| G12 | `pr-status.test.ts:735` | ActionsのrunのURLなのに読めない形のCheckRunは、外部チェックにせず証拠欠落として止める | b3924eb2f |
| G13 | `pr-status.test.ts:746` | クエリ文字列にActionsのrunのパスを含むだけの外部URLは、外部チェックのまま扱う | (b) |
| G14 | `pr-status.test.ts:755` | 失敗チェックが成功したjobを指し、runに失敗jobが1つもなければ成功扱いにせず不完全にする | (c) |
| G15 | `system-pr-status.test.ts:350` | 診断できるjobのログだけを保存し、未開始jobと外部チェックを不足証拠にせず索引と調査promptへ区別して渡す | (a)・(b) |
| G16 | `system-pr-status.test.ts:387` | 未開始jobと外部チェックがない証拠のpromptには区別の注記を足さない | (a) |
| G17 | `system-pr-status.test.ts:397` | 外部要因と判断された%sの証拠は再実行できる | (d)・(f) |
| G18 | `system-pr-status.test.ts:414` | 実行されたjobのログが欠けていれば、未開始jobが隣にあっても不完全のまま再実行しない | (a) の裏 |
| G19 | `system-pr-status.test.ts:434` | 兄弟jobの失敗で取り消されたjobを不足証拠にせず索引と調査promptへ区別して渡し再実行も許可する | (g) |
| G20 | `system-pr-status.test.ts:468` | 同じrunに兄弟失敗ログがないcancelledBySiblingだけの証拠は不完全のまま再実行しない | (g) の裏 |
| G21 | `system-pr-status.test.ts:732` | 判断が%sなら再実行を拒否する | 再実行の関所 |
| G22 | `system-pr-status.test.ts:740` | %sではCI再実行を開始しない | 再実行の関所 |
| G23 | `it-merge-workflow-execution.test.ts:1446` | 開始前取消と外部ステータスが混在しても診断できた欠陥はci_stoppedへ落ちず修正へ進む | (a)・(b) |
| G24 | `it-merge-workflow-execution.test.ts:1464` | 開始前取消と外部ステータスが混在しても外部要因の判断は1回の再実行へ進む | (a)・(d) |
| G25 | `it-merge-workflow-execution.test.ts:1472` | 開始前取消だけでログが1件もなければ、欠陥と判断されても修正へ進まず停止する | (e) |
| G26 | `it-merge-workflow-execution.test.ts:1481` | 開始前取消だけの失敗は、外部要因と判断されれば1回の再実行へ進む | (f) |
| G27 | `it-merge-workflow-execution.test.ts:1488` | fail-fastによる実行途中取消が混在しても、診断できた欠陥はci_stoppedへ落ちず修正へ進む | (g) |

### muse に頼む本番の直し

| # | ファイル | 直すこと | 通す試験 |
|---|---|---|---|
| M1 | `src/core/workflow/system/pr-ci.ts` | `CiFailureEvidence` と `classifyCiFailureEvidence` を足す（2-3） | R13 |
| M2 | `src/infra/github/pr-ci.ts` | job ごとの処理を内側の関数に切り出し、run ごとの対象 job の記録と補う巡回を足す（2-1）。`steps: []` の扱いを 2-2 の順にする。`:299` と `rerunPrCi` の `:311` を分類で決める（2-3、2-4） | R1〜R12、R21、R23 |
| M3 | `src/infra/workflow/system/ci-failure-evidence.ts` | `:83` を分類で決め、manifest に `evidence` を書く。prompt に `evidence=` と rerunnable の注記を足す | R14〜R16 |
| M4 | `src/infra/workflow/system/system-pr-ci.ts` | 戻り値に `evidence` を足す。`rerunCiEffect` の関所を分類と食い違いの確認にする（2-4） | R14、R17、R19、R20 |
| M5 | `builtins/{en,ja}/workflows/merge-prepare.yaml`、`merge-review-fix.yaml`、`merge-review-fix-simple.yaml`、`.takt/workflows/merge-review-fix-simple-thread-gate.yaml` | `refresh_ci` の rules を 2-5 の形にする | R17、R18、R22、R23 |
| M6 | `builtins/{en,ja}/facets/instructions/merge-ci-investigate.md`、`merge-ci-fix.md`、`merge-ci-review.md`、`builtins/{en,ja}/facets/policies/merge-ci-recovery.md` | 2-5 の書き換え | （prompt の文言は試験しない） |
| M7 | `docs/workflows.md`、`docs/workflows.ja.md`、`docs/workflows.zh-CN.md` | `pr_ci_failure` の段落を 2-5 のとおりに書き換える | — |

## 5. 本家の main（1b1e6bb7c）

記録だけにする。本家の main は、前の版と同じ止め方を持っている。`collectPrCiFailure`（`src/infra/github/pr-ci.ts:96–98`）は、check ごとに run の失敗 job を全部持たせ、`:115` で空のログを不足にし、`:144` で `checks.length > 0 && unavailable.length === 0` を `complete` にする。notStarted も、check ごとの job の絞り込みも無い。#2101 の `external` の扱いはあるが、5つの入力の結果を変えない。本家の YAML は `complete == false` で止まり、`defect && fixRounds < 2` で修正に進む形（`builtins/ja/workflows/merge-prepare.yaml:170–175`）で、旧コピーと同じである。

そのため、5つの入力はどれも本家の main では止まり、この後退は本家に無い。45a55b83b・42c6050ef・b3924eb2f を本家に出し直すときは、この設計の直しを一緒に入れる。

## 6. 決めたこと・上げる点

1. **注釈の無い 2c は修正に進むままにした。** 再現の表の 2c は、付録の試しで注釈を渡していない形だった。これは 45a55b83b の試験 `pr-status.test.ts:452` と同じ形で、止めると (a) を壊す。本文の 2c（job 87 に `exit code 2` の注釈）は止まる。注釈の無い開始前の取り消しも止めたいなら、(a) を捨てる判断になる
2. **`complete` の意味を「修正できる」に絞った。** 45a55b83b の `pr-status.test.ts:429` は、開始前の取り消しだけで `complete: true` を期待していた。これを `complete: false`・`evidence: 'rerunnable'` に変える（2-7）。不足に数えないこと (a) と、外部要因なら再実行すること (f) は保つ。旧コピーの YAML を変えずに 3 を止める手段は、`complete` しか無い（3）
3. **旧コピーの YAML では、開始前の取り消しだけの再実行が無くなる。** 前の版と同じ動きで、止まる側である。再実行が要る利用者は rules を写し直す
4. **開始前の判定に、新しい文言を足さなかった。** fail-fast 以外の `failure` の注釈があれば「実行した」と見る（2-2）。GitHub が開始前の取り消しにどんな注釈を付けるかは確かめていない。見知らぬ注釈が付く開始前の取り消しは、止まる側に倒れる
5. **開始前の取り消しごとに、注釈の API を1回呼ぶ。** 注釈を読めないと不足になる。先端では、注釈の権限が無くても notStarted になっていた
6. **どの check も指さない失敗 job は、job の名前の項目として足す（2-1）。** 実在の check の名前と同じになることがある。`unavailable` は名前と URL で区別するので、重なっても別の行になる
7. **2a で判断が `external` のときも止まる。** 先端は `rerun_ci` に進んでいた（再現の「残り」）。実行した形跡があってログが無いので、前の版と同じく止めた
8. 型の整理は別の issue に切った（2-8）
9. `docs/known-gaps.md` に3行を足した。fail-fast の除外の根拠の取り違え（軽）、注釈の無い `steps: []` の実行済みの job（軽。起きるか未確認）、旧コピーで開始前の取り消しだけを再実行しないこと（3 の1つ目）

## 7. 確かめていないこと

- 本物の GitHub の run。issue の公開の run（zsh-users/antigen 29348056614）も、開始前の取り消しに付く注釈の文言も、取りに行っていない
- `gh run view --json jobs` が、job の多い run（100件を超えるもの）で全部の job を返すか。返さないと、2-1 の補う巡回が job を見落とす
- 開始前の取り消しで `--log-failed` を呼んだときの応答。2-2 の手順では、注釈が無ければ呼ばないので、直しの動きは変わらない
- `it-merge-workflow-execution.test.ts` の全体。試作では CI の回復の試験に絞って流した（付録）
- muse の直しの後の緑。本番のコードは書かない決まりなので、R1〜R23 の緑は直しの後に確かめる

## 付録：試作で流したもの

試作の clone は scratchpad の中で、リポジトリに入れていない。`node_modules` は、`package-lock.json` が同じ別の worktree のものをリンクした。HOME と TAKT_CONFIG_DIR は一時の場所にした。

- 再現の vitest（再現の付録のもの）に、注釈のある 2c と、判断 `external`、先端の頃の YAML を足して流した。結果は 2-6 の表のとおり
- `pr-status.test.ts` は 88件中1件（`:429`）が落ちた
- `system-pr-status.test.ts` は、食い違いの確認（2-4）を足す前は57件中9件が落ちた。9件目は `:740` の `incomplete-evidence` だった。食い違いの確認を足した後は8件（`:103` の7件と `:378` の2行目）で、2-7 の表のとおりである
- `it-merge-workflow-execution.test.ts` は、`-t "CI|ci|開始前取消|fail-fast|ログ|再実行"` に絞って流し、463件中292件が通り、落ちたものは無かった（171件は絞り込みの外）。G23〜G27 はこの中に入る。全体は、負荷の高い時間に流して期限で止まったので、結果が無い
