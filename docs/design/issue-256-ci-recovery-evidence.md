# #256 の設計：CI の回復で、そろっていない証拠を「修正できる」と扱わない

- issue: https://github.com/j5ik2o/takt/issues/256
- 後退を持ち込んだコミット：45a55b83b（形1・形2・形3）、42c6050ef（形4。PR #158、マージは 2e8a5d2f0）。b3924eb2f は形3を配布する YAML の中だけで塞いだ
- 材料：再現の記録 `~/.orca/bots/takt/memory/handoff/256-regression.md`（以下「再現」）、因果の地図 `~/.orca/bots/takt/memory/handoff/769-path-roots.md` の #256 の行、敵対的な読み `~/.orca/bots/takt/memory/handoff/256-adversarial-read.md`（以下「読み」。重4・中5・軽1）
- 木：統合ブランチ integration/takt-mcp の 54b2f0c13。行番号は 512929bff と同じで、この設計が引くファイルは 512929bff から変わっていない。前の版は f6c0d505b（45a55b83b の親）、本家の main は 1b1e6bb7c
- 試作：初版の設計は使い捨ての clone で流した（付録）。この版で足した直し（2-2 の runner の確認、2-3 の名前の照合、2-4 の上限の決まり）は流していない。2-7 の表の行き先は、rules を読んで決めた。本番の直しは muse が 4 の表で書く

## 結論

**後退を塞ぐ直しは4つで、どれも `src` の中、システムの側で効く。** YAML に頼らないので、利用者の手元にある旧コピーの workflow でも塞がる。迷う所は、どれも「証拠不足で止める」側に倒した。前の版 f6c0d505b より緩む入力は無い。

1. **run の失敗 job をすべて数える。** 読んだ run の失敗 job のうち、どの check も指さなかったものも集め、ログが無ければ不足にする（形1・形4）
2. **開始前の取り消しは、確かめられたときだけ認める。** `cancelled` で `steps: []` の job は、job の API で runner が割り当てられていないことを確かめ、さらに注釈に fail-fast 以外の `failure` が無いときだけ notStarted にする。どちらかを確かめられなければ、実行した job としてログを読み、ログが空なら不足にする（形2）
3. **fail-fast の除外は、注釈が名指す job だけを根拠にする。** 注釈の `"<名前>" failed` を、同じ run・attempt の job の名前に1つだけ照らし合わせ、その job の時刻とログで決める。照合できなければ不足にする（形4）
4. **証拠を3つに分け、`complete` は「修正できる」だけを表す。** 分類は `fixable`（欠けが無く、ログが1件以上）・`rerunnable`（欠けは無いがログが0件）・`insufficient`（欠けがある）。最後の分類は、Provider の申告、証拠の中身、実際に保存したもの、のどれよりも強くならない。`complete` は `fixable` のときだけ true にする（形3と旧コピー）。配布する YAML と再実行の関所は新しい値 `evidence` を読み、`rerunnable` の再実行を続けて通す

再現の5つの入力（1a・2a・2c・3・4a）は、旧コピー・先端の YAML・直した YAML のどれでも `ci_stopped` に進む。初版では、再現の付録の 2c（job 87 に注釈を渡さない形）を修正に進めていた。読みの重1を受けて、これも止める側に直した。2c の job 87 も 3 の job 21・23 も、開始前と確かめる材料を持たないので、不足になる。45a55b83b が通したかった形（開始前の取り消しが隣にあっても、診断できる失敗は修正へ進む）と、b3924eb2f が守った形（開始前の取り消しだけで外部要因なら1回だけ再実行する）は、runner が割り当てられていないと確かめられた入力でだけ通る。本物の GitHub が開始前の取り消しで runner の欄を空にするかは確かめていない。空にしないなら、この2つの形はどちらも通らず、前の版と同じく止まる（6 の1）。

型を地図の推す形まで整理する作業（job ごとの証拠を判別できる型にする、`logCount` をなくす、保存と関所でも fail-fast の根拠の job を照らし合わせる）は、後退を塞ぐのに要らないので、別の issue に切る（2-9）。

### 読みの指摘の扱い

| 指摘 | 扱い | 書いた所 |
|---|---|---|
| 重1　注釈なしの 2c が修正に進む | 入れた。runner の確認と注釈の確認の両方を求める | 2-2、2-7、6 の1 |
| 重2　名指しの job が run の応答に無くても、別の兄弟のログで除外する | 入れた。名前で1つに照合し、その job の時刻とログで決める | 2-3、R27〜R29 |
| 重3　保存が捨てたログで `fixable` になる | 入れた。矛盾した job を不足にし、保存した後の中身で分類し直す。defect の行に `logCount > 0` も残す | 2-4、2-6、R30 |
| 重4　保存が Provider の `complete: false` を取り消す | 入れた。Provider の申告を分類の上限にする | 2-4、2-5、R31 |
| 中1　run の job 一覧を全部取得できたか | 直さない。前の版も同じ一覧に頼っていて、後退ではない。既知の穴に足す | 2-1、`docs/known-gaps.md` |
| 中2　旧コピーの自動再実行が止まる | 入れた。移行の案内に、旧コピーと先端の頃のコピーの両方を書く | 3、M7 |
| 中3　注釈の取得失敗で正常な混在も止まる | 止める側のまま。権限を広げる理由にしない。読めなかった理由は索引に残す | 2-2、6 の5 |
| 中4　修正・レビューの指示の根拠が緩む | 入れた。再実行の例外は調査の指示だけに書き、修正とレビューは `fixable` を求める | 2-6、R33 |
| 中5　試験が対応する本番処理を外しても通る | 入れた。R11・R15・R17・R21・R22 に対照を足し、R23 で守れない分を R14・R15・R22・R30〜R32 に持たせた | 4 |
| 軽1　試験数と守りの表の説明 | 入れた。項目数と実行件数を分け、守りの表を「変えない」と「入力だけ変える」に分けた | 4 |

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

`collectPrCiFailure`（`pr-ci.ts:145`）で、読んだ run ごとに「どの check の証拠になったか」を記録する。check の巡回が終わった後、run の失敗 job のうち、どの check の証拠にもならなかったものを、その job の名前を check の名前にした項目として `checks` に足す。ログの読み方と除外の判断は、check が指した job と同じにする（2-2、2-3）。ログが無ければ `unavailable` に入る。

check の項目に、指していない job を足さないのは、(c) を守るためである。Actions の job の check run は job の名前で出る見込みなので（確かめていない）、一覧に出なかった check を補う形になる。run だけを指す check（1b の形）は、今と同じく run の失敗 job を全部持つので、補う項目は出ない。

実装は、`pr-ci.ts:194–276` の job ごとの処理を、`(checkName, run, key, reference, jobs)` を受ける内側の関数に切り出し、check の巡回と補う巡回の両方から呼ぶ。補う巡回で得たログも `loggedJobsByRun` に入れてから、`:282` の兄弟の除外の確認を流す。

補う巡回が見るのは、`gh run view --json jobs` が返した job だけである。応答から job が丸ごと欠けると、補えない（読みの中1）。前の版 f6c0d505b も、check ごとに同じ一覧の失敗 job を持たせていたので、一覧の欠けは後退ではない。job の多い run で一覧が全部返るかは確かめておらず、既知の穴に足す。

### 2-2. 開始前の取り消しは、確かめられたときだけ認める（形2）

`conclusion` が `cancelled` で `steps` が空の job は、次の順で扱う。開始前と確かめられなかった job は、どの手順でも、実行した job として手順4でログを読む。ログが空なら不足になるので、止める側に倒れる。

