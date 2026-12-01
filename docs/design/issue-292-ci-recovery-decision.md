# CI 回復で使う証拠判定

設計候補。基点は `0286b2fd300836cd1bab0ad872cfae7543b6062d`。独立再レビューを受けて候補 `304e2912b1723b456038ef0bddece09e8fb29fb6` を改訂した。対象は組み込みマージ workflow の収集、保存、経路選択、再実行、修正とレビューの開始。現行 GitHub API の入力では、空ログの取消は不足とする。再開直後の `fix_ci` と `review_ci_fix` はエージェント起動前に止める。[#292](https://github.com/j5ik2o/takt/issues/292) · [#291](https://github.com/j5ik2o/takt/issues/291) · [#298](https://github.com/j5ik2o/takt/issues/298) · [PR #297](https://github.com/j5ik2o/takt/pull/297)

## 証拠の出どころと照合

| 入力 | 由来と照合先 |
|---|---|
| PR とチェック | 実行コンテキストで固定したホスト・リポジトリ・PR 番号と、最新の PR HEAD・終了済みの失敗チェック。取得結果の対象 ID も照合する |
| Actions run と全 job | 同じリポジトリの run ID・HEAD・attempt を確認し、attempt を指定した job 一覧を全ページ取得する。run を指すチェックにはその attempt の失敗 job 全件を対応させる。job を指すチェックにはその job ID を照合し、照合不能なら不足にする。同じ run の未対応の失敗 job も評価する。チェック URL の表示用番号を job の DB ID として扱わない |
| job API | 同じ attempt の一覧の job ID を使い、個別応答の repo・run・job・HEAD と、attempt に所属する根拠を照合。結論・runner・step・時刻の値と欄の有無を保持する。一覧と個別応答の矛盾は不足 |
| ログ | repo・run・attempt・job を固定した取得結果。成功した取得の空本文、非空本文、取得不能を区別する。HTTP エラーや権限不足、欠けた応答は取得不能 |
| 注釈と取消理由 | 同じ job API が返した check-run の対応先を検証し、全ページ取得する。注釈に加えて、取消理由を GitHub Actions 自身のイベントと確認できる根拠を求める。表示名や自由記述だけでは発行元を確定できないため不足とする |

同一キーは `(host, repo, PR, HEAD, run ID, attempt, job ID)`。重複参照を集約し、同一キーで内容が食い違う場合や、対象集合の網羅・ページ完走・同一 attempt を確認できない場合は止める。終了済み失敗として扱う attempt の一覧では、失敗対象集合に入らない job も含め、全件の完了と既知の結論を求める。必須の失敗対象が一覧から欠けている、結論を認識できない、失敗対象の結論が非失敗と食い違う場合は、ログがあっても不足とする。未知・欠落・矛盾のあるチェックや、解決できない Actions 参照も不足。対応先が外部と確定したチェックは失敗のまま記録し、Actions 証拠や再実行対象には含めない。外部チェックだけなら不足とする。

固定版の collector は個別 job API と注釈を読まない。Jobs API の attempt 別一覧と check-run 参照は対象の照合に使える。Checks API の注釈には個々の発行元や型付き取消理由がなく、公開の組織監査イベントも run 単位で job・attempt・原因 job を結び付けられない。同一 run・attempt で時刻や名前が合っても、同一 matrix の失敗に起因することは確定しない。独立レビューが確認した公開履歴にも、`steps: []` と runner 割当・開始時刻が共存する例がある。このため GitHub アダプターでは両除外を無効とし、空ログの取消は不足とする。[Jobs API](https://docs.github.com/en/rest/actions/workflow-jobs) · [Checks API](https://docs.github.com/en/rest/checks/runs#list-check-run-annotations) · [監査ログ](https://docs.github.com/en/organizations/keeping-your-organization-secure/managing-security-settings-for-your-organization/audit-log-events-for-your-organization) · [fail-fast](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idstrategyfail-fast) · [レビューで確認した公開履歴](https://github.com/zsh-users/antigen/actions/runs/29348056614)

除外を有効化するには、対象キーに結び付いた型付きの取消イベントを、実行した job や workflow から供給できない信頼済みの発行元から取得・検証できる契約を要する。fail-fast のイベントには同一 matrix の識別子と原因 job ID、開始前取消のイベントには実行開始前に終端したことの根拠を求める。合わせて job API の欄の意味、空ログと取得不能の区別、注釈の完全性を供給元ごとに確認する。Quint の正例と N4/N5 の条件付き正例は、その契約が確認済みの事実を入力できる場合を扱う。

## 共通判定

収集アダプターが由来付きの入力を作り、共通の純粋判定が各 job を次の順で評価する。すべての行で、対象 job と実行完了の照合が前提になる。

| 判定 | 条件 |
|---|---|
| ログあり | 取得に成功した対応済みの本文が空白以外を含む。取消 job でも本文を保存する |
| 開始前取消を除外 | 結論が `cancelled`。ログを取得できて本文が空。job API で runner ID・名前などの適用欄が既知の未割当表現を取り、step の実行記録がない。時刻などに実行開始を示す値がない。由来を確認できた開始前取消の根拠があり、取得済みの全注釈に自身の失敗や別原因を示すものがない |
| fail-fast 取消を除外 | 結論が `cancelled`。ログを取得できて本文が空。実行中の取消と整合する step・時刻があり、自身の失敗を示す step・注釈や相反する取消理由がない。同一 matrix の因果を示したイベントの原因 job ID で、同じ run・attempt の完全な一覧から別の job を一意に引く。イベント名の有無にかかわらず、引いた job 自身の厳密名が一覧内で一意であることを確かめる。イベントに名前があれば、その名前の一致も求める。その兄弟自身は失敗で、対応する非空ログがあり、完了時刻が取消 job の実行区間に入る。runner 割当前の fail-fast はこの候補では除外対象外とし、開始前取消の分岐にも移さない |
| 不足 | 上記のいずれも成立しない。欄の欠落、未対応の空値、ページ欠落、未知の理由、同名の複数 job、別 run・attempt、別の兄弟のログでの代用はいずれも不足 |

判定結果は `insufficient`、`rerun-only`、`logged` のいずれか。失敗チェックと対象 job をすべて解決し、対象 job が一件以上あり、不足がゼロなら判定が成立する。除外だけなら `rerun-only`、対応するログが一件以上なら `logged`。欠落理由、対象キー、由来、除外理由と兄弟キーは監査用に残す。保存や再実行の入口もこの判定を使い、入力の `complete`、`logCount`、旧取消マークから資格を作らない。

| 入口 | 判定を使う場所 |
|---|---|
| 収集 | `collectPrCiFailure` が失敗集合と由来を確定して共通判定に渡す。取得途中の失敗も不足として残す |
| 保存 | `saveCiFailureEvidence` は同じ入力を検証し、ログと証拠索引を現行の canonical・workspace 両方に保存できた場合だけ今回の実行に利用資格を発行する。書き込み不足、参照不能、競合や内容の相違で資格を失効する。ログ本文は現行の書き込み境界内に置く |
| 調査・配布 YAML | `refresh_ci` のシステム処理が再確認済みの判定と、同じ保存証拠を読んだ調査結果から `wait_ci` / `fix_ci` / `rerun_ci` / `ci_stopped` を決める。ja/en の `merge-prepare`、`merge-review-fix`、`merge-review-fix-simple` の `refresh_ci` はその経路を読む。同一対象を確認でき、PR 状態が既知の待機中または成功なら `wait_ci`。状態不明、対象不一致、終了済み失敗だが証拠不足なら `ci_stopped`。新しい失敗世代は再収集する |
| 修正・レビュー | システムで実行直前に照合する。修正は `logged`、今回の `defect`、残りの修正枠が必要。レビューは加えて同じ世代・同じ workspace の修正完了記録と対象差分を求める。失効時は起動前に `ci_stopped`。通常経路で承認から push までに世代や差分が変われば停止 |
| 再実行 | `rerunCiEffect` と provider の副作用境界で、`logged` または `rerun-only`、今回の `external`、残りの再実行枠、対象一致を求める。全 run の HEAD・attempt・終了済み失敗と対象集合を確認して試行枠を永続化し、各送信直前も HEAD・対象 run を確認する。途中で変化や失敗があれば残りは止める |

利用資格は同一実行の内部に置き、対象キー集合、入力の世代、保存完了と参照内容に結び付ける。再確認では最新の対象・状態と、実際に使う保存内容を照合する。比較不能なら停止する。調査の verdict は証拠の分類・由来を上書きできない。リモート側の確認と操作には競合窓が残る。原子的な比較付き操作の可否は実装時の判断とする。

## 試行枠の永続化

回復全体で再実行は最大1回、修正は最大2回。再実行を消費した後は、終了済み失敗が残っても修正・再実行に進まない。待機中・成功を確認して `wait_ci` へ進むことはできる。

1. 回復を開始するときに、回復実行の ID、リポジトリと PR、記録版・世代と試行総数ゼロを永続化する。試行記録は回復実行に紐付け、HEAD や attempt が変わっても総数を継ぐ。新しい証拠への切替時は、その世代と直前の記録版を照合して引き継ぐ。
2. 編集可能な `fix_ci` エージェントの起動前に修正枠を、最初の rerun 要求の送信前に再実行枠を、対象 HEAD・attempt（rerun は全対象 run）と操作 ID とともに消費済みとして記録する。排他的な更新で記録を確定させてから作用を始める。記録できない場合は起動・送信しない。修正完了、レビュー、push は修正枠を加算しない。予約後に再確認が失敗して未送信が確定した場合も枠を戻さない。
3. 複数 run の再実行は一つの枠を共有し、各要求の結果をその操作に記録する。部分成功や送信結果不明で残りの要求を止める。中断後に消費済み記録があり結果が確定していない場合は、その作用が発生し得たものとして回復を停止し、自動再送や修正の再起動はしない。
4. 再開では保存チェックポイントと試行記録の実行 ID・世代・単調な版、消費数と終端結果を照合する。記録欠落、照合不能、世代の矛盾、確定していない作用があれば、再収集できても修正・再実行を停止する。同じ回復実行の作用結果を確定できない場合は、その実行の直接 push 再開も停止する。旧保存値の `fixRounds` / `rerunCount` や欠落時のゼロ既定値は表示用であり、消費済み枠や作用の結果を証明できない。終端済みと確認できた記録からは消費を引き継ぎ、未知をゼロとして再開しない。

## 再開と互換性

- 旧・新の保存結果とも、復元された証拠には利用資格を付けない。 `WorkflowResultsStore.restoreContextValue` の宣言済み `pr_ci_failure` 入力だけを対象とする。識別情報が読める場合は、PR 番号・HEAD と既知の試行数を表示用に復元する。 `complete:false`、空の `checks`、`logCount:0`、`unavailable`、`promptEvidence`（`insufficient_evidence` を指示）、`details`（不足理由と既存の `recoveryError` だけを入れた JSON 文字列）を返す。PR 番号・HEAD が欠けるか不正なら入力のキーを削除する。
- `refresh_ci` の証拠が必要な分岐、`rerun_ci`、`fix_ci`、`review_ci_fix` からの直接再開は、利用資格がないため停止する。後者二つはプロンプトや rules の評価より前に停止する。 `investigate_ci` は読み取りに必要な入力がそろう場合に実行できる。 `push_ci_fix` から直接再開する場合は、その回復実行の作用が未実行または結果が確定していることを照合し、既存の push 条件も満たせば実行する。結果不明なら `commit_and_push` に入る前にエンジンが停止する。この判定の対象は再開する回復実行 ID。別の実行の試行記録を理由に停止することはなく、通常の push には既存の条件を適用する。
- 続行する場合は現在の PR・HEAD・run・attempt を取り直し、収集して保存し、新しい証拠で調査し直す。保存した verdict・修正完了・レビュー承認は再利用しない。修正前に workspace の差分と対象を確認し、前回の残存差分を新しい修正と誤認できる場合や回数を復元できない場合は停止する。
- 旧 YAML は従来のプロパティ名と shape で読み込める。旧経路向けの `complete` は `logged` の場合にだけ true、`logCount` は対応済みの保存ログの実数を返す。新規実行でログ付きの正当な証拠がそろえば、旧 YAML でも `defect → fix_ci` と `external → rerun_ci` に進める。ログゼロでは両 verdict とも停止する。新 YAML は共通判定が返す経路を使う。管理下の `refresh_ci` は既知の PR 状態を確認し、不足や欠落を先に停止へ送る。旧 rules が許可済み経路を選んでも修正・レビュー・再実行の直前に同じ資格を求める。
- 最初の旧コピー互換対象は `src/__tests__/fixtures/ci-recovery-256-old-copy-merge-prepare.yaml`（f6c0d505b のコピー）。読み込み時に、`collect_ci_failure` の `pr_ci_failure as failure`、`refresh_ci` におけるこの入力と PR 状態の参照、`fix_ci → review_ci_fix → push_ci_fix`、`rerun_ci` effect に渡す `failure`、停止先の結線を確認する。管理対象として起動された未知のコピーで結線を確認できなければ起動を拒否する。任意の独自 workflow への適用は別件。旧 manifest は診断用として読み、新 manifest には版と分類根拠を加える。どちらも再開時の利用資格や試行枠の証明は担わない。

### 欠落参照があるときの停止

旧 fixture と配布6ファイルの `ci_stopped` は、停止コメントに `failure.fixRounds`、`failure.rerunCount`、`failure.details`、`investigate_ci.summary` を使う。 `SystemStepExecutor` は rules による `ABORT` より前に本文を補間する。管理下の `refresh_ci` は従来の rules を評価する前に不足を判定する。回復を停止するときは、次のステップが必要とする参照を調べ、欠けた参照を補間するステップへ入る前にエンジンで終端 `ABORT` とする。復元した `failure` の削除、調査要約の欠落、両方の欠落をそれぞれ扱う。停止理由は「CI 回復を停止しました。再開に必要な証拠または調査結果がありません。」のような固定文で実行結果に記録する。ここで使う診断は停止コメント、プロンプト、復元値の補完を必要としない。必要な参照がすべてそろう停止では既存の `ci_stopped` を利用できる。最新の状態が既知の待機中・成功で、必要な入力がそろう `wait_ci` は引き続き進める。

## 実装時の試験と残る判断

先行準備報告 `takt-292-ci-recovery-prep.md` の N1〜N6 と固定版の試験を対応付けた。試験名と fixture を識別子に使う。

| 報告 | 次の実装で確認すること | 固定版の土台 |
|---|---|---|
| N1 | 保存済みログと `defect` を含む旧コピーで `fix_ci` 直接再開。プロンプト構築、エージェント、push、再実行に入る前に停止。修正枠の永続化前の中断と、永続化後の結果不明で起動を拒む対照を追加する | `it-merge-workflow-execution.test.ts` の `resumeFrom` と旧コピー fixture |
| N2 | `review_ci_fix` 直接再開は、APPROVE を返す stub でも起動前に停止し push しない。予約済み修正・再実行の結果が不明な同一実行の `push_ci_fix` 直接再開は作用前に停止する。結果が既知で既存条件を満たす直接再開、正常なレビュー後 push、別実行の不明記録と無関係な通常 push を対照にする。修正枠は再収集後も引き継ぐ | 同 IT の `trackSteps` と `resumeFrom` |
| N3 | 復元 shape、識別欠落による削除、`recoveryError` の引き継ぎ、`details` にログ・外部チェックがないこと、別 scope を確認。旧 `refresh_ci` から、削除済み `failure` のみ、要約欠落のみ、両方の3通りで終端 `ABORT` と診断を確認し、欠落補間の例外・コメント送信・後続作用がないことを確認する。試行記録なし、実行 ID・世代不一致、未確定結果、既消費枠の復元も個別に確認する | `workflow-resume-results.integration.test.ts` の `pr_ci_failure` 復元と `keep_copy`。終端は旧コピー IT |
| N4 | GitHub 由来を立証できない開始前取消は常に不足。契約を満たす抽象アダプターでは開始前取消の正例と、runner あり・実行 step あり・相反する注釈・別対象・取得不能を各一条件だけ替えた負例。新旧 YAML のログゼロ両 verdict と旧 YAML のログ付き経路を対照にする | `ci-recovery-regression-256.test.ts` の `Scenario`。 `pr-status.test.ts` の開始前取消ケース |
| N5 | GitHub 由来を立証できない fail-fast は常に不足。契約を満たす抽象アダプターで修正と再実行の両正例、イベント名省略時に原因 ID と一覧の一意名で照合する正例を確認する。matrix 不明・原因 ID 不一致・名前ありの不一致・同名複数・別 run/attempt・自身の失敗注釈・兄弟ログなしは不足。run だけを指す check と未対応 job の補完、未知の必須 job・結論・PR 状態を確認する | `pr-status.test.ts` の「原因不明・条件不一致」「別run」とログ保持の対照。 `system-pr-status.test.ts` の保存・再実行境界と経路表 |
| N6 | 共通判定と事前の試行枠永続化の不変条件、実際の refresh・後発の失効・新しい証拠と verdict による再収集、抽象モデルの変異での反例 | [Quint モデルと実行記録](../../specs/quint/ci-recovery-decision/README.md)。 #256 のモデルは固定版の振る舞いの参照に残す |

次の段階では、試行記録の格納・排他とシステム実行前ガードの実装位置、A1 の試験の置き方を決める。旧コピーの結線違いは読み込み拒否、複数 run の部分成功・結果不明は残りを送らず停止、旧値での再実行 effect の直接呼出しは拒否するケースを製品試験に含める。 `docs/known-gaps.md` と #256 の結論の更新は実装に合わせる。heavy IT を追加・変更した場合は対象テストと `releaseVerificationWiring.test.ts` をそれぞれ単独で流す。本作業の検査は形式モデルに限定した。この改訂の独立レビューは別会話で行う。
