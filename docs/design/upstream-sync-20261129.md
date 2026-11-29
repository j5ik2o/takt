# 上流 main の取り込み（2026-11-29）: 状態遷移と保存データに触れる競合の解き方

本家 nrslib/takt の main（`1b1e6bb7c`）を、フォークの統合ブランチ integration/takt-mcp（`52dddcbd3`）に取り込んだ。共通の祖先は `a1794751a`。取り込んだのは次の6コミットで、競合は13ファイルに出た。

| コミット | PR |
|---|---|
| `fe70434b6` director を Issue #1673 の方針に合わせて仕上げる | https://github.com/nrslib/takt/pull/2099 |
| `110d15805` 報告前のコマンド品質ゲートを設定で完結させる | https://github.com/nrslib/takt/pull/2116 |
| `4163911b6` director の TUI にターンの状態とツールの動きを出す | https://github.com/nrslib/takt/pull/2117 |
| `187c867c4` manager の返事を次の会話へ渡す | https://github.com/nrslib/takt/pull/2118 |
| `9db890f90` daemon の project 設定で YAML の別名を受け付ける | https://github.com/nrslib/takt/pull/2119 |
| `1b1e6bb7c` 監視イベントではゴールの登録案を返さない | https://github.com/nrslib/takt/pull/2120 |

取り込みの決まりの規則4（状態遷移）と規則5（保存済みのデータ・守りの仕組み）に当たるのは、次の3系統である。どれも、本家の直しとフォークの直しの両方を残した。

## 系統A: ゴール登録の予約と回復

対象は `src/infra/goals/service.ts` の `createGoal`・`registerReservedGoal`・`reverifyReservedGoal`・`recoverReservedGoal`・`createRegisteredGoal` と、`src/features/manager/conversationService.ts` の `approve_summary` の処理である。

### 両側の直し

本家（#2099）は、director から登録したゴールを見分けるために、ゴールの記録に `creationOrigin`（`manager` か `director`）、`directorProposal`（登録案を出した director の会話とリビジョン）、`questionRoute`（質問の宛先の既定）を足した。予約を出し直すときの照合にも `creationOrigin` と `directorProposal` を加え、違えば `Reserved goal conflicts with the approved proposal` で止める。会話の側では、`assignment.kind === 'daemon'`（director）の承認を `resolveAssignedProjectRoot` で確かめ、登録を `realpath` した場所で、manager のライフサイクルロック（`withManagerLifecycleLock`）の中で行う。

フォーク（https://github.com/j5ik2o/takt/issues/84）は、登録の前に仕様の形式検証を走らせ、その結果を `registrationVerification` に残す。保存済みのゴールの検証が通っていなければ、ふつうの承認（`registerReservedGoal`）では登録を確定させず、人が `reverifyRegistration` を付けて頼んだときだけ `reverifyReservedGoal` が検証をやり直す。照合（`assertMatchingReservation`）は、登録イベントが届いたかを確かめる前と後で2回行う。

### 合わせ方

`recoverReservedGoal`（フォーク）が受け取る入力を `reservedGoalInputSchema`（本家）で検証するようにし、`registerReservedGoal` と `reverifyReservedGoal` の両方がこの形の入力を受け取る。照合の条件は本家のもの（`creationOrigin`・`directorProposal` を含む）を `assertMatchingReservation` に入れ、フォークの2回の照合の両方で使うようにした。ゴールを新しく作る処理は本家の `createRegisteredGoal` にそろえ、その中にフォークの登録前の検証を残した。会話の側では、フォークの「予約が無いのに再検証を頼んだら `invalid_input`」の確認を先に置き、そのあとに本家の director の承認の確認を置いた。登録の呼び出しは本家の形（`realpath`・ロック・`creationOrigin` の付与）にし、呼ぶ関数だけをフォークの形（`reverifyRegistration` で `reverifyReservedGoal` と `registerReservedGoal` を選ぶ）にした。

### 試験が両方を守っていること

手で合わせた行を1つずつ元に戻し、試験が落ちることを確かめた。

| 戻した行 | 落ちた試験 |
|---|---|
| 照合の `directorProposal` の条件 | `it-conversation-goal-registration.test.ts` の「rejects a different approved director revision when reusing a reserved goal」 |
| 予約の無い再検証の拒否 | `manager-conversation-turn-service.test.ts` の「rejects a re-verification request without a reservation before touching the goal」 |
| `reverifyReservedGoal` の選択 | 同じファイルの「re-verifies a reserved registration only when the approval asks for it」ほか1件 |
| director の `creationOrigin` の付与 | 同じファイル1件、`it-conversation-goal-registration.test.ts` と `it-daemon-director-slack-proposal.test.ts` で計10件 |
| ライフサイクルロック | 同じファイル1件、`it-director-manager-concurrency.test.ts` で7件 |
| 登録前の形式検証 | `goal-service.test.ts` で15件 |

照合の `creationOrigin` の条件だけは、戻しても、単体の全体と `director-foundation.integration.test.ts`・`it-conversation-goal-registration.test.ts`・`it-daemon-director-slack-proposal.test.ts` で落ちる試験が無かった。コードを読むかぎり、`createRegisteredGoal` は `creationOrigin` が `director` のときだけ `directorProposal` を書くので、このコードで作ったゴールなら、起点の違いは `directorProposal` の条件で止まる。手で書き換えたゴールでは、この条件だけが止める。本家のコードのままで、手は入れていない。

### Quint の判断