1. **runner の欄を読む。** `gh api repos/<owner>/<repo>/actions/jobs/<job id> --hostname <host>` を1回呼び、`id`・`runner_id`・`runner_name` を読む。3つとも欄が必要で、欄が無い、`id` が違う、取得に失敗した、のどれかなら、確かめられなかったとして手順4に進む。取得の失敗の文は覚えておき、手順4でログが空だったときに `unavailable` の理由に足す
2. **runner が割り当てられていないかを見る。** `runner_id` が `null` か `0` で、かつ `runner_name` が `null` か空文字なら、割り当てられていない。どちらか一方でも値があれば、実行した job として手順4に進む
3. **注釈を読む。** `readJobAnnotations`（`pr-ci.ts:104`。キャッシュは今の `annotations`）。読めなければ、確かめられなかったとして手順4に進み、取得の失敗の文を手順1と同じく覚えておく。`annotation_level` が `failure` の注釈のうち、fail-fast の注釈（`hasFailFastCancellationAnnotation` と同じ条件。`path` が `.github`、文を trim して `FAIL_FAST_ANNOTATION_PATTERN` に合う）でないものが1つでもあれば、手順4に進む。1つも無ければ notStarted にし、ログは読まない
4. **実行した job として扱う。** ほかの job と同じくログを読む。本文があれば証拠にし、空なら不足にする。不足にするとき、手順1か3の取得の失敗があれば、`unavailable` の理由に「ログが空」と並べてその文を入れ、権限の不足と空のログを区別できるようにする（読みの中3）。`steps` が空なので、fail-fast の除外（2-3）にも入らない

runner の欄を根拠にしたのは、runner が割り当てられていない job はコードを1行も実行できないからである。読みの重1は、注釈が空であることを開始前の証明に使えないと指摘した。注釈が空なのは「実行した形跡が見えない」だけで、開始前の肯定的な根拠にはならない。そこで、runner の確認を加え、注釈の確認も残した。runner が空でも `exit code 2` の注釈がある job（2d）は、根拠どうしが食い違うので、ログを読み、空なら止める。

注釈を読めないときに、正常な混在まで止まることは受け入れる（読みの中3）。注釈を読むには Checks の読み取りの権限が要り、ログと run の読み取りとは別の権限である。この権限が無い環境では、開始前の取り消しが混じる失敗はすべて止まる。止まる側なので、権限を広げる理由にはしない。job の API は Actions の API で、`gh run view` と同じ Actions の読み取りの権限で読める見込みである（確かめていない）。

本物の GitHub が、開始前の取り消しで runner の欄を空にするかは確かめていない。空にしないなら、notStarted は1件も出ず、開始前の取り消しはすべて不足になる。そのときの動きは前の版 f6c0d505b と同じで、(a) と (f) の形はどちらも通らない。

2b（`steps: []` で、注釈が `exit code 2`、ログあり）は、手順2か3から手順4に進んでログを読むので、前の版と同じく、そのログを証拠にする。

### 2-3. fail-fast の除外は、注釈が名指す job だけを根拠にする（形4）

今の `siblingFailuresDuringCancelledJob`（`pr-ci.ts:69–87`）は、時間内に終わった失敗の兄弟を全部集め、`:284` はそのどれか1つにログがあれば除外を認める。注釈が名指す job が run の応答に無くても、別の兄弟のログで除外が成り立つ（読みの重2）。これを次の条件に替える。

1. 取り消された job の注釈から、fail-fast の注釈の `"<名前>"` を取り出す。名前が1つに決まらない（0個、または別々の名前が2つ以上ある）なら、不足にする
2. 同じ run・attempt の応答（`readRun` の `jobs`）の中で、`name` がその名前と完全に一致する job を探す。ちょうど1つでなければ、不足にする
3. その job が `completed`・`failure` で、`completedAt` が取り消された job の `startedAt` から `completedAt` までの間に入っていなければ、不足にする
4. check の巡回と補う巡回が終わった後で、その job のログが読めて本文があること（`loggedJobsByRun` に入っていること）を確かめる。無ければ、不足にする

取り消された job 自身の条件（run が `failure`、job が `completed`・`cancelled`、stepに `failure` が無い、自身の時刻が読める、`--log-failed` が空）は今のまま残す。

名前の照合は完全一致だけにした。本物の GitHub の注釈が、job の表示名と同じ名前を書くかは確かめていない。matrix の job で、注釈が job のキーに matrix の値を付けた形を書くなら、照合は成り立たず、fail-fast の除外は1件も認められない。そのときは止まり、前の版 f6c0d505b と同じ動きになる。照合の規則を緩める（前方一致、matrix の値の読み替え）のは、実物の注釈を確かめてからにする。

試験の偽の注釈は、今 `"test.unit" failed` で、偽の job の名前は `unit` である（`pr-status.test.ts:385–388`）。照合を入れると、この組は合わない。そこで、偽の注釈を `"unit" failed` に替え、名前をすり替えた対照を R29 に足す（2-8）。

保存（`ci-failure-evidence.ts:58`）と再実行の関所（`system-pr-ci.ts:148`）は、今と同じく「同じ run に本文のあるログがあるか」だけを見る。`PrCiFailure` の job は、どの job を根拠に除外したかを持たないからである。組み込みの GitHub Provider は 2-3 で照合するので、この後退は塞がる。保存と関所でも根拠の job を照らし合わせるのは、型の整理と一緒に別の issue に切る（2-9）。

### 2-4. 証拠を3つに分け、`complete` を「修正できる」に戻す（形3と旧コピー）

#### 型と関数

`src/core/workflow/system/pr-ci.ts` に、次を置く。

```ts
export type CiFailureEvidence = 'fixable' | 'rerunnable' | 'insufficient';

// 証拠の中身だけから決める
export function classifyCiFailureEvidence(failure: Pick<PrCiFailure, 'checks' | 'unavailable'>): CiFailureEvidence;

// Provider や前の段の申告と、中身の分類の弱いほう
export function settleCiFailureEvidence(failure: PrCiFailure): CiFailureEvidence;
```

`PrCiFailureSchema` に `evidence: z.enum(['fixable', 'rerunnable', 'insufficient']).optional()` を足す。

`classifyCiFailureEvidence` は次のとおり決める。

- `insufficient`：次のどれかに当たる
  - `checks` が空、`unavailable` が空でない、job の無い check がある
  - 印が食い違う job がある。`log` を持つ（空文字も含む）、`notStarted: true`、`cancelledBySibling: true` の3つのうち、2つ以上を持つ job である（読みの重3）
  - 本文のあるログも、`notStarted` も、`cancelledBySibling` も持たない job がある。`cancelledBySibling` は、同じ run（`ciFailureRunKey`）に本文のあるログの job があるときだけ数える
- `fixable`：それ以外で、本文のあるログの job が1つ以上ある
- `rerunnable`：それ以外（欠けは無いが、ログが0件）

`settleCiFailureEvidence` は次のとおり決める。強さは `insufficient` < `rerunnable` < `fixable` の順である。

1. 申告を決める。`failure.evidence` があればそれを使う。無ければ、`complete` が true なら `fixable`、false なら `insufficient` とみなす
2. `evidence` があり、`complete` が「`evidence` が `fixable` か」と食い違えば、`insufficient` を返す
3. 申告と `classifyCiFailureEvidence(failure)` の弱いほうを返す

`evidence` の無い `complete: false` を `insufficient` とみなすのは、読みの重4の入力を止めるためである。Provider が「集め切れなかった」と判断して、`unavailable` を空のまま `complete: false` を返したとき、中身から `fixable` に上げてはいけない。`evidence` の無い `complete: true` は、中身で下げる。先端の頃の Provider は、開始前の取り消しだけの証拠に `complete: true` を返すが、この値は `rerunnable` に下がる。

#### 決まり：最後の分類は、どの段の分類よりも強くならない

最後の分類は、Provider の申告、証拠の中身、実際に保存したもの、の3つのどれよりも強くならない。これを次の場所で守る。

| 場所 | 今 | 直した後 |
|---|---|---|
| `pr-ci.ts:299`（集め終わり） | `checks.length > 0 && unavailable.length === 0` | `evidence = classifyCiFailureEvidence(result)`、`complete = evidence === 'fixable'` |
| `pr-ci.ts:149–151`（PR の HEAD や CI が対象と合わない） | `complete: false` を返す | `evidence: 'insufficient'` も返す |
| `system-pr-ci.ts:80–82`（Provider の戻り値を parse した直後。Provider の境界） | parse と PR・HEAD の確認だけ | `evidence = settleCiFailureEvidence(failure)`。中身の分類が `insufficient` でないのに `evidence` が `insufficient` になったら、`unavailable` に `{ name: 'CI', reason: 'The CI evidence provider did not report complete evidence' }` を足す。`complete = evidence === 'fixable'` |
| `system-pr-ci.ts:72`（再実行の前後で HEAD が変わった） | `{ ...previous, complete: false, unavailable: [...] }` | `evidence: 'insufficient'` で上書きする。`previous` の `evidence` を残さない |
| `system-pr-ci.ts:85`（取得の失敗） | `complete: false` | `evidence: 'insufficient'` も書く |
| `system-pr-ci.ts:104`（保存の失敗） | `{ ...failure, complete: false, unavailable: [...] }` | `evidence: 'insufficient'` で上書きする |
| `ci-failure-evidence.ts:83`（保存の後） | `failure.complete && unavailable.length === 0 && checks.length > 0` | 下の「保存」のとおり |
| `system-pr-ci.ts:108`（system input の戻り値） | `complete` と `logCount` を返す | `evidence` を足す。`logCount` は残す（旧コピーと先端の頃の YAML が読む） |

