# 見つけた穴の台帳

見つけたものの、今は直していない中くらいと軽い穴を、1件1行で書いておく台帳です。直すのは、その箇所を次に触るときです。直したら、同じ変更でこの台帳の行を消します。

## ゴールの登録とライフサイクルロック

2026-11-29 の本家 main の取り込み（[#248](https://github.com/j5ik2o/takt/pull/248)）で見つけたものです。

| 穴 | 起きること | issue | 関わるファイル |
|---|---|---|---|
| 形式検証がライフサイクルロックの中で走る | `manager.verify_on_register` を有効にしたときだけ起きます。検証が長いと、同じリポジトリの manager を外す操作（fire）とゴールの作成が、ロックを取れずに5秒で失敗します。 | [#249](https://github.com/j5ik2o/takt/issues/249) | `src/features/manager/conversationService.ts`、`src/features/mcp/goalOperations.ts`、`src/infra/goals/service.ts`、`src/infra/goals/registrationVerification.ts`、`src/features/director/managerLifecycle.ts`、`src/infra/daemon/fileLocks.ts` |
| 検証中に所属が変わると、古い manager の提案のまま登録する | director の承認で登録の検証が走っている間に、対象のリポジトリをワークスペースに追加すると、ゴールは保存されますが、承認の記録にはリポジトリ単独のときの manager ID が残ります。登録を済ませた提案をもう一度承認したときも、ゴールを読む前に古い manager の解決で止まります。 | [#251](https://github.com/j5ik2o/takt/issues/251) | `src/features/manager/conversationService.ts`、`src/features/director/managers.ts`、`src/infra/config/global/workspaceRegistry.ts` |
| ゴール作成の Git の処理がロックの中で走る | 検証を無効にしていても起きます。開始ブランチを省くと、ロックの中で `git fetch origin` が最大30秒走ります。partial clone では `rev-parse` が手元に無い commit を remote から取りに行き、`update-ref` は `reference-transaction` hook を呼びます。`rev-parse` と `update-ref` には期限がありません。fetch だけを7.2秒待たせて測ると、manager を外す操作が5,003ms で失敗しました。登録をロックで包む処理は今回の取り込みで入ったので、検証が無効でも取り込みによる後退です。既定の設定（`verify_on_register` が false）でも、開始ブランチを省いたときの fetch が5秒を超えると、manager を外す操作とゴールの作成が失敗することがあります（本家の作りで、本家の main にも同じロックがあります）。 | [#249](https://github.com/j5ik2o/takt/issues/249) | `src/infra/goals/git.ts`、`src/infra/goals/service.ts`、`src/features/manager/conversationService.ts`、`src/features/mcp/goalOperations.ts` |
| director の画面から、保存済みのゴールの再検証を頼めない | 保存済みで検証に合格していないゴールの予約は、再検証つきの承認でしか進みません。その操作は manager の TUI にしかなく、director の TUI と Slack は通常の承認と取り下げしか送れないので、director の会話の予約は止まったままになります。検証を有効にしたときと、以前のリリースが残した予約で起きます。 | [#251](https://github.com/j5ik2o/takt/issues/251) | `src/features/director/DirectorView.tsx`、`src/features/director/slackConversationPort.ts`、`src/features/manager/conversationService.ts`、`src/features/manager/ManagerView.tsx` |
| 承認した manager を外すか所属が変わると、ゴールやブランチを残した予約が director の会話を止める | 保存済みのゴールかゴールブランチを持つ予約は、承認の失敗や中断のあとも残ります。そのあとで承認した manager を外す（未完了のゴールが無ければ外せます）か、リポジトリをワークスペースへ移すと、再承認は古い manager を解決できずに失敗し、取り下げと次のメッセージは `registration_recovery` で拒まれます。同じ manager を用意し直すか、所属を戻すまで、会話を先へ進められません。 | [#249](https://github.com/j5ik2o/takt/issues/249)、[#251](https://github.com/j5ik2o/takt/issues/251) | `src/features/manager/conversationService.ts`、`src/features/director/managers.ts`、`src/features/director/managerLifecycle.ts`、`src/infra/goals/activity.ts` |

## 単独の質問の担当（#247）

2026-11-29 の [#247](https://github.com/j5ik2o/takt/issues/247) の設計（`docs/design/issue-247-standalone-question-scope.md`）で、許可範囲の中で起きるので中か軽とした穴です。許可範囲の外に届く穴は、同じ issue で直します。リポジトリの根から起動したサーバーが workspace 全体の質問に届く形は、別の issue [#260](https://github.com/j5ik2o/takt/issues/260) で扱います。

| 穴 | 起きること | issue | 関わるファイル |
|---|---|---|---|
| 入れ子のリポジトリを cwd にすると、外側のリポジトリの質問を扱えない | manager 以外のサーバーで、入れ子のリポジトリが許可範囲の中にあり、どの workspace にも属さないときに起きます。入れ子のリポジトリが範囲の外のメンバーを持つ別の workspace に属すときは、登録もエラーになります。根の中の入れ子のリポジトリ（サブモジュールも同じ形の見込みで、測っていません）を cwd にすると、外側のリポジトリの質問の一覧と取り下げが通らなくなります。登録は入れ子のリポジトリの保存先に入ります。保存した質問は消えず、別の担当へ移ることもありません。登録の直後の Slack の通知は、daemon を通らずに送られます。ただし、入れ子のリポジトリは manager を使ったことがなく workspace にも属さないと daemon の経路（`readDaemonProjectRoutes`）に入らないので、その後に TUI などで人が見つけられない見込みです。TUI と Slack に届くかは測っていません。[#96](https://github.com/j5ik2o/takt/pull/96) の前は、外側のリポジトリの担当で扱っていました。 | [#247](https://github.com/j5ik2o/takt/issues/247) | `src/features/mcp/server.ts`、`src/infra/task/gitRepositoryDirectory.ts`、`src/infra/goals/standalone-inquiries.ts`、`src/features/daemon/projects.ts` |
| linked worktree を cwd にした質問が、元のリポジトリでなく worktree の保存先に入る | manager 以外のサーバーで、許可範囲に worktree 自身が入り、worktree が workspace に属さないときに起きます。元のリポジトリの質問は一覧に出ず、登録は worktree 自身の保存先に入ります。保存した質問は消えず、別の担当へ移ることもありません。登録の直後の Slack の通知は、daemon を通らずに送られます。ただし、worktree は manager を使ったことがなく workspace にも属さないと daemon の経路（`readDaemonProjectRoutes`）に入らないので、その後に TUI などで人が見つけられない見込みです。経路に無いことまでを測り、TUI と Slack に届くかは測っていません。 | [#247](https://github.com/j5ik2o/takt/issues/247) | `src/features/mcp/server.ts`、`src/infra/task/gitRepositoryDirectory.ts`、`src/features/daemon/projects.ts` |
| 大文字小文字の違う表記の cwd を拒む | MCP の道具に共通の cwd の確認（`assertCwdAllowedByMcpRoot`）は、cwd を `fs.realpathSync` で取り、表記を残したまま許可範囲と比べます。macOS で、引数の cwd のうち許可範囲に当たる部分の表記を実際と変えると、範囲の中の場所でも、共通の確認を通る道具が拒むことがあります。許可範囲より下の部分だけ表記が違うときは通ります。Windows で大文字小文字だけ違う別の場所を中と見る穴とは別のもので、そちらは #247 の設計の 9 で別の issue にしました。許可範囲は `process.cwd()` から取り、実際の表記になります。macOS の Node v24.22.3 で、`fs.realpathSync` が表記を残すことと、`process.cwd()` が実際の表記を返すことまでを確かめ、MCP では測っていません。 | [#247](https://github.com/j5ik2o/takt/issues/247) | `src/features/mcp/operations.ts`、`src/features/mcp/server.ts` |
| workspace のメンバーの場所が後から別の場所を指すと、担当がずれる | workspace に属すかは、登録したときのメンバーの文字列で決めます（`findWorkspaceForRepository`）。登録したメンバーの場所が後から範囲の中の別の場所へのリンクに替わると、その別の場所の Git の根からは workspace が見つからず、manager 以外のサーバーの単独の質問はリポジトリ単独の保存先に入ります。daemon は今の実パスで workspace を扱うので、担当と通知の行き先がずれます。#247 の直しの前からある差で、範囲の外には届きません。コードを読んだだけで、測っていません。 | [#247](https://github.com/j5ik2o/takt/issues/247) | `src/infra/config/global/workspaceRegistry.ts`、`src/features/manager/assignment.ts`、`src/features/daemon/projects.ts` |
| 登録元で絞る stdio の単独の質問では、読めない記録の理由がどこにも残らない | manager 以外の stdio の takt-mcp で、登録元で絞る単独の質問の一覧と取り下げは、読めない記録を応答に出さず、理由を `log.warn` に渡します（[#273](https://github.com/j5ik2o/takt/issues/273) の直し）。stdio の takt-mcp はロガーを初期化しないので、この警告は標準エラーにもファイルにも出ません。#273 の受け入れ条件にあるサーバー側の記録は、この直しでは満たしません。壊れた記録を直す手がかりが、takt-mcp の側には残りません。直すときは、MCP クライアントが受け取る標準エラーには出さず、本文や元のエラー文を含まない理由だけを、クライアントに渡らないサーバー側の保存先に残します。標準エラーに出すと、応答をそろえても、警告の有無とパスから、その UUID の記録があるかが分かるためです。全体の設定に `logging.debug: true` を書き、`TAKT_VERBOSE=true` で起動しても出ないことを、`512929bff` に直しを試しに当てた写しで確かめました。範囲の外には届きません。 | [#273](https://github.com/j5ik2o/takt/issues/273) | `src/app/mcp/index.ts`、`src/app/cli/initialization.ts`、`src/infra/goals/standalone-inquiries.ts`、`src/features/mcp/standaloneInquiryOperations.ts` |
| ワークフローの YAML の解析のエラーが、ファイルの行を応答に返す | ワークフローの YAML（`~/.takt/workflows` やプロジェクトのもの。ワークフローから参照する `provider_options` の別ファイルと companion の定義も含む）が壊れていると、yaml の解析のエラーがエラーの行を文に含めたまま、`takt_get_workflow` などの MCP の応答に出る見込みです。#247 の直しは `config.yaml` の解析のエラーだけから行を外します。ワークフローは鍵を書く場所ではないので中としました。コードを読んだだけで、測っていません。 | [#247](https://github.com/j5ik2o/takt/issues/247) | `src/infra/config/loaders/workflowFileLoader.ts`、`src/infra/config/loaders/workflowStepFragmentReader.ts`、`src/infra/config/loaders/workflowDiscovery.ts`、`src/infra/config/loaders/workflowProviderOptionsResolver.ts`、`src/infra/config/loaders/companionDefinitionLoader.ts` |

## 割り当てを失った goal タスクの setup の失敗

2026-11-29 の [#244](https://github.com/j5ik2o/takt/issues/244) の点検で見つけたものです。issue の列の「中1」などは #244 の中での番号です。行番号は統合ブランチの `274dbf02a` のものです。再現の結果と重さを決めた根拠は `docs/design/issue-244-claim-setup-failure-followup.md` にあります。

| 穴 | 起きること | issue | 関わるファイル |
|---|---|---|---|
| 保存の後にロックを解放できないと、その場の通知と終了フックが出ない | goal タスクを setup の失敗として保存した直後に `goal-execution.lock` の解放で失敗すると、`failGoalTaskSetup` が例外を返し、その場の通知と終了フックが出ません。印は残るので通知は daemon が出し直すはずですが（コードを読んだだけで、試験では確かめていません）、フックは出し直しの対象にありません。 | [#244](https://github.com/j5ik2o/takt/issues/244) 中1 | `src/infra/task/taskLifecycleService.ts:344–366`、`src/features/workerPool/builtinProjectRuntime.ts:175,196–200,249–251` |
| 確かめ直しで runtime.yaml を読めなくても、名前が戻ったときと同じ応答になる | ロックの中の確かめ直しで runtime.yaml の読み込みや構文解析に失敗しても、名前が戻ったときと同じ応答（builtin は `declined`、remote は割り当て無し）になります。 | [#244](https://github.com/j5ik2o/takt/issues/244) 中2 | `src/features/tasks/execute/runtimeAssignmentGuard.ts:29–33` |
| タスクの名前だけで照らし合わせるので、同じ名前の別の記録を failed にすることがある | setup の失敗の保存はタスクの名前だけで記録を照らし合わせます。最初に確かめた記録が同じ名前の別の記録（別のゴールのもの、別の worker の再試行の予約付きのもの）に替わっていると、そちらを failed にすることがあります。今の記録の条件は確かめ直すので、データは失いません。 | [#244](https://github.com/j5ik2o/takt/issues/244) 中3 | `src/infra/task/taskLifecycleService.ts:344–357`、`src/infra/task/remoteTaskLifecycle.ts:252–267`、`src/features/workerPool/builtinProjectRuntime.ts:231–251` |
| 理由の文を伏せる処理を、試験が直に確かめていない | 理由の文を伏せる処理（`sanitizeSensitiveText`）を #235 の R1〜R11 が直に確かめておらず、伏せる1行を外しても試験が落ちません。 | [#244](https://github.com/j5ik2o/takt/issues/244) 軽1 | `src/infra/task/taskLifecycleService.ts:358` |
| 割り当てを失ったタスクを1件ずつ failed にするので、読み書きが O(F×N) になる | 同じ割り当てを失った goal タスクを1件ずつ failed にします。キューの N 件のうち F 件がそれに当てはまると、`tasks.yaml` の読み書きが O(F×N) になります。 | [#244](https://github.com/j5ik2o/takt/issues/244) 軽2 | `src/infra/task/taskLifecycleService.ts:344–366`、`src/infra/task/store.ts:40–53` |

## 管理 SDK の照合

2026-11-29 の #245 の設計（`docs/design/issue-245-claude-sdk-preflight-integrity.md`）で見つけたものです。

| 穴 | 起きること | issue | 関わるファイル |
|---|---|---|---|
| 照合の対象外の依存モジュールは確かめない | 管理 SDK の照合が見るのは、インストールのときに `.ready.json` に記録したファイル（管理用のマニフェストに書いたパッケージの `package.json`、SDK のエントリー、claude-sdk と codex では CLI など）だけです。エントリーが読み込むほかのファイルが書き換わっても照合は通り、そのファイルは読み込みのときに評価されます。claude-sdk・codex・opencode・pi に共通で、本家の main からあります。 | なし（[#245](https://github.com/j5ik2o/takt/issues/245) の設計で範囲の外にしました） | `src/infra/managed-providers/package.ts`、`src/infra/managed-providers/loader.ts` |

## ゴールのタスクの再実行、Epic のメンバー、同じブランチの run

2026-11-29 に、統合ブランチの d5e61e070 で再現を確かめ、重さを中に下げた3件です。

| 穴 | 起きること | issue | 関わるファイル |
|---|---|---|---|
| 通知の書き込みに失敗したときに再実行すると、manager に完了が届かない | TAKT の再開の後に、最初に直す候補です。ゴールのタスクが終わったときに manager の受け箱への書き込みが失敗すると、`tasks.yaml` に出し直しの印（`completion_publication_pending`）が残り、daemon が後から出し直します。印が残っている間に `takt_requeue_goal_task`・`takt_retry_goal_task` や `takt list` から再実行すると、印と失敗した回の `completion` が消えます。daemon は出し直さず、失敗した回の完了は manager に届きません。再実行した回の完了は、通常どおり届きます。回復は run のディレクトリから手で行います。再実行した行の `source_run_slug` が指す、クローンの `.takt/runs/<slug>/` と `retry_note` に失敗の中身が残るので、人がそこから確かめます。MCP の操作の関数を直に呼んで再現し、MCP サーバーは通していません。 | [#227](https://github.com/j5ik2o/takt/issues/227) | `src/infra/task/taskRecordMutations.ts`、`src/infra/task/taskRetryService.ts`、`src/features/mcp/goalTaskRetryOperations.ts`、`src/infra/task/taskStateReader.ts` |
| repository manager でゴールを消す間に Epic のメンバー追加が割り込むと、消えたゴールへの参照が残る | repository manager の削除は、ロックを取らずに Epic の参照を確かめてから、ゴールを消します。人がゴールを消すターンが割り当てを読んだ後に、別の workspace manager がそのリポジトリを自分の workspace に入れ、参照の確認から削除までの間に `takt_add_epic_member` が同じゴールをメンバーに追加すると、削除も追加も成功します。Epic には消えたゴールへの参照が残り、`refreshEpicTargets` が失敗するようになります。`getEpic` と `listEpics` は読めます。回復は、`removeEpicMember` で参照を外します。MCP の道具では `takt_remove_epic_member` がこの関数を呼びます。本番の関数を直に呼んで再現し、manager の TUI と daemon のターンは通していません。 | [#78](https://github.com/j5ik2o/takt/issues/78) | `src/infra/goals/deletion.ts`、`src/infra/epics/service.ts`、`src/infra/epics/targets.ts`、`src/features/manager/conversationService.ts` |
| claim と `--pipeline` の経路で、同じ PR・ブランチを複数の run が重ねて操作できる | `claimNextTasks` は、同じブランチや PR 番号を持つ pending のタスクを照らし合わせずに取ります。照らし合わせるのは、`deduplicateActiveTargets` を渡した登録と、PR マージのタスクの作成と再実行だけです。`takt add --pr` で同じ PR のタスクを2件登録すると、並列数が2以上なら、2つの run が同じブランチで同時に動きます。`takt --pipeline` は実行のロックを取らないので、同じブランチの別の run と重なります。起きるのは作業の重複と、後から push する側の失敗です。TAKT の push はどれも force を付けないので、先に push した成果を上書きすることはありません。claim の重なりは、`tasks.yaml` を手で書いて `takt run --provider mock` で再現しました。`takt add --pr` と `--pipeline` の経路、push の失敗、force が無いことは、コードを読んだだけで、測っていません。ゴールのタスクはブランチも PR 番号も持たないので、この経路に入りません。 | [#139](https://github.com/j5ik2o/takt/issues/139) | `src/infra/task/taskLifecycleService.ts`、`src/infra/task/activeTaskTarget.ts`、`src/features/tasks/add/index.ts`、`src/features/pipeline/`、`src/infra/task/project-execution-lock.ts` |

## マージの workflow の CI の回復の証拠（#256）

2026-11-29 の [#256](https://github.com/j5ik2o/takt/issues/256) の設計（`docs/design/issue-256-ci-recovery-evidence.md`）で、後退を塞ぐ直しの外に置いたものと、直しが確かめていない前提です。行番号は統合ブランチの 54b2f0c13 のもので、512929bff と同じです。

| 穴 | 起きること | issue | 関わるファイル |
|---|---|---|---|
| 開始前の取り消しだけの失敗を、外部要因と判断しても再実行しない | #256 の直しは、ログ本文の無い失敗 job をいつも証拠不足にします。`cancelled` で `steps` が空の job も、ログが空なら `unavailable` に入り、`complete` が false になります。失敗 job がすべて開始前の取り消しなら、調査が外部要因と判断しても `refresh_ci` は `ci_stopped` で止まり、再実行しません。前の版（f6c0d505b）も同じく止めていました。今の先端は、配布する YAML でも、旧コピーと先端の頃のコピーでも再実行できるので、今の動きからは後退です。止めるのはシステムの側なので、YAML を写し直しても戻りません。開始前と確かめられたときだけ除外する判定は、別の issue で入れ直します。 | [#256](https://github.com/j5ik2o/takt/issues/256)（判定を戻す作業は別の issue） | `src/infra/github/pr-ci.ts:203–206`、`src/infra/workflow/system/ci-failure-evidence.ts:54–57`、`src/infra/workflow/system/system-pr-ci.ts:147` |
| 開始前の取り消しが隣にあると、診断できる失敗も修正に進まない | 同じく、開始前の取り消しに見える job のログが空なら、同じ run にログのある失敗 job があっても `complete` が false になり、欠陥と判断されても修正に進みません。45a55b83b が通した形（`pr-status.test.ts:452`）です。前の版も同じく止めていました。今の先端からは後退です。 | [#256](https://github.com/j5ik2o/takt/issues/256)（判定を戻す作業は別の issue） | `src/infra/github/pr-ci.ts:203–206`、`src/infra/workflow/system/ci-failure-evidence.ts:54–57` |
| fail-fast で取り消された兄弟の job があると、診断できる失敗も修正に進まない（#126 が戻る） | 同じく、実行の途中で fail-fast に取り消された job のログが空なら、注釈と時刻が fail-fast を示し、兄弟の失敗 job にログがあっても、`complete` が false になります。PR #158 が #126 で直した形（`pr-status.test.ts:487,510,525`、`system-pr-status.test.ts:434`、`it-merge-workflow-execution.test.ts:1488` の入力）は、また `ci_stopped` で止まります。前の版も同じく止めていました。取り消された job の `--log-failed` に本文があれば、今と同じくそのログを証拠にします。 | [#126](https://github.com/j5ik2o/takt/issues/126)、[#256](https://github.com/j5ik2o/takt/issues/256)（判定を戻す作業は別の issue） | `src/infra/github/pr-ci.ts:69–87,224–245,282–292`、`src/infra/workflow/system/ci-failure-evidence.ts:58`、`src/infra/workflow/system/system-pr-ci.ts:148` |
| CI の回復の途中から再開すると、保存した証拠を使わずに止まる。`push_ci_fix` からの再開は止めない | #256 の直しは、再開で結果を戻すときに、`pr_ci_failure` の結果を `complete: false` の値に置き換えます。保存した値をどの版が作ったかは問いません。`refresh_ci` から再開すると `ci_stopped` で止まります。`rerun_ci` から再開すると再実行を拒んで集め直しますが、拒んだ回も `rerunCount` に数えるので、その後の `refresh_ci` で止まります。続けるには run を最初からやり直します。`fix_ci`・`review_ci_fix` から再開したときに止まるのは、指示の facet が `complete=false` を証拠不足と読むからで、システムの関所ではありません。`push_ci_fix` から再開すると、前の実行でレビューが承認した修正をそのまま push します。 | [#256](https://github.com/j5ik2o/takt/issues/256) | `src/core/workflow/run/workflow-results.ts:66–72`、`src/core/workflow/system/pr-ci.ts` |
| run の job 一覧から job が欠けると、その job の欠けに気づかない | #256 の直しは、`gh run view --json jobs` が返した run の失敗 job をすべて読み、どの check も指さない job も証拠に入れます。一覧から job が丸ごと欠けると、その job は読まれず、ログの欠けも記録されません。前の版も同じ一覧に頼っていたので後退ではありません。job の多い run（100件を超えるもの）で一覧が全部返るかは確かめていません。 | [#256](https://github.com/j5ik2o/takt/issues/256) | `src/infra/github/pr-ci.ts:119–129,186–193` |

## 秘密の伏せの作り直しで残る記憶の上限（#283 の族）

2026-11-30 の秘密の伏せの作り直しの設計（`docs/design/redaction-rewrite.md` の 13 節）で、見られないものとして書いた穴です。`streamBound` は作り直しの本番（設計の 12 節の PR 4）で足す入れ物で、今の src にはありません。この行は PR 4 が入った後の形を書いています。設計の 13 節の元帥の条件 2（見られないものを1行で書く）を受けて、設計の PR（PR 1）で台帳に置きました。PR 4 を入れないと決めたときや、設計が変わってこの形にならないときは、その変更でこの行を消すか直します。

| 穴 | 起きること | issue | 関わるファイル |
|---|---|---|---|
| 流れが見つけた値のうち、3つ目の入れ物に持てないものは `sensitiveValues` に入らない | 伏せの流れが見つけた値のうち、3つ目の入れ物（`streamBound`、1,024 個・1 MiB、1つの値は 16 KiB まで）に持てないもの（満杯になった後の値と、16 KiB を超える値）は `sensitiveValues` に入らない（#283 の族。値の多い出力で起き、json の 2,100 行では見つけた 8,401 個のうち 6,353 個を持たない。数 KiB の値が並ぶと、数より先にバイトの上限に届く）。持てない値が出たことは `streamBound.hasUntrackedValues` が真になることで分かる（`streamBound.exhausted` は、16 KiB を超える値とバイトの上限に先に届く形では偽のまま）。 | [#283](https://github.com/j5ik2o/takt/issues/283) | `src/shared/utils/sensitive-value.ts`、`src/shared/utils/sensitive-stream.ts` |
