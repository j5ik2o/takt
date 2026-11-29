# 見つけた穴の台帳

見つけたものの、今は直していない中くらいと軽い穴を、1件1行で書いておく台帳です。直すのは、その箇所を次に触るときです。直したら、同じ変更でこの台帳の行を消します。

## ゴールの登録とライフサイクルロック

2026-11-29 の本家 main の取り込み（[#248](https://github.com/j5ik2o/takt/pull/248)）で見つけたものです。

| 穴 | 起きること | issue | 関わるファイル |
|---|---|---|---|
| 形式検証がライフサイクルロックの中で走る | `manager.verify_on_register` を有効にしたときだけ起きます。検証が長いと、同じリポジトリの manager を外す操作（fire）とゴールの作成が、ロックを取れずに5秒で失敗します。 | [#249](https://github.com/j5ik2o/takt/issues/249) | `src/features/manager/conversationService.ts`、`src/features/mcp/goalOperations.ts`、`src/infra/goals/service.ts`、`src/infra/goals/registrationVerification.ts`、`src/features/director/managerLifecycle.ts`、`src/infra/daemon/fileLocks.ts` |
| 検証中に所属が変わると、古い manager の提案のまま登録する | director の承認で登録の検証が走っている間に、対象のリポジトリをワークスペースに追加すると、ゴールは保存されますが、承認の記録にはリポジトリ単独のときの manager ID が残ります。登録を済ませた提案をもう一度承認したときも、ゴールを読む前に古い manager の解決で止まります。 | [#251](https://github.com/j5ik2o/takt/issues/251) | `src/features/manager/conversationService.ts`、`src/features/director/managers.ts`、`src/infra/config/global/workspaceRegistry.ts` |
| ゴール作成の Git の処理がロックの中で走る | 検証を無効にしていても起きます。開始ブランチを省くと、ロックの中で `git fetch origin` が最大30秒走ります。partial clone では `rev-parse` が手元に無い commit を remote から取りに行き、`update-ref` は `reference-transaction` hook を呼びます。`rev-parse` と `update-ref` には期限がありません。fetch だけを7.2秒待たせて測ると、manager を外す操作が5,003ms で失敗しました。登録をロックで包む処理は今回の取り込みで入ったので、検証が無効でも取り込みによる後退です。 | [#249](https://github.com/j5ik2o/takt/issues/249) | `src/infra/goals/git.ts`、`src/infra/goals/service.ts`、`src/features/manager/conversationService.ts`、`src/features/mcp/goalOperations.ts` |
| director の画面から、保存済みのゴールの再検証を頼めない | 保存済みで検証に合格していないゴールの予約は、再検証つきの承認でしか進みません。その操作は manager の TUI にしかなく、director の TUI と Slack は通常の承認と取り下げしか送れないので、director の会話の予約は止まったままになります。検証を有効にしたときと、以前のリリースが残した予約で起きます。 | [#251](https://github.com/j5ik2o/takt/issues/251) | `src/features/director/DirectorView.tsx`、`src/features/director/slackConversationPort.ts`、`src/features/manager/conversationService.ts`、`src/features/manager/ManagerView.tsx` |
| 承認した manager を外すか所属が変わると、ゴールやブランチを残した予約が director の会話を止める | 保存済みのゴールかゴールブランチを持つ予約は、承認の失敗や中断のあとも残ります。そのあとで承認した manager を外す（未完了のゴールが無ければ外せます）か、リポジトリをワークスペースへ移すと、再承認は古い manager を解決できずに失敗し、取り下げと次のメッセージは `registration_recovery` で拒まれます。同じ manager を用意し直すか、所属を戻すまで、会話を先へ進められません。 | [#249](https://github.com/j5ik2o/takt/issues/249)、[#251](https://github.com/j5ik2o/takt/issues/251) | `src/features/manager/conversationService.ts`、`src/features/director/managers.ts`、`src/features/director/managerLifecycle.ts`、`src/infra/goals/activity.ts` |

## 単独の質問の担当（#247）

2026-11-29 の [#247](https://github.com/j5ik2o/takt/issues/247) の設計（`docs/design/issue-247-standalone-question-scope.md`）で、許可範囲の中で起きるので中とした穴です。許可範囲の外に届く穴は、同じ issue で直します。

| 穴 | 起きること | issue | 関わるファイル |
|---|---|---|---|
| 入れ子のリポジトリを cwd にすると、外側のリポジトリの質問を扱えない | リポジトリの根で起動した manager 以外のサーバーで、根の中の入れ子のリポジトリ（サブモジュールも同じ形の見込み）を cwd にすると、外側のリポジトリの質問の一覧と取り下げが通らなくなります。登録は入れ子のリポジトリの保存先に入ります。[#96](https://github.com/j5ik2o/takt/pull/96) の前は、外側のリポジトリの担当で扱っていました。 | [#247](https://github.com/j5ik2o/takt/issues/247) | `src/features/mcp/server.ts`、`src/infra/task/gitRepositoryDirectory.ts`、`src/infra/goals/standalone-inquiries.ts` |
| linked worktree を cwd にした質問が、元のリポジトリでなく worktree の保存先に入る | 元のリポジトリの質問は一覧に出ず、登録は worktree の保存先に入ります。worktree は daemon の経路（`readDaemonProjectRoutes`）に無いので、manager を使っておらず workspace にも属さない worktree の質問は、daemon から人に届かない見込みです。入れ子のリポジトリの保存先も同じです。 | [#247](https://github.com/j5ik2o/takt/issues/247) | `src/features/mcp/server.ts`、`src/infra/task/gitRepositoryDirectory.ts`、`src/features/daemon/projects.ts` |
| 設定を読めないと、単独の質問の登録はエラーを返すが質問は残る | 通知のための `.takt/config.yaml` の読み込みは保存の後なので、設定が壊れていると、登録はエラーを返しても質問は保存されます。エラーを見て登録し直すと、同じ質問が重なります。本家の main にもあります。 | [#247](https://github.com/j5ik2o/takt/issues/247) | `src/features/mcp/standaloneInquiryOperations.ts`、`src/features/manager/notifications.ts` |