`:72` と `:104` は今、前の値を spread してから `complete` だけを false にする。`evidence` を上書きしないと、前の `rerunnable` が残る。YAML の止める行は 2-6 で `evidence == "insufficient"` になるので、残った `rerunnable` は、外部要因の判断で `rerun_ci` へ進んでしまう。関所（2-5）で止まるが、YAML の段で止めるために上書きする。

#### 保存（`saveIndex`、`ci-failure-evidence.ts:29–94`）

1. 印が食い違う job は、ログを保存せず、印も付けずに索引に書き、`unavailable` に `{ name: <check の名前>, url: <job の URL>, reason: 'Failed job evidence is contradictory' }` を足す（読みの重3）
2. 本文のあるログを先にすべて保存する。その後で、`cancelledBySibling` を認めるかを決める。「同じ run にログがあるか」は、保存したログで数える。今の `:39` は入力の `checks` から数えるので、捨てたログも数えてしまう
3. 返す `failure` の `checks` を、保存したとおりにする。`log` は保存した job だけが持ち、`notStarted` と `cancelledBySibling` は索引に書いた job だけが持つ。今の `:84` は入力の `checks` をそのまま返すので、保存しなかったログが残り、後の分類と関所がそれを数える
4. `evidence` は、`settleCiFailureEvidence(入力)` と、`classifyCiFailureEvidence({ checks: 返す checks, unavailable })` の弱いほうにする。`complete = evidence === 'fixable'`。manifest に `evidence` を書く

`saveIndex` は canonical と view で2回呼ばれ（`:122–125`）、2回目は1回目の結果を受ける。1回目の `evidence` が2回目の申告になるので、2回目が1回目より強くなることは無い。初版は入力の `complete` を無視して中身から決め直したので、Provider の `complete: false` を取り消していた（読みの重4）。

muse に渡す表を次に置く。どの行も、`logCount` は保存したログの件数である。

| Provider の戻り値（申告 / 中身） | 境界の後 | 1回目の保存 | 2回目の保存 |
|---|---|---|---|
| `complete: true`、`evidence` 無し / ログ1件と notStarted の混在 | fixable | fixable、logCount 1 | fixable |
| `complete: true`、`evidence` 無し / notStarted だけ | rerunnable | rerunnable、logCount 0 | rerunnable |
| `complete: false`、`evidence: 'rerunnable'` / notStarted だけ | rerunnable | rerunnable | rerunnable |
| `complete: false`、`evidence` 無し / notStarted だけ | insufficient（CI の理由を足す） | insufficient | insufficient |
| `complete: false`、`evidence` 無し、`unavailable: []` / ログのある job（重4） | insufficient（CI の理由を足す） | insufficient、logCount 1 | insufficient |
| `complete: true`、`evidence: 'fixable'` / `notStarted: true` と `log` を持つ job 1件だけ（重3） | insufficient | insufficient、食い違いの理由、logCount 0 | insufficient |
| `complete: false`、`evidence: 'fixable'`（申告どうしの食い違い） | insufficient | insufficient | insufficient |

調査の prompt（`ci-failure-evidence.ts:136`）には `evidence=<値>` を足す。`rerunnable` のときは、注記に「ログが1件も無いので、修正の根拠にはならない。失敗 job がすべて notStarted なら外部要因として再実行を判断できる」を足す。

### 2-5. 再実行の関所は `evidence` で通す

再実行の関所は2つある。どちらも、今は `complete` が true であることを求める。

- `rerunCiEffect`（`system-pr-ci.ts:143–151`）
- `rerunPrCi`（`pr-ci.ts:311`）

両方とも、`const evidence = settleCiFailureEvidence(failure)` を求め、`evidence === 'insufficient'` か、`failure.complete !== (evidence === 'fixable')` なら拒む。HEAD の一致（`run.headSha !== failure.headSha`）と、`rerunPrCi` の `runs.length === 0` の確認は残す。job ごとのログの確認は、分類の関数に移る。

関所が受ける値は、workflow の参照から渡る `collect_ci_failure.failure` で、2-4 の境界と保存を通っている。`complete` と分類が食い違う値は、手で作った値か壊れた値なので拒む。境界では申告を中身で下げるだけにしたが、関所では食い違いそのものを拒む。`system-pr-status.test.ts:740` の `incomplete-evidence`（中身は修正できる形で、`complete` だけ false。`evidence` 無し）は、申告が `insufficient` なので今と同じく拒まれる。

### 2-6. 配布する YAML・指示・文書

配布する6つの YAML（`builtins/{en,ja}/workflows/merge-prepare.yaml`、`merge-review-fix.yaml`、`merge-review-fix-simple.yaml`）と、リポジトリの `.takt/workflows/merge-review-fix-simple-thread-gate.yaml` の `refresh_ci` の rules を、次のように変える（ja の merge-prepare なら `:172` と `:176`）。

```yaml
      - condition: when(context.collect_ci_failure.failure.evidence == "insufficient")
        next: ci_stopped
      - condition: when(context.collect_ci_failure.failure.rerunCount > 0)
        next: ci_stopped
      - condition: when(structured.investigate_ci.verdict == "defect" && context.collect_ci_failure.failure.evidence == "fixable" && context.collect_ci_failure.failure.logCount > 0 && context.collect_ci_failure.failure.fixRounds < 2)
        next: fix_ci
      - condition: when(structured.investigate_ci.verdict == "external")
        next: rerun_ci
```

`complete == false` の行を `evidence == "insufficient"` に替えないと、`rerunnable` が修正の前に止まり、(f) の再実行が消える。

defect の行には `logCount > 0` を残す。`evidence == "fixable"` は 2-4 の決まりで保存したログを数えるが、保存の件数を直に見る条件も並べておく。初版はこれを外したので、保存0件で `fixable` になる反例（読みの重3）を YAML の段で止められなかった。残せば、`system-pr-status.test.ts:103` の期待も変えずに済む。

指示の facet は、`complete=false` を「証拠不足」と読むように書いている（`builtins/ja/facets/instructions/merge-ci-investigate.md:5`、`merge-ci-fix.md:6`、`merge-ci-review.md:7`。en も同じ）。このままでは、`rerunnable` の証拠を見た調査が `insufficient_evidence` を返し、再実行に進まない。次のように替える（読みの中4）。

- investigate：「`evidence=insufficient`、または参照できなければ証拠不足と判断し、再実行の根拠にしない。`evidence=rerunnable` はログが無いので修正の根拠にしない。失敗 job がすべて notStarted なら、policy のとおり外部要因として判断できる」
- fix・review：「`evidence=fixable` でない、または必要な job の logPath のログを読めなければ、証拠不足を報告する」。`rerunnable` の例外は書かない。修正とレビューは、ログのある証拠でしか進まないからである

policy `merge-ci-recovery.md`（en・ja）の notStarted の段落には、runner が割り当てられず、fail-fast 以外の `failure` の注釈も無い job だけが notStarted になることと、`evidence` の3つの値を書く。

`docs/workflows.ja.md:1375` の `pr_ci_failure` の段落（`docs/workflows.md`、`docs/workflows.zh-CN.md` の同じ段落も）に、`evidence` の3つの値、`complete` が `fixable` のときだけ true になること、どの check も指さない失敗 job も証拠に入ること、notStarted と fail-fast の除外の新しい条件を書く。`logCount` の「builtin の workflow は1件以上のときだけ修正へ進む」は、「`evidence` が `fixable` で、`logCount` が1件以上のときだけ」に替える。移行の案内は 3 に書く。

### 2-7. 入力 × 判断 × YAML の表

