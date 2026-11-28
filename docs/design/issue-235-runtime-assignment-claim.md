# #235 の設計：runtime の割り当ての名前が後で消えたとき、claim で setup の失敗として記録する

- issue: https://github.com/j5ik2o/takt/issues/235
- 後退を入れた直し：[#207](https://github.com/j5ik2o/takt/issues/207) の直し（[#193](https://github.com/j5ik2o/takt/pull/193) で統合ブランチに入った）。`remoteExecutionInput.ts:78` で、割り当てを `withTaskRuntimeAssignment` の中で解決するようにした
- 材料：本家へのドラフト PR の準備（A1）の報告 `~/.orca/bots/takt/memory/handoff/upstream-drafts/A1-207.md`
- Quint: `specs/quint/runtime-assignment-claim/`
- 木：統合ブランチ integration/takt-mcp の 4ad87f64e。行番号はこの木のもの。issue とタスク文の `remoteTaskLifecycle.ts:236`・`:238` は本家の行で、この木では `:263`（`prepareInput`）・`:266`（running を書く `store.update`）に当たる

## 結論

ゴールタスクの claim で、名前の解決が、タスクに保存した名前についての `RuntimeAssignmentSelectionError` を投げたら、そのタスクを setup の失敗として記録して止める。remote の claim（`prepareInput`）と、daemon の builtin worker（`checkQueuedTaskProviders`）の両方でそうする。記録の形と通知の仕方は、読めない内容（`unreadable`）と `takt run` の setup の失敗と同じにする。印を付け、`publishSetupFailure` で通知し、終了フックを呼ぶ。

先に確かめる形（claim の初めに `runtimeAssignmentUnavailableReason` を呼ぶ形）は採らない。確かめてから解決するまでの間に名前が消えると、今と同じ壊れ方が 1 回起きる。builtin ではそのたびに project host が止まる（Quint の `precheck`）。

## 1. 今の動き

### 割り当てを選ぶ所

`withTaskRuntimeAssignment`・`withTaskSaveRuntimeAssignment`・`RuntimeAssignmentSelectionError` を `src` で grep して洗い出した（試験は除く）。

| 所 | いつ | 名前が runtime.yaml に無いとき | runtime.yaml が無いとき |
|---|---|---|---|
| 保存（`enqueuedTaskFile.ts:68`、MCP の再試行 `goalTaskRetryOperations.ts:120`） | キューに積むとき | `validateTaskRuntimeAssignmentForSave` が投げ、保存しない | 同じ |
| `takt run` の claim（`claimTasks.ts:51-58` → `taskLifecycleService.ts:426-432`） | ゴールタスクを claim するとき | `createRuntimeAssignmentSetupGuard` が理由を返し、setup の失敗（failed、印あり）として書いて `publishSetupFailure` で知らせる | 同じ |
| `takt run` の preflight（`providerPreflight.ts:79-85`、`runAllTasks.ts:78`） | claim の前 | ゴールタスクは飛ばして claim の判定に任せる。ゴールの無いタスクは投げて run が止まる | 同じ |
| daemon の builtin worker（`builtinProjectRuntime.ts:238` → `providerPreflight.ts:49-54`） | `startTask` の preflight | 投げて `preparationFailed`（`:239-242`・`:185-188`）。タスクは pending のまま、記録も通知も無い。実行中・開始中のタスクが無くなると `failed` を呼び（`:290-294`）、子のプロセスが止まる（`app/worker-pool-project/index.ts:12`） | 同じ |
| 実行（`taskExecution.ts:126`） | builtin と `takt run` の、claim の後 | 投げ、通常の完了として failed に記録して知らせる。builtin は下の使い捨ての試験の 3 で確かめた。`takt run` は同じ関数を通るとコードから読んだだけで、流していない | 同じ |
| remote の claim（`remoteTaskLifecycle.ts:263` → `remoteExecutionInput.ts:78`） | daemon が remote worker の pull に答えるとき | 投げる。running を書く `store.update`（`:266`）と `git push`（`:264`）より前なので、タスクは pending のまま、記録も通知も無い | 同じ |
| remote のタスクのプロセス（`remoteTaskProcess.ts:65`） | worker の上での実行 | 名前を解決し直さない。daemon が入力に書いた解決の結果だけを使う | 同じ |

manager の割り当ての選択（`features/manager/runtimeAssignmentSelection.ts`）は manager 自身の会話の割り当てで、タスクの割り当てとは別なので外した。

remote の claim が投げた後は、`remoteWorkerRuntime.ts:298-301` が `dispatcher.decline` してから投げ直す。pull を受けたその場で答える経路（`:191-193`）では、例外が `remoteTransport.ts:92` の `sink.fail` まで上がり、その worker の接続が切れる。待っていた pull に答え直す経路（`:120-133`）でも `failConnection` で切れる。次の pull で同じタスクが選ばれれば、また同じく失敗する。ここはコードを読んだだけで、daemon と worker を動かしては確かめていない。

### 使い捨ての試験で確かめたこと

scratchpad に 4ad87f64e の作業ツリーを別に作り、`src/__tests__/` に使い捨ての試験を置いて流した（コミットしていない）。runtime.yaml の割り当ては `keep` だけで、プロジェクトの config.yaml に `provider` は書いていない。

1. 本物の `BuiltinProjectRuntime` で `start` と `remote({ kind: 'claim' })` を 2 回ずつ流した（実行だけモックした）。

| 場合 | builtin の `start`（1 回目・2 回目） | remote の claim（1 回目・2 回目） |
|---|---|---|
| 割り当て `vanished`（runtime.yaml に無い名前） | 2 回とも `preparation_failed`（`Cannot select runtime assignment "vanished". Available assignments: keep.`）。pending、通知 0、`failed` が 1 回呼ばれた | 2 回とも `RuntimeAssignmentSelectionError` で reject。pending、通知 0、`remote-executions` は作られない |
| 割り当て `keep`、runtime.yaml を消した | 2 回とも `preparation_failed`（`... "keep". No assignments are defined.`）。ほかは上と同じ | 2 回とも同じく reject（`No assignments are defined.`）。ほかは上と同じ |
| 割り当て `keep`（対照） | `started`、running | 1 回目は割り当てを返して running。2 回目は `null` |

builtin の 2 回目は、1 回目で立った `preparationFailure` をそのまま返している。daemon の中では、`failed` で子のプロセスが止まり、次の dispatch で host が作り直されて同じことが起きる。これはコードから読んだことで、daemon を動かしては確かめていない。

2. `runtime-assignment-missing-goal-task.integration.test.ts`（`takt run` の経路の既存の IT）を流し、6 件すべて通った。ゴールタスクは setup の失敗になり、通知が 1 回出る。

3. builtin で preflight を通った後に名前が消える形を、preflight をモックして流した。`start` は `started` を返し、タスクは failed（`failure.error` は `Cannot select runtime assignment "vanished". ...`、`completion.workflowResult` は `error`）、通知は 1 回、`finished` が呼ばれ、`failed` は呼ばれなかった。claim の後の失敗は今もきちんと記録される。

4. 本物の `checkQueuedTaskProviders` と `prepareRemoteExecutionInput` を直接呼んだ。名前が無いときも runtime.yaml が無いときも、投げた例外は `RuntimeAssignmentSelectionError` のインスタンスで、`assignmentName` はタスクの `runtime_assignment` と同じだった。途中で包み直されないので、2 節の判定がそのまま使える。

壊れているのは daemon の中の 2 つの claim（builtin の `startTask` と remote の claim）である。`takt run` は直っている。builtin の壊れ方は #207 の後退ではなく前からあるが、同じ原因で、remote より重い（project host が止まる）。

## 2. 直し方

### 判定：投げた例外で見分ける

名前の解決が投げた例外が `RuntimeAssignmentSelectionError` で、`error.assignmentName` がタスクの `runtime_assignment` と同じなら、「このタスクの割り当てを選べない」とする。この判定は `runtimeAssignmentUnavailableReason`（`runtimeAssignmentGuard.ts:18-36`）と同じ条件である。daemon を `--runtime-assignment` 付きで起動したときは、解決に使うのは起動時の名前なので、タスクの名前の例外は出ない。名前は定義済みで provider の節が使えない場合（`loader.ts:284-288`）も同じ例外で、同じく扱う。

判定し直す `runtimeAssignmentUnavailableReason` は、`getProjectConfigDir(cwd)` の runtime.yaml を読む。builtin の preflight も、再利用の作業ツリーで `execCwd` を渡すときを含めて、`projectCwd` の runtime.yaml で解決する（`provider-environment.ts:581-584`）。remote の `prepareRemoteExecutionInput` も同じ（`remoteExecutionInput.ts:78`）。投げた解決と判定し直しは同じファイルを読むので、判定し直しが「選べる」と答えるのは、runtime.yaml が本当に戻ったときだけである。

先に `runtimeAssignmentUnavailableReason` で確かめる形を採らないのは、次の 3 つの理由による。

- 確かめた後、解決する前に名前が消えると、今と同じく pending のまま返り、builtin では host が止まる。Quint の `precheck` は J1・J2 に違反し、反例はこの順番である。投げた例外で見分ければ、この間が無い。
- remote の `prepareInput` は、pending か・merge のタスクでないか・ゴールの一時停止と中止・内容が読めるか・再試行の予約（`remoteTaskLifecycle.ts:252-260`）を確かめた後で呼ばれる。削除の予約は、その後のロックの中（`:268`）で確かめる。投げた所で見分ければ、claim してよいタスクだけが記録の対象になる。別の worker の再試行の予約があるタスクを、ほかの worker の pull で失敗にすることが無い。
- 名前がある普通の claim で、runtime.yaml をもう 1 回読まずに済む。

### 記録：`failGoalTaskSetup`

`TaskLifecycleService` に `failGoalTaskSetup(taskName: string, setupFailureReason: (task: TaskRecord) => string | undefined): TaskState | undefined` を足し、`TaskRunner` から同じ名前で呼べるようにする。中身は `failUnreadableGoalTask`（`taskLifecycleService.ts:324-342`）と同じ形にする。

- `withGoalExecutionLock` と `store.update` の中で、名前が同じで、pending で、削除の予約が無く、ゴールの付いたタスクだけを見る。ゴールが読めない・一時停止・中止なら何も書かない。
- その中で `setupFailureReason(task)` を呼び直す。`undefined` なら（runtime.yaml が戻っていれば）何も書かない。タスクは pending のまま残り、次の claim で動く（Quint の J3）。
- 理由があれば `onWarning` に `Task <name> cannot run: <理由>` を渡し（`takt run` の claim の `:429` と同じ文）、failed の記録に置き換える。
- 記録は `buildUnreadableGoalTask`（`:344-353`）と同じ中身にする。`status: 'failed'`、`started_at` は今の時刻（`taskRecordSchemas.ts:210-221` は、ゴールの未開始の失敗の形を除き、failed の記録に `started_at` を求める）、`completed_at`、`failure: { error: 理由 }`、`run_slug: setup-<uuid>`、`completion_publication_pending: true`、`completion`（`success: false`、`workflowResult: 'error'`、`failureReason: 理由`、`shaUnavailableReason: 'Workflow execution did not start'`）。`buildUnreadableGoalTask` を、例外ではなく理由の文を受け取る形に直し、2 つで共有するとよい。
- 理由の文は `sanitizeSensitiveText` を通す。文は `Cannot select runtime assignment "<名前>". Available assignments: ...` で、タスクの名前と runtime.yaml の割り当ての名前だけが入る。

呼び出し側は、`setupFailureReason` に `(task) => runtimeAssignmentUnavailableReason(this.cwd, task)` を渡す。`runtimeAssignmentGuard.ts` から直接 import する。`providerPreflight.ts` の再 export を通すと、`providerPreflight.js` を丸ごとモックしている `it-worker-pool-runtime.test.ts` で関数が消える。

### remote の claim

- `RemoteTaskLifecycle.claim`（`remoteTaskLifecycle.ts:263`）で `this.prepareInput(record, executionId)` を `try/catch` で囲む。上の判定に当たれば `{ kind: 'setup_failed', taskName: request.taskName }` を返し、当たらなければ投げ直す。`RuntimeAssignmentSelectionError` は `infra/config/runtime-provider/loader.js` から import する（infra の中なので層は越えない）。`claim` と `request` の戻りの型に、この kind を足す。
- `BuiltinProjectRuntime.remote`（`builtinProjectRuntime.ts:168-171`）の `unreadable` の分かれの隣に、`setup_failed` の分かれを足す。`this.saveCompletion(this.runner.failGoalTaskSetup(result.taskName, ...))` を呼び、`{ kind: 'claim', assignment: null }` を返す。この kind は `unreadable` と同じくここで消えるので、project host とのやり取りと worker の通信の schema は変わらない。
- 解決は `prepareRemoteExecutionInput` の最初の方（`remoteExecutionInput.ts:78`）にあり、ファイルを書く前（`:94`・`:108`）に投げるので、`remote-executions/` に何も残らない（使い捨ての試験の 1 で確かめた）。

### builtin の `startTask`

`builtinProjectRuntime.ts:238-242` の `checkQueuedTaskProviders` の `catch` で、中止の確かめ（`:240`）の後、`preparationFailed` の前に、上の判定を置く。当たれば `failGoalTaskSetup` を呼ぶ。ロックの取得の失敗は、`:233-234` と同じく `acquisitionFailed` で扱う。続けて `saveCompletion` を呼び、`{ kind: 'declined' }` を返す。当たらなければ今のまま `preparationFailed` にする。`preparationFailure` は立たないので、同じプロジェクトのほかのタスクは止まらない。

### 通知の仕方と #170・#216

記録には印（`completion_publication_pending`）を付け、`saveCompletion`（`builtinProjectRuntime.ts:190-194`）で知らせる。`saveCompletion` は `publishSetupFailure`（`claimTasks.ts:142-150`）で `publishAndClearPendingMark` を呼び、通知が成功すれば印を消す。失敗すれば警告し、印は残り、daemon が同じ `eventId`（記録の `setup-…` の `run_slug`）で出し直す。続けて終了フックを予約する。`unreadable` の経路と、`takt run` の setup の失敗と同じ道で、#170 の印の決めとも、#216 の通常の完了の通知（実行した試みの完了に使う `publishTaskCompletion`）とも重ならない。

### ローカルとリモートを同じに扱う

`takt run` はすでに、割り当てを選べないゴールタスクを setup の失敗として記録している（[#168](https://github.com/j5ik2o/takt/pull/168) の設計 `docs/design/goal-task-claim-setup-failure.md` と、上の IT）。daemon の 2 つの claim も同じ記録・同じ通知にそろえる。違いは記録のもとだけで、`takt run` は claim した記録（`buildSetupFailedTaskRecord`、`execution_id` がある）から、この設計は pending の記録から作る。通知は `run_slug` で送るので、manager から見た違いは無い。

## 3. Quint

`specs/quint/runtime-assignment-claim/runtimeAssignmentClaim.qnt`。pending → running と pending → failed の遷移を足すので書いた。ゴールタスク 1 件を、builtin と remote の 2 つが claim する。runtime.yaml はどの手の間でも書き換わり、通知はディスクが埋まると失敗する。quint 0.32.0、TLC は quint に同梱のもの。

不変条件は 4 つ。

- J1 `noSilentRetry`：名前が無いまま、タスクを pending で記録も無しに返す claim が無い（issue の壊れ方）
- J2 `hostStaysOpen`：名前が無いことで builtin の project host が止まらない
- J3 `failedOnlyWhenGone`：setup の失敗を書くのは、名前が本当に無いときだけ（runtime.yaml を戻せばタスクは残る）
- J4 `deliveredOrMarked`：記録した claim が返った後、失敗は受信箱にあるか、印が残っている

### (a) 壊した版で違反する

TLC で全部の状態を調べた（`quint verify --backend tlc --invariant <J>`、版ごと・不変条件ごとに 1 本ずつ、計 30 本）。V は違反、空欄は違反なし。括弧の中は `classify` の状態の数。

| 版 | J1 | J2 | J3 | J4 | `safety` |
|---|---|---|---|---|---|
| `classify`（この設計、2749 状態、深さ 19） | | | | | |
| `current`（4ad87f64e） | V | V | | | V |
| `precheck`（先に確かめる案） | V | V | | | V |
| `brokenNoRecheck`（ロックの中で確かめ直さない） | | | V | | V |
| `brokenNoMark`（印を付けない） | | | | V | V |
| `brokenRemoteOnly`（builtin を直さない） | V | V | | | V |

- `current` の J1 は remote が投げて pending のまま返る形、J2 は builtin の preflight が投げる形で、使い捨ての試験の 1 と同じである。
- `precheck` の反例は「名前があるうちに claim を始める → 名前が消える → 解決が投げる」の順番で、確かめと解決の間の競合である。`classify` では同じ順番でも、投げた所で失敗を記録する（witness `wRacedThenFailed`）。
- `brokenNoRecheck` の J3 は「解決が投げる → runtime.yaml が戻る → 記録する」で、戻した名前のタスクを失敗にする。
- `brokenNoMark` の J4 は「記録する → 通知が失敗する」で、通知も印も無くなる。

### (b) 各 action と、不変条件が見る状態に届く

`classify`、`quint run`、20,000 サンプル、max-steps 16、seed 0x2a（`safety` も同時に見て、違反なし）。

| witness | 届いた trace |
|---|---|
| 名前が消える / 戻る / ディスクが埋まる / 空く / claim を始める | 19998 / 19906 / 19989 / 19888 / 19963 |
| 記録 / ロックの中で名前が戻っていて書かない | 4369 / 5048 |
| 通知 / 通知の失敗 / daemon の出し直し | 1451 / 1439 / 1753 |
| running を書く / 解決が投げる | 12115 / 10260 |
| claim を始めた後に名前が消え、投げてから記録する（`precheck` の反例の形） | 2556 |
| builtin が記録している間に remote が解決している / その逆 | 980 / 908 |
| J4：失敗が印だけで残る / 受信箱に届いて印が無い | 895 / 2649 |
| J3：名前が戻り、タスクが pending のまま残る | 2150 |

`current` では記録・通知・出し直しの遷移が起きない。その版に無い遷移なので正しい。

### (c) 本番との対応

| モデル | 本番 |
|---|---|
| `begin`（Builtin） | `builtinProjectRuntime.ts:226-237`（pending の記録を読み、`toTaskInfo`） |
| `begin`（Remote） | `remoteTaskLifecycle.ts:249-262`（origin、記録、ゴール、内容、再試行の予約、`originalSha`） |
| `prepare`（Builtin） | `builtinProjectRuntime.ts:238`（`checkQueuedTaskProviders`）→ `:245`（`claimTask`） |
| `prepare`（Remote） | `remoteTaskLifecycle.ts:263`（`prepareInput` → `remoteExecutionInput.ts:78`）→ `:266-288`（running を書く） |
| `prepare` の投げ（`current`） | Builtin：`:239-242` の `preparationFailed` → `:290-294` の `failed` → `app/worker-pool-project/index.ts:12`。Remote：`remoteWorkerRuntime.ts:298-301` |
| `prepare` の投げ（`classify`）→ `Recording` | この設計の「builtin の `startTask`」と「remote の claim」の判定 |
| `begin` の確かめ（`precheck`） | 本番のコードは無い（比べるための案） |
| `record` | この設計の `failGoalTaskSetup`。確かめ直しは `runtimeAssignmentUnavailableReason`（`runtimeAssignmentGuard.ts:18-36`） |
| `publish` | `builtinProjectRuntime.ts:190-194` → `claimTasks.ts:142-150` → `goalCompletionPublication.ts:34-49` |
| `daemonResend` | `watchSource.ts` → `readPendingGoalTaskCompletions` → `publishPendingGoalTaskCompletions`（#170） |
| `vanish` / `restore` / `diskFills` / `diskFrees` | 本番のコードは無い（利用者の書き換えと環境） |

### (d) 範囲

- タスクは 1 件、試みは 1 回。running になった後の実行（`taskExecution.ts:126` の解決の失敗を含む）は入れていない。使い捨ての試験の 3 で、通常の完了として記録され通知も出ることを確かめた。#216 のモデルの範囲である。
- daemon が印を消し切ることは、#170 のモデル（`specs/quint/goal-task-completion-publication/`）の範囲で、ここでは「印が残る」までを見る。
- 2 つの claimer が同じタスクを同時に取ることは、本番では dispatcher の予約（`taskDispatcher.ts` の `pull`）でまず起きないが、モデルでは許した。どちらの順でも、pending から出るのは 1 回だけになる（状態は pending から running か failed へしか動かない）。
- 投げた解決とロックの中の判定し直しは、同じ runtime.yaml を読む前提で、モデルでは同じ `avail` を見る。本番でこの前提が成り立つことは 2 節の「判定」に書いた。
- 名前の解決のほかの失敗、`--runtime-assignment` 付きの daemon、remote worker の再接続は入れていない。

## 4. red のテストと本番の直しの範囲

### red のテスト（Sonnet）

置き場は既存のファイルにし、新しいファイルは作らない。どれも `tsconfig.tests.json` と `scripts/test-classification.mjs` にすでに載っている。`it-worker-pool-runtime.test.ts` と `it-worker-pool-completion-publication.test.ts` は heavy の IT なので、書いたらそれぞれ `npm test -- src/__tests__/<ファイル>` で流し、`releaseVerificationWiring.test.ts` も単独で流す。

`it-worker-pool-runtime.test.ts` の `beforeEach` は config.yaml に `provider: mock` を書く。runtime.yaml に provider の節を足すと、本物の preflight では「Mixed provider configuration」になる（使い捨ての試験の最初の版で出た）。このファイルは preflight をモックしているので、R4・R5 ではこの食い違いは起きない。remote の claim では、`provider: mock` のままでも、名前のある割り当ての claim が通った（同じく最初の版）。

| # | ファイル・試験 | 確かめること | 本番のどこを外せば落ちるか |
|---|---|---|---|
| R1 | `it-worker-pool-runtime.test.ts`、`enableRemote` を使う新しい `it.each`（runtime.yaml の割り当てに無い名前 / runtime.yaml が無い） | `claim` が `{ kind: 'claim', assignment: null }` を返す。記録は failed、`failure.error` に `Cannot select runtime assignment "<名前>"`、`run_slug` は `setup-`、`completion` は `success: false`・`workflowResult: 'error'`、`completion_publication_pending` は無い（消えた）、manager の completion の通知が 1 回（`runSlug` と `result` が記録と同じ）。もう一度 claim しても記録と通知は変わらない。続けて読めるタスクを claim すると割り当てが返る | `remoteTaskLifecycle.ts` の `prepareInput` の `catch`（reject になる）、または `builtinProjectRuntime.ts` の `remote` の `setup_failed` の分かれ |
| R2 | 同じファイル、「keeps recovered remote input pending at recheck」と同じ形 | `TaskRunner.prototype.failGoalTaskSetup` を spy し、本物を呼ぶ前に runtime.yaml に名前を戻す。claim は `null`、タスクは pending、通知 0。次の claim で割り当てが返る | `failGoalTaskSetup` のロックの中の確かめ直し（Quint の `brokenNoRecheck`） |
| R3 | 同じファイル、「does not fail unreadable remote content when the goal becomes %s after inspection」と同じ形（`paused`・`aborted`） | `failGoalTaskSetup` を spy し、本物を呼ぶ前にゴールを一時停止か中止にする。claim は `null`、タスクは pending、通知 0 | `failGoalTaskSetup` のゴールの確かめ |
| R4 | 同じファイル、builtin の `start` | preflight のモックが `new RuntimeAssignmentSelectionError('<名前>', 'Cannot select runtime assignment "<名前>". ...')` で reject し、runtime.yaml にその名前が無い。`start` は `{ kind: 'declined' }`、記録は R1 と同じ形で failed、通知 1 回、`fatal` は呼ばれない、実行（`doubles.execute`）は呼ばれない。続けて別のタスクを `start` すると `started` になる（`preparationFailure` が立っていない） | `builtinProjectRuntime.ts` の `startTask` の `catch` の判定（直す前は `preparation_failed`） |
| R5 | 同じファイル、builtin の `start` | preflight のモックが、タスクの名前と違う名前の `RuntimeAssignmentSelectionError` で reject する。今と同じく `preparation_failed` で、タスクは pending、通知 0 | 判定の `error.assignmentName === task.runtime_assignment`（外すと失敗として記録してしまう） |
| R6 | `it-goal-task-claim.test.ts`、`failGoalTaskSetup` の単位の試験 | 理由を返す関数で呼ぶと、記録が R1 の形（`started_at` と `completed_at` があり、`completion_publication_pending: true`）で保存され、`TaskState` が返り、`onWarning` に `Task <name> cannot run: ...` が渡る。関数が `undefined` を返すとき、タスクが pending でないとき、削除の予約があるとき、ゴールが無いときは、何も書かず `undefined` を返す | `failGoalTaskSetup` の各条件と、記録の `completion_publication_pending`（Quint の `brokenNoMark`） |
| R7 | `it-worker-pool-completion-publication.test.ts`、「marks an unreadable goal task failure for resend when the worker pool notification hits ENOSPC」と同じ形で、builtin の `start` と remote の claim の 2 本 | `vi.mocked(saveManagerEvent).mockImplementationOnce(() => { throw diskFull(); })` で通知だけを失敗させる（`writePrivateFileWithMode` を止めると tasks.yaml の保存も落ちるので使わない）。記録は failed で `completion_publication_pending` が `true` のまま、`pendingCompletions()` に載り、受信箱は空 | `failGoalTaskSetup` の記録の印（R6 と同じ所を、通知の失敗の側から見る） |

`worker-pool-runtime.test.ts`（単体）は `TaskRunner` と `RemoteTaskLifecycle` をクラスごとモックしている。新しい分かれを通る試験を足すなら、モックに `failGoalTaskSetup` を足す。既存の試験はこの分かれを通らないので、足さなくてもそのまま通る。

### 本番の直し（muse）

| # | ファイル・関数 | 直すこと | 外すと落ちる試験 |
|---|---|---|---|
| P1 | `src/infra/task/taskLifecycleService.ts`、`failGoalTaskSetup`（新しい関数）と `buildUnreadableGoalTask` | 2 節の「記録」のとおり。`buildUnreadableGoalTask` を理由の文を受け取る形にし、`failUnreadableGoalTask` と共有する | R1・R2・R3・R4・R6・R7 |
| P2 | `src/infra/task/runner.ts`、`failGoalTaskSetup` | `lifecycle.failGoalTaskSetup` を呼ぶだけ | R1・R4 |
| P3 | `src/infra/task/remoteTaskLifecycle.ts`、`claim` と `request` の戻りの型 | `prepareInput` の `try/catch` と `setup_failed` の kind | R1 |
| P4 | `src/features/workerPool/builtinProjectRuntime.ts`、`remote` | `setup_failed` の分かれ。`runtimeAssignmentUnavailableReason` は `runtimeAssignmentGuard.js` から import する | R1 |
| P5 | `src/features/workerPool/builtinProjectRuntime.ts`、`startTask` | preflight の `catch` の判定 | R4・R5 |

触らないもの：`remoteExecutionInput.ts`（#207 の直しのまま）、`claimTasks.ts`（`takt run` の経路と `publishSetupFailure`）、`runtimeAssignmentGuard.ts`、project host と worker の通信の schema、tasks.yaml の schema。

## 5. 本家の main の木に当たるか

本家の main（1b1e6bb7c、A1 の作業ツリー `takt-upstream-a1-207` で読んだ）には次のものがある。

- `failUnreadableGoalTask` と `buildUnreadableGoalTask`（`taskLifecycleService.ts:257-285`）。条件はフォークと同じで、`onWarning` もある
- `RemoteTaskLifecycle.claim` の `unreadable` の kind（`remoteTaskLifecycle.ts:229-230`）、`prepareInput`（`:236`）、running を書く `store.update`（`:239`）
- `BuiltinProjectRuntime.remote` の `unreadable` の分かれ（`builtinProjectRuntime.ts:148-151`）と `saveCompletion`（`:170-175`）
- `runtimeAssignmentUnavailableReason`（`runtimeAssignmentGuard.ts`、フォークと同じ判定）と `RuntimeAssignmentSelectionError` の `assignmentName`

無いのは、印（`completion_publication_pending`）、`publishSetupFailure`、`publishAndClearPendingMark`、終了フックの予約（`scheduleFinishHook`）、`GoalTaskSetupGuard` である。この設計は `GoalTaskSetupGuard` を使わず、素の関数を渡すので、本家の `claimNextTasks(count, fn)` の形と合う。

A1 の 2 つ目のコミット（claim の扱い）は、P1〜P4 を本家の木に合わせて書く。

- P1：`failGoalTaskSetup` の記録は、本家の `buildUnreadableGoalTask` と同じく印を付けない。
- P4：本家の `saveCompletion` は `saveManagerEvent` を直接呼ぶので、通知の失敗は捕まえられず、印による出し直しも無い。`unreadable` の経路と同じ扱いになる。
- 試験：R1〜R3 は、本家にもある `it-worker-pool-runtime.test.ts` の `unreadable` の 3 本と同じ形で書ける。R1 の「印が消えた」の確かめと R7 は、本家には印が無いので外す（R7 のファイル `it-worker-pool-completion-publication.test.ts` もフォークのもの）。本家には `it-goal-task-claim.test.ts` が無いので、R6 は本家の木で `TaskRunner` を本物で使う試験のファイルに移す。どのファイルにするかは、当て直すときに決める。

builtin の直し（P5）は A1 に入れない。本家の builtin も、`checkQueuedTaskProviders` を `withTaskRuntimeAssignment` で包み（`providerPreflight.ts:53`）、その失敗を `preparationFailed` にする（`builtinProjectRuntime.ts:201-205`）。同じ壊れ方をするとコードからは読めるが、#207 の後退ではなく前からあるものなので、別のドラフト PR の候補にする。本家の木で流しては確かめていない。

## 6. あわせて直した文

`docs/design/issue-216-normal-completion-publication.md:80` の W5 の説明の「置き換えずに渡すだけだと、印は付くが通知が成功しても消えず、daemon が毎回出し直す」を、「第 5 引数だけを渡して通知の関数を替えない場合、印は付くが通知が成功しても消えず、daemon が 1 回出し直し、その再送が成功すると消える」に直した（https://github.com/j5ik2o/takt/pull/236#discussion_r4728074517 、#235 のコメントに書いた約束）。この文だけを直した。

## 上げる点

1. builtin の `startTask` も直す範囲に入れた。#235 は remote の後退を扱う issue だが、builtin も同じ原因で pending のまま残り、さらに project host を止める。直し方も同じ関数を使う。分けるなら P5 と R4・R5 を別の issue に出す。
2. 判定は、先に確かめる形ではなく、投げた例外で見分ける形にした。根拠は 2 節と Quint の `precheck` である。
3. 記録は pending の記録から作り、`execution_id` を付けない。`takt run` の setup の失敗は claim した記録から作るので `execution_id` があるが、通知は `run_slug` で送るので manager から見た違いは無いと読んだ。
4. `prepareInput` のほかの失敗（`Remote task workflow is missing`、workflow の束を作る所の失敗、`provider.defaults.assignment` が無い名前を指す設定の誤りなど）は、今も pending のまま claim を繰り返し、worker の接続を切る。#235 の外として、この設計では扱わない。別の issue の候補である。
5. 本家の A1 の 2 つ目のコミットには P1〜P4 だけを入れ、builtin（P5）は別のドラフト PR の候補にした（5 節）。
6. 再試行の予約がある pending のタスク（remote の前の試みが失敗し、同じ worker の作業場所を待っている）を失敗にすると、記録に `remote_assignment` の `retryReservation` が残る。`unreadable` と同じ扱いで、予約した worker の claim でだけ起きる（予約の確かめが `prepareInput` より前にある）。その worker の作業場所の片づけがどうなるかは見ていない。

## 確かめていないこと

- daemon と remote worker を実際に動かして、claim が失敗し続けるときに接続がどうなるか（毎回切れるか、ほかのタスクの dispatch が止まるか）。1 節の remote の流れはコードを読んだだけである。
- builtin の preparation failure で daemon の中の host が止まり、作り直されて同じ失敗を繰り返すこと。確かめたのは `BuiltinProjectRuntime` の単位（`preparation_failed` と `failed` の呼び出し）までで、host の作り直しはコードを読んだだけである。
- 本家の builtin が同じ壊れ方をすること。コードを読んだだけである。
- 再試行の予約が残った failed の記録で、remote worker の作業場所が片づくか（上げる点の 6）。
- 直した後の動き。本番のコードは書いていないので、Quint と使い捨ての試験で今の動きを確かめたまでである。
