# 上流 main の取り込み（2026-11-29）: 形式検証と fetch をライフサイクルロックの外に出す

[PR #248](https://github.com/j5ik2o/takt/pull/248) の取り込みで、ゴールの登録は、manager のライフサイクルロックを持ったまま形式検証と `git fetch origin` を行うようになった。その結果、2つの後退が入った。

- [#249](https://github.com/j5ik2o/takt/issues/249)：検証か fetch に5秒より長くかかると、そのあいだ同じリポジトリの manager の解任と、MCP からのゴール作成が `I/O deadline exceeded` で失敗する。
- [#251](https://github.com/j5ik2o/takt/issues/251)：検証のあいだにリポジトリがワークスペースへ移っても、director の承認は古い manager の提案のままゴールを登録する。

直し方は2つの部分に分かれ、この文書も節を分けて書く。

- **#249 の部分（検証と fetch をロックの外へ）。** 登録を、ロックの外で行う準備と、ロックの中で行う確定に分ける。準備は開始ブランチの fetch と形式検証を行い、ゴールの記録は書かない。確定はネットワークを使わず、検証の設定をファイルから読み直し、ゴール・ブランチ・開始の ref が準備のときと同じかを確かめてから書く。director の承認では、承認した manager が解任されていないことも L_R の下で確かめる。この部分だけで #249 は直り、#251 は今より悪くならない。
- **#251 の部分（担当の照らし合わせと予約の扱い）。** director の承認の確定は、割り当てロック、ライフサイクルロックの順に取り、承認した manager がまだ現役でリポジトリを持っているかを確かめる。予約の道を「確認済みの登録を返す」「保存済みのゴールを回復する」「新しく書く」の3つに分け、担当が変わったあとも会話が塞がらないようにする。

この文書は、2回目の読み（重3件・中5件・軽1件）を受けて書き直したものである。主な変更は、遅延なしの実測の取り下げ、fetch を準備へ移すこと、設定のキャッシュを通さない読み直し、#249 の部分に入れる解任の確認、保存済みのゴールの回復の道である。指摘ごとの扱いは「読み手の指摘への対応」にまとめた。

コードの行は、すべて `95feaa1ec` のものである。このコミットと今の枝の先端（`67d05d5c8`）のあいだで、`src/` に差分は無い。

## 今の動き

### ロックの種類

この文書では、ロックを次の3つの記号で呼ぶ。どれも `src/infra/daemon/fileLocks.ts` の `acquireFileLocks` で取るファイルロックで、取得待ちは1個ごとに5秒で打ち切る（L13–19）。取った後に持ち続ける時間には上限が無い。1回の呼び出しで複数のロックを取るときは、パスの辞書順に取る（L14）。

| 記号 | ファイル | 取る関数 |
|---|---|---|
| L_R | `conversations/manager-locks/<リポジトリの manager ID>.lock` | `withManagerLifecycleLock(s)`（`src/infra/conversations/managerLifecycleLock.ts`） |
| L_W | `conversations/manager-locks/<ワークスペースの manager ID>.lock` | 同上 |
| A_R | `conversations/assignment-locks/<リポジトリの manager ID>.lock` | `withRepositoryAssignmentLocks`・`acquireRepositoryAssignmentLocks`（`src/infra/conversations/assignmentLock.ts`） |

リポジトリの manager ID は `conversationId({ kind: 'repository', repositoryDirectory })` で、L_R と A_R は同じ ID の別のファイルである。

### 操作ごとのロックの順

| 操作 | 取る順 | 持っているあいだにすること | コード |
|---|---|---|---|
| 登録案の承認（manager の TUI と director の両方） | L_R | 形式検証、プロジェクトの登録、開始ブランチの `git fetch origin`（開始ブランチを省いたとき、最大30秒）、ブランチ、`goal.json`、登録イベント | `conversationService.ts` L231–235 → `service.ts` `recoverReservedGoal` L96–136 → `createRegisteredGoal` L32–71（検証は L39、fetch は L44 → `git.ts` L55–64） |
| 予約の再検証（`reverifyRegistration`） | L_R | 照合、形式検証、`goal.json` の更新 | 同 L231–235 → `service.ts` L127 → `registrationVerification.ts` `reverifyRegisteredGoal` L109–125（検証は L115） |
| MCP からのゴール作成（`createTaktGoal`） | L_R | 承認と同じ | `goalOperations.ts` L110–111 → `service.ts` `createGoal` L27–30 → `createRegisteredGoal` |
| リポジトリの manager の解任 | L_R | 未完了のゴールを探し、解任の印を書く | `managerLifecycle.ts` L32、L60 |
| ワークスペースの manager の解任 | L_W → 所属するリポジトリの L_R（まとめて辞書順） | 同上 | `managerLifecycle.ts` L32、L61–62 |
| manager の用意（`addDirectorManager`） | 自分では取らない | 会話を作り、解任の印を消す | `managerLifecycle.ts` L14–28 |
| director の MCP の `takt_add_manager` | A_R（同じ HTTP の束の応答が終わるまで持つ） | 束の中の呼び出しをすべて実行する | `director/mcp.ts` L64、`mcp/requestResources.ts` L106–111、`mcp/responseResources.ts` L48–59 |
| ワークスペースへの追加・削除・改名 | L_W → A_R | `workspace.json` を書き直す | `workspaceRegistry.ts` `updateWorkspace` L119–128（L123） |
| ワークスペースの作成 | A_R | 同上 | `workspaceRegistry.ts` L90 |

`acquireFileLocks`・`withFileLocks` を呼ぶのは `managerLifecycleLock.ts` と `assignmentLock.ts` だけで、表はこの2つの呼び出し元をすべて並べたものである。

確定の書き込みの中で取るロックは、次のものだけである。どれも中で L_R・L_W・A_R を取らないので、ロックの順の結論には影響しない。

- `GoalStore.update` は、`goal.json.lock`（`src/infra/fs/file-lock.ts` の `withFileLock`）と `.takt/goal-execution.lock`（`withGoalExecutionLock`）を、この順に同期で取る（`store.ts` L120）。`GoalStore.delete` も同じ2つを取る（L130–134）。
- `GoalStore.create`、`registerProject`、`saveManagerEvent`、`DirectorManagerStateStore.setFired` は、ファイルロックを取らずに書く。

承認の処理は、ロックを取る前に manager を確かめている。director の承認なら、登録案の `managerId` を `resolveDirectorManager` で解決し（L200–202）、リポジトリがその manager の担当かを `resolveAssignedProjectRoot` で確かめる（L211）。ロックの中では確かめ直さない。予約が残っていても、登録済みの承認を取り直すときも、まずこの解決を通る（L203–206）。

取り込む前のフォーク（`52dddcbd3`）は、承認でも MCP の作成でもロックを取らずに検証していた。本家（`1b1e6bb7c`）のロックは、ゴールの作成と解任を1つずつ行わせるためのもので、本家には登録前の検証が無い。取り込みで両方を合わせた結果、検証がロックの中に入った。fetch は本家でもロックの中にある。

### 実測

隔離した場所で、承認と他の操作を同じ Node のプロセスから流した。`HOME` と `TAKT_CONFIG_DIR` を一時のディレクトリにし、一時の Git リポジトリを `registerProject` で登録した。daemon は起動していない。入力と結果の対は付録 A に残した。

1回目の設計では「遅延を入れなくても、解任が5秒で失敗する（5,002ms）」と書いた。2回目の読みでは、これが再現しなかった。測り直すと、5秒の失敗は、空の一時 `HOME` のせいで起きていた。`quint verify` は `$HOME/.quint` に Apalache が無いと、その場で取得して置く（145MB）。空の `HOME` では、検証のたびにこの取得が `verify` の段に入り、子の経過が 6.3〜10.2 秒になった。Apalache を置いた `HOME` では、同じ仕様の `verify` の子は 3.0 秒前後で終わり、承認は 3.8 秒、解任は 3.3〜3.4 秒待ってから、保存済みのゴールを見つけて断った。読み手の結果（3,796ms で断る）と同じ形である。そこで、遅延なしの 5,002ms と「実際の検証の時間だけでロックの上限を超える」という文は、設計から外した。

解任が5秒で失敗するのは、承認が L_R を持ったまま、解任の取得待ちの5秒より長く検証か fetch を続けたときである。次の実測は、どれもこの条件を満たす。

| 条件 | 解任 | 承認 |
|---|---|---|
| 検証あり、`parse` の子を 7.2 秒止める（1回目の実測。どれも空の `HOME`） | 5,001ms、`I/O deadline exceeded` | 17,587ms で登録 |
| 同上、MCP からの別のゴールの作成 | 5,050ms、`Goal creation failed: I/O deadline exceeded` | 14,528ms で登録 |
| 検証あり、遅延なし、空の `HOME`（Apalache の取得が入る） | 3回とも 5,003ms、`I/O deadline exceeded` | 7,529〜11,882ms で登録 |
| 検証あり、遅延なし、Apalache を置いた `HOME` | 3回とも 3,326〜3,418ms、未完了のゴールを見つけて拒否 | 3,768〜3,866ms で登録 |
| 検証なし、開始ブランチを省く、`git fetch origin` だけを 7.2 秒止める | 5,006ms、`I/O deadline exceeded` | 7,578ms で登録（`not_required`） |
| 検証なし、開始ブランチを指定 | 26ms、未完了のゴールを見つけて拒否 | 276ms で登録 |

1回目の実測では、空のワークスペースへの追加（32ms）と manager の用意（82ms）は、検証のあいだも成功した。ワークスペースへ追加した実行では、承認の記録の `managerId` がリポジトリ単独の manager ID のまま残り、`listDirectorManagers` が返したのはワークスペースの manager だけだった。これが #251 である。

fetch の行は読み手の実測（解任 5,002ms、承認 7,538ms）と同じ形で、形式検証を切っても #249 が起きることを示す。検証だけをロックの外へ出しても、開始ブランチを省いた登録は直らない。

## #249 の直し：検証と fetch をロックの外へ

この節だけで、#249 は直る。director の承認の担当の照らし合わせ（#251）は、次の節で足す。

### 準備と確定に分ける

`src/infra/goals/service.ts` の登録を、準備と確定の2段に分ける。

- 準備（`prepareGoalCreation`・`prepareReservedGoalRegistration`）は、ロックを取らずに呼ぶ。入力の検証、保存済みのゴールとの照合、登録イベントが届いたかの確認、検証の設定の読み込み、開始ブランチの解決（省いたときは fetch）、形式検証を行う。返すのは、確定に要る値をまとめた `PreparedGoalRegistration` である。
- 確定（`commitGoalRegistration`）は、ロックの中で呼ぶ。ネットワークを使わない。条件を確かめ直してから、プロジェクトの登録、ブランチ、`goal.json`、登録イベント（保存済みのゴールなら `goal.json` の更新）を書く。形式検証も fetch も呼ばない。

型は次のとおりにする。`ReservedGoalOutput` は `z.output<typeof reservedGoalInputSchema>` である。

```ts
/** 登録の検証の設定。キャッシュを通さずにファイルから読む。 */
export interface RegistrationVerificationSetting {
  /** manager.verify_on_register と assistant.formal_spec の実効値（プロジェクトが優先）の論理積。 */
  readonly required: boolean;
  /** 検証に渡すモデル検査の時間の上限。確定では照らし合わせない。 */
  readonly modelCheckTimeoutSeconds: number;
}

/** 準備で決めた開始ブランチ。 */
export interface GoalStartPlan {
  readonly branch: string;            // 新しく作るゴールのブランチ名
  readonly startBranch: string;
  readonly integrationBranch: string;
  /** 開始の commit を読んだ ref の完全な名前。refs/remotes/origin/<名前> か refs/heads/<名前>。 */
  readonly startRef: string;
  readonly commit: string;
}

export type PreparedGoalRegistration =
  | {
    readonly kind: 'create';
    readonly input: ReservedGoalOutput;
    /** 予約から作るとき true。確定で予約のブランチが無いことを確かめる。 */
    readonly reserved: boolean;
    /** 仕様が無いときは undefined（設定を照らし合わせない）。 */
    readonly setting: RegistrationVerificationSetting | undefined;
    readonly start: GoalStartPlan;
    /** 検証が合格したときの作業記録の要約。検証しなかったときは undefined。 */
    readonly verificationSummary: string | undefined;
  }
  | {
    readonly kind: 'existing';
    readonly input: ReservedGoalOutput;
    /** 準備で照合し、登録イベントの到着を確かめたゴール。確定はこれと同じゴールかを確かめる。 */
    readonly goal: Goal;
    /** 再検証したときだけある。summary が undefined なら、設定が検証を要しなかった。 */
    readonly reverification: { readonly setting: RegistrationVerificationSetting; readonly summary: string | undefined } | undefined;
  };
```

準備の中身は、今の `recoverReservedGoal` と `createRegisteredGoal` の確定より前の部分を、順序を変えずに移したものである。保存済みのゴールがあれば、`assertMatchingReservation` で照合し、登録イベントの到着を確かめ、もう一度読み直して照合する（L102–123）。検証が要らなければ、その場で準備を終える。要るのに再検証を頼まれていなければ、`Reserved goal verification has not passed` で止める（L125）。頼まれていれば設定を読み、要るなら検証する。ゴールが無ければ、予約のブランチが無いことを確かめ（L130–132）、再検証を頼まれていたら止める（L134）。そのうえで設定を読み、開始ブランチを解決し、要るなら検証する。

`createGoal`・`registerReservedGoal`・`reverifyReservedGoal` は残し、準備と確定を続けて呼ぶだけの関数にする。ロックを取らずに使う試験が多いためである。本番の呼び出し元は、準備と確定を直接呼ぶ。`recoverReservedGoal` と `createRegisteredGoal` は消す。

### 準備が書いてよいもの

準備は、ゴールの記録（`goal.json`、ゴールのブランチ、登録イベント、プロジェクトの登録簿、会話の状態）を書かない。ただし、次の2つは書く。どちらも今のコードがロックの中で書いているもので、ゴールの成果物には数えない。

- **検証の作業場所。** 検証は `.takt/runs/verify-*` を作り、合格なら消し、不合格なら診断のために残す（`formalSpecVerifier.ts` L796–825、`registrationVerification.ts` L80–91）。
- **fetch の ref。** `git fetch origin` は `refs/remotes/origin/*` と `FETCH_HEAD` を更新する。

予約（`approval: reserved`）は、準備より前に会話が書く（`conversationService.ts` L223–226）。これも準備の書き込みではない。

### 開始ブランチの解決をロックの外へ

今の `prepareGoalBranch`（`git.ts` L45–77）は、開始ブランチを省いたときに `git fetch origin` を最大30秒行い、そのあとで開始の commit を決める。これを準備に移し、確定ではネットワークを使わずに照らし合わせる。

準備（`prepareGoalBranch` を準備の関数として残し、戻り値に `startRef` を足す）は、今と同じ順で次を決める。

1. 統合ブランチは、指定 → `baseBranch` の設定 → 開始ブランチの順。開始ブランチは、指定 → 統合ブランチの設定 → `detectDefaultBranch` の順（L49–51）。
2. 開始ブランチを省いたときだけ fetch する。失敗しても続ける（L55–64）。
3. 開始の ref は、開始ブランチを指定したときは `refs/heads/<開始>`。省いたときは、fetch が成功して `refs/remotes/origin/<開始>` があればそれ、無ければ `refs/heads/<開始>` があればそれ、どちらも無ければ `refs/remotes/origin/<開始>`（L23–28 の優先順のまま）。その ref の commit を読む。
4. 統合ブランチがローカルにあることを確かめ、ゴールのブランチ名を作る（L74–75）。

確定は、新しい `assertGoalStart(cwd, start)` を呼ぶ。中身は `git rev-parse --verify <startRef>^{commit}` と、統合ブランチの `resolveLocalBranchCommit` だけで、どちらもネットワークを使わない。決めた ref が引けなければ、何も書かずに `Start branch reference <ref> no longer resolves` で失敗する。予約は、成果物が無いので今の `catch` の決め方で解放され、登録案は残る。次の承認は準備からやり直し、fetch も改めて行う。ref が別の commit を指すようになっていたら、確定の時点の commit からブランチを作る。開始ブランチの先が進むのはふつうのことで、形式検証の結果はブランチの中身に依らないからである。remote と local の選び直しはしない。準備で選んだ ref だけを読む。

確定の中に残る呼び出しは、`registerProject`（ローカルの登録簿）、`assertGoalStart`、`createGoalBranch`（`update-ref`）、`GoalStore.create`、`saveManagerEvent` で、どれもネットワークを使わない。`detectDefaultBranch` と `resolveConfigValue(cwd, 'baseBranch')` は準備だけで呼ぶ。ブランチ名は準備で決めた値を使い、確定で設定を読み直さない。

### 検証の設定を読み直す

`initialRegistrationVerification`（`registrationVerification.ts` L15–19）は、`resolveManagerConfig` と `resolveFormalSpecConfigurationWithoutPrompt` を通してグローバルの設定を読む。グローバルの設定は `GlobalConfigManager` がプロセスの中でキャッシュする（`globalConfigCore.ts` L69–78、L294–298）。同じ関数を確定で呼び直しても、キャッシュの古い値が返る。読み手は、一時のグローバル `config.yaml` を true から false に書き換えても、同じ Node で `pending → pending` のままであることを確かめている。プロジェクトの設定（`loadProjectConfig`）は呼ぶたびにファイルを読む。

そこで、新しい `readRegistrationVerificationSetting(cwd)` を `registrationVerification.ts` に置き、準備と確定の両方でこれを使う。

1. `getConfigSnapshot()` が値を返すなら、`Registration verification setting must not be read under a config snapshot` を投げる。スナップショットの中では、キャッシュを捨てても古い値が返るためである。今の呼び出し元（承認のターンと、`configScopes` を付けない `takt_create_goal`、`server.ts` L501、L213–248）は、スナップショットの外で動く。
2. `invalidateGlobalConfigCache()` を呼ぶ。manager の会話の準備（`conversationRuntime.ts` L43）と同じやり方である。
3. `resolveManagerConfig(cwd).verifyOnRegister` と `resolveFormalSpecConfigurationWithoutPrompt(cwd)` の `mode`・`modelCheckTimeoutSeconds` を読み、`{ required: verifyOnRegister && mode, modelCheckTimeoutSeconds }` を返す。

照らし合わせるのは `required` だけである。`required` は、`manager.verify_on_register` と `assistant.formal_spec` の実効値（プロジェクト → グローバル → 既定の順。`formal_spec` の `Y/n` は true、`y/N` は false）から決まる。モデル検査の時間の上限は照らし合わせない。上限は検査をいつ打ち切るかを決めるだけで、古い上限で合格した検証も合格である。`assistant.formal_spec` の `comments` は登録に関係しない。

準備は1回だけ読み、検証に渡す時間の上限もその値から取る（今の `runRegistrationVerification` L36 の2回目の読み込みは消す）。`initialRegistrationVerification` は、仕様と設定を受け取る純粋な関数 `initialRegistrationVerification(specifications, setting)` にする。

確定の照らし合わせは、新しく作る場合と再検証の両方で同じ規則にする。読み直した `required` が準備の値と違えば、`GoalRegistrationRecoveryError('Registration verification setting changed while the specifications were verified')` で、何も書かずに止める。向きは問わない。有効にする変更と競合した場合、未検証のまま `not_required` を保存しない。無効にする変更と競合した場合も止め、次の承認が今の設定で `not_required` を書く。設定のファイルにはロックが無いので、確定で読んでから書くまでの数ミリ秒の変更は防げない。保証するのは「確定で読んだ時点の設定と、書く記録が合う」ことである。

### 確定の中で確かめ直す条件

確定は、L_R を取った後で、書く前に次の順で確かめる。成果物の有無を先に見るのは、成果物があるときに予約を残す判断を、他の条件より先に決めるためである。

**`create`（新しく作る）**

1. `signal?.throwIfAborted()`。
2. `goal.json` がまだ無いか（`store.assertAbsent`）。
3. 予約から作るなら、予約のブランチがまだ無いか（`hasGoalRegistrationBranch`）。あれば `GoalRegistrationRecoveryError('A branch for this reservation requires explicit reconciliation')`。
4. 仕様があるなら、検証の設定（前の項）。
5. 開始の ref（`assertGoalStart`）。

ここまでがすべて通ってから、`registerProject`、`createGoalBranch`、`store.create`、`saveManagerEvent` の順に書く。`registerProject` も確かめ直しの後に置くので、止まったときに登録簿だけが書かれることは無い。

**`existing`（保存済みのゴール）**

1. 再検証したなら、検証の設定を読み直して照らし合わせる。
2. `store.update` の中で、つまり `goal.json.lock` の下の1回の読み取りで、次を確かめる。
   - ゴールがある。`getSync` の `Goal does not exist` は `GoalRegistrationRecoveryError('Reserved goal no longer exists')` に置き換える。
   - `assertMatchingReservation` で予約と合う。
   - `createdAt` と `branch` が、準備で配達を確かめたゴール（`prepared.goal`）と同じ。違えば、消して作り直された別のゴールなので `GoalRegistrationRecoveryError('Reserved goal changed while it was verified')`。
   - 再検証したなら、まだ検証が要る記録か。要らなくなっていれば（別の承認が先に合格を書いた）、何も変えずに今の記録を返す。作業記録にログを足さない。
   - 再検証したなら、仕様が準備のときと同じか（今の L119–121）。
   - そのうえで、`summary` が無ければ `registrationVerification: { status: 'not_required' }`、あれば作業記録に1件足して `passed` を書く。
3. 再検証しなかったなら、上の照合だけを `store.update` を使わずに読み直して行い、そのゴールを返す。検証を要するなら `Reserved goal verification has not passed` を投げる。

照合と更新を1回の読み取りにまとめるので、照合してから更新するまでの削除・仕様の変更・別の合格の保存は、すべて更新の関数の中で見つかる。ゴールの削除（`deletion.ts` L42–48）と実行状態の変更は L_R を取らないが、`GoalStore.update` と同じ `goal.json.lock` を取る。実行状態が `paused`・`aborted` に変わっていても、検証の記録は書く。登録の記録とゴールの実行は別のもので、止めると、その予約を終える手段が無くなるためである。

`assertMatchingReservation` は、準備と確定の両方から呼べるよう、`recoverReservedGoal` の中の関数からモジュールの関数に出す。`registrationVerification.ts` の `reverifyRegisteredGoal` は、検証だけをする `runRegistrationReverification` と、上の更新をする `recordRegistrationReverification` に分ける。

### 解任の確認（director の承認だけ）

今のコードでは、承認が検証のあいだ L_R を持つので、そのあいだの解任は5秒で失敗する。準備をロックの外へ出すと、解任が先に済み、そのあとで director の承認が、解任された manager の登録案のままゴールを書けるようになる。Quint のモデルでは、準備を外に出しただけの版（`verifyOutsideOnly`）がこの形で `noRegistrationForFiredManager` を破り、今のコード（`mergedCode`）は破らない。#249 の部分だけを入れたときに、#251 を今より悪くしないため、解任の確認はこの部分に入れる。

director の承認（担当の種類が `daemon`）の確定は、L_R を取った後、`commitGoalRegistration` の前に、`DirectorManagerStateStore.isFired(<登録案の managerId>)` を読む。解任の印は L_R の下で書かれるので（`managerLifecycle.ts` L32、L60）、L_R を持てば、読んでから書くまでのあいだに変わらない。解任されていれば、`ConversationError('approved_manager_changed')` で止める。成果物が無ければ、予約と登録案を1回の `state.save({ approval: null, proposal: { revision: nextRevision(state.current.revision), pending: null } })` で消す。成果物があれば消さずに `registration_recovery` を返す。保存済みのゴールがあるとき、その manager の解任は未完了のゴールで断られるので、この確認には当たらない。

所属の変更は A_R の下で書かれるので、L_R だけでは確かめられない。所属の確認は #251 の部分で足し、そのときこの解任の確認は `resolveRepositoryOwner` に置き換わる。manager の TUI の承認と MCP の作成は、本家と同じく解任の後でも書く（「解任が準備のあいだに勝ったとき」）。

文言は次のとおり。

- ja：`登録案を承認した後に、担当の manager が解任されたか、リポジトリの担当が変わりました。ゴールは登録せず、登録案を取り下げました。今の担当で登録案を出し直してください。`
- en：`The manager named in the proposal was fired, or the repository moved to another manager, after the approval started. The goal was not registered and the proposal was withdrawn. Ask for a new proposal for the current manager.`

「取り下げました」と伝えるのは、このコードだけである。このコードは、実際に予約と登録案を消したときにだけ返す。

### 条件が変わったときの終わり方

どの場合も、確定は書く前に止まるので、作るものは何も無い。予約を消すか残すかは、今の `catch`（`conversationService.ts` L239–250）の決め方をそのまま使う。成果物（`goal.json` かゴールのブランチ）が残っていなければ予約を消し、残っていれば残す。登録案を消すのは、承認した manager の解任（前の項）のときだけである。

| 変わったもの | 予約 | 登録案 | 返すもの |
|---|---|---|---|
| director の承認で、承認した manager が解任された（成果物なし） | 消す | 消す（revision を1つ進めて `pending: null`） | `approved_manager_changed` |
| 検証の設定（新しく作る） | 消す | 残す | `registration_recovery` |
| 検証の設定（保存済みのゴールの再検証） | 残す | 残す | `registration_recovery`。もう一度の承認で今の設定で書く |
| 準備のあいだにゴールが保存された | 残す | 残す | `Goal already exists: <ID>`（`operation_failed_with_reason`） |
| 準備のあいだに予約のブランチができた | 残す | 残す | `registration_recovery`（今と同じ） |
| 開始の ref が引けなくなった | 消す | 残す | `operation_failed_with_reason` |
| 再検証のあいだに仕様が変わった、ゴールが消えた・作り直された | 残す（消えたときは成果物が無いので消す） | 残す | `registration_recovery` |

準備のあいだにゴールが保存された場合、予約は残る。次の承認は保存済みのゴールの道に入り、照合と登録イベントの確認が通れば、そのゴールを登録済みとして返す。2つ目のゴールは作らないので、登録は一度だけになる。

### ロックの順（#249 の部分だけのとき）

#249 の部分だけを入れた場合、承認の確定も MCP の作成の確定も、今と同じく L_R だけを取る。解任の確認も L_R の下で行う。ロックの順は変わらない。変わるのは、L_R を持つ時間が、検証と fetch のぶんだけ短くなることだけである。

### 本家とフォークの直しの意図を弱めないこと

- **予約の照合**（本家 #2099、`fe70434b6`）。`creationOrigin`・`directorProposal` を含む `assertMatchingReservation` は、準備で2回、確定でもう1回（保存済みのゴールでは更新の関数の中で）行う。回数は増えるだけで減らない。
- **再検証の門**（フォークの [#84](https://github.com/j5ik2o/takt/issues/84)）。保存済みのゴールの検証を実行するのは、`reverifyRegistration` を付けた承認だけのまま変えない。準備の判断の順序も、ゴールが無いときの再検証を何も作らずに止めることも、今と同じにする。
- **解任と作成を1つずつ行わせるロック**（本家 #2099）。ゴールを書くのは L_R の中だけで、解任が未完了のゴールを探して印を書くのも L_R の中である。解任は、保存されたゴールを見つけて断るか、先に解任を済ませるかのどちらかになる。

### red の試験（#249、Sonnet に頼む）

どの試験も、まず直す前のコード（`95feaa1ec`）で落ちることを確かめてから、本番を直す。設定をモックするだけの試験で済ませない。設定の照らし合わせを確かめる試験は、本物の `config.yaml` を書き換え、試験の側からキャッシュを捨てない。

新しい heavy IT は `src/__tests__/it-goal-registration-lock.test.ts` に置く。ファイル名が `it-*.test.ts` なので、`scripts/test-classification.mjs` の `parallelIntegrationTestGlobs` で heavy parallel IT に入る。`tsconfig.tests.json` に足し、`releaseVerificationWiring.test.ts` とこのファイルを、それぞれ `npm test -- <ファイル>` で単独で流す。

止め方は次のとおり。

- **検証。** `vi.spyOn(formalSpecVerifier, 'runFormalSpecVerification')` を `deferred` で止める。返す値は `goal-service.test.ts` の `result('passed')` と同じ形にする。止めたあと、その spy が呼ばれたこと（本番の検証の関数に入ったこと）を確かめてから、比べる操作を始める。比べる側の MCP 作成は仕様なしにするか、最初の呼び出しだけを止める。
- **fetch。** 検証を切り（`verify_on_register: false`）、開始ブランチを省く。`vi.spyOn(gitCommand, 'goalGitText')` で、引数が `['fetch', 'origin']` の呼び出しだけを `deferred` で止め、ほかは元の関数を呼ぶ。止めたことを確かめてから比べる操作を始める。リポジトリに `origin` は無くてよい。止めを解くと fetch は失敗し、ローカルの ref で登録する（読み手の実測と同じ）。
- **設定。** 隔離された設定の場所（`getGlobalConfigDir()`）の `config.yaml` を書く。

director の承認は、`helpers/manager-approval.ts` に `directorApproval(configDirectory, repositoryDirectory, managerId, signal, revision?)` を足して流す。`managerApproval` と同じ形で、`state.assignment` を `{ kind: 'daemon' }` にし、`state.pending` に `managerId` を入れる。保存の要求（`state_saved`）は記録し、試験から読めるようにする。保存されたかどうかは、試験が用意した状態でなく、この記録で確かめる。

| # | 試験の名前 | 確かめること | 直す前のコードで落ちる理由 |
|---|---|---|---|
| 1 | `fires the repository manager while a manager approval verifies, and still registers the goal` | manager の承認（`managerApproval`）の検証を止めたまま、解任が `{ managerId }` で5秒より前に終わる。検証を進めると、ゴールが登録され、manager は解任されたまま。 | 解任が5秒の取得待ちで `I/O deadline exceeded` になる。 |
| 2 | `creates another public goal while a director approval verifies` | director の承認の検証を止めたまま、同じリポジトリで別の ID の `createTaktGoal` が成功する。検証を進めると、承認のゴールも登録される。ゴールは2件、登録イベントはゴールごとに1件。 | 作成が `I/O deadline exceeded` になる。 |
| 3 | `fires, creates, and joins a workspace while the start branch fetch is held` | 検証なし・開始ブランチ省略の manager の承認で、fetch を止めたまま、解任・別のゴールの `createTaktGoal`・空のワークスペースへの追加を1回ずつ流す（実行を分ける）。解任と作成が5秒より前に結果を返す。止めを解くと、承認はローカルの ref からゴールを登録する。確定では `goalGitText` の fetch を呼ばない（spy の呼び出しは1回）。 | 解任と作成が5秒で失敗する（読み手 5,002ms、こちら 5,006ms）。 |
| 4 | `creates a public goal while a reserved goal is re-verified` | 検証が `pending` のまま保存されたゴールと予約を用意し、`reverifyRegistration` 付きの承認の検証を止める。そのあいだに別のゴールの `createTaktGoal` が成功する。検証を進めると、予約のゴールは `passed` になり、ゴールは2件。 | 作成が5秒で失敗する。 |
| 5 | `releases the reservation when the global config disables verification during verification` | 検証を止めたまま、グローバルの `config.yaml` を `verify_on_register: true` から `false` に書き換える。検証を進めると、承認は `registration_recovery` で、ゴール・ブランチ・イベントは0件、保存された変更は `approval: null` だけで登録案は残る。続けて承認し直すと、`registrationVerification: { status: 'not_required' }` のゴールが1件登録される。 | `passed` の記録で登録される。キャッシュを通して読み直す形に直しても、ここで落ちたままになる。 |
| 6 | `does not save not_required when the global config enables verification during the fetch` | 検証なし・開始ブランチ省略の承認で fetch を止め、`config.yaml` を `false` から `true` に書き換えてから止めを解く。承認は `registration_recovery` で、何も書かない。承認し直すと検証が1回走り、`passed` で登録される。 | 未検証のまま `not_required` で登録される。 |
| 7 | `does not save not_required when verification is enabled before a re-verification commits` | `pending` の保存済みのゴールと予約、設定は `false`。試験が L_R を持ち、`reverifyRegistration` 付きの承認が L_R の取得に入ったこと（`FileAsyncLock.prototype.acquire` の記録）を確かめてから、`config.yaml` を `true` にして L_R を放す（合計5秒より前）。`goal.json` のバイト列は変わらず（`pending` のまま）、予約も登録案も残り、結果は `registration_recovery`。 | 古い値で `not_required` が書かれる（再検証の `summary === undefined` の道）。 |
| 8 | `keeps one goal when another writer saves the reserved goal during verification` | 承認の検証を止めたまま、同じ予約の入力で `registerReservedGoal` を別に呼び、ゴールとブランチを保存させる（差し替えは最初の1回だけ止める）。検証を進めると、承認はエラーで、`goal.json` のバイト列と登録イベントの件数は変わらず、予約は残る。もう一度承認すると、同じゴールを `goal_registered` で返す。 | 直す前でも別の検査で止まりうる。競合のあとの回復を守る試験として置く。 |
| 9 | `registers once when the same revision is approved twice through the queue` | 本物の daemon の会話（`it-daemon-conversations.test.ts` と同じ道具）に、同じ revision の `approve_summary` を2つ続けて送る。結果はどちらも `goal_registered` で、ゴール・ゴールのブランチの ref・登録イベントは各1件。 | 守りの試験。 |
| 10 | `withdraws a director proposal when the approved manager is fired during verification` | director の承認の検証を止めたまま解任が成功する。検証を進めると `approved_manager_changed` で、ゴール・ブランチ・イベントは0件。保存の要求は1回で、`approval: null`、`pending: null`、revision が1つ進む。 | 解任が5秒で失敗する。直した後に解任の確認を外すと、解任された manager のままゴールが登録される。 |

単体の試験には次を足す。

| # | ファイル | 試験の名前 | 確かめること | 本番のどこを外すと落ちるか |
|---|---|---|---|---|
| 11 | `goal-service.test.ts` | `prepares a registration by fetching and verifying without writing` | `prepareReservedGoalRegistration`（開始ブランチ省略）の後、検証は1回、fetch は1回、`create`・`createGoalBranch`・`saveManagerEvent`・`registerProject` は0回、`.takt/goals` は無い。 | 準備に書き込みを入れる。 |
| 12 | `goal-service.test.ts` | `commits a prepared registration without the verifier or the network` | `commitGoalRegistration` の後、検証は準備の1回だけ、fetch も準備の1回だけ。保存したゴールは `passed` で作業記録が1件、ブランチは `prepared.start.commit` を指す。 | 確定で検証か fetch を呼ぶ。 |
| 13 | `goal-service.test.ts` | `refuses to commit when the config file changed after preparation` | 一時の `config.yaml` を準備の後に書き換える（true → false と false → true の2件）。確定は `GoalRegistrationRecoveryError` で、何も書かない。設定をモックしない。 | 設定の照らし合わせを外す。キャッシュを通して読む。 |
| 14 | `goal-service.test.ts` | `refuses to commit a creation when only goal.json appeared after preparation` | 準備の後に `goal.json` だけを置く（ブランチは置かない）。確定は `Goal already exists` で、`registerProject`・`createGoalBranch` は0回。ブランチだけを置く場合は別の試験にし、`registration_recovery` の文と0回を確かめる。 | 確定の `store.assertAbsent` を外す。ブランチの検査を外す。 |
| 15 | `goal-service.test.ts` | `rechecks the chosen start ref without fetching` | 準備の後に開始の ref を消すと、確定は失敗して何も書かない。ref を別の commit へ進めると、確定はその commit からブランチを作る。どちらも fetch は準備の1回だけ。 | 確定で fetch する。ref を照らし合わせない。 |
| 16 | `goal-service.test.ts` | `rechecks a saved goal inside the update` | 準備と確定のあいだに、ゴールを消す・仕様を変える・別の書き手が `passed` を書く・同じ ID で作り直す、の4件を差し込む。順に `Reserved goal no longer exists`、仕様の変更のエラー、何も変えずに返す（作業記録の件数は同じ）、`Reserved goal changed while it was verified`。 | 照合を更新の外へ出す。 |
| 17 | `registration-verification.test.ts`（新規） | `reads the registration setting from the files every time` | `config.yaml` を書き換えると、試験がキャッシュを捨てなくても次の読み込みが新しい値を返す。`withConfigSnapshot` の中では投げる。 | キャッシュを捨てずに読む。 |
| 18 | `manager-conversation-turn-service.test.ts` | `withdraws the proposal when the approved director manager was fired under the lifecycle lock` | `isFired` が真を返すと `approved_manager_changed` で、保存は1回（`approval: null`、`pending: null`、revision +1）、確定は呼ばない。成果物があると `registration_recovery` で、予約も登録案も保存し直さない。 | 解任の確認を外す。成果物を見ずに消す。 |

書き換えが要る既存の試験は次のとおりである。ロックの中で呼ぶ関数が `registerReservedGoal`・`createGoal` から `commitGoalRegistration` に変わる。

| ファイル | 試験 | 書き換え |
|---|---|---|
| `it-director-manager-concurrency.test.ts` | L90 `waits for approval in another process before fire checks every goal` | 子のプロセスで止める位置を、本物の `commitGoalRegistration` を包む差し替えにする。ロックを持つ PID、イベント、結果の確認は残す |
| 同上 | L143 `serializes public creation across workspace $mutation`、L232 `waits for public MCP creation before fire scans` | `createGoal` の差し替えを、本物の `commitGoalRegistration` を包む差し替えにする |
| 同上 | L362 `releases the lifecycle lock after registration failure` | `commitGoalRegistration` で失敗させ、L_R が解放されたことを確かめる |
| `manager-conversation-turn-service.test.ts` | L56–57 の `vi.mock('../infra/goals/service.js')` を使う試験すべて | 差し替えを `prepareReservedGoalRegistration`・`commitGoalRegistration` にする。準備に元の引数、確定に準備の戻り値、両方に同じ signal が渡ることを確かめる。再検証のフラグの真偽の確認は残す |
| `mcpOperations.test.ts` | L39–42 の `createGoal` の差し替えを使う試験（L962〜） | `prepareGoalCreation`・`commitGoalRegistration` の差し替えにし、同じ形で引数と signal を確かめる |
| `goal-service.test.ts`・`manager-conversation-client.integration.test.ts`・`goal-proposal-operations.test.ts`・`formalSpecVerifier.test.ts` | `prepareGoalBranch` を差し替える試験 | 戻り値に `startRef` を足し、`assertGoalStart` も差し替える |

`goal-git.test.ts` は `prepareGoalBranch` を直接呼ぶ。準備の関数として名前を残すので、戻り値に `startRef` が増える確認を足すだけでよいはずである。`it-conversation-goal-registration.test.ts`・`it-goal-git-registration.test.ts` は `createGoal`・`registerReservedGoal`・`reverifyReservedGoal` を直接呼ぶ。この3つは準備と確定を続けて呼ぶ形で残すので、書き換えは要らないはずである。流して確かめる。

### 本番の直し（#249、muse に頼む）

| ファイル | 関数 | すること |
|---|---|---|
| `src/infra/goals/registrationVerification.ts` | 新しい `readRegistrationVerificationSetting(cwd)` | 「検証の設定を読み直す」の3段のとおり |
| 同上 | `initialRegistrationVerification` | `(specifications, setting)` を受け取る純粋な関数にする |
| 同上 | `verifyGoalSpecificationsForRegistration`・`runRegistrationVerification` | 引数に `setting` を足し、時間の上限をそこから取る。中で設定を読まない |
| 同上 | `reverifyRegisteredGoal` | `runRegistrationReverification(cwd, goal, setting, signal): Promise<string \| undefined>`（`setting.required` が偽なら `undefined`、真なら検証して要約を返す。何も書かない）と、`recordRegistrationReverification(cwd, prepared)`（「確定の中で確かめ直す条件」の `existing` の 2）に分け、元の関数は消す |
| `src/infra/goals/git.ts` | `prepareGoalBranch` | 戻り値に `startRef` を足す（「開始ブランチの解決をロックの外へ」の 3）。`resolveDefaultBranchRef` は選んだ ref を返す |
| 同上 | 新しい `assertGoalStart(cwd, start): string` | `startRef` を `rev-parse --verify` で引き直し、統合ブランチを `resolveLocalBranchCommit` で確かめ、今の commit を返す。fetch しない |
| `src/infra/goals/service.ts` | 新しい型 `RegistrationVerificationSetting`・`GoalStartPlan`・`PreparedGoalRegistration`・`ReservedGoalOutput` | 「準備と確定に分ける」の型をそのまま書き、`export` する |
| 同上 | 新しい `prepareGoalCreation(input, signal?)`・`prepareReservedGoalRegistration(request, reverify, signal?)` | 「準備と確定に分ける」の判断を、今の `recoverReservedGoal` L97–134 と `createRegisteredGoal` L33–44 と同じ順で行う |
| 同上 | 新しい `commitGoalRegistration(prepared, signal?)` | 「確定の中で確かめ直す条件」のとおり。`create` の書き込みは今の `createRegisteredGoal` L42–70 から検証と fetch を除き、`prepareGoalBranch` の代わりに `assertGoalStart` の commit を使う |
| 同上 | `assertMatchingReservation` | モジュールの関数に出す |
| 同上 | `createGoal`・`registerReservedGoal`・`reverifyReservedGoal` | 準備と確定を続けて呼ぶだけにする。`recoverReservedGoal` と `createRegisteredGoal` は消す |
| `src/features/manager/conversationService.ts` | `approve_summary` の L228–250 | ロックの外で `prepareReservedGoalRegistration` を呼び、`withManagerLifecycleLock` の中で `commitGoalRegistration` を呼ぶ。担当が `daemon` なら、その前に「解任の確認」を行う。`catch` では、`approved_manager_changed` で成果物が無いときに限り予約と登録案を1回の保存で消し、成果物があれば `registration_recovery` に置き換える。それ以外は今のまま |
| `src/features/manager/conversationErrors.ts` | `ConversationErrorCode` | `'approved_manager_changed'` を足す |
| `src/shared/i18n/labels_ja.yaml`・`labels_en.yaml` | `manager.conversation.approved_manager_changed` | 「解任の確認」の文言を、`registration_recovery` の行の後に足す |
| `src/features/mcp/goalOperations.ts` | `createTaktGoal` の L110–111 | ロックの外で `prepareGoalCreation({ ...input, cwd: root }, signal)`、`withManagerLifecycleLock` の中で `commitGoalRegistration(prepared, signal)` |
| `docs/configuration.ja.md`・`configuration.md`・`configuration.zh-CN.md` | 「ゴール登録時の検証」の節 | 3点を足す。検証と開始ブランチの fetch は manager のロックを持たずに行い、そのあいだも解任とゴールの作成ができること。検証のあいだに設定が変わったら登録せずに止まり、もう一度承認すれば今の設定で登録すること。director の登録案は、検証のあいだに担当の manager が解任されると、登録せずに取り下げること |

## #251 の直し：担当の照らし合わせと予約の扱い

この節は、前の節の準備と確定を前提にする。

### ロックの順

director の承認（担当の種類が `daemon`）の確定は、A_R、L_R の順に取る。manager の TUI の承認（担当の種類が `repository` か `workspace`）と MCP の作成の確定は、#249 の部分のまま L_R だけを取る。

A_R が要るのは、director の承認が担当を照らし合わせるためだけである。所属は A_R の下で書かれるので、A_R を持てば、照らし合わせてから書くまでのあいだに所属が変わらない。TUI の承認は担当を照らし合わせないので、A_R を取らない。取ると、director の MCP の束が A_R を持っているあいだ、TUI の承認も L_R が空いているのに5秒で失敗しうる。

取り方を並べると、ロックの順は L_W → A_R → L_R の1本にそろう。

- ワークスペースの変更は L_W → A_R
- ワークスペースの manager の解任は L_W → L_R
- director の MCP の束は、A_R を持ったまま同じ束の解任を実行するので A_R → L_R
- director の承認の確定は A_R → L_R

確定を L_R → A_R の順にすると、3つ目と逆になる。

この順に合わない取り方が1つだけ、取り込みの前からある。director の MCP の束が、`takt_add_manager`（A_R）とワークスペースの manager の `takt_fire_manager`（L_W）を同時に含む場合で、A_R → L_W になり、ワークスペースの変更と逆になる。また、束は A_R を HTTP の応答の終わりまで持つ（`responseResources.ts` L48–63）。director の承認の確定は、そのあいだ A_R を5秒待って失敗しうる。どちらも今回は直さず、「上げる点」に入れた。この直しが保証するのは、長い検証と fetch のあいだに他の操作を待たせないことで、承認の確定が短い待ちで失敗しないことではない。

### 担当の照らし合わせ

確定は、A_R と L_R を取った後、`commitGoalRegistration` の前に、新しく作る `resolveRepositoryOwner(configDirectory, canonicalRepository): Promise<string | undefined>` でリポジトリの今の担当を読む。#249 の部分の解任の確認は、これに置き換わる。返すのは担当の manager ID で、担当がいなければ `undefined` である。全件を読む `listDirectorManagers` は使わない。あれは登録簿の個別のエラーを警告に、リポジトリの読み取りの失敗を `errors` に変えるので（`managers.ts` L20–63、`projectRegistry.ts` L266–299）、「対象を読めない」が「担当外」になり、案を消してしまう。

`resolveRepositoryOwner` は、対象のリポジトリに関わるものだけを読む。

1. `readWorkspaceRegistry` を読む。読めなければ投げる。対象を含むワークスペースがあれば、その manager ID が担当である（所属は1か所だけ、`workspaceRegistry.ts` L72–76）。ワークスペースの manager は、メンバーのディレクトリを検査せずに担当とする（`listDirectorManagers` と同じ）。
2. 無ければ、新しく作る `readProjectRegistration(configDirectory, canonicalRepository)` で、対象の登録のファイル（`<設定の場所>/projects/<projectIdForCanonicalDirectory(対象)>.json`）だけを読む。全件を読む `readProjectRegistry` は使わない。ファイルが無ければ `undefined`。読めない、または中身が壊れていれば投げる。`managerUsed` が真でなければ `undefined`。
3. 登録があれば、対象のディレクトリだけを `listDirectorManagers` の L42–49 と同じ手順で確かめる（`realpath`、`stat`、`access`、`available`、`resolveGitRepositoryDirectory`）。どれかが失敗したら投げる。通れば、リポジトリの manager ID が担当である。
4. 担当の ID が解任されていれば（`DirectorManagerStateStore.isFired`）、`undefined`。読めなければ投げる。

投げた場合、承認は `operation_failed_with_reason` で終わる。成果物が無ければ予約は今の `catch` で解放されるが、登録案は残る。読めなかったことを、担当が変わったこととして扱わない。

判定は確定の時点の一致にする。承認のあいだに所属を移して戻した場合や、解任してから同じ ID で再任した場合も、確定の時点に同じ manager が現役で持っていれば書く。#251 で守りたいのは「書く時点で、承認した manager がリポジトリを持っている」ことで、それはこの判定で守れる。途中の変化そのものを失効の条件にするなら、ID と解任の真偽に加えて世代が要る。そこまではしない。

### 予約の道を3つに分ける

今は、director の承認がまず登録案の `managerId` を `resolveDirectorManager` で解決する（L200–202）。古い manager を指す予約は、成果物があるとここで `Manager is outside the daemon assignment`（`operation_failed`）になる。取り下げと次のメッセージは、予約の門（L153–155）で `registration_recovery` になる。読み手は、移動後のリポジトリに未合格のゴールと古い manager の予約がある状態を作り、再承認・取り下げ・次のメッセージのどれも保存の要求まで進まないことを確かめている。

そこで、director の承認を次の3つの道に分ける。

1. **確認済みの登録を返す道**（予約が `registered`）。何も書かない。`resolveDirectorManager` と `resolveAssignedProjectRoot` を通さず、予約のリポジトリからゴールを読んで `goal_registered` を返す。担当が変わったあとも、登録の結果を取り直せる。
2. **保存済みのゴールを回復する道**（予約が `reserved` で、準備がゴールを見つけた）。冒頭で古い manager を解決しない。準備は今の判断のまま、未合格・イベント未確認・孤立ブランチを見つける。確定では、承認した manager でなく、`resolveRepositoryOwner` が返す今の担当を確かめる。担当がいれば書き、会話の承認の記録の `managerId` をその担当にする。いなければ `repository_manager_missing` で、予約・登録案・成果物を残す。
3. **新しく書く道**（予約が無い、または `reserved` で成果物が無い）。予約が無い最初の承認は、今と同じく冒頭で `resolveDirectorManager` を通す（予約を作る前なので、失敗しても塞がらない）。予約があるときは冒頭で解決しない。確定では、`resolveRepositoryOwner` の結果が登録案の `managerId` と同じことを求める。違えば、#249 の部分の解任の確認と同じく、成果物が無ければ予約と登録案を消して `approved_manager_changed` を返し、成果物があれば（別の書き手が先に書いた）消さずに `registration_recovery` を返す。次の承認は 2 の道に入る。

2 の道では、担当を今の担当に付け替えて書く。ゴールは担当が変わる前に、承認した manager のもとで正しく保存されたもので、今回書くのは、そのゴールの検証の記録と会話の確定だけである。担当が移ったリポジトリのゴールは、新しい担当から見える。#251 が防ぎたいのは、古い manager のもとで新しいゴールを書くことで、2 の道はそれに当たらない。付け替えに別のフラグは要らない。未合格のゴールは今と同じく `reverifyRegistration` を付けた承認が要り、合格済みのゴールはふつうの承認で済む。

取り下げ（`dismiss_summary`）と次のメッセージは、予約があるあいだ今と同じく門で止める。成果物があるのに予約を消すと、ゴールとブランチが会話から切り離されるためである。予約を終える手段は承認であり、承認はいつでも門と冒頭の確認を通るようにした。

成果物と担当の組み合わせごとの終わり方は次のとおりである。「同じ」は承認した manager がまだ持っている、「移った」は別の現役の manager が持っている、「いない」は現役の担当がいない、を指す。

| 成果物 | 担当 | 結果 | 予約 | 登録案 | 次にできること |
|---|---|---|---|---|---|
| 無い | 同じ | 登録 | `registered` | 消す | — |
| 無い | 移った・いない | `approved_manager_changed` | 消す | 消す | 今の担当で登録案を出し直す |
| 無い | 読めない | `operation_failed_with_reason` | 消す | 残す | もう一度承認する |
| 未合格のゴール（イベント確認済み） | 同じ・移った | 再検証付きの承認で検証し、合格なら登録。担当は今の担当 | `registered` | 消す | — |
| 同上 | いない | `repository_manager_missing` | 残す | 残す | manager を用意して、もう一度承認する |
| 同上（再検証なしの承認） | どれでも | `registration_recovery`（今と同じ） | 残す | 残す | 再検証付きで承認する |
| 合格済みのゴール（会話の確定の前に止まった） | 同じ・移った | 登録済みとして返す。担当は今の担当 | `registered` | 消す | — |
| 同上 | いない | `repository_manager_missing` | 残す | 残す | manager を用意して、もう一度承認する |
| イベント未確認のゴール | どれでも | `registration_recovery`（今と同じ） | 残す | 残す | 担当が変わる前と同じく、人が照らし合わせる |
| 孤立したブランチ（`goal.json` が無い） | どれでも | `registration_recovery`（今と同じ） | 残す | 残す | 担当が変わる前と同じく、人が照らし合わせる |
| 確認済みの登録（予約が `registered`） | どれでも | 登録済みとして返す（書かない） | そのまま | そのまま | — |

保存済みのゴールで担当がいないときは、準備の前にも1回 `resolveRepositoryOwner` を読み、検証の前に `repository_manager_missing` で断る。確定でももう一度読む。

「取り下げました」と伝えるのは、今も `approved_manager_changed` だけである。

### 文言

`approved_manager_changed` の文言は #249 の部分で足したものを使う。新しく足すのは次の1つである。

- `repository_manager_missing`
  - ja：`ゴールは保存済みのため、登録案は取り下げていません。このリポジトリを担当する manager がいません。manager を用意してから、もう一度承認してください。`
  - en：`The goal is already saved, so the proposal was not withdrawn. No active manager owns this repository. Prepare a manager for it, then approve again.`

### 解任が準備のあいだに勝ったとき

| 承認・作成の種類 | 結果 |
|---|---|
| director の承認（新しく書く道） | `approved_manager_changed`。ゴールは作らず、予約と登録案を消す。manager は解任されたまま。#249 の部分だけのときも同じ。 |
| manager の TUI の承認 | ゴールを登録する。manager は解任されたまま（本家の動きのまま）。 |
| MCP からのゴール作成 | ゴールを作る。manager は解任されたまま（本家の動きのまま）。 |

保存済みのゴールがあるとき、そのリポジトリの manager の解任は、未完了のゴールを見つけて断る。

### red の試験（#251、Sonnet に頼む）

heavy IT は、#249 と同じ `it-goal-registration-lock.test.ts` に、別の `describe` で足す。#249 の部分だけを先に入れるときは、この `describe` を入れない。director の承認は、#249 の節で足す `directorApproval` で流す。

| # | 試験の名前 | 確かめること | 直す前のコードで落ちる理由 |
|---|---|---|---|
| 1 | `withdraws a director proposal when its repository joins a workspace during verification` | 検証を止めたまま `addWorkspaceRepository` が成功する。検証を進めると `approved_manager_changed` で、何も書かない。ワークスペースの manager の ID で登録案を出し直して承認すると、ゴールが1件登録され、承認の記録の `managerId` はワークスペースの manager になる。ワークスペースの manager の登録案で、検証中にリポジトリをワークスペースから外す場合も同じ形で確かめる。 | 古い manager の ID のまま登録される。 |
| 2 | `holds the assignment lock between the recheck and the writes` | `GoalStore.prototype.create` を止めたまま `addWorkspaceRepository` を始める。追加が同じ A_R のパスの本物の `acquire` に入ったこと（`FileAsyncLock.prototype.acquire` の記録）と、`create` を進めるまで `workspace.json` が変わらないことを確かめる。承認が A_R、L_R の順に取ったことも記録で確かめる。 | A_R を取らないと、追加が先に進む。 |
| 3 | `does not take the assignment lock for a manager TUI approval` | 試験が A_R を持ったまま、manager の TUI の承認を流す。承認は5秒より前に登録まで進む。 | 直した後に TUI にも A_R を入れると、5秒で失敗する。 |
| 4 | `recovers a saved unpassed goal after its repository moved to a workspace` | 保存済みの `pending` のゴールと、リポジトリの manager の予約を用意する。再検証付きの承認の検証を止め、そのあいだにリポジトリをワークスペースへ移し、検証を `failed` で返す（予約・登録案・ゴールは残り、`goal.json` は変わらない）。この状態で、取り下げと次のメッセージは `registration_recovery` で何も変えない。続けて再検証付きで承認すると（検証は合格）、保存の要求まで進み、`goal_registered`、ゴールは `passed`、承認の記録の `managerId` はワークスペースの manager。 | 再承認が `operation_failed`（`Manager is outside the daemon assignment`）で止まる（読み手の実測）。 |
| 5 | `confirms a saved goal for the current owner after a crash before the conversation commit` | 合格済みのゴール・ブランチ・登録イベントと、`reserved` の予約（会話の確定の前に止まった状態）を用意し、リポジトリをワークスペースへ移す。ふつうの承認で `goal_registered` になり、ゴールは1件のまま、承認の記録の `managerId` はワークスペースの manager。 | 冒頭で古い manager を解決して止まる。 |
| 6 | `keeps a saved goal when no manager owns its repository` | 保存済みのゴールと予約を用意し、対象の登録簿のファイルを消す（ワークスペースにも入れない）。承認は検証の前に `repository_manager_missing` で、保存の要求は無く、予約・登録案・ゴールは残る。文言に「取り下げ」を含まない。 | `operation_failed` で止まる。 |
| 7 | `returns a registered approval after its repository moved` | `registered` の予約を用意し、リポジトリをワークスペースへ移してから同じ承認を送る。`goal_registered` で、何も書かない。 | `operation_failed` で止まる。 |
| 8 | `does not withdraw when the owner cannot be read` | 対象の登録簿のファイルを壊す。承認は `operation_failed_with_reason` で、保存の要求は `approval: null` だけで登録案は残る。関係のない登録簿だけを壊した場合は、登録まで進む。 | 照らし合わせを全件の一覧で行うと、案を取り下げる（直した後の誤り方）。 |
| 9 | `registers when the manager moves away and back during verification` | 検証を止めたまま、ワークスペースへの追加と削除を続けて流す。検証を進めると登録される。解任してから `addDirectorManager` で同じ ID を戻す場合も同じ。 | 守りの試験（確定の時点の一致）。 |

単体の試験には次を足す。

| # | ファイル | 試験の名前 | 確かめること |
|---|---|---|---|
| 10 | `manager-conversation-turn-service.test.ts` | `withdraws the proposal when the owner differs under the locks` | `resolveRepositoryOwner` が別の ID を返すと、`approved_manager_changed`、保存は1回（`approval: null`、`pending: null`、revision +1）、確定は呼ばない |
| 11 | 同上 | `keeps the reservation when the owner differs after artifacts exist` | 成果物がある（`hasGoalRegistrationArtifacts` が真）と `registration_recovery` で、予約も登録案も保存し直さない |
| 12 | 同上 | `records the current owner when confirming a saved goal` | 準備が `existing` を返すと、確定の後の承認の記録の `managerId` が `resolveRepositoryOwner` の値 |
| 13 | 同上 | `does not resolve the stored manager for a reserved approval` | 予約があるとき、`resolveDirectorManager` を呼ばない |
| 14 | 同上 | `prepares before taking the registration locks` | 準備の deferred が解けるまで、A_R・L_R のどちらの取得も始まらない |
| 15 | `director-managers.test.ts` | `resolves the owner of one repository` | ワークスペースのメンバー、リポジトリの manager、解任済み、関係のない登録のファイルが壊れている（読まずに進む）、対象の登録のファイルが壊れている（投げる）、対象のディレクトリが使えない（投げる）の6件。`readProjectRegistry` は呼ばない |

書き換えが要る既存の試験は次のとおりである。

| ファイル | 試験 | 書き換え |
|---|---|---|
| `it-director-manager-concurrency.test.ts` | L337 `finishes fire before approval can save after scanning` | director の承認は A_R を先に取るので、`child.wait('acquired')` を `manager-locks` のパスの `acquired` に絞る |
| 同上 | L373 `cancels approval while waiting for the lifecycle lock` | `acquire` の差し替えで `attempting` を解くのを `manager-locks` のパスに絞る。絞らないと、L_R を待つ前に取り消すことになる |
| 同上 | L362 `releases the lifecycle lock after registration failure` | director の承認なら A_R の解放も確かめる |
| `manager-conversation-turn-service.test.ts` | L43、L64–68 の差し替え | `assignmentLock.js` を `managerLifecycleLock.js` と同じ形で差し替え、`managers.js` の差し替えに `resolveRepositoryOwner` を足す |

割り当てロックを持ったまま止まる子のモード `add-paused`・`remove-paused`（`helpers/manager-lifecycle-child.ts`）を使うのは `it-manager-workspaces.test.ts` L653 だけで、そこでは承認を流さない。ほかに承認を流す試験（`it-daemon-conversations.test.ts`、`it-manager-workspaces.test.ts` L1429 など）は本物のロックを使うので、A_R が増えても書き換えは要らないはずである。

### 本番の直し（#251、muse に頼む）

| ファイル | 関数 | すること |
|---|---|---|
| `src/infra/config/global/projectRegistry.ts` | 新しい `readProjectRegistration(globalConfigDirectory, canonicalDirectory): Promise<RegisteredProject \| undefined>` | 対象の登録のファイルだけを読む。無ければ `undefined`、壊れていれば投げる。`parseRegistration` と `isAvailableDirectory` を使う |
| `src/features/director/managers.ts` | 新しい `resolveRepositoryOwner(configDirectory, canonicalRepository)` | 「担当の照らし合わせ」の1〜4のとおり |
| `src/features/manager/conversationService.ts` | `approve_summary` の L196–212 | 予約が `registered` なら、manager を解決せずにゴールを読んで返す。予約が `reserved` なら、`resolveDirectorManager` と `resolveAssignedProjectRoot` を通さない。予約が無いときは今のまま |
| 同上 | `approve_summary` の L228–250 | 担当が `daemon` なら、準備の後に `withRepositoryAssignmentLocks(configDirectory, [repositoryDirectory], io.signal, () => withManagerLifecycleLock(…))` の中で `resolveRepositoryOwner` を読む。#249 の部分の解任の確認をこれに置き換える。準備が `create` なら登録案の `managerId` と同じことを求め、違えば `ConversationError('approved_manager_changed')`。準備が `existing` なら、担当がいれば確定し、承認の記録の `managerId` をその担当にする。いなければ `ConversationError('repository_manager_missing')`。保存済みのゴールなら、準備の前にも1回読む。`catch` は #249 の部分のまま。担当が `daemon` でなければ、#249 の部分のまま L_R だけを取る |
| `src/features/manager/conversationErrors.ts` | `ConversationErrorCode` | `'repository_manager_missing'` を足す |
| `src/shared/i18n/labels_ja.yaml`・`labels_en.yaml` | `manager.conversation.repository_manager_missing` | 「文言」のとおり、`approved_manager_changed` の行の後に足す |
| `docs/configuration.ja.md`・`configuration.md`・`configuration.zh-CN.md` | 「ゴール登録時の検証」の節 | 2点を足す。director の登録案は、検証のあいだにリポジトリの担当が変わったときも、登録せずに取り下げること。保存済みのゴールの予約は、担当が変わっても、もう一度の承認で今の担当のもとで登録を終えられること |

## Quint の扱い

### 新しいモデル `specs/quint/goal-registration-lock/`（書き直した）

#249 と #251 は、既存のモデルが範囲の外としている部分で起きている。同じ会話の外からの書き込みと、ロックの部分である。このモデルは、1つの director の承認と、同じリポジトリに対する他の操作（ワークスペースへの追加・削除、解任、用意、別のゴールの作成、設定の変更）を、どの段のあいだにも入れる。2回目の直しで、次を足した。

- 準備は、fetch と検証をまとめた1段（`beginPreparation`・`finishPreparation`）にした。合わせて、不変条件 `noLockWaitOnVerification` を `noLockWaitOnPreparation` に改めた。
- 設定（`settingRequired`）と、いつでも起きる `changeSetting` を足した。確定がファイルから読み直すか、準備の値と比べるだけか（キャッシュ）を定数 `RECHECK_SETTING_FRESH` で切り替える。
- L_R の下の解任の確認（#249 の部分）を、定数 `RECHECK_FIRED_UNDER_LIFECYCLE_LOCK` で切り替える。担当の確認（#251 の部分、`RECHECK_MANAGER_UNDER_LOCK`）はこれを含む。
- 予約を、新しく作るものと、保存済みのゴールのものの2種類にした（初期状態で選ぶ `savedGoal`）。止まった保存済みの予約は `Kept` に残り、`retryApproval` でもう一度承認できる。
- 冒頭で古い manager を解決するか、確定で今の担当を読むかを、定数 `RESOLVE_OWNER_AT_COMMIT` で切り替える。

不変条件は9つで、6つが #249 の部分、3つが #251 の部分である。

| 不変条件 | 部分 | 意味 |
|---|---|---|
| `noLockWaitOnPreparation` | #249 | 承認が fetch と検証のあいだ持つロックを、他の操作が待たない |
| `noStaleNotRequired` | #249 | `not_required` の記録は、確定で読んだ時点のファイルが検証を求めていないときだけ書く |
| `noRegistrationForFiredManager` | #249 | 書く時点で解任されている manager のもとでは書かない。今のコードは L_R を持ち続けることでこれを守っているので、準備を外へ出しても守る |
| `stoppedApprovalLeavesNothing` | #249 | 新しく作る承認が止まったら、何も書かず予約も残さない |
| `savedReservationKept` | #249 | 保存済みのゴールの予約と登録案は、確定するまで残る |
| `atMostOneRegistration` | #249 | ゴールと登録イベントは多くても1つ |
| `registeredForApprovedManager` | #251 | 書くのは、承認の記録が指す manager が現役でリポジトリを持っているあいだだけ。新しく作るゴールは、承認した manager でなければならない |
| `reservationNotStuck` | #251 | リポジトリに現役の担当がいるあいだ、承認は `approve_summary` の冒頭の確認を通る |
| `withdrawnProposalCleared` | #251 | 取り下げた登録案は消える |

`reservationNotStuck` が確かめるのは冒頭の確認だけで、直した版では定数によって成り立つ。止まった予約がのちに登録まで進めるかは、不変条件でなく証拠 `registeredAfterKeep` が到達するかで確かめる。どちらも、承認がいつか終わることの証明ではない。

共通の方針の4つの確認は、次のとおりである。数はすべて `quint` 0.32.0、`--seed=0x249` で、README に再現の seed とともに記録した。

(a) **わざと壊した版。** 定数の組み合わせで、壊した版を5つ作った。`mergedCode`（`95feaa1ec`）は `noLockWaitOnPreparation`・`noStaleNotRequired`・`registeredForApprovedManager`・`reservationNotStuck` を破り、`noRegistrationForFiredManager` は守る。`noLockWaitOnPreparation` は検証を切った準備（fetch だけ）でも破れ、実測の fetch の行と同じ形になる（一時のコピーに足した条件で確かめた）。`verifyOutsideOnly`（準備を外に出しただけ）は、さらに `noRegistrationForFiredManager` を破る。Apalache の最短の反例は「準備 → 解任 → ロック → 書く」と「準備 → 設定の変更 → ロック → 書く」だった。`fix249Only`（#249 の部分だけ）は #249 の6条件をすべて守り、`registeredForApprovedManager` と `reservationNotStuck` だけを破る。この2つは `mergedCode` でも破れる、もとからの欠陥である。`recheckWithoutAssignmentLock` は `registeredForApprovedManager` を破り、反例は確かめ直しと書き込みのあいだにワークスペースへの追加が入る形だった。`storedManagerAtEntry`（冒頭で古い manager を解決する）は `reservationNotStuck` を破り、反例は承認の前にワークスペースへ追加するだけの形だった。どの版でも破れない4条件は、一時のコピーを1か所ずつ書き換え、4つとも違反を返すことを確かめた。

(b) **各 action が1回は起きること。** 直した版を10万本・30歩で流し、25個の証拠がすべて到達した。準備の途中の解任（13,580本）、準備の途中の追加（47,028本）、準備の途中の設定の変更（56,320本）、`not_required` での登録（14,272本）、保存済みのゴールをワークスペースの manager のもとで確定（9,538本）、止まった予約がのちに登録（2,530本）も到達している。`fix249Only` の10万本・30歩でも、準備の途中の解任（16,626本）、解任の確認による取り下げ（6,615本）、止まった予約がのちに登録（807本）が到達した。

(c) **本番との対応表。** README とモデルの先頭の注釈に、action ごとの本番の関数とそのとき持つロックを書いた。関数の名前は、この文書が決める直した後の名前にそろえた。対応表には次の差も書いた。モデルの `writeRegistration` は、ゴール・イベント（保存済みのゴールなら検証の記録）と会話の確定を1段で書く。本番は、ゴールとイベントを書いてからロックを放し、そのあとで会話が `approval: registered` を保存する（`conversationState.ts` L126–132）。そのあいだで止まった状態は、合格済み（か `not_required`）の保存済みのゴールと `reserved` の予約で、モデルの保存済みのゴール（`pending`）とは検証の記録を書かない点だけが違う。この形は #251 の試験の5で確かめる。準備の中の孤立ブランチとイベント未確認の判断は、既存のモデルにある。

(d) **範囲。** 扱うのは、1つの承認、1つのリポジトリ、リポジトリの manager を指す登録案である。ロックの待ち時間は時間として持たず、準備のために持つロックを待ったことだけを記録する。設定は2つのキーの論理積を1つの真偽で持ち、時間の上限は持たない。保存済みのゴールの予約では、どちらの manager の解任も未完了のゴールで断られるので、「担当がいない」状態には届かない（本番の `repository_manager_missing` の道はモデルの外で、#251 の試験の6で確かめる）。別の書き手、同じ予約の二重の承認、L_W、manager の TUI の承認、ロックの順はモデルの外である。ロックの順は、この文書でコードの取り方を全部並べて確かめた。乱択の実行では、作成と設定の変更がいつでも起きられるので、どのトレースも歩数の上限まで進む。上限まで進んでも、承認が終わるとは言えない。

直した版は、`quint run` の10万本・30歩と、`quint verify`（Apalache 0.56.1）の25歩までで、9条件とも違反が無かった。`fix249Only` も、`safety249` について同じ2つの実行で違反が無かった。

### 既存のモデル `specs/quint/goal-registration-recovery/`

状態と action は変えていない。変えたのは証拠1つと注釈である。

- **証拠を分けた。** `releasedAfterPassedVerification` は「検証に合格した後に止まった」を確かめるはずだったが、設定が検証を要しない場合にも到達していた。`verificationRequired` を条件に足し、要しない場合を `releasedWithoutVerification` に分けた。10万本・40歩で、前者は1,834本、後者は4,932本（合計は前の6,766本と同じ）。
- **README の結びの文を改めた。** 「どのトレースも歩数の上限に届いたので行き詰まりは無い」という文は、`otherCommand` がいつでも起きられるので根拠にならない。復旧できることは `interruptedVerificationRecoverable` で確かめる、と書き直した。

`fixedCode` の6条件（10万本・40歩）、`currentCode` と `revertedRetryFix` の違反3件（seed `0x10bd`・`0x481`・`0x481`）、`quint test`（3件・9件）は、変更の後に流し直して同じ結果だった。

## #249 だけを先に入れるとき

2回目の読みでも重い指摘が減らないときは、#249 の部分だけを先に入れ、#251 の部分は別の issue にする。切り出し方は次のとおりである。

- **本番。** 「本番の直し（#249）」の表の行だけを入れる。`conversationService.ts` は、L_R の中で解任を確かめてから `commitGoalRegistration` を呼ぶところまでで、`approved_manager_changed` もここに入る。A_R、`resolveRepositoryOwner`、`readProjectRegistration`、冒頭の変更、`repository_manager_missing` は入れない。
- **試験。** 「red の試験（#249）」の heavy IT 10件、単体8件、書き換え6行を入れる。`directorApproval` の道具もここで足す。#251 の `describe` と単体の試験は入れない。
- **Quint。** モデルはそのまま入れ、README と設計で `fix249Only` の結果を示す。`fix249Only` は #249 の6条件を守り、#251 の2条件をもとのコードと同じく破る。
- **文書。** `docs/configuration*.md` には #249 の3点だけを足す。

#249 の部分だけでも、今より悪くなるところは無い。準備を外へ出すと、検証のあいだの解任が成功するようになる。解任の確認を L_R の下に入れるので、その後で director の承認が解任された manager のもとで書くことは無い。manager の TUI の承認と MCP の作成が解任の後でも書くのは、本家と同じ扱いである。検証のあいだに所属が変わる競合（#251）は、今もロックの中の検証のあいだに起きる。準備をロックの外へ出しても、起きうる時間は長くならない。古い manager の予約で会話が塞がる形も、今からあるものである。

## 読み手の指摘への対応

| 指摘 | 扱い |
|---|---|
| 重1：確定に `git fetch origin` が残る | 直した。fetch を準備へ移し、確定は選んだ ref をローカルで引き直すだけにした（「開始ブランチの解決をロックの外へ」）。red は #249 の3と6、単体の12と15 |
| 重2：照らし合わせが古いグローバル設定を読む | 直した。準備と確定の両方で、キャッシュを捨ててファイルから読む `readRegistrationVerificationSetting` を使い、向きを問わず止める。再検証の `not_required` の道も同じ規則にした。red は #249 の5〜7、単体の13と17 |
| 重3：成果物がある古い予約が会話を塞ぐ | 直した。予約の道を3つに分け、保存済みのゴールは今の担当のもとで確定する（「予約の道を3つに分ける」）。取り下げは成果物が無いときだけにし、そのときだけ「取り下げました」と伝える。red は #251 の4〜7 |
| 中1：A_R の待ちが TUI にも増える | 直した。A_R は director の承認だけが取り、TUI と MCP の作成は L_R のまま。director の承認の A_R 待ちともとからの逆順は「上げる点」に分けた。red は #251 の3 |
| 中2：担当の照らし合わせが読み取りの失敗を取り下げに変える | 直した。対象のリポジトリだけを読む `resolveRepositoryOwner` にし、登録簿も対象の1ファイルだけを読む（`readProjectRegistration`）。読めなければ投げて登録案を残す。判定は確定の時点の一致と決めた。red は #251 の8と9、単体の15 |
| 中3：既存のゴールの照合と更新が別の読み取り | 直した。照合を `store.update` の中へ入れ、`createdAt` と `branch` で準備のゴールと結び付け、ゴールが無いときのエラーを置き換えた。実行状態の変更は止めない。red は単体の16 |
| 中4：同じ ID の競合の試験に別の拒否条件が残る | 直した。#249 の8を回復の守りとして残し、ゴールだけ・ブランチだけの単体の試験（14）と、キューを通す二重の承認（#249 の9）を分けた |
| 中5：控えの再実行と復元の手順が足りない | 直した（`docs/shared-takt-switch.md`）。実パスを先に決め、まだ無い保存先を権限 700 で作り、復元では今の中身を別名へ退避してから戻す。Git 側の照らし合わせを別の手順にし、一般の「戻し方」の先頭から参照した。書いたとおりのコマンドを、一時のディレクトリで bash と zsh、macOS の `cp`・`mv`・`mkdir` で控え・戻しとも2回ずつ流し、2回目が止まって何も重ねないことを確かめた |
| 軽：証拠と「書かない」の説明が広すぎる | 直した。証拠を検証の有無で分け（既存のモデル）、準備が書いてよいもの（検証の作業場所と fetch の ref）を明記した。`registerProject` は確定の確かめ直しの後に置いた |

## 上げる点

1. **遅延なしの 5,002ms を取り下げた。** 1回目の設計の数は、空の `HOME` で Apalache を取得した時間を含んでいた。新しい環境で最初の検証をするときは、同じ取得が本番でも起きる。#249 の重さの説明は、7.2 秒の遅延と fetch の実測に置いた。
2. **#249 の部分に、director の承認の解任の確認を入れた。** 準備を外へ出すと、検証のあいだの解任が成功するようになり、確認が無いと director の承認が解任された manager のもとで書ける（モデルの `verifyOutsideOnly`）。今のコードは L_R を持ち続けることでこれを防いでいるので、#249 だけを入れるときも守る。そのため `approved_manager_changed` と取り下げの処理は #249 の部分に入る。本家と同じく TUI の承認と MCP の作成は確かめない。
3. **保存済みのゴールの予約は、今の担当のもとで確定する。** 別のフラグを足さず、ふつうの承認（未合格なら再検証付き）で付け替える。承認した人が見ていた manager と違う担当で確定することになるが、担当は承認の記録の `managerId` で分かる。付け替えを明示の操作にするかは決めてほしい。
4. **確定の時点の一致で判定する。** 所属を移して戻した承認と、解任して同じ ID で再任した承認は書く。途中の変化を失効にするなら、世代を足す別の直しになる。
5. **ブランチ名は準備で決める。** 準備と確定のあいだに `baseBranch` の設定が変わっても、準備の値で作る。開始の ref が進んだときは確定の時点の commit を使う。
6. **director の MCP の束が A_R → L_W の順で取る。** `takt_add_manager` とワークスペースの manager の `takt_fire_manager` が同じ HTTP の束に入ると、A_R を持ったまま L_W を取る。ワークスペースの変更（L_W → A_R）と逆である。取り込みの前からある形で、どちらかが5秒で失敗するだけだが、今回は直していない。
7. **束のあいだ A_R を持ち続ける。** 同じ束に時間のかかる呼び出しがあると、そのあいだ director の承認の確定は A_R を5秒待って失敗する。検証を済ませた後に失敗するので、検証はやり直しになる。予約は解放され、登録案は残る。
8. **manager の TUI の承認は確かめ直さない。** 本家と同じく、解任の後でも登録する。director の承認との違いを残すかは、本家の方針しだいである。
9. **新しいエラーコードを2つ足す。** #249 の部分の `approved_manager_changed` と、#251 の部分の `repository_manager_missing` は、TUI と Slack で、ほかのコードと同じく `manager.conversation.<code>` の文言で出る。コードを見て表示を変えている画面は見つからなかったが、Slack の画面では確かめていない。
10. **設定が変わったときに `registration_recovery` を返す。** 文言は「ゴール登録の復旧が必要です」で、実際には承認し直せば済む。専用のコードを作るほどの頻度ではないと判断した。
11. **実行状態が止まったゴールにも検証の記録を書く。** 再検証のあいだにゴールが `paused`・`aborted` になっても、記録を書いて承認を確定する。止めると、その予約を終える手段が無くなるためである。

## 確かめていないこと

- 直した後のコードは、まだ無い。この文書の振る舞いは、モデルと設計で確かめただけである。
- red の試験は、まだ書いていない。直す前のコード（`95feaa1ec`）で落ちることは、実測と読みで判断しただけである。
- 実測の台本は、作業用の一時の場所にだけ置いた。リポジトリには入れていない。入力と結果は付録 A に書いた。
- 別のプロセスどうしの実測はしていない。実測は、承認と他の操作を同じ Node のプロセスで流した。
- 実際の Slack と director の画面で、新しいエラーの文言がどう見えるか。
- 本物の `origin` がある場合の fetch の時間。実測は `origin` の無いリポジトリで fetch を止めただけである。
- `docs/shared-takt-switch.md` の控えと戻しは、一時のディレクトリでだけ流した。共有の `~/.takt` と、古い版のバイナリへの切り戻しでは流していない。

## 付録 A：実測の入力と結果

### 共通の入力

- 日時：2026-11-29（1回目は 11:19〜11:29、2回目は 12:13〜12:22）。機械は 14 コア、macOS、OpenJDK 26.0.2.1、`quint` 0.32.0、Apalache 0.56.1。
- 対象：作業ツリーの `src/`（`95feaa1ec` と同じ）を `node --import tsx` で読み込む台本。台本は作業ツリーの外に置いた。
- 環境：`HOME` と `TAKT_CONFIG_DIR` を実行ごとの一時のディレクトリにした。`TAKT_NOTIFY_WEBHOOK` は外した。`PATH` の先頭は作業ツリーの `bin`。
- 設定：グローバルの `config.yaml` に `manager.verify_on_register: <true|false>` と `assistant.formal_spec: true`。
- リポジトリ：一時の Git リポジトリ（`main` に空のコミット1つ、`origin` なし）を `registerProject` で登録した。
- 承認：`createConversationTurnService` に、director の会話の状態（`assignment: { kind: 'daemon' }`、登録案の `managerId` はリポジトリの manager）と `approve_summary`（revision 1）を渡した。登録案の仕様は `module csv { var x: int; action init = x' = 0; action step = x' = x }`、開始ブランチと統合ブランチは `main`（省く行を除く）。
- 比べる操作：L_R のロックファイルができてから 300ms 待ち、ゴールがまだ保存されていないことを確かめてから、`fireDirectorManager(new DaemonRouting(config), managerId, signal)` を1回流した。
- 目印：`NODE_OPTIONS=--import=<目印の台本>` で、Quint の CLI の子ごとに開始と終了の時刻を記録した（「目印なし」の行は設定しない）。

### 結果

| # | 条件 | 解任 | 承認 | `verify` の子 | load average（1分） |
|---|---|---|---|---|---|
| 1〜3 | 検証あり、遅延なし、空の `HOME` | 5,003ms・5,003ms・5,003ms、`I/O deadline exceeded` | 11,882ms・7,529ms・11,693ms、登録（`passed`） | 10,198ms・6,567ms・10,049ms | 10.9〜11.9 |
| 4〜5 | 同上、目印なし | 5,002ms・5,002ms、同上 | 10,480ms・7,072ms、登録 | 9,731ms・6,305ms（目印は残った） | 8.8〜9.2 |
| 6 | 同上、目印あり | 5,004ms、同上 | 8,280ms、登録 | 7,521ms | 9.4 |
| 7〜9 | 検証あり、遅延なし、Apalache を置いた `HOME` | 3,418ms・3,355ms・3,386ms、未完了のゴールを見つけて拒否 | 3,866ms・3,800ms・3,834ms、登録 | 3,048ms・3,012ms・3,026ms | 12.0〜15.3 |
| 10 | 同上、目印なし | 3,326ms、同上 | 3,768ms、登録 | — | 14.8 |
| 11 | 検証なし、開始ブランチを省く、`git fetch origin` だけを 7.2 秒止める | 5,006ms、`I/O deadline exceeded` | 7,578ms、登録（`not_required`） | 起動0回 | 12.2 |
| 12 | 検証なし、開始ブランチを指定 | 26ms、未完了のゴールを見つけて拒否 | 276ms、登録 | 起動0回 | 12.9 |
| 参考 | `quint verify spec.qnt --main csv --max-steps 20 --verbosity 0` を単独で3回（Apalache を置いた `HOME`） | — | — | 4,095ms・3,005ms・2,989ms | 8.7〜8.9 |

- 4〜5 の「目印なし」は、台本の不具合で目印が入ったままだった。6 以降の版で直し、10 で目印を外した。目印は子の開始と終了に1行書くだけで、時間への影響は 7〜9 と 10 の差（30〜100ms）の範囲である。
- 空の `HOME` の実行では、実行ごとに `HOME/.quint/apalache-dist-0.56.1`（145MB）ができた。7〜10 は、この取得済みの `.quint` を実行前に `HOME` へ写した。
- 11 は、`PATH` の先頭に置いた `git` の包みで、引数に `fetch` を含む呼び出しだけを 7.2 秒眠らせてから本物の `git` を呼んだ。`origin` が無いので fetch は失敗し、承認はローカルの `refs/heads/main` から登録した。
- 1回目の実測（「実測」の節の表の1・2行目と、ワークスペースへの追加・manager の用意）は、どれも空の `HOME` で流した。承認の時間には Apalache の取得が入っている。比べる操作の結果は、`parse` の子を止めた 7.2 秒だけで決まる。