旧コピーは f6c0d505b の `builtins/ja/workflows/merge-prepare.yaml`、先端の頃のコピーは 512929bff の同じファイル、直した YAML は 2-6 の形である。最新の CI が同じ HEAD で失敗済みで、修正・再実行とも初回とする。行き先は、直した後の証拠を rules に当てて読んだもので、この版では流していない（R17・R23 で確かめる）。

「job API の応答なし」は、再現の vitest のように、runner の欄を返さない入力である。直した後は、runner を確かめられないのでログを読み、空なら不足になる。2b のようにログがあれば、そのログが証拠になる。

| # | 入力 | 直した後の証拠 | defect：旧コピー / 先端の頃 / 直した YAML | external：旧コピー / 先端の頃 / 直した YAML |
|---|---|---|---|---|
| 1a | 再現のとおり | insufficient（22 が不足） | ci_stopped / ci_stopped / ci_stopped | ci_stopped / ci_stopped / ci_stopped |
| 1b・1c | 再現のとおり | insufficient | 同上 | 同上 |
| 2a | 再現のとおり。job API の応答なし | insufficient（87 が不足） | 同上 | 同上 |
| 2b | 再現のとおり。job API の応答なし | fixable（87 のログ） | fix_ci / fix_ci / fix_ci | rerun_ci / rerun_ci / rerun_ci |
| 2c（87 に exit code 2 の注釈） | 再現の本文のとおり | insufficient（87 が不足） | ci_stopped / ci_stopped / ci_stopped | ci_stopped / ci_stopped / ci_stopped |
| 2c（87 に注釈が無い） | 再現の付録のとおり。job API の応答なし | insufficient（87 が不足） | 同上 | 同上 |
| 2c′ | 87 の runner が空、注釈なし。20 にログ | fixable（87 は notStarted） | fix_ci / fix_ci / fix_ci | rerun_ci / rerun_ci / rerun_ci |
| 2d | 87 の runner が空、exit code 2 の注釈、ログが空。20 にログ | insufficient（87 が不足） | ci_stopped / ci_stopped / ci_stopped | ci_stopped / ci_stopped / ci_stopped |
| 3 | 再現のとおり。job API の応答なし | insufficient（21・23 が不足） | 同上 | 同上 |
| 3′ | 21・23 の runner が空、注釈なし | rerunnable | ci_stopped / ci_stopped / ci_stopped | ci_stopped / ci_stopped / **rerun_ci** |
| 4a | 再現のとおり | insufficient（30 と 32 が不足） | 同上 | 同上 |
| 4a′ | 4a の run の応答から build 30 を除く | insufficient（32 が不足。名前 build の job が無い） | ci_stopped / ci_stopped / ci_stopped | ci_stopped / ci_stopped / ci_stopped |
| 4a″ | 30 にログがあるが 32 の時間の外。31 は時間内でログあり | insufficient（32 が不足） | 同上 | 同上 |
| 4b | 再現のとおり | insufficient | 同上 | 同上 |
| 5（重3） | Provider が `notStarted: true` と `log` を持つ job 1件だけを返す | insufficient（食い違い。logCount 0） | 同上 | 同上 |
| 6（重4） | Provider が `complete: false`、`unavailable: []` で、ログのある job を返す | insufficient（CI の理由） | 同上 | 同上 |

4a で 32 も不足になるのは、注釈が名指す build 30 のログが無いからである。初版では、31 のログで 32 を除外していた。

旧コピーと先端の頃のコピーが 3′ で再実行しないのは、`complete == false` の行が再実行の前にあるからで、前の版と同じ動きである。

### 2-8. 変わる既存の試験

期待を変えるのは2件だけで、どちらも `complete` の意味を `fixable` に絞ったことによる。守る目的は残し、期待を足す。

| 試験 | 元の期待 | 新しい期待 | 理由 |
|---|---|---|---|
| E1 `pr-status.test.ts:429` | 入力は job 21（`cancelled`・`steps: []`）だけ。`complete: true`、`unavailable: []`、21 は notStarted、log 無し、external 無し、`logReads()` は `[]` | 入力に job 21 の job API の応答（`runner_id: null`、`runner_name: null`）を足す。`complete: false`、`evidence: 'rerunnable'`。ほかの期待（`unavailable: []`、notStarted、log 無し、external 無し、`logReads()` が `[]`）は残す | (a) の不足に数えないことは保つ。ログ0件では修正しない (e) をシステムの側に移した。job API の応答の無い同じ入力は R24・R26 で不足になる |
| E2 `system-pr-status.test.ts:378` の2行目 | notStarted だけの証拠で `complete: true, logCount: 0` | `complete: false, evidence: 'rerunnable', logCount: 0`。1行目には `evidence: 'fixable'` を足す | E1 と同じ。保存0件で `fixable` にならないことは R30 が確かめる |

期待を変えず、入力だけを変える試験は次の2つである。

| 試験 | 変える入力 | 理由 |
|---|---|---|
| F1 `pr-status.test.ts:452`（G2） | job 21 に、runner が空の job API の応答を足す | 開始前と認める根拠が要るようになった。根拠の無い同じ入力（再現の付録の 2c）は R24 で不足になる |
| F2 `pr-status.test.ts:385` の `failFastAnnotations` | 名前を `"test.unit"` から `"unit"` に替える。使う試験は G4〜G8 | 名前の照合（2-3）を入れたので、そのままでは G4〜G6 は名前違いで落ちる（G7 はログに本文があり、照合に入らない）。G8 の各行も名前違いで止まり、行ごとの条件（run の結論、時刻、注釈の種類、ログの取得）を確かめなくなる。名前違いの対照は R29 に足す |

`install`（`pr-status.test.ts:398`）は、`gh api` の呼び出しをすべて注釈の応答として返す。job API の呼び出しにも `[]` が返るので、形が合わず、runner を確かめられない。その job はログを読み、空なら不足になるので、応答を渡さない job は止まる側に倒れる。G3 と G8 の各行には `cancelled` で `steps: []` の job が無いので、job API を呼ばず、入力を変えずにそのまま止まる。red は `install` に、job ごとの job API の応答を渡す6番目の引数を足す。

### 2-9. 別の issue に切るもの

地図の推す「CI の証拠の型に修正可能・再実行可能・証拠不足を持たせ、そろわない場合をシステムの側で拒む」のうち、拒む所は 2-4 と 2-5 で入る。残る型の整理は、後退を塞ぐのに要らないので、次の内容で別の issue にする。

- job ごとの証拠を、`log`・`notStarted`・`cancelledBySibling`・欠け、を判別できる1つの型にする。今は任意の項目3つと `unavailable` の両方に書くので、読む側が組み合わせを解釈し直し、2-4 で食い違いの確認が要った
- 証拠を check ごとでなく run ごとに持つ。2-1 の補う項目は、check ごとの持ち方に合わせた継ぎで、run ごとに持てば要らない
- `cancelledBySibling` に根拠の job の番号を持たせ、保存と再実行の関所でも、その job のログを確かめる。2-3 で照合するのは組み込みの GitHub Provider の中だけである
- 旧コピーが無くなった後、YAML の側から `complete` と `logCount` を外し、`evidence` だけにする

## 3. 旧コピーの workflow の YAML

直しは、旧コピーの YAML を変えずに塞ぐ。旧コピーの `refresh_ci` が読むのは `complete`・`rerunCount`・`fixRounds` と調査の判断だけで（f6c0d505b `merge-prepare.yaml:167–175`）、修正に進む前の関所は `complete == false` の1行しかない。2-4 で、`complete` を「修正できる」ときだけ true にするので、その1行が2-7 の止まる入力のどれでも ci_stopped に送る。

手元の YAML は2つの形がある。どちらも、開始前の取り消しだけの失敗（3′）は、外部要因と判断されても再実行しなくなる（読みの中2）。

| 手元の YAML | 見分け方 | 3′ の external で、今 | 直した後 |
|---|---|---|---|
| 旧コピー（f6c0d505b の形） | defect の行に `logCount` が無い | rerun_ci（今は `complete: true` なので止める行を通り抜ける。defect なら fix_ci） | ci_stopped |
| 先端の頃のコピー（512929bff の形） | defect の行に `logCount > 0` がある | rerun_ci | ci_stopped |

