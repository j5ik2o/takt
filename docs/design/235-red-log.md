# #235 の red の記録

設計：`docs/design/issue-235-runtime-assignment-claim.md`（afef72115）の 4 節の R1〜R11 の表。今の本番は統合ブランチの基点 4ad87f64e と同じ中身（この枝は設計の文書と Quint だけを足している）。

流し方：heavy の IT は `npm_config_ignore_scripts=true node scripts/run-heavy-it-parallel.mjs <file>`（`npm test -- <file>` と同じ設定。deepseek-harness の型の前段だけ飛ばした）、light の IT は `npx vitest run --config vitest.config.it.parallel.ts <file>`。どれも `PATH="$PWD/bin:$PATH"` で流した。

試験が呼ぶ `TaskRunner.prototype.failGoalTaskSetup` は直し（P1・P2）で足す関数で、今の本番には無い。試験は小さな構造の型（`GoalTaskSetupFailing`）にキャストして呼ぶので、`tsconfig.tests.json` の型の確かめは直す前も後も通る。直す前は、`vi.spyOn` が「The property "failGoalTaskSetup" is not defined on the object.」で投げるか、呼んだ所が `TypeError` で落ちる。

## 1 コミット目：`it-worker-pool-runtime.test.ts`（R1〜R5・R8）

ファイル：`src/__tests__/it-worker-pool-runtime.test.ts`（既存に足す、heavy の並列 IT。`tsconfig.tests.json` に載っており、`scripts/test-classification.mjs` の `it-*.test.ts` の glob に当たる）。既存の試験は変えていない。

runtime.yaml は試験の中の 1 つの定数 `RUNTIME_ASSIGNMENTS`（`keep` と `vanished`）から作る。初めに両方の入った `ORIGINAL_RUNTIME` を書き、`vanished` を外した `RUNTIME_WITHOUT_VANISHED` を書いて名前を消し、R2・R8 は `ORIGINAL_RUNTIME` の同じ文字列を書き戻して名前を戻す。

結果：**68 件が走り、7 件が落ち、61 件が通った。** 足す前は 60 件が走り、すべて通った。足した 8 件のうち 7 件が落ち、R5 の 1 件が通った。既存の 60 件は通った。`releaseVerificationWiring.test.ts` を単独で流して 74 件が通った。`npx tsc -p tsconfig.tests.json --noEmit` は通った（`npm run build` のあと）。

### 落ちた 7 件（red）

| # | 試験 | 落ちた所 |
|---|---|---|
| R1 | `saves a remote claim of a goal task whose runtime assignment is unavailable as a setup failure: assignment removed from runtime.yaml` | remote の claim が `RuntimeAssignmentSelectionError: Cannot select runtime assignment "vanished". Available assignments: keep.` で reject した（`remoteExecutionInput.ts:78` ← `remoteTaskLifecycle.ts:263`）。`{ kind: 'claim', assignment: null }` のはず |
| R1 | 同 `runtime.yaml removed` | 同じく `Cannot select runtime assignment "keep". No assignments are defined.` で reject した |
| R2 | `keeps a remote goal task pending when its runtime assignment returns before the setup failure is saved` | `failGoalTaskSetup` が無く、`vi.spyOn` が投げた |
| R3 | `does not fail a remote goal task with an unavailable runtime assignment when the goal becomes paused before the save` / `aborted`（2 件） | 同上 |
| R4 | `saves a builtin start of a goal task whose runtime assignment is unavailable as a setup failure and keeps starting work` | `start` が `{ kind: 'preparation_failed', message: 'Cannot select runtime assignment "vanished". Available assignments: keep.' }` を返した。`{ kind: 'declined' }` のはず |
| R8 | `leaves a builtin goal task pending when its runtime assignment returns before the setup failure is saved` | `failGoalTaskSetup` が無く、`vi.spyOn` が投げた |

### 通った 1 件（守り）

| # | 試験 | 守りであること | 本番のどこを壊せば落ちるか |
|---|---|---|---|
| R5 | `keeps a builtin preparation failure when the selection error names an assignment other than the task's` | 今の `startTask` は preflight のどんな reject も `preparationFailed` にするので通る。直した後も、名前の違う選択のエラーは今のまま `preparation_failed` で、タスクは pending、通知 0 であることを守る | 判定（P6 の `isRuntimeAssignmentSelectionErrorFor`、または P5 の呼び方）で名前の比較を外すと、`failGoalTaskSetup` に進み、ロックの中の確かめ直しが `keep` を選べると答えて何も書かず `declined` を返す。`preparation_failed` を待つ所で落ちる。確かめ直しが `keep` で `undefined` を返すことは、試験の前提の assert（本物の `runtimeAssignmentUnavailableReason`）で見ている |

