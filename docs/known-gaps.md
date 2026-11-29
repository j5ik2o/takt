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

## 作業用クローンの削除の族（#284）

2026-11-29 の作業用クローンの削除の族の設計（`docs/design/clone-deletion-family.md`）で、関所の外に残した道と、直した後に残る中くらいと軽い穴です。行番号は統合ブランチの `54b2f0c13` のものです。遠隔の worker（#271）と Web UI（#282）の行は重い穴ですが、設計の PR-2・PR-3 が入るまでの間だけ残るので、ここに並べました。それぞれの PR で行を消します。

| 穴 | 起きること | issue | 関わるファイル |
|---|---|---|---|
| 遠隔の worker が、作業場所を中身ごと消す（PR-2 まで） | `takt_remove_goal_task` で遠隔に割り当てたタスクを外すと、worker が `worker-executions/<id>` を中身を確かめずに再帰で消してから ack します。PR-1 の後も変わりません。 | [#271](https://github.com/j5ik2o/takt/issues/271) | `src/features/workerPool/remoteTaskExecutor.ts:31–35`、`src/features/workerPool/remoteWorkerRuntime.ts:76–82,205–212` |
| Web UI の delete と merge が、クローンと中央の run のレポートを消す（PR-3 まで） | Web UI で中央実行したタスクを delete か merge すると、中央の置き場のクローンと `runs/<runId>/` を消します。PR-1 の後も変わりません。 | [#282](https://github.com/j5ik2o/takt/issues/282) | `src/features/web-ui/task-actions.ts:545–566`、`src/infra/task/centralStateRepository.ts:1748–1779` |
| 明示の false で消すとき、終了フックがクローンを読んでいる途中でも消せる | `preserve_goal_worktree: false` を書いたプロジェクトでだけ起きます。関所は所有と境界を確かめますが、終了フックが動いているかを示す印が無いので、フックの途中で消せます。既定の設定では取り込みで消さないので起きません。 | [#230](https://github.com/j5ik2o/takt/issues/230) | `src/features/tasks/execute/taskFinishHook.ts`、`src/infra/task/clone.ts` |
| 明示の false で、確かめてから消すまでの間に、別のプロセスが meta や記録を書き換えられる | 関所は1回の同期の呼び出しで確かめて消しますが、別のプロセスの書き込みとは錠を取りません。間で meta が書き換わったときは meta を外しませんが、ディレクトリはもう消えています。 | [#281](https://github.com/j5ik2o/takt/issues/281) | `src/infra/task/clone.ts`、`src/infra/task/clone-meta.ts` |
| 準備が済む前に止まった PR のクローンを作り直すとき、stash を見ずに消す | PR のマージ用のタスクの準備が途中で止まった後の実行で、変更・ignore されたファイル・`MERGE_HEAD`・手元のコミットが無ければ、クローンを消して作り直します。stash と HEAD 以外の ref は見ません。 | なし | `src/features/merge/index.ts:296–325` |
| 再実行の準備が、クローンの `.takt` にだけある資源と品質ゲートの記録を消す | `sync_project_local_takt_on_retry`（既定 true）で、プロジェクトに無い `workflows`・`facets`・`steps`・`quality-gates` の資源をクローンから消します。`quality-gates/logs` も消えます。 | なし | `src/features/tasks/taskRetryPreparation.ts:82–91`、`src/infra/task/projectLocalTaktSync.ts:45,331–365` |
| Caccia の一時のクローンは、エージェントの出力ごと消す | OS の一時ディレクトリに作ったクローンを、PR へ push した後に消します。ignore された出力は残りません。 | なし | `src/features/caccia/index.ts:46–90,334–383` |
| 残したクローンと中央の run が、手で消すまで増え続ける | 取り込み、片付けの道具、`takt list`、PR のマージ用のタスクの成功のどれでもクローンを消さなくなるので、置き場がふくらみます。安全に消す道は別の issue で決めます。 | [#279](https://github.com/j5ik2o/takt/issues/279) | `src/infra/task/clone.ts` |
| 再帰の削除の lint に見えない形がある | `src/__tests__/`、シェルの手順、エージェントが Bash で打つ `rm -rf`、rename で外へ移してから消す形、Git の削除（`git clean` など）、許可したファイルの中の汎用の削除の関数は報告されません。 | [#284](https://github.com/j5ik2o/takt/issues/284) | `scripts/recursive-removal-lint-rules.mjs`、`eslint.config.js` |