どちらのコピーも、今は 3′ を再実行できているので、今の動きからは後退になる。旧コピーの直した後の止まり方は、前の版 f6c0d505b と同じである。旧コピーの YAML を変えずに 3 の修正を止める手段は `complete` しか無く、`complete` を true に戻すと同じコピーの欠陥の修正まで許すので、止める側を選んだ。`logCount` は 2-4 で残すので、どちらのコピーも参照のエラーにはならない。

移行の案内は `docs/workflows*.md` の `pr_ci_failure` の段落に書く（M7）。どちらの形のコピーも、`refresh_ci` の rules を 2-6 の形に写し直せば、3′ の再実行が戻ること、写し直すのは `complete == false` の行と defect の行の2か所であること、止まる理由（ログが1件も無い証拠は `complete` が false になる）を書く。

指示の facet を利用者が写して使っている場合、写した指示は `complete=false` を証拠不足と読む。`rerunnable` の証拠でも調査は `insufficient_evidence` を返しうるが、それも止まる側である。

## 4. red（Sonnet）と muse の表

### red の決まり

- 集め方の試験は `pr-status.test.ts` の `開始前取消・外部ステータス・証拠欠落の分離`（`:362`）の `install` と `logReads` を使い、GitHubProvider の `execFile` を差し替える。注釈は `install` の5番目の引数で渡す。job API の応答（`{ id, runner_id, runner_name }` か `Error`）を渡す6番目の引数を足す。渡さない job は不足になる（2-8）
- 5つの形を、本物の集め方から旧コピーの rules まで通して確かめる試験（R23）は、再現の付録の vitest と同じ層に置く。`runPrCommand` を差し替え、`collectPrCiFailure` → `saveCiFailureEvidence` → rules の評価の順に呼ぶ。`system-pr-status.test.ts` と `it-merge-workflow-execution.test.ts` は `fetchPrCiFailure` を差し替えるので、2-1〜2-3 を外しても落ちない
- 経路の試験は `system-pr-status.test.ts` に置く。旧コピーと先端の頃の `refresh_ci` の rules は、`builtins/` から読まず、試験の中に文字列の定数として持つ（f6c0d505b と 512929bff の `builtins/ja/workflows/merge-prepare.yaml` の `refresh_ci`）。配布する YAML は、今の `:103` と同じく `builtins/` と `.takt/workflows/` から探す。rules は `evaluateWhenExpression`（`src/core/workflow/evaluation/when-evaluator.ts`）で上から評価する
- 足した試験と変えた試験は `tsconfig.tests.json` に入れる。分類の関数の新しい試験ファイルは unit に入る。IT を足したら、そのファイルを単独で流し、`releaseVerificationWiring.test.ts` も単独で流す
- 「今のコード」は 54b2f0c13 での結果の見込みで、流していない。「外せば落ちるか」は、その行の期待が、その直しを外すと変わるかを読んだもの

項目は R1〜R33 の33ある。`it.each` で行を展開する項目（R4・R7・R13・R14・R15・R17・R18・R20・R21・R32・R33）があるので、実行件数は項目数より多い。今のコードで通る項目は R3・R8・R12 の3つで、直しの一部を外すと落ちることで役に立つ。ほかの30は今のコードで落ちる。

