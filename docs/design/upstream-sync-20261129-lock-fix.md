# 上流 main の取り込み（2026-11-29）: 形式検証をライフサイクルロックの外に出す

[PR #248](https://github.com/j5ik2o/takt/pull/248) の取り込みで、登録前の形式検証が manager のライフサイクルロックを持ったまま実行されるようになった。その結果、2つの後退が入った。

- [#249](https://github.com/j5ik2o/takt/issues/249)：検証に5秒より長くかかると、そのあいだ同じリポジトリの manager の解任と、MCP からのゴール作成が `I/O deadline exceeded` で失敗する。
- [#251](https://github.com/j5ik2o/takt/issues/251)：検証のあいだにリポジトリがワークスペースへ移っても、director の承認は古い manager の提案のままゴールを登録する。

直し方は次のとおり。形式検証は、ロックを取る前に済ませる。そのあと、リポジトリの割り当てロック、ライフサイクルロックの順に取る。ロックの中では、承認した manager がまだ現役でリポジトリを持っているか、検証の設定とゴールの有無が検証の前と同じかを確かめ直す。どれかが変わっていたら、何も書かずに終える。ゴール・ブランチ・登録イベントを書くのは、ロックの中だけにする。

この文書は、今の動き（実測を含む）、直し方、Quint の扱い、red の試験の頼み、本番の直しの範囲の順に書く。コードの行は、すべて `95feaa1ec` のものである。

## 今の動き

### ロックの種類

この文書では、ロックを次の3つの記号で呼ぶ。どれも `src/infra/daemon/fileLocks.ts` の `acquireFileLocks` で取るファイルロックで、取得待ちは5秒で打ち切る（L14–16）。取った後に持ち続ける時間には上限が無い。1回の呼び出しで複数のロックを取るときは、パスの辞書順に取る（L14）。

| 記号 | ファイル | 取る関数 |
|---|---|---|
| L_R | `conversations/manager-locks/<リポジトリの manager ID>.lock` | `withManagerLifecycleLock(s)`（`src/infra/conversations/managerLifecycleLock.ts`） |
| L_W | `conversations/manager-locks/<ワークスペースの manager ID>.lock` | 同上 |
| A_R | `conversations/assignment-locks/<リポジトリの manager ID>.lock` | `withRepositoryAssignmentLocks`・`acquireRepositoryAssignmentLocks`（`src/infra/conversations/assignmentLock.ts`） |

リポジトリの manager ID は `conversationId({ kind: 'repository', repositoryDirectory })` で、L_R と A_R は同じ ID の別のファイルである。

### 操作ごとのロックの順

| 操作 | 取る順 | 持っているあいだにすること | コード |
|---|---|---|---|
| 登録案の承認（manager の TUI と director の両方） | L_R | 形式検証、プロジェクトの登録、ブランチ、`goal.json`、登録イベント | `conversationService.ts` L231–235 → `service.ts` `recoverReservedGoal` L96–136 → `createRegisteredGoal` L32–71（検証は L39） |
| 予約の再検証（`reverifyRegistration`） | L_R | 照合、形式検証、`goal.json` の更新 | 同 L231–235 → `service.ts` L127 → `registrationVerification.ts` `reverifyRegisteredGoal` L109–125（検証は L115） |
| MCP からのゴール作成（`createTaktGoal`） | L_R | 形式検証と、上と同じ書き込み | `goalOperations.ts` L110–111 → `service.ts` `createGoal` L27–30 → `createRegisteredGoal` |
| リポジトリの manager の解任 | L_R | 未完了のゴールを探し、解任の印を書く | `managerLifecycle.ts` L32、L60 |
| ワークスペースの manager の解任 | L_W → 所属するリポジトリの L_R（まとめて辞書順） | 同上 | `managerLifecycle.ts` L32、L61–62 |
| manager の用意（`addDirectorManager`） | 自分では取らない | 会話を作り、解任の印を消す | `managerLifecycle.ts` L14–28 |
| director の MCP の `takt_add_manager` | A_R（同じ HTTP の束の応答が終わるまで持つ） | 束の中の呼び出しをすべて実行する | `director/mcp.ts` L64、`mcp/requestResources.ts` L106–111、`mcp/responseResources.ts` L48–59 |
| ワークスペースへの追加・削除・改名 | L_W → A_R | `workspace.json` を書き直す | `workspaceRegistry.ts` `updateWorkspace` L119–128（L123） |
| ワークスペースの作成 | A_R | 同上 | `workspaceRegistry.ts` L90 |

`acquireFileLocks`・`withFileLocks` を呼ぶのは `managerLifecycleLock.ts` と `assignmentLock.ts` だけで、表はこの2つの呼び出し元をすべて並べたものである。

確定の書き込みの中で取るロックは、次のものだけである。どれも中で L_R・L_W・A_R を取らないので、ロックの順の結論には影響しない。

- `GoalStore.update` は、`goal.json.lock`（`src/infra/fs/file-lock.ts` の `withFileLock`）と `.takt/goal-execution.lock`（`withGoalExecutionLock`）を、この順に同期で取る（`store.ts` L120）。
- `GoalStore.create`、`registerProject`、`saveManagerEvent`、`DirectorManagerStateStore.setFired` は、ファイルロックを取らずに書く。

承認の処理は、ロックを取る前にも manager を確かめている。director の承認なら、登録案の `managerId` を `resolveDirectorManager` で解決し（L200–202）、リポジトリがその manager の担当かを `resolveAssignedProjectRoot` で確かめる（L211）。ロックの中では確かめ直さない。

取り込む前のフォーク（`52dddcbd3`）は、承認でも MCP の作成でもロックを取らずに検証していた。本家（`1b1e6bb7c`）のロックは、ゴールの作成と解任を1つずつ行わせるためのもので、本家には登録前の検証が無い。取り込みで両方を合わせた結果、検証がロックの中に入った。

### 自分で流した実測

読み手と同じ形を、隔離した場所で流した。`HOME` と `TAKT_CONFIG_DIR` を一時のディレクトリにし、そこに一時の Git リポジトリを作って `registerProject` で登録した。設定は `manager.verify_on_register: true` と `assistant.formal_spec: true` である。台本は作業ツリーの外に置き、`node --import tsx` で `src/` を直接読み込んだ。

director の承認は、`createConversationTurnService` に director の会話の状態（`assignment: { kind: 'daemon' }`、登録案の `managerId` はリポジトリの manager）と `approve_summary` を渡して流した。Quint の仕様は `var x: int` と `init`・`step` だけの短いものである。遅延は、`NODE_OPTIONS=--import=<遅延の台本>` を承認を始める直前に設定し、Quint の CLI の子のうち `parse` だけを起動直後に止めて入れた。子が書いた目印のファイルで、`parse` の子が 7,201〜7,210ms 止まったことと、`typecheck`・`run`・`verify` の子は止まっていないことを確かめた。

L_R のロックファイルができてから 300ms 待ち、ゴールがまだ保存されていないことを確かめてから、1回の実行につき次の操作を1つずつ流した。機械は 14 コアで、実行中の load average は 17〜20 だった。

| 操作 | 遅延 | 結果 | かかった時間 | 承認の結果 |
|---|---|---|---|---|
| リポジトリの manager の解任（`fireDirectorManager`） | 7.2秒 | `TimeoutError: I/O deadline exceeded` | 5,001ms | 登録（17,587ms） |
| MCP からのゴール作成（`createTaktGoal`、別のゴール） | 7.2秒 | `Goal creation failed: I/O deadline exceeded` | 5,050ms | 登録（14,528ms） |
| manager の用意（`addDirectorManager`、`ensure` は本物） | 7.2秒 | 成功 | 82ms | 登録（16,255ms） |
| 空のワークスペースへの追加（`addWorkspaceRepository`） | 7.2秒 | 成功 | 32ms | 登録（14,149ms） |
| リポジトリの manager の解任 | なし | `TimeoutError: I/O deadline exceeded` | 5,002ms | 登録（7,563ms） |

ワークスペースへ追加した実行では、承認の記録の `managerId` がリポジトリ単独の manager ID のまま残った。`listDirectorManagers` が返したのはワークスペースの manager だけだった。これが #251 である。

遅延を入れない最後の行でも、解任は5秒で失敗した。この短い仕様の検証だけで、承認は 7.6 秒かかった。目印の時刻を見ると、4つの子は起動から 0.6 秒のうちに始まっているので、時間の大半は最後の `verify` の段で使っている。この機械と負荷では、実際の検証の時間だけでロックの上限を超える。

同じ4操作は、この前にも1回ずつ流した。そのときは解任 5,002ms、MCP の作成 5,032ms、ワークスペースへの追加 28ms で、結果は同じだった。用意は `ensure` を空の関数にして 28ms で成功した。表の用意の行は、`DaemonConversations.prototype.ensure` を本物の `ConversationStateStore` で呼び直したものである。遅延なしの解任は1回目も 5,007ms で失敗し、承認は 14,659ms かかった。

## 直し方

### 検証と書き込みを分ける

`src/infra/goals/service.ts` の登録を、準備と確定の2段に分ける。

- 準備（`prepareGoalCreation`・`prepareReservedGoalRegistration`）は、ロックを取らずに呼ぶ。入力の検証、保存済みのゴールとの照合、登録イベントが届いたかの確認、形式検証までを行い、何も書かない。返すのは、確定に要る値（入力、検証の記録の状態、検証の要約）をまとめた `PreparedGoalRegistration` である。
- 確定（`commitGoalRegistration`）は、ロックの中で呼ぶ。条件を確かめ直してから、プロジェクトの登録、ブランチ、`goal.json`、登録イベント（再検証なら `goal.json` の更新）を書く。形式検証は呼ばない。

`PreparedGoalRegistration` は2種類あり、型は次のとおりにする。`ReservedGoalOutput` は `z.output<typeof reservedGoalInputSchema>` である。

```ts
export type PreparedGoalRegistration =
  | {
    readonly kind: 'create';
    readonly input: ReservedGoalOutput;
    /** 予約から作るとき true。確定で予約のブランチが無いことを確かめる。 */
    readonly reserved: boolean;
    /** 準備のときの initialRegistrationVerification の結果。 */
    readonly registrationVerification: Goal['registrationVerification'];
    /** 検証が合格したときの作業記録の要約。検証しなかったときは undefined。 */
    readonly verificationSummary: string | undefined;
  }
  | {
    readonly kind: 'existing';
    readonly input: ReservedGoalOutput;
    /** 再検証したときだけある。summary が undefined なら、検証が要らなくなっていた。 */
    readonly reverification: { readonly goal: Goal; readonly summary: string | undefined } | undefined;
  };
```

`create` は、ゴールがまだ無いとき（MCP の作成と、予約の最初の承認）に作る。`existing` は、予約のゴールが保存済みのときに作る。`existing` の `reverification` が無いのは、保存済みのゴールが検証を要しない場合である。

準備の中身は、今の `recoverReservedGoal` と `createRegisteredGoal` の検証までの部分を、順序を変えずに移したものである。保存済みのゴールがあれば、`assertMatchingReservation` で照合し、登録イベントの到着を確かめ、もう一度読み直して照合する（L102–123）。検証が要らなければ、その場で準備を終える。要るのに再検証を頼まれていなければ、`Reserved goal verification has not passed` で止める（L125）。頼まれていれば検証を実行する。ゴールが無ければ、予約のブランチが無いことを確かめ（L130–132）、再検証を頼まれていたら止める（L134）。そのうえで検証を実行する（L36–40）。

`createGoal`・`registerReservedGoal`・`reverifyReservedGoal` は残し、準備と確定を続けて呼ぶだけの関数にする。ロックを取らずに使う試験が多いためである。本番の呼び出し元は、準備と確定を直接呼ぶ。`recoverReservedGoal` は消す。`registrationVerification.ts` の `reverifyRegisteredGoal` も、検証だけをする関数と、`goal.json` に書く関数の2つに分ける。

### ロックの順

承認の確定は、A_R、L_R の順に取る。MCP の作成の確定は、今と同じく L_R だけを取る。

上の表の取り方を並べると、ロックの順は L_W → A_R → L_R の1本にそろう。

- ワークスペースの変更は L_W → A_R
- ワークスペースの manager の解任は L_W → L_R
- director の MCP の束は、A_R を持ったまま同じ束の解任を実行するので A_R → L_R

確定を L_R → A_R の順にすると、3つ目と逆になる。承認の確定と、同じリポジトリの `takt_add_manager` と解任を含む束が同時に実行されると、互いに相手を5秒待ち、少なくとも片方が失敗する。

この順に合わない取り方が1つだけ、取り込みの前からある。director の MCP の束が、`takt_add_manager`（A_R）とワークスペースの manager の `takt_fire_manager`（L_W）を同時に含む場合で、A_R → L_W になり、ワークスペースの変更と逆になる。今回の直しでは手を入れず、「上げる点」に入れた。

ロックはどれも5秒で取得をあきらめるので、順が逆でも止まったままにはならず、片方が失敗する。確定でロックを持つのは、ブランチの作成と数個のファイルの書き込みのあいだだけである。

### ロックの中で確かめ直す条件

確定は、A_R と L_R を取った後で、書く前に次を確かめる。

1. **承認した manager（director の承認だけ）。** 登録案の `managerId` が `listDirectorManagers` の返す現役の manager にあり、その担当に対象のリポジトリが入っているか。新しく作る `isApprovedManagerAssigned` で確かめる。解任の印は L_R、所属は A_R の下で書かれるので、両方を持っていれば、確かめてから書くまでのあいだに変わらない。
2. **検証の設定。** `initialRegistrationVerification(cwd, specifications)` の `status`（`pending`・`not_required`・無し）が、準備のときと同じか。
3. **ゴールとブランチ（`create`）。** `goal.json` がまだ無いか（`store.assertAbsent`）。予約から作る場合は、予約のブランチもまだ無いか（`hasGoalRegistrationBranch`）。
4. **保存済みのゴール（`existing`）。** ゴールを読み直し、`assertMatchingReservation` で予約と照合する。再検証の結果は、今と同じく `store.update` の中で書く。そこでは、まだ検証が要る記録かと、仕様が準備のときと同じかを確かめる（`registrationVerification.ts` L116–124）。
5. **ブランチの名前。** 開始ブランチと統合ブランチは、確定の中の `prepareGoalBranch` が今と同じく解決する。消えていれば、何も書かずに失敗する。

予約そのものと登録案は確かめ直さない。コードを読むかぎり、会話の状態を書くのは、ターンの中の `save_conversation` の要求と、会話が無いときに作る `DaemonConversations.ensure`（`conversationState.ts` L48–55）だけである。ターンは同じ会話について1つずつ処理するので、承認のターンが続いているあいだに予約と登録案は変わらない。MCP の `goalProposalOperations.ts` は、`ConversationStateStore` を直接作るが、読むだけで（L98–104）、承認や取り下げは daemon へ送る（L118〜）。

manager の TUI の承認（担当の種類が `repository` か `workspace`）では、1 を確かめない。本家は、解任の後に manager の承認や MCP の作成がゴールを保存することを許している。`it-director-manager-concurrency.test.ts` の「finishes fire before approval can save after scanning」と「finishes fire before public MCP can save after scanning」がこの動きを確かめている。この文書は本家のこの扱いを変えない。

### 条件が変わったときの終わり方

どの場合も、確定は書く前に止まるので、作るものは何も無い。予約と登録案の扱いは次のとおりである。

| 変わったもの | 予約 | 登録案 | 返すもの |
|---|---|---|---|
| 承認した manager が解任された、またはリポジトリの担当が変わった | 消す | 消す（リビジョンを1つ進めて `pending: null`） | 新しいエラーコード `approved_manager_changed` |
| 検証の設定 | 消す | 残す | `registration_recovery`（`GoalRegistrationRecoveryError('Registration verification setting changed while the specifications were verified')`） |
| 検証のあいだにゴールが保存された | 残す | 残す | `store.assertAbsent` の `Goal already exists: <ID>`（`operation_failed_with_reason`） |
| 検証のあいだに予約のブランチができた | 残す | 残す | `registration_recovery`（今と同じ） |
| 再検証のあいだに仕様が変わった、ゴールが消えた | 残す | 残す | `registration_recovery`（今と同じ） |

予約を消すか残すかは、今の `catch`（`conversationService.ts` L239–250）の決め方をそのまま使う。成果物（`goal.json` かゴールのブランチ）が残っていなければ消し、残っていれば残す。

manager が変わった場合だけ、登録案も消す。登録案の `managerId` は古い manager を指したままなので、残すと次の承認は L200–202 の `resolveDirectorManager` で `Manager is outside the daemon assignment` になり、`operation_failed` で止まり続ける。人は取り下げてから director に出し直させるしかない。登録案を消しておけば、director が今の担当で登録案を出し直せる。予約と登録案は、`catch` の中で1回の `state.save({ approval: null, proposal: { revision: nextRevision(state.current.revision), pending: null } })` で消す。成果物が残っている場合（`existing` の再検証の途中で担当が変わった場合）は、予約も登録案も残し、同じエラーを返す。

新しいエラーコードの文言は次のとおり。

- ja：`登録案を承認した後に、担当の manager が解任されたか、リポジトリの担当が変わりました。ゴールは登録せず、登録案を取り下げました。今の担当で登録案を出し直してください。`
- en：`The manager named in the proposal was fired, or the repository moved to another manager, after the approval started. The goal was not registered and the proposal was withdrawn. Ask for a new proposal for the current manager.`

検証のあいだにゴールが保存された場合、予約は残る。次の承認は保存済みのゴールの経路に入り、照合と登録イベントの確認が通れば、そのゴールを登録済みとして返す。2つ目のゴールは作らないので、登録は一度だけになる。

### 本家とフォークの直しの意図を弱めないこと

- **予約の照合**（本家 #2099、`fe70434b6`）。`creationOrigin`・`directorProposal` を含む `assertMatchingReservation` は、準備で2回、確定でもう1回行う。回数は増えるだけで減らない。
- **再検証の門**（フォークの [#84](https://github.com/j5ik2o/takt/issues/84)）。保存済みのゴールの検証を実行するのは、`reverifyRegistration` を付けた承認だけのまま変えない。準備の判断の順序も、ゴールが無いときの再検証を何も作らずに止めることも、今と同じにする。
- **解任と作成を1つずつ行わせるロック**（本家 #2099）。ゴールを書くのは L_R の中だけで、解任が未完了のゴールを探して印を書くのも L_R の中である。解任は、保存されたゴールを見つけて断るか、先に解任を済ませるかのどちらかになる。後者のとき、director の承認は確かめ直しで止まる。manager の承認と MCP の作成は、本家と同じく保存まで進む。

### 解任が検証のあいだに勝ったとき

| 承認・作成の種類 | 結果 |
|---|---|
| director の承認 | `approved_manager_changed`。ゴールは作らず、予約と登録案を消す。manager は解任されたまま。 |
| manager の TUI の承認 | ゴールを登録する。manager は解任されたまま（本家の動きのまま）。 |
| MCP からのゴール作成 | ゴールを作る。manager は解任されたまま（本家の動きのまま）。 |

## Quint の扱い

### 既存のモデルの6つの不変条件

`specs/quint/goal-registration-recovery/` の6つの不変条件は、直した後の本番でも成り立つ。モデルの `Creating`（検証が済み、まだ何も書いていない）は、直した後の「準備が終わり、確定の確かめ直しの前」にそのまま対応する。確定が止まる道は、成果物の無いまま予約を解放する道で、検証が不合格のときの道と同じ形である。

そこで、モデルに定数 `RECHECK_BEFORE_WRITES` を足し、`fixedCode` だけで有効にした。有効なときは、`Creating` から `abortBeforeWrites` に進める。この遷移は、予約を解放し、選んだ場合は登録案も消す。6つの不変条件は変えていない。再検証の道（`Reverifying` → `ReverifyPassed` → `recordReverification`）は、検証と書き込みが今も別の段で、あいだに `crash` が入る。ロックの外へ出しても形は変わらない。

確かめたことは次のとおり。どれも `quint` 0.32.0、`--seed=0x84` である。

- `fixedCode` の `safety`（6条件すべて）は、10万本・40歩で違反なし。
- 証拠（`--witnesses`）は、元の4つと新しく足した2つがすべて到達した。新しい2つは、検証が合格した後に止まって予約を解放した `releasedAfterPassedVerification`（6,766本）と、止まった後に登録し直した `registeredAfterAbort`（88本）である。
- わざと壊した版として、一時のコピーで `abortBeforeWrites` を `BranchCreated` から始められるようにした。`reservationMatchesArtifacts` が違反を返した（1万本・30歩）。確かめ直しは、最初の書き込みより前でなければならない。
- `currentCode` と `revertedRetryFix` の8件も流し直し、違反の有無が README の表と同じになることを確かめた。状態に欄を1つ足したので、再現の seed は変わった。README の表を書き直してある。
- `quint test` は `currentCodeTest` 3件、`fixedCodeTest` 9件が通った。

### 新しいモデル `specs/quint/goal-registration-lock/`

#249 と #251 は、既存のモデルが範囲の外としている部分で起きている。同じ会話の外からの書き込みと、ロックの部分である。そこで、ロックと他の操作だけを扱う小さなモデルを別に作った。1つの director の承認と、同じリポジトリに対する他の操作（ワークスペースへの追加・削除、解任、用意、別のゴールの作成）が、どの段のあいだにも入る。

不変条件は5つある。

| 不変条件 | 意味 |
|---|---|
| `noLockWaitOnVerification` | 承認が検証のために持つロックを、他の操作が待たない（#249） |
| `registeredForApprovedManager` | ゴールを書くのは、承認した manager が現役でリポジトリを持っているあいだだけ（#251） |
| `stoppedApprovalLeavesNothing` | 検証の不合格か確かめ直しで止まった承認は、何も書かず予約も残さない |
| `withdrawnProposalCleared` | 確かめ直しで止まった登録案は消える |
| `atMostOneRegistration` | ゴールと登録イベントは多くても1つ |

共通の方針の4つの確認は、次のとおりである。

(a) **わざと壊した版。** 3つの定数で、壊した版を3つ作った。`mergedCode` は取り込んだ後のコード（`95feaa1ec`）で、`noLockWaitOnVerification` と `registeredForApprovedManager` を破る。Apalache の最短の反例は、それぞれ実測の2件と同じ形になった。検証の途中の作成がロックを待つ形と、検証の途中にワークスペースへ追加してから書く形である。`verifyOutsideOnly`（検証を外に出しただけ）は、`registeredForApprovedManager` を破る。`recheckWithoutAssignmentLock`（確かめ直しを L_R の下だけで行う）も同じ条件を破り、反例は確かめ直しと書き込みのあいだにワークスペースへの追加が入る形になった。残りの3つの条件は、どの版でも破れない。そのため、一時のコピーを1か所ずつ書き換えて、3つとも違反を返すことを確かめた。

(b) **各 action が1回は起きること。** 直した版を10万本・30歩で流し、すべての action に1つずつ置いた証拠が到達した。検証の途中の解任（27,629本）と、検証の途中の追加（41,568本）も到達している。

(c) **本番との対応表。** モデルの先頭の注釈と README に、action ごとの本番の関数と、そのとき持つロックを書いた。関数の名前は、この文書が決める直した後の名前にそろえた。

(d) **範囲。** 扱うのは、1つの承認、1つのリポジトリ、リポジトリの manager を指す登録案である。ロックの待ち時間は時間として持たず、検証のために持つロックを待ったことだけを記録する。書き込みは1段にまとめ、途中の停止は既存のモデルに任せた。manager の TUI の承認とロックの順序は、このモデルの外である。ロックの順は、この文書でコードの取り方を全部並べて確かめた。

直した版は、`quint run` の10万本・30歩と、`quint verify`（Apalache）の25歩までで、5条件とも違反が無かった。

## red の試験（Sonnet に頼む）

### 新しい heavy IT：`src/__tests__/it-goal-registration-lock.test.ts`

ファイル名が `it-*.test.ts` なので、`scripts/test-classification.mjs` の `parallelIntegrationTestGlobs` で heavy parallel IT に入る。`tsconfig.tests.json` に足す。足した後、`releaseVerificationWiring.test.ts` を単独で流し、このファイルも `npm test -- src/__tests__/it-goal-registration-lock.test.ts` で単独で流す。

検証は、眠る子プロセスでは止めない。`import * as formalSpecVerifier from '../infra/formal-spec/formalSpecVerifier.js'` に対して `vi.spyOn(formalSpecVerifier, 'runFormalSpecVerification')` を使い、`deferred` で止める。返す値は `goal-service.test.ts` の `result('passed')` と同じ形にする。設定は、隔離された設定の場所（`getGlobalConfigDir()`）の `config.yaml` に `manager.verify_on_register: true` と `assistant.formal_spec: true` を書く。登録案には `specifications: { quint: 'module csv {}' }` を入れる。

director の承認は、`helpers/manager-approval.ts` に `directorApproval(configDirectory, repositoryDirectory, managerId, signal, revision?)` を足して流す。`managerApproval` と同じ形で、`state.assignment` を `{ kind: 'daemon' }` にし、`state.pending` に `managerId` を入れる。保存された変更（`state_saved` の要求）は記録して、試験から読めるようにする。

最初の7件は、直す前のコードで落ちる。ロックを待つものは5秒の取得待ちのあとに失敗する。それ以外は、古い manager のまま登録すること、確定で A_R を取らないこと、設定を確かめ直さないことで落ちる。直した後は、検証を止めたままでもすぐ終わる。最後の `keeps one goal …` は、直す前のコードでも `store.create` の中の `assertAbsent` で2つ目を断るので、通るかもしれない。直した後の守りの試験として置く。

| 試験の名前 | 確かめること | 本番のどこを外すと落ちるか |
|---|---|---|
| `fires the approved repository manager while the director approval verifies, then withdraws the proposal` | 検証を止めたまま `fireDirectorManager` が `{ managerId }` で終わる。検証を進めると、承認は `approved_manager_changed` のエラーになる。ゴール・ブランチ・登録イベントは0件で、保存された変更は `approval: null` と `pending: null`。 | 検証をロックの中へ戻す（解任が5秒で失敗する）。確かめ直しを外す（ゴールが登録される）。 |
| `creates another public goal while the director approval verifies` | 検証を止めたまま、同じリポジトリで別の ID の `createTaktGoal` が成功する。検証を進めると、承認のゴールも登録される。ゴールは2件、登録イベントはゴールごとに1件。 | 検証をロックの中へ戻す（作成が `I/O deadline exceeded` になる）。 |
| `withdraws a director proposal when its repository joins a workspace during verification` | 検証を止めたまま `addWorkspaceRepository` が成功する。検証を進めると、承認は `approved_manager_changed` で、何も書かない。続けて、ワークスペースの manager の ID で登録案を出し直して承認すると、ゴールが1件登録され、承認の記録の `managerId` はワークスペースの manager の ID になる。 | 確かめ直しを外す（古い manager ID のまま登録される）。登録案を消す処理を外す（出し直す前に古い登録案が残る）。 |
| `holds the assignment lock between the recheck and the writes` | `GoalStore.prototype.create` を止めたまま `addWorkspaceRepository` を始めると、`create` を進めるまで `workspace.json` が変わらない。`FileAsyncLock.prototype.acquire` を記録し、承認が `assignment-locks` を `manager-locks` より先に取ることも確かめる。 | 確定で A_R を取る処理を外す。A_R と L_R の順を入れ替える。 |
| `fires during a manager approval verification and still registers the goal` | manager の承認（`managerApproval`）の検証を止めたまま、解任が成功する。検証を進めると、ゴールが登録され、manager は解任されたまま。 | 検証をロックの中へ戻す。manager の承認にも確かめ直しを入れる（本家の動きと変わる）。 |
| `creates a public goal while a reserved goal is re-verified` | 検証が `pending` のまま保存されたゴールと予約を用意し、`reverifyRegistration` 付きの承認の検証を止める。そのあいだに別のゴールの `createTaktGoal` が成功する。検証を進めると、予約のゴールは `passed` になり、ゴールは2件。 | 再検証をロックの中へ戻す。 |
| `releases the reservation when the verification setting changes during verification` | 検証を止めたまま `config.yaml` の `verify_on_register` を `false` にする。検証を進めると、承認は `registration_recovery` で、何も書かず、予約は消え、登録案は残る。続けて承認し直すと、`registrationVerification: { status: 'not_required' }` のゴールが1件登録される。 | 確定の中で検証の設定を確かめ直す処理を外す（`passed` の記録で登録される）。 |
| `keeps one goal when the reserved goal is saved by another writer during verification` | 承認の検証を止めたまま、同じ予約の入力で `registerReservedGoal` を別に呼び、ゴールを保存させる。差し替えは `mockImplementationOnce` で最初の1回だけ止め、この2回目の検証は止めない。検証を進めると、承認はエラーで、`goal.json` のバイト列と登録イベントの件数は変わらず、予約は残る。もう一度承認すると、同じゴールを `goal_registered` で返す。 | 確定の中の `store.assertAbsent` を外す。 |

### 単体の試験に足すもの

| ファイル | 試験の名前 | 確かめること | 本番のどこを外すと落ちるか |
|---|---|---|---|
| `goal-service.test.ts` | `prepares a registration by verifying without writing` | `prepareReservedGoalRegistration` の後、検証は1回、`create`・`prepareGoalBranch`・`saveManagerEvent`・`registerProject` は0回。 | 準備に書き込みを入れる。 |
| `goal-service.test.ts` | `commits a prepared registration without running the verifier again` | `commitGoalRegistration` の後、検証は準備の1回だけで、保存したゴールは `completed`・`passed` で作業記録が1件。 | 確定で検証を呼ぶ。 |
| `goal-service.test.ts` | `refuses to commit when the verification setting changed after preparation` | 準備の後に `verifyOnRegister` を `false` にすると、確定は `GoalRegistrationRecoveryError` で、何も書かない。 | 確かめ直しの 2 を外す。 |
| `goal-service.test.ts` | `refuses to commit a creation when the goal appeared after preparation` | 準備の後にゴールを置くと、確定は失敗し、`create` もブランチの作成も呼ばない。 | 確かめ直しの 3 を外す。 |
| `manager-conversation-turn-service.test.ts` | `withdraws the proposal when the approved director manager changed under the locks` | `isApprovedManagerAssigned` が `false` を返すと、結果は `approved_manager_changed` で、保存は `approval: null` と `pending: null` の1回、確定は呼ばない。 | 確かめ直しを外す。登録案を消す処理を外す。 |
| `manager-conversation-turn-service.test.ts` | `keeps the reservation when the approved manager changed after artifacts exist` | 成果物がある（`hasGoalRegistrationArtifacts` が `true`）と、同じエラーで、予約も登録案も保存し直さない。 | 成果物の有無を見ずに消す。 |
| `manager-conversation-turn-service.test.ts` | `verifies before taking the registration locks` | 準備が、`withRepositoryAssignmentLocks` と `withManagerLifecycleLock` の差し替えが呼ばれる前に終わる。 | 準備をロックの中へ戻す。 |

### 書き換えが要る既存の試験

直すと、ロックの中で呼ぶ関数が `registerReservedGoal`・`createGoal` から `commitGoalRegistration` に変わる。次の試験は差し替える先を `commitGoalRegistration` にする。

| ファイル | 試験 | 書き換え |
|---|---|---|
| `it-director-manager-concurrency.test.ts` | L90 `waits for approval in another process before fire checks every goal` | `registerReservedGoal` の差し替えを `commitGoalRegistration` にする |
| 同上 | L141 `serializes public creation across workspace $mutation` | `createGoal` の差し替えを `commitGoalRegistration` にする |
| 同上 | L232 `waits for public MCP creation before fire scans` | 同上 |
| 同上 | L334 `finishes fire before approval can save after scanning` | 子の承認は A_R を先に取るので、`child.wait('acquired')` を `manager-locks` のパスの `acquired` に絞る |
| 同上 | L362 `releases the lifecycle lock after registration failure` | `registerReservedGoal` の `mockRejectedValueOnce` を `commitGoalRegistration` にする |
| 同上 | L373 `cancels approval while waiting for the lifecycle lock` | 承認は A_R を先に取るので、`acquire` の差し替えで `attempting` を解くのを `manager-locks` のパスに絞る。絞らないと、L_R を待つ前に取り消すことになる |
| `manager-conversation-turn-service.test.ts` | L56–57 の `vi.mock('../infra/goals/service.js')` を使う試験すべて | `registerReservedGoal`・`reverifyReservedGoal` の差し替えを `prepareReservedGoalRegistration`・`commitGoalRegistration` にする。`assignmentLock.js` も、L64–68 の `managerLifecycleLock.js` と同じ形で差し替える。L43 の `managers.js` の差し替えに `isApprovedManagerAssigned` を足す |
| `mcpOperations.test.ts` | L39–42 の `createGoal` の差し替えを使う試験（L962〜） | `prepareGoalCreation`・`commitGoalRegistration` の差し替えにし、両方に入力と signal が渡ることを確かめる |

割り当てロックを持ったまま止まる子のモード `add-paused`・`remove-paused`（`helpers/manager-lifecycle-child.ts`）を使うのは `it-manager-workspaces.test.ts` L653 だけで、そこでは承認を流さない。`managerLifecycleLock.js` だけを差し替えて承認を流すのは `manager-conversation-turn-service.test.ts` だけである。ほかに承認を流す試験（`it-daemon-conversations.test.ts`、`it-manager-workspaces.test.ts` L1429 など）は本物のロックを使うので、A_R が増えても書き換えは要らないはずである。

`goal-service.test.ts`・`it-conversation-goal-registration.test.ts`・`it-goal-git-registration.test.ts` は、`createGoal`・`registerReservedGoal`・`reverifyReservedGoal` を直接呼ぶ。この3つの関数は準備と確定を続けて呼ぶ形で残すので、書き換えは要らないはずである。流して確かめる。

## 本番の直し（muse に頼む）

| ファイル | 関数 | すること |
|---|---|---|
| `src/infra/goals/registrationVerification.ts` | `reverifyRegisteredGoal` | 2つに分ける。`runRegistrationReverification(cwd, goal, signal): Promise<string \| undefined>` は、検証が要らなくなっていれば `undefined` を返し、要れば `verifyGoalSpecificationsForRegistration` を呼んで要約を返す。何も書かない。`recordRegistrationReverification(cwd, goal, summary)` は、`summary` が `undefined` なら L112–113 の更新、それ以外なら L116–124 の更新をする。`reverifyRegisteredGoal` は消す |
| `src/infra/goals/service.ts` | 新しい型 `PreparedGoalRegistration` と `ReservedGoalOutput` | 「検証と書き込みを分ける」の型をそのまま書き、`export` する |
| 同上 | 新しい内部の `prepareCreation(input: ReservedGoalOutput, reserved: boolean, signal)` | 今の `createRegisteredGoal` の L33–40（`signal` の確認、`store.assertAbsent`、`initialRegistrationVerification`、`pending` なら `verifyGoalSpecificationsForRegistration`）を行い、`{ kind: 'create', input, reserved, registrationVerification, verificationSummary }` を返す |
| 同上 | 新しい `prepareGoalCreation(input: GoalCreateInput, signal?)` | `signal?.throwIfAborted()` の後、`prepareCreation(GoalCreateInputSchema.parse(input), false, signal)` を返す |
| 同上 | 新しい `prepareReservedGoalRegistration(request: ReservedGoalInput, reverify: boolean, signal?)` | 今の `recoverReservedGoal` L97–134 と同じ判断を同じ順で行う。保存済みのゴールが検証を要しなければ `{ kind: 'existing', input, reverification: undefined }` を返す（L124）。L127 は `runRegistrationReverification(input.cwd, latest, signal)` を呼び、`{ kind: 'existing', input, reverification: { goal: latest, summary } }` を返す。L135 は `prepareCreation(input, true, signal)` に替える |
| 同上 | 新しい `commitGoalRegistration(prepared, signal?)` | `create` なら、`signal?.throwIfAborted()`、`store.assertAbsent(input.id)`、`reserved` なら `hasGoalRegistrationBranch` が真のとき `GoalRegistrationRecoveryError('A branch for this reservation requires explicit reconciliation')`、`initialRegistrationVerification(input.cwd, input.specifications)?.status` が `prepared.registrationVerification?.status` と違えば `GoalRegistrationRecoveryError('Registration verification setting changed while the specifications were verified')`、の順に確かめる。そのあと今の `createRegisteredGoal` の L42–70 を、検証の結果を `prepared` から取って行う。`existing` なら、ゴールを読み直し（無ければ `GoalRegistrationRecoveryError('Reserved goal no longer exists')`）、`assertMatchingReservation` で照合する。`reverification` があれば `recordRegistrationReverification(input.cwd, reverification.goal, reverification.summary)` を返す。無ければ、検証を要しないならそのゴールを返し、要するなら `GoalRegistrationRecoveryError('Reserved goal verification has not passed')` を投げる。`assertMatchingReservation` は、準備と確定の両方から呼べるよう、`recoverReservedGoal` の中の関数からモジュールの関数に出す |
| 同上 | `createGoal`・`registerReservedGoal`・`reverifyReservedGoal` | 準備と確定を続けて呼ぶだけにする。`recoverReservedGoal` と `createRegisteredGoal` は消す |
| `src/features/director/managers.ts` | 新しい `isApprovedManagerAssigned(configDirectory, managerId, canonicalRepository): Promise<boolean>` | `listDirectorManagers` の `managers` から ID で探す。無ければ `false`。担当の各ディレクトリが `canonicalRepository` と同じか、`realpath` した結果が同じなら `true`（`ENOENT` のディレクトリは比べずに次へ進む）。それ以外は `false`。登録簿を読めないエラーは、`false` にせずそのまま投げる |
| `src/features/manager/conversationService.ts` | `approve_summary` の L228–250 | L231–235 の代わりに、ロックの外で `prepareReservedGoalRegistration` を呼ぶ。そのあと `withRepositoryAssignmentLocks(configDirectory, [repositoryDirectory], io.signal, () => withManagerLifecycleLock(configDirectory, managerId, io.signal, …))` の中で、`assignment.kind === 'daemon'` なら `isApprovedManagerAssigned(configDirectory, selectedManagerId, repositoryDirectory)` を確かめ、`false` なら `ConversationError('approved_manager_changed')` を投げる。通れば `commitGoalRegistration` を呼ぶ。`catch` では、このエラーで成果物が無いときに限り、`state.save({ approval: null, proposal: { revision: nextRevision(state.current.revision), pending: null } })` を1回行う。それ以外は今の処理のまま |
| `src/features/manager/conversationErrors.ts` | `ConversationErrorCode` | `'approved_manager_changed'` を足す |
| `src/shared/i18n/labels_ja.yaml`・`labels_en.yaml` | `manager.conversation.approved_manager_changed` | 「条件が変わったときの終わり方」の文言を、`registration_recovery` の行の後に足す |
| `src/features/mcp/goalOperations.ts` | `createTaktGoal` の L110–111 | ロックの外で `prepareGoalCreation({ ...input, cwd: root }, signal)` を呼び、`withManagerLifecycleLock` の中で `commitGoalRegistration(prepared, signal)` を呼ぶ |
| `docs/configuration.ja.md`・`configuration.md`・`configuration.zh-CN.md` | 「ゴール登録時の検証」の節 | 3点を足す。検証は manager のロックを持たずに実行し、そのあいだも解任・ゴール作成・ワークスペースの変更ができること。director の登録案は、検証のあいだに担当の manager が解任されるか担当が変わると、登録せずに取り下げること。検証のあいだに設定が変わったら、もう一度承認すれば今の設定で登録すること |

## 上げる点

1. **director の MCP の束が A_R → L_W の順で取る。** `takt_add_manager` とワークスペースの manager の `takt_fire_manager` が同じ HTTP の束に入ると、A_R を持ったまま L_W を取る。ワークスペースの変更（L_W → A_R）と逆である。取り込みの前からある形で、どちらかが5秒で失敗するだけだが、今回は直していない。
2. **束のあいだ A_R を持ち続ける。** 同じ束に時間のかかる呼び出しがあると、そのあいだ承認の確定は A_R を5秒待って失敗する。ワークスペースの変更も今すでに同じである。
3. **登録済みの承認を取り直す道（L203–206）は範囲の外にした。** 登録済みの承認をもう一度送ると、ゴールを読む前に古い manager を解決する。担当が変わった後は、登録済みのゴールを読めず `operation_failed` になる。今回の後退とは別なので、直していない。
4. **manager の TUI の承認は確かめ直さない。** 本家と同じく、解任の後でも登録する。director の承認との違いを残すかは、本家の方針しだいである。
5. **新しいエラーコードを足す。** `approved_manager_changed` は TUI と Slack で、ほかのコードと同じく `manager.conversation.<code>` の文言で出る。コードを見て表示を変えている画面は見つからなかったが、Slack の画面では確かめていない。
6. **設定が変わったときに `registration_recovery` を返す。** 文言は「ゴール登録の復旧が必要です」で、実際には承認し直せば済む。専用のコードを作るほどの頻度ではないと判断した。

## 確かめていないこと

- 直した後のコードは、まだ無い。この文書の振る舞いは、モデルと設計で確かめただけである。
- 別のプロセスどうしの実測はしていない。上の実測は、承認と他の操作を同じ Node のプロセスで流した。
- 実際の Slack と director の画面で、新しいエラーの文言がどう見えるか。
- 7.2 秒は待ちを作るための遅延である。実際の仕様の検証時間は、短い仕様1つで測っただけである。