### 試験の形について

- remote のタスクには、どれも `workflow: 'remote-test'` を付けた（無いと、直した後も `Remote task workflow is missing` の普通の `Error` で投げ直される）。
- R1・R4・R5 は、本物の `runtimeAssignmentUnavailableReason`（`runtimeAssignmentGuard.js`、このファイルではモックしていない）を前提の assert で呼び、名前が消えた状態では理由が返り、`keep` では `undefined` が返ることを確かめる。config.yaml の `provider: mock` と runtime.yaml の provider の節が並んでも、確かめ直しが選択のエラー以外を投げないこと（直した後に緑になれること）を、ここで見ている。
- 定数の runtime.yaml が今の本番で使えることは、使い捨ての試験（コミットしていない）で確かめた：`ORIGINAL_RUNTIME` に戻すと `vanished` のタスクの remote の claim が割り当てを返し、`RUNTIME_WITHOUT_VANISHED` のままでも割り当ての無いタスクの claim は割り当てを返し、runtime.yaml を消すと `keep` のタスクの claim は `No assignments are defined.` で reject した。R1 の最後の「読めるタスクを claim すると割り当てが返る」と、R2 の「次の claim で割り当てが返る」は、直した後に緑になれる。
- R2・R3・R8 の spy は、渡された 2 つの引数のまま本物の `failGoalTaskSetup` を呼ぶ。spy が呼ばれたことを `toHaveBeenCalledOnce` で見るので、直しが `TaskRunner` を通らずに記録すると落ちる（spy が本物を呼ばないまま通る形にはならない）。
- R3 は、手本（ゴールを claim の前に変える）と違い、spy の中で `GoalStore.update` を呼んでゴールを変える。`GoalStore.update` は最初の await の前に書くので、spy の中の `getSync` で変わったことを確かめてから本物を呼ぶ。
- R4・R8 は、preflight のモックが対象のタスクのときだけ reject する。`fatal` は `setImmediate` で呼ばれるので、1 回 `setImmediate` を待ってから見る。

### 設計の「外せば落ちる」の読み

- R1：P3 の `catch` を外すと claim が reject する（今の本番の落ち方と同じ）。P4 の `setup_failed` の分かれを外すと、`remote` がその kind をそのまま返し、`{ kind: 'claim', assignment: null }` と比べる所で落ちる。
- R2：P1 がロックの中で確かめ直さなければ、spy が runtime.yaml を戻した後も failed を書き、「pending」で落ちる。
- R3：P1 がゴールの一時停止と中止を見なければ failed を書き、「pending」で落ちる。
- R4：P5 の判定が無ければ今と同じく `preparation_failed` で落ちる。
- R8：P5 が確かめ直さない関数（`() => sanitizeSensitiveText(error.message)` など）を渡すと、spy が戻した後も理由が返って failed を書き、「pending」で落ちる。preflight のモックは判定に関わらない。

どれも試験の文と設計を読んで確かめた。直した本番はまだ無いので、外して流してはいない。

## 2 コミット目：`it-goal-task-claim.test.ts`（R6）と `runtime-assignment-missing-goal-task.integration.test.ts`（R9）

既存の試験は変えていない。どちらのファイルも `tsconfig.tests.json` に載っている。`it-goal-task-claim.test.ts` は `scripts/test-classification.mjs` の `lightNamedIntegrationTestFiles`（light の IT）、`runtime-assignment-missing-goal-task.integration.test.ts` は `heavyParallelIntegrationTestFiles`（heavy の並列 IT）にある。

### R6（`it-goal-task-claim.test.ts`）

結果：**69 件が走り、6 件が落ち、63 件が通った。** 足す前は 63 件が走り、すべて通った。足した 6 件がすべて落ちた。