| # | ファイル | 何を確かめるか | 今のコード | 本番のどこを外せば落ちるか |
|---|---|---|---|---|
| R1 | `pr-status.test.ts` | 1a：check は job 20 だけを指し、同じ run の job 22 が失敗でログが空。`complete: false`、`unavailable` に job 22 の URL、`checks` に名前 `e2e` の項目があり job 22 を持つ。`logReads()` に 22 がある | 落ちる | 2-1 の補う巡回 |
| R2 | 同上 | 1a で job 22 にもログがある。`complete: true`、`e2e` の項目が job 22 のログを持つ。`unit` の項目は job 20 だけ | 落ちる | 2-1。補った job を check の項目に足すと (c) の期待が落ちる |
| R3 | 同上 | 1b・1c の対照。1b は `unit` が job 20・22 を持ち、補う項目が無い。1c は項目が2つのまま。どちらも `complete: false` | 通る | 巡回そのものを外しても通る。既出の job を補う対象から外す処理を外すと、job が二重に入って落ちる |
| R4 | 同上 | 2a の2行。(1) job API が runner あり（`runner_id: 7`、`runner_name: 'GitHub Actions 7'`）、注釈 `Process completed with exit code 2.`、ログが空。(2) job API が `runner_id: null` と `runner_name: 'GitHub Actions 7'` を返す（片方だけ空）。どちらも `complete: false`、`evidence: 'insufficient'`、87 に `notStarted` が無く、`unavailable` に 87、`logReads()` に 87 | 落ちる | 2-2 の手順2 |
| R5 | 同上 | 2b：R4 の (1) でログがある。job 87 がログを持ち、`notStarted` が無い。`complete: true` | 落ちる | 2-2 の手順2・4 |
| R6 | 同上 | 2c（注釈あり）：R4 の (1) の job 87 の横に、ログのある job 20。`complete: false` | 落ちる | 2-2 の手順2 |
| R7 | 同上 | 取得の失敗の3行。(1) runner が空で、注釈の取得が `HTTP 403` で失敗し、ログが空。(2) job API の取得が `HTTP 403` で失敗し、ログが空。どちらも job が不足になり、`unavailable` の理由に `HTTP 403` が入り、`complete: false`、`logReads()` に job がある。(3) job API の取得が `HTTP 403` で失敗し、ログに本文がある。job がログを持ち、`complete: true` | 落ちる | (1) は 2-2 の手順3、(2) は手順1 の「確かめられなければ手順4」。`unavailable` の理由を見るので、取得の失敗を空の注釈や runner の空と同じに扱う変更も落ちる。(3) は、確かめられない job を読まずに不足にする変更で落ちる |
| R8 | 同上 | runner が空で、注釈が fail-fast の文言だけ（queue の中で fail-fast に取り消された matrix の job）。notStarted になり、ログを読まない | 通る | 手順3 で fail-fast の注釈を除かないと落ちる |
| R9 | 同上 | 3′：job 21・23 がどちらも `cancelled`・`steps: []`・runner が空・注釈なし。`complete: false`、`evidence: 'rerunnable'`、`unavailable` は空、両方 notStarted、`logReads()` は `[]` | 落ちる | 2-4 の `pr-ci.ts:299` |
| R10 | 同上 | 4a：再現の 4a の入力。`complete: false`、`unavailable` に job 30 と 32、`build` の項目が job 30 を持つ。32 に `cancelledBySibling` が無い | 落ちる | 2-1、2-3 の手順4 |
| R11 | 同上 | 4a で build 30 にもログがあり、31 は 32 の時間の外に置く。`complete: true`、`build` の項目が 30 のログを持ち、32 は `cancelledBySibling` | 落ちる | 2-1 と、補った job のログを `loggedJobsByRun` に入れる順。31 を時間の外に置くので、31 を根拠にする変更でも除外は成り立たず落ちる |
| R12 | 同上 | 4b の対照。`complete: false`、job 30 が不足 | 通る | 既出の失敗 job の空のログを不足にする処理を外すと落ちる |
| R13 | `ci-failure-evidence-classification.test.ts`（新。unit） | `classifyCiFailureEvidence`：ログ1件の混在で `fixable`、notStarted だけで `rerunnable`、cancelledBySibling だけ（同じ run にログ無し）で `insufficient`、別の run にだけログがある cancelledBySibling で `insufficient`、空白だけのログで `insufficient`、`unavailable` が空でなければ `insufficient`、`checks` が空で `insufficient`、job の無い check で `insufficient`、印が食い違う job（notStarted と log、notStarted と cancelledBySibling、cancelledBySibling と log）でそれぞれ `insufficient`。`settleCiFailureEvidence`：2-4 の表の申告の列の7行 | 落ちる（関数が無い） | 2-4 |
| R14 | `system-pr-status.test.ts` | `resolveSystemInput` が、混在の証拠で `complete: true, evidence: 'fixable', logCount: 1`、notStarted だけで `complete: false, evidence: 'rerunnable', logCount: 0` を返す。notStarted だけの行は、Provider の戻り値を `complete: true`（`evidence` 無し）と `complete: false, evidence: 'rerunnable'` の2つで流す。今の `:378` の2行目を置き換える（E2） | 落ちる | 2-4 の境界と `system-pr-ci.ts:108` |
| R15 | 同上 | `saveCiFailureEvidence` を canonical と view が別の場所になる形で呼ぶ。notStarted だけ・混在・重4 の入力で、canonical と view の両方の manifest の `evidence` と、返した `failure` の `evidence` が、それぞれ `rerunnable`・`fixable`・`insufficient` になる | 落ちる | `ci-failure-evidence.ts:83`。入力の `complete` をそのまま使う変更は notStarted だけの行で、入力の申告を無視する変更は重4 の行で落ちる |
| R16 | 同上 | 調査の prompt に `evidence=rerunnable` と、rerunnable の注記がある。混在では `evidence=fixable` で、rerunnable の注記が無い | 落ちる | 2-4 の prompt |
| R17 | 同上 | 経路の表：R1・R4 の (1)・R6・R9・R10 の証拠、2b・2c′・混在の証拠、5（重3）・6（重4）の Provider の戻り値を `fetchPrCiFailure` で返し、判断 `defect`・`external` × 旧コピー・先端の頃・配布する YAML のすべてで評価し、2-7 の表の行き先になる。R9 は Provider の戻り値を `complete: true` と `complete: false, evidence: 'rerunnable'` の両方で流す | 落ちる | 2-4 と 2-6 の rules。`complete: true` の行は、保存で入力の値を引き継ぐ変更を見つける。集め方は差し替えるので、2-1〜2-3 は R23 が受け持つ |
| R18 | 同上 | 配布する YAML と `.takt/workflows` の YAML（今の `:103` と同じ7ファイル）の defect の行が `evidence == "fixable"` を持ち、`evidence == "insufficient"` で止める行があり、`failure.complete == false` の行が無い。今の `:103`（defect の行に `logCount > 0`）は変えずに残す | 落ちる | 2-6 |
| R19 | 同上 | `rerunCiEffect` に、notStarted だけで `complete: false, evidence: 'rerunnable'` の証拠を直に渡し、判断 `external` なら再実行する。今の `:397` の2行目は残す | 落ちる | 2-5 |
| R20 | 同上 | `rerunCiEffect` に直に渡して拒み、`rerunPrCi` を呼ばない4行：notStarted だけなのに `complete: true`（`evidence` 無し）、中身は修正できるのに `complete: false`（`evidence` 無し）、`evidence: 'rerunnable'` なのに `complete: true`、`notStarted: true` と `log` を持つ job | 落ちる（1・3・4行目を今は通す） | 2-5 の食い違いの確認と、2-4 の印の食い違い |
| R21 | `pr-status.test.ts` | `rerunPrCi`：notStarted だけで `complete: false, evidence: 'rerunnable'` の証拠で `gh run rerun --failed` を呼ぶ。次の3行では呼ばない：`unavailable` のある証拠、notStarted だけなのに `complete: true`（`evidence` 無し）、notStarted だけで `complete: false`・`unavailable: []`・`evidence` 無し | 落ちる | `pr-ci.ts:311`。負の行に食い違いと申告の無い `false` を入れたので、食い違いの確認を外す変更も、申告を無視する変更も落ちる |
| R22 | `it-merge-workflow-execution.test.ts` | 旧コピーの `merge-prepare.yaml`（f6c0d505b の写しを試験の fixture に置く）で、notStarted だけの証拠（差し替えた `fetchPrCiFailure` は `complete: true` を返す）と判断 `defect` の run が、`refresh_ci` を通って `ci_stopped` に進み、aborted になり、`agent:fix_ci` を呼ばず、コメントを1件出す。保存した manifest の `evidence` が `rerunnable`。対照に、同じ旧コピーでログのある証拠と判断 `defect` の run が `fix_ci` に進む。`harness`（`:179`）は `builtins/<言語>/workflows/<名前>.yaml` を読むので、workflow のパスを渡せるようにする | 落ちる | 2-4 の `ci-failure-evidence.ts:83`。対照と通った step を見るので、旧コピーが別の理由で止まっても通らない。旧コピーの YAML が今の harness で最後まで流れるかは確かめていない |
| R23 | `ci-recovery-regression-256.test.ts`（新。保存の場所に一時のディレクトリを使うので軽い IT。`scripts/test-classification.mjs` の `fileSystemIntegrationTestFiles` に足す） | 再現の付録の vitest を試験にしたもの。2-7 の表の 1a〜4b の行（5・6 は Provider の戻り値の入力なので R17・R30・R31 が持つ）を、判断 `defect`・`external` × 旧コピー・先端の頃・配布する YAML で評価し、表の行き先になる | 落ちる | 2-1〜2-4 のどれか。集め方が既に `complete: false` を返す入力では、保存の分類だけを戻しても行き先が変わらないことがある。保存だけの保証は R14・R15・R22・R30〜R32 が持つ |
| R24 | `pr-status.test.ts` | 2c（注釈なし）：再現の付録の入力そのまま（job 87 は `cancelled`・`steps: []`・注釈なし・ログが空、job API の応答なし）と、ログのある job 20。`complete: false`、87 が不足、`logReads()` に 87 | 落ちる | 2-2 の手順1 |
| R25 | 同上 | 2d：job 87 の runner が空で、注釈が `Process completed with exit code 2.`、ログが空。job 20 にログ。`complete: false`、87 に `notStarted` が無く不足、`logReads()` に 87 | 落ちる | 2-2 の手順3 |
| R26 | 同上 | 3：再現の入力そのまま（21・23、job API の応答なし）。`complete: false`、`evidence: 'insufficient'`、21・23 が不足、`logReads()` に 21・23 | 落ちる | 2-2 の手順1 |
| R27 | 同上 | 4a′：4a の run の応答から build 30 を除き、32 の注釈は `"build" failed` のまま、31 にログ。`complete: false`、32 が不足で `cancelledBySibling` が無い | 落ちる | 2-3 の手順2 |
| R28 | 同上 | 4a″：build 30 にログがあるが、`completedAt` を 32 の時間の外に置く。31 は時間内でログあり。32 が不足 | 落ちる | 2-3 の手順3 |
| R29 | 同上 | 名前のすり替えの2行。(1) G4 の入力で、注釈の名前を run に無い `"lint"` にする。(2) G4 の入力で、run に名前 `unit` の失敗 job を2つ置く。どちらも 22 が不足 | 落ちる | 2-3 の手順1・2 |
| R30 | `system-pr-status.test.ts` | 5（重3）：Provider が `complete: true, evidence: 'fixable'` で、`notStarted: true` と空でない `log` を持つ job 1件だけを返す。`resolveSystemInput` が `complete: false, evidence: 'insufficient', logCount: 0` を返し、`unavailable` に食い違いの理由、canonical と view の manifest の job が `logPath: null` で `notStarted` が無い、返した `failure` の job が `log` を持たない。さらに、その `failure` と Provider の戻り値をそれぞれ `rerunCiEffect` に渡し、どちらも拒んで `rerunPrCi` を呼ばない | 落ちる | 2-4 の保存の手順1・3 |
| R31 | 同上 | 6（重4）：Provider が `complete: false`、`unavailable: []`、`evidence` 無しで、ログのある job を返す。`resolveSystemInput` が `complete: false, evidence: 'insufficient'` を返し、`unavailable` に CI の理由、canonical と view の manifest の `evidence` が `insufficient`。その `failure` と Provider の戻り値を `rerunCiEffect` に渡し、どちらも拒んで `rerunPrCi` を呼ばない | 落ちる | 2-4 の境界と `settleCiFailureEvidence` の申告 |
| R32 | 同上 | `complete: false` を書く4か所（`system-pr-ci.ts:72` の HEAD の変化、`:85` の取得の失敗、`:104` の保存の失敗、`pr-ci.ts:149–151` の対象違い）が、前の値の `evidence` が `rerunnable` や `fixable` でも `evidence: 'insufficient'` を返す。`:104` は今の `:278` の索引の保存の失敗の入力を、`:72` は `rerunHeadChanged` の状態を使う。`pr-ci.ts` の行は `pr-status.test.ts` に置く | 落ちる | 2-4 の表の4行。spread で前の `evidence` を残す変更は落ちる |
| R33 | `merge-ci-facets.test.ts`（新。unit） | `builtins/{en,ja}/facets/instructions/` の investigate・fix・review の6ファイル：どれも `complete=false` を止める条件に書かない。investigate は `evidence=insufficient` と `evidence=rerunnable` を書く。fix と review は `evidence=fixable` を書き、`rerunnable` を書かない | 落ちる | 2-6 の指示の書き換え。G26 は調査の判断を `external` で与えるので、調査の指示を元に戻しても落ちない |

