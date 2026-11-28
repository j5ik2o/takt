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

- 何も書かない 4 件は、理由の関数が `undefined` を返す行のほかは、理由の文を返す関数を渡す。条件の 1 つだけで書かないことになるので、どの条件を外しても failed が書かれ、tasks.yaml のバイトが変わって落ちる（pending でない行は Quint の `brokenNoPendingCheck` に当たる）。pending でない行は、ゴールのタスクを `claimTask` で running にしてから呼ぶ。
- 書く行は、記録の `completion_publication_pending: true`（Quint の `brokenNoMark`）、`started_at`・`completed_at`、`failure.error`、`run_slug` の `setup-`、`completion` の中身（`failureReason`・`shaUnavailableReason` まで）、返る `TaskState`、`onWarning` の文 `Task <name> cannot run: <理由>`（`takt run` の claim の `taskLifecycleService.ts:429` と同じ文）を見る。理由の関数が 1 回、pending の記録で呼ばれることも見る。
- ロックの行は、このファイルの `goalLock.before` で `PrivateFileLockTimeoutError` を投げる。ロックの外で確かめるか書くと、理由の関数が呼ばれるか tasks.yaml が変わって落ちる。

### R9（`runtime-assignment-missing-goal-task.integration.test.ts`、守り）

結果：**8 件が走り、8 件が通った。** 足す前は 6 件が走り、すべて通った。足した 2 件も通った。

| # | 試験 | 守りであること | 本番のどこを壊せば落ちるか |
|---|---|---|---|
| R9 | `IT: runtime assignment removed from runtime.yaml > lets the selection error of a goal task out of the queued task preflight unwrapped: assignment removed from runtime.yaml` / `runtime.yaml removed`（2 件） | 本物の `checkQueuedTaskProviders`（preflight をモックしない）が、タスクの割り当てを選べないとき `RuntimeAssignmentSelectionError` を包まずに投げ、`assignmentName` がタスクの `runtime_assignment` と同じであることを守る。P5 の判定はこの前提に立つ | `checkQueuedTaskProviders`（`providerPreflight.ts:49-54`）が例外を包み直すと落ちる。使い捨ての作業ツリー（`git worktree add --detach`、コミットせず）で、`checkQueuedTaskProviders` を `try/catch` で囲み `new Error(\`Provider preflight failed: ...\`)` で投げ直す形に書き換えて流すと、R9 の 2 件が落ち、既存の 6 件は通った |

試験の形：タスクはこのファイルの `addTask`（`workflow: 'preflight-it'`）で `goal_id` を付けて積む。runtime.yaml が無い行は `keep` で積んでから runtime.yaml を消す。記録を `toTaskInfo(projectDir, runner.getTasksFilePath(), record)` で `TaskInfo` にし、`checkQueuedTaskProviders(projectDir, info, {}, undefined)` を呼ぶ。例外を `try/catch` で受けてから `instanceof` と `assignmentName` を見るので、reject しなければ `undefined` が `RuntimeAssignmentSelectionError` でないことで落ちる。

`npx tsc -p tsconfig.tests.json --noEmit` は通った。