| # | 試験 | 落ちた所 |
|---|---|---|
| R6 | `saving a pending goal task as a setup failure (#235) > saves the failure with the completion mark, returns its state, and warns once` | `TypeError: runner.failGoalTaskSetup is not a function` |
| R6 | 同 `writes nothing and returns undefined when the reason is undefined` / `the task is not pending` / `the task has a deletion reservation` / `the task has no goal`（4 件） | 同上 |
| R6 | 同 `lets a goal-execution.lock timeout out as it is, without reading the reason or changing tasks.yaml` | 外に出た例外が `PrivateFileLockTimeoutError` でなく、関数が無いことの `TypeError` だった |

試験の形：

- 何も書かない 4 件は、理由の関数が `undefined` を返す行のほかは、理由の文を返す関数を渡す。条件の 1 つだけで書かないことになるので、pending・削除の予約の条件を外すと failed が書かれ、tasks.yaml のバイトが変わって落ちる（pending でない行は Quint の `brokenNoPendingCheck` に当たる）。ゴールの無い行は、下の「直しの近似」の追記のとおり、ゴールが読めないときの扱いしだいで落ちない（初めのこの版では「どの条件を外しても落ちる」と書いたが、ゴールの条件は流して確かめていなかった）。pending でない行は、ゴールのタスクを `claimTask` で running にしてから呼ぶ。
- 書く行は、記録の `completion_publication_pending: true`（Quint の `brokenNoMark`）、`started_at`・`completed_at`、`failure.error`、`run_slug` の `setup-`、`completion` の中身（`failureReason`・`shaUnavailableReason` まで）、返る `TaskState`、`onWarning` の文 `Task <name> cannot run: <理由>`（`takt run` の claim の `taskLifecycleService.ts:429` と同じ文）を見る。理由の関数が 1 回、pending の記録で呼ばれることも見る。
- ロックの行は、このファイルの `goalLock.before` で `PrivateFileLockTimeoutError` を投げる。ロックの外で確かめるか書くと、理由の関数が呼ばれるか tasks.yaml が変わって落ちる。

### R9（`runtime-assignment-missing-goal-task.integration.test.ts`、守り）

結果：**8 件が走り、8 件が通った。** 足す前は 6 件が走り、すべて通った。足した 2 件も通った。

| # | 試験 | 守りであること | 本番のどこを壊せば落ちるか |
|---|---|---|---|
| R9 | `IT: runtime assignment removed from runtime.yaml > lets the selection error of a goal task out of the queued task preflight unwrapped: assignment removed from runtime.yaml` / `runtime.yaml removed`（2 件） | 本物の `checkQueuedTaskProviders`（preflight をモックしない）が、タスクの割り当てを選べないとき `RuntimeAssignmentSelectionError` を包まずに投げ、`assignmentName` がタスクの `runtime_assignment` と同じであることを守る。P5 の判定はこの前提に立つ | `checkQueuedTaskProviders`（`providerPreflight.ts:49-54`）が例外を包み直すと落ちる。使い捨ての作業ツリー（`git worktree add --detach`、コミットせず）で、`checkQueuedTaskProviders` を `try/catch` で囲み `new Error(\`Provider preflight failed: ...\`)` で投げ直す形に書き換えて流すと、R9 の 2 件が落ち、既存の 6 件は通った |

試験の形：タスクはこのファイルの `addTask`（`workflow: 'preflight-it'`）で `goal_id` を付けて積む。runtime.yaml が無い行は `keep` で積んでから runtime.yaml を消す。記録を `toTaskInfo(projectDir, runner.getTasksFilePath(), record)` で `TaskInfo` にし、`checkQueuedTaskProviders(projectDir, info, {}, undefined)` を呼ぶ。例外を `try/catch` で受けてから `instanceof` と `assignmentName` を見るので、reject しなければ `undefined` が `RuntimeAssignmentSelectionError` でないことで落ちる。

`npx tsc -p tsconfig.tests.json --noEmit` は通った。

## 3 コミット目：`it-worker-pool-completion-publication.test.ts`（R7・R10・R11）

ファイル：`src/__tests__/it-worker-pool-completion-publication.test.ts`（既存に足す、heavy の並列 IT。`tsconfig.tests.json` に載っており、`it-*.test.ts` の glob に当たる）。このファイルは runtime.yaml を書かないので、`runtime_assignment: 'vanished'` のタスクは、remote の claim の解決でも、直した後の確かめ直し（`runtimeAssignmentUnavailableReason`）でも選べない（`No assignments are defined.`）。builtin の行は、preflight のモックがそのタスクのときだけ `RuntimeAssignmentSelectionError('vanished', ...)` で reject する（このファイルは preflight をモックしている）。