### 守りとして残す試験

変えずに通ることを、直しの後に確かめる。初版の試作では、G1〜G27 がすべて通った。この版の直しでは流していない。目的の (a)〜(g) は 1 の「2つのコミットが直そうとしたこと」の記号である。「入力」の列が F1・F2 の行は、2-8 のとおり入力だけを変え、期待は変えない。

| # | 試験 | 名前 | 守る目的 | 入力 |
|---|---|---|---|---|
| G1 | `pr-status.test.ts:440` | 外部ステータスだけの失敗は証拠欠落と区別して記録し、診断可能にはしない | (b) | そのまま |
| G2 | `pr-status.test.ts:452` | 診断できる失敗は、開始前取消や外部ステータスが混在しても自分の証拠だけで完全になる | (a)・(b)・(c) | F1 |
| G3 | `pr-status.test.ts:468` | 必要な証跡が実際に不足する場合（%s）は、診断できる失敗が隣にあっても不完全にする | (c) の裏 | そのまま |
| G4 | `pr-status.test.ts:487` | fail-fastで実行途中に取り消されたjobのログが空でも、同じrunの失敗jobと時系列・fail-fast注釈が一致すれば証拠欠落にしない（%s） | (g) | F2 |
| G5 | `pr-status.test.ts:510` | 取消jobの注釈が100件を超えても、後続ページのfail-fast注釈まで辿って証拠欠落にしない | (g) | F2 |
| G6 | `pr-status.test.ts:525` | run単位の失敗チェックにfail-fast取消jobが混在しても、兄弟失敗のログとfail-fast注釈があれば完全になる | (g) | F2 |
| G7 | `pr-status.test.ts:538` | fail-fast条件を満たす取消jobでも--log-failedに本文があればログを保持する | (g) | F2 |
| G8 | `pr-status.test.ts:553` | 原因不明・条件不一致の実行途中取消（%s）は証拠欠落として止める | (g) の裏 | F2 |
| G9 | `pr-status.test.ts:683` | 別runの失敗jobは取消jobのfail-fast根拠にしない | (g) | そのまま |
| G10 | `pr-status.test.ts:715` | 失敗チェックが%s場合はrunの失敗jobを証拠にする | (c) の代わりの job | そのまま |
| G11 | `pr-status.test.ts:727` | /jobs/形式の番号が別の失敗jobのdatabaseIdと偶然一致しても、そのjobだけの証拠にしない | b3924eb2f | そのまま |
| G12 | `pr-status.test.ts:735` | ActionsのrunのURLなのに読めない形のCheckRunは、外部チェックにせず証拠欠落として止める | b3924eb2f | そのまま |
| G13 | `pr-status.test.ts:746` | クエリ文字列にActionsのrunのパスを含むだけの外部URLは、外部チェックのまま扱う | (b) | そのまま |
| G14 | `pr-status.test.ts:755` | 失敗チェックが成功したjobを指し、runに失敗jobが1つもなければ成功扱いにせず不完全にする | (c) | そのまま |
| G15 | `system-pr-status.test.ts:350` | 診断できるjobのログだけを保存し、未開始jobと外部チェックを不足証拠にせず索引と調査promptへ区別して渡す | (a)・(b) | そのまま |
| G16 | `system-pr-status.test.ts:387` | 未開始jobと外部チェックがない証拠のpromptには区別の注記を足さない | (a) | そのまま |
| G17 | `system-pr-status.test.ts:397` | 外部要因と判断された%sの証拠は再実行できる | (d)・(f) | そのまま |
| G18 | `system-pr-status.test.ts:414` | 実行されたjobのログが欠けていれば、未開始jobが隣にあっても不完全のまま再実行しない | (a) の裏 | そのまま |
| G19 | `system-pr-status.test.ts:434` | 兄弟jobの失敗で取り消されたjobを不足証拠にせず索引と調査promptへ区別して渡し再実行も許可する | (g) | そのまま |
| G20 | `system-pr-status.test.ts:468` | 同じrunに兄弟失敗ログがないcancelledBySiblingだけの証拠は不完全のまま再実行しない | (g) の裏 | そのまま |
| G21 | `system-pr-status.test.ts:732` | 判断が%sなら再実行を拒否する | 再実行の関所 | そのまま |
| G22 | `system-pr-status.test.ts:740` | %sではCI再実行を開始しない | 再実行の関所 | そのまま |
| G23 | `it-merge-workflow-execution.test.ts:1446` | 開始前取消と外部ステータスが混在しても診断できた欠陥はci_stoppedへ落ちず修正へ進む | (a)・(b) | そのまま |
| G24 | `it-merge-workflow-execution.test.ts:1464` | 開始前取消と外部ステータスが混在しても外部要因の判断は1回の再実行へ進む | (a)・(d) | そのまま |
| G25 | `it-merge-workflow-execution.test.ts:1472` | 開始前取消だけでログが1件もなければ、欠陥と判断されても修正へ進まず停止する | (e) | そのまま |
| G26 | `it-merge-workflow-execution.test.ts:1481` | 開始前取消だけの失敗は、外部要因と判断されれば1回の再実行へ進む | (f) | そのまま |
| G27 | `it-merge-workflow-execution.test.ts:1488` | fail-fastによる実行途中取消が混在しても、診断できた欠陥はci_stoppedへ落ちず修正へ進む | (g) | そのまま |
| G28 | `system-pr-status.test.ts:234–302` | Git ignore の拒否、jobログの書込の失敗、索引の保存の失敗、view を作れない場合に、証拠を不完全にして再実行を拒む | 保存の失敗の関所 | そのまま |
| G29 | `system-pr-status.test.ts:305–337` | clone 側の既存 log が symlink のとき、取得した失敗 job にログが欠けるときに、不完全にして理由を索引に残す | 保存の失敗の関所 | そのまま |
| G30 | `system-pr-status.test.ts:691–729` | 再実行済み、二周目、HEAD の変化、HEAD の取得の失敗で再実行を拒む | 再実行の関所 | そのまま |

G9（`:683`）は自分で応答を組み立て、注釈を返さないので、2-3 の後も止まる。G3 と G8 には `cancelled` で `steps: []` の job が無いので、job API を呼ばない。G15〜G27 と G28〜G30 は `fetchPrCiFailure` か effect の入力を直に差し替えるので、2-1〜2-3 の影響を受けない。差し替えた戻り値はどれも `evidence` を持たず、`complete` と中身が 2-4 の申告の決まりで今と同じ分類になる（たとえば G26 の `notStartedOnlyCiEvidence` は `complete: true` で notStarted だけなので `rerunnable`）。

### muse に頼む本番の直し

| # | ファイル | 直すこと | 通す試験 |
|---|---|---|---|
| M1 | `src/core/workflow/system/pr-ci.ts` | `CiFailureEvidence`・`classifyCiFailureEvidence`・`settleCiFailureEvidence` を足し、`PrCiFailureSchema` に `evidence` を足す（2-4） | R13 |
| M2 | `src/infra/github/pr-ci.ts` | job ごとの処理を内側の関数に切り出し、run ごとの対象 job の記録と補う巡回を足す（2-1）。`steps: []` の扱いを 2-2 の順にし、job API を読む関数を足す。fail-fast の除外を 2-3 の照合にする。`:149–151` と `:299` で `evidence` を返し、`rerunPrCi` の `:311` を 2-5 の関所にする | R1〜R12、R21、R23〜R29、R32 の1行 |
| M3 | `src/infra/workflow/system/ci-failure-evidence.ts` | `saveIndex` を 2-4 の「保存」の4手順にし、manifest に `evidence` を書く。prompt に `evidence=` と rerunnable の注記を足す | R14〜R16、R30、R31 |
| M4 | `src/infra/workflow/system/system-pr-ci.ts` | Provider の境界で `settleCiFailureEvidence` を当てる。`complete: false` を書く3か所で `evidence` を上書きする。戻り値に `evidence` を足す。`rerunCiEffect` の関所を 2-5 にする | R14、R17、R19、R20、R30〜R32 |
| M5 | `builtins/{en,ja}/workflows/merge-prepare.yaml`、`merge-review-fix.yaml`、`merge-review-fix-simple.yaml`、`.takt/workflows/merge-review-fix-simple-thread-gate.yaml` | `refresh_ci` の rules を 2-6 の形にする | R17、R18、R22、R23、今の `:103` |
| M6 | `builtins/{en,ja}/facets/instructions/merge-ci-investigate.md`、`merge-ci-fix.md`、`merge-ci-review.md`、`builtins/{en,ja}/facets/policies/merge-ci-recovery.md` | 2-6 の書き換え。再実行の例外は investigate だけに書く | R33 |
| M7 | `docs/workflows.md`、`docs/workflows.ja.md`、`docs/workflows.zh-CN.md` | `pr_ci_failure` の段落を 2-6 のとおりに書き換え、3 の移行の案内を足す | — |