`specs/quint/goal-registration-recovery/` のモデルの6つの不変条件は、取り込んだ後のコードにもそのまま当たると判断し、モデルは変えなかった。本家が足したのは、状態を変える前に投げる照合の条件と、モデルの外にあるロックである。照合の条件が増えても、`conflicts` で止まる場合が増えるだけで、予約・ゴール・ブランチ・`registered` イベント・検証の記録の動き方は変わらない。ロックは、同じリポジトリについて、director が manager を用意する・解任する処理、ワークスペースの変更、ゴールの作成を一つずつ行わせるもので、モデルの README が「他の会話や道具からの書き込みはモデルに入れていない」と書いている部分に当たる。

ただし、不変条件 `interruptedVerificationRecoverable`（検証の途中で止まった予約にも、受け付けられる命令がある）が画面から使えるのは manager の TUI だけである。コードを読むかぎり、会話サービスは director の承認でも `reverifyRegistration` を受け付けるが、本家の `DirectorView.tsx` と Slack の承認ボタンは、この指定を付けて送らない。director の承認で登録した予約の検証が途中で止まると、director の画面からは再検証を頼めない。今回の取り込みでは直していない。

もう1点、フォークの登録前の検証が、本家のライフサイクルロックの中で走るようになった。コードを読むかぎり、このロックの取得待ちは5秒で打ち切られる（`src/infra/daemon/fileLocks.ts`）。検証に5秒より長くかかると、その間に同じリポジトリについて頼まれた manager の用意・解任、ワークスペースの変更、MCP からのゴール作成は、ロックを取れずに失敗する。データは壊れない。どちらも、`verifyOnRegister` を有効にした director の承認を流す試験は無く、動かしては確かめていない。

## 系統B: 単独の問い合わせファイルの読み取り

対象は `src/infra/goals/inquiry-files.ts` の `parseInquiryFile` と、それを呼ぶ `src/infra/daemon/persistedFiles.ts` の `readInquiryWithPath`、`src/features/daemon/conversationProjection.ts`、`src/features/daemon/watchers/state.ts` の `readWatchInquiries` である。保存済みのデータの読み方なので、規則5に当たる。

本家（#2099）は、ゴールの質問の宛先に `director` を足し、ゴールに属さない単独の問い合わせは人に宛てたものに限った。このために `StandaloneInquirySchema`（宛先が `human` でなければ拒み、読み出しでは `questionType` を取り除く）を足し、単独の問い合わせを読む場所の `GoalQuestionSchema.parse` を置き換えた。

フォーク（https://github.com/j5ik2o/takt/issues/107 と https://github.com/j5ik2o/takt/issues/131）は、読めない問い合わせファイルが1件あっても監視と会話の読み取りを止めないよう、読み取りを `parseInquiryFile` にまとめ、読めない1件は診断を残して飛ばす。本家の置き換え先の行は、このまとめで無くなっていた。

`parseInquiryFile` の中のスキーマを `StandaloneInquirySchema` に替え、呼び出し側はフォークのままにした。これで、宛先が `director` の単独の問い合わせは「読めない1件」として飛ばされ、理由（`Standalone inquiries must be addressed to a human`）だけが診断に出る。

この合わせ方で、本家の新しい試験1件の期待がフォークの #107 とぶつかった。`daemon-watch-goals.integration.test.ts` の「reports unsupported standalone recipients before emitting a human inquiry or a display record」は、会話のスナップショットの読み取りが例外で終わることを期待していた。#107 はこの例外をやめるための直しなので、本家の直しが同じ不具合をより強く直したとは言えず、規則1によりフォーク側を残した。試験は、例外の代わりに、そのファイルの診断がちょうど1件出ることを確かめる形に書き換えた。エラーの通知が1回だけであること、人への通知が出ないこと、問い合わせとして表示されないことの確認は、元のまま残している。`parseInquiryFile` を `GoalQuestionSchema` に戻すとこの試験が落ち、会話の読み取りを例外に戻すとこの試験と `manager-conversation-sequential-reads.integration.test.ts` の2件が落ちる。

## 系統C: イベントストアの索引

対象は `src/infra/daemon/eventStore.ts` の `FileEventStore` で、保存済みのイベントの索引なので規則5に当たる。競合は import の1行だけで、残りは自動でマージされた。

本家（#2118）は、director が manager に任せた依頼と `/clear` を `directorContext` に索引し、`readDirectorManagerReplies` で manager の返事を次の会話へ渡す。あわせて、索引からファイルを外す処理を `forget(path)` にまとめた。フォークは、決着したターンの読み取り結果を `settledTurns` に持ち、ファイルの印（inode・更新時刻・大きさ）で読み直しを省く。

マージ後の `forget` は、`knownFiles`・`settledTurns`・`ids`・`requests`・`sequences`・`directorContext`・`byConversation` のすべてから外す。`refresh` は、消えたファイルを `forget` で外してから新しいファイルを索引する。`forget` から `settledTurns` と `directorContext` の後始末をそれぞれ外しても、`daemon-storage.integration.test.ts` の試験は落ちなかった。外し忘れても、`readTurns` がファイルの印を、`directorReplyPaths` がファイルの有無を読むたびに確かめるので、古い値は返らない。

## 規則4・5 の外の競合

`tsconfig.tests.json` は両側の試験を足した。`ManagerView.tsx` は、本家がツールの表示を `tools` にまとめた形に、フォークの再検証の選択肢（`reverify`）を渡した。試験の3ファイル（`goal-service.test.ts`、`manager-conversation-turn-service.test.ts`、`standalone-inquiries.test.ts`）は、両側の差し替え（モック）と import を合わせた。`daemon-storage.integration.test.ts` の `settle` は、本家が結果の種類を引数に取る形にしたので、その引数を省いたときは `interrupted` にして、フォークの呼び出しをそのまま使えるようにした。`daemon-watch-goals.integration.test.ts` は、両側が同じ import を足していたので1つにした。