結果：**22 件が走り、6 件が落ち、16 件が通った。** 足す前は 16 件が走り、すべて通った。足した 6 件（R7 の 2 件、R10・R11 の `it.each` に足した 2 行ずつ）がすべて落ちた。既存の 16 件は通った（R10・R11 の既存の行を含む）。`npx tsc -p tsconfig.tests.json --noEmit` は通った。

| # | 試験 | 落ちた所 |
|---|---|---|
| R7 | `marks a goal task with an unavailable runtime assignment for resend when the worker pool notification hits ENOSPC: builtin start` | `start` が `{ kind: 'preparation_failed', message: 'Cannot select runtime assignment "vanished". No assignments are defined.' }` を返した |
| R7 | 同 `remote claim` | remote の claim が `RuntimeAssignmentSelectionError: Cannot select runtime assignment "vanished". No assignments are defined.` で reject した |
| R10 | `calls the task finish hook exactly once for each worker pool terminal save: runtime assignment (builtin start)` | `start` が `preparation_failed` を返した |
| R10 | 同 `runtime assignment (remote claim)` | remote の claim が `RuntimeAssignmentSelectionError` で reject した |
| R11 | `keeps A running when a worker pool setup failure notification hits ENOSPC: runtime assignment (builtin start)` | B が pending のまま（`expected 'pending' to be 'failed'`）。`preparationFailed` のままなので記録が書かれない |
| R11 | 同 `runtime assignment (remote claim)` | A が動いている間の B の remote の claim が `RuntimeAssignmentSelectionError` で reject した |

### 試験の形と、設計の表との違い

- R7 は、設計の表の `mockImplementationOnce` ではなく、`saveManagerEvent` をそのタスクの completion のときだけ ENOSPC で投げる `mockImplementation` にした（R11 と S21 の既存の試験と同じ形）。直す前は通知が呼ばれないので、`Once` のままだと使われずに残った 1 回分が、`vi.clearAllMocks()` では消えずに次の試験の最初の通知を落とし、red の数が試験の順で変わる、と読んだ（vitest の `mockClear` は `Once` の実装を消さない。`Once` の形で流しては確かめていない）。通知だけを失敗させ、tasks.yaml の保存は止めないことは同じである。
- R7 は `start` が `declined` を、remote の claim が `{ kind: 'claim', assignment: null }` を返すことも見る（手本の `Promise.allSettled` より強い）。通知の失敗は `publishSetupFailure` の中で警告になり、外へ投げないためである。
- R11 は、設計のとおり B の名前を変数 `bName` に入れ、通知を落とすモックはその変数を見る。既存の 2 行（`unreadable task`・`failed claim`）は、B を A の後・dispatch の前に積む順も、見ることも変わらない（`b.name` を `bName!` に置き換えただけ）。remote の行は、`enableRemote()` の後で factory の `BuiltinProjectRuntime` の第 4 引数に `true` を渡し、`pool.dispatch()` で A が動き出した後に B を積み、`runtime.inspect()` の後に `runtime.remote` で claim する。
- R10 の 2 行は、既存の分かれの最後の `else`（`unreadable task`・`failed claim`）の前に足した。既存の行の通る道は変わらない。

## 直しの近似で緑になること、外せば落ちることの確かめ（3 つのコミットの全部）

使い捨ての作業ツリー（`git worktree add --detach` で cd9b8195b を作り、このコミットの試験を写した。node_modules と dist はこの作業ツリーのものを symlink した。コミットせず、終わった後に消した）に、設計の P1〜P6 を最小限で書いた：`isRuntimeAssignmentSelectionErrorFor`（`loader.ts`）、`TaskLifecycleService.failGoalTaskSetup`（`failUnreadableGoalTask` と同じ条件、ロックの中で理由の関数を呼び、印を付ける）と `TaskRunner.failGoalTaskSetup`、`RemoteTaskLifecycle.claim` の `prepareInput` の `catch` と `setup_failed`、`BuiltinProjectRuntime.remote` の `setup_failed` の分かれと `startTask` の preflight の `catch` の判定（どちらも `(task) => runtimeAssignmentUnavailableReason(this.cwd, task)` を渡して `saveCompletion` を呼ぶ）。本番の型の確かめは通していない（`remote` の戻りの型の絞り込みで 1 件の型の誤りが出たまま流した。vitest は型を落とす）。