`docs/known-gaps.md` の #256 の行は、この設計で書き直した（6 の12）。

## 5. 本家の main（1b1e6bb7c）

記録だけにする。本家の main は、前の版と同じ止め方を持っている。`collectPrCiFailure`（`src/infra/github/pr-ci.ts:96–98`）は、check ごとに run の失敗 job を全部持たせ、`:115` で空のログを不足にし、`:144` で `checks.length > 0 && unavailable.length === 0` を `complete` にする。notStarted も、check ごとの job の絞り込みも無い。#2101 の `external` の扱いはあるが、5つの入力の結果を変えない。本家の YAML は `complete == false` で止まり、`defect && fixRounds < 2` で修正に進む形（`builtins/ja/workflows/merge-prepare.yaml:170–175`）で、旧コピーと同じである。

そのため、5つの入力はどれも本家の main では止まり、この後退は本家に無い。45a55b83b・42c6050ef・b3924eb2f を本家に出し直すときは、この設計の直しを一緒に入れる。

## 6. 決めたこと・上げる点

1. **注釈の無い 2c も止めるように直した（読みの重1）。** 初版は、注釈の無い 2c を 45a55b83b の試験 `pr-status.test.ts:452` と同じ形とみなし、修正に進めていた。注釈が空なのは開始前の根拠にならないので、runner が割り当てられていないと確かめられた job だけを notStarted にする。`:452` は、入力に runner が空の応答を足して期待を保つ（F1）。本物の GitHub が開始前の取り消しで runner の欄を空にするかは確かめていない。空にしないなら、notStarted は出ず、(a) と (f) の形はどちらも通らない。そのときの動きは前の版 f6c0d505b と同じである
2. **`complete` の意味を「修正できる」に絞った。** 45a55b83b の `pr-status.test.ts:429` は、開始前の取り消しだけで `complete: true` を期待していた。これを `complete: false`・`evidence: 'rerunnable'` に変える（E1）。不足に数えないこと (a) と、外部要因なら再実行すること (f) は保つ。旧コピーの YAML を変えずに 3 を止める手段は、`complete` しか無い（3）
3. **旧コピーでも先端の頃のコピーでも、開始前の取り消しだけの再実行が無くなる（読みの中2）。** どちらも今は再実行できているので、今の動きからは後退になる。旧コピーでの止まり方は前の版と同じである。どちらも rules を写し直せば戻り、移行の案内に両方を書く
4. **fail-fast の除外は、注釈の名前と job の名前の完全一致で照らし合わせる（読みの重2）。** 本物の注釈が job の表示名を書くかは確かめていない。書かないなら、fail-fast の除外は認められず止まる。前の版と同じ動きである
5. **開始前の取り消しごとに、job API と注釈の API を1回ずつ呼ぶ。** どちらかを読めなければログを読み、空なら不足になる。注釈の権限が無い環境では、開始前の取り消しが混じる失敗はすべて止まる（読みの中3）。止まる側なので、権限を広げる理由にはしない。読めなかった理由は `unavailable` に残る
6. **どの check も指さない失敗 job は、job の名前の項目として足す（2-1）。** 実在の check の名前と同じになることがある。`unavailable` は名前と URL で区別するので、重なっても別の行になる
7. **2a で判断が `external` のときも止まる。** 先端は `rerun_ci` に進んでいた（再現の「残り」）。実行した形跡があってログが無いので、前の版と同じく止めた
8. **Provider の `complete: false` は、中身から取り消さない（読みの重4）。** `evidence` の無い `complete: true` は、中身で下げる。先端の頃の意味で `complete: true` を返す Provider は、開始前の取り消しだけの証拠で `rerunnable` に下がる。`fetchPrCiFailure` を持つ Provider は、今は組み込みの GitHub だけである
9. **保存と再実行の関所は、fail-fast の根拠の job を照らし合わせない。** 照合は組み込みの GitHub Provider の中だけで行う。Provider が `cancelledBySibling` を付けて返すと、同じ run に本文のあるログがあれば除外が通る。今と同じ範囲で、型の整理の issue に入れる（2-9）
10. **defect の行に `logCount > 0` を残した（読みの重3）。** `evidence == "fixable"` と並べ、保存0件で修正に進まないことを YAML の段でも確かめる。`system-pr-status.test.ts:103` の期待は変えない
11. **run の job 一覧の網羅は直さない（読みの中1）。** 前の版も同じ一覧に頼っていて、後退ではない。既知の穴に足した
12. **`docs/known-gaps.md` の #256 の行を書き直した。** fail-fast の名前の照合が本物の注釈と合わない場合と下流の照合が無いこと、runner の欄が本物の GitHub で空にならない場合、旧コピーと先端の頃のコピーで再実行しないこと、run の job 一覧の網羅、の4行である
13. 型の整理は別の issue に切った（2-9）

## 7. 確かめていないこと

- 本物の GitHub の run。issue の公開の run（zsh-users/antigen 29348056614）も、開始前の取り消しの job の `runner_id`・`runner_name` の値も、開始前の取り消しに付く注釈の文言も、fail-fast の注釈が書く名前の形も、取りに行っていない
- job API（`repos/<owner>/<repo>/actions/jobs/<id>`）を `gh run view` と同じ権限で読めるか
- `gh run view --json jobs` が、job の多い run（100件を超えるもの）で全部の job を返すか。返さないと、2-1 の補う巡回が job を見落とす
- この版で足した直し（2-2 の runner の確認、2-3 の名前の照合、2-4 の上限の決まり）の試作。2-7 の表の行き先は rules を読んで決めた。R1〜R33 の「今のコード」の列も、流していない見込みである
- `it-merge-workflow-execution.test.ts` の全体。初版の試作では CI の回復の試験に絞って流した（付録）
- muse の直しの後の緑。本番のコードは書かない決まりなので、R1〜R33 と G1〜G30 の緑は直しの後に確かめる

## 付録：初版の試作で流したもの

初版（2ba293185・bd6dcd6fb）の設計を試作で流した記録である。この版の 2-2〜2-4 の直しは入っていない。試作の clone は scratchpad の中で、リポジトリに入れていない。`node_modules` は、`package-lock.json` が同じ別の worktree のものをリンクした。HOME と TAKT_CONFIG_DIR は一時の場所にした。

- 再現の vitest（再現の付録のもの）に、注釈のある 2c と、判断 `external`、先端の頃の YAML を足して流した。注釈の無い 2c は修正に進んだ。この版では止める（2-7）
- `pr-status.test.ts` は 88件中1件（`:429`）が落ちた
- `system-pr-status.test.ts` は、食い違いの確認（2-5）を足す前は57件中9件が落ちた。9件目は `:740` の `incomplete-evidence` だった。食い違いの確認を足した後は8件（`:103` の7件と `:378` の2行目）だった。この版では defect の行に `logCount > 0` を残すので、`:103` の7件は落ちない見込みである
- `it-merge-workflow-execution.test.ts` は、`-t "CI|ci|開始前取消|fail-fast|ログ|再実行"` に絞って流し、463件中292件が通り、落ちたものは無かった（171件は絞り込みの外）。G23〜G27 はこの中に入る。全体は、負荷の高い時間に流して期限で止まったので、結果が無い