直しの近似では、4 つのファイルがすべて通った：`it-worker-pool-runtime.test.ts` 68 件、`it-worker-pool-completion-publication.test.ts` 22 件、`runtime-assignment-missing-goal-task.integration.test.ts` 8 件、`it-goal-task-claim.test.ts` 69 件。足した red の試験は、直せば緑になれる。

そこから 1 か所ずつ外して流した：

| 外したもの | 落ちた試験 | 通った試験 |
|---|---|---|
| P6 の名前の比較（`error instanceof RuntimeAssignmentSelectionError` だけにする） | R5（1 件） | 同じファイルのほかの 67 件 |
| P5 の理由の関数を、確かめ直さない `() => sanitizeSensitiveText(getErrorMessage(error))` にする | R8（1 件） | ほかの 67 件 |
| P4 の理由の関数を、確かめ直さない固定の文にする | R2 と R1 の 2 件（R1 は固定の文に名前が入らないため） | ほかの 65 件 |
| P1 のゴールの一時停止と中止の確かめ | R3 の 2 件 | ほかの 66 件 |
| P1 の pending の確かめ | R6 の `the task is not pending`（1 件） | ほかの 68 件 |
| P1 の記録の印 `completion_publication_pending` | R6 の書く行（1 件）。`it-worker-pool-completion-publication.test.ts` では R7 の 2 件と R11 の 2 行 | ほかの 68 件、ほかの 18 件 |
| P5 で `saveCompletion` の代わりに `publishSetupFailure` だけを呼ぶ（終了フックを予約しない） | R10 の `runtime assignment (builtin start)`（1 件） | ほかの 21 件 |
| P5 で `saveCompletion` の後にもう 1 度終了フックを予約する | 同上（1 件） | ほかの 21 件 |

外して流していないもの：R6 のロックの行（ロックの外で確かめるか書く形）、R10 の remote の行の終了フック、R11 で通知の失敗を捕まえずに投げる形。どれも試験の文と設計を読んで、落ちる形であることを確かめた。

### 追記：R6 の削除の予約とゴールの無い行（4 コミット目）

3 コミット目の後、R6 の何も書かない行のうち、上の表で外していなかった 2 つの条件を、同じく使い捨ての作業ツリー（5379edd1d から作り、直しの近似の `failGoalTaskSetup` を戻した。コミットせず、終わった後に消した）で外して流した。

| 外したもの | 結果 |
|---|---|
| なし（直しの近似のまま） | 69 件がすべて通った |
| 削除の予約の条件（`task.deletion !== undefined`） | `the task has a deletion reservation` が落ちた（1 件）。ほかの 68 件は通った |
| ゴールの条件（`task.goal_id === undefined`）。ゴールが読めないときは何も言わずにタスクを返す近似 | **69 件がすべて通った。ゴールの無い行は落ちなかった** |
| ゴールの条件。ゴールが読めないときは `failUnreadableGoalTask`（`taskLifecycleService.ts:330-334`）と同じく `onWarning` に `Cannot read goal for task <name>: ...` を渡す近似 | `the task has no goal` が落ちた（1 件）。`onWarning` に渡った警告を、空のはずの `seen` で捕まえた |

ゴールの条件を外しても、ゴールの無いタスクは `GoalStore.getSync(undefined)` が投げ、何も書かれない。書かないという振る舞いは変わらないので、試験はこの条件を書き込みで見分けられない。見分けられるのは、ゴールが読めないことを `onWarning` に出す実装のときだけである。設計（2 節の「記録」）は中身を `failUnreadableGoalTask` と同じ形にすると書いており、その形なら落ちる。設計の表の「`failGoalTaskSetup` の各条件を外せば落ちる」は、ゴールの条件については、この実装の形を前提にしている。この点は takt中将に上げた。

takt中将の答え：設計のまま（中身は `failUnreadableGoalTask` と同じ形）でよい。ゴールの無いタスクで警告を出さないことは利用者から見える振る舞いで、R6 の何も書かない行の `expect(seen).toEqual([])`（`it-goal-task-claim.test.ts:473`、`seen` は `onWarning` に渡ったすべての文）がそれを見る。上の 4 行目で落ちたのはこの assert で、ゴールの条件を外して `getSync(undefined)` の失敗を警告にする実装は落ちる。ゴールの条件を外して黙ってタスクを返す実装で落ちないのは、振る舞いが同じなので守らない。
