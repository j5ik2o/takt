# takt-mcp がファイルを開く前に、誰にどの対象を許したかを決める

対象は #285 のうち #260・#262・#263・#275・#278・#293。基点は integration/takt-mcp の `54b2f0c13f87b733c67ed69398b5b6ede836b31c`。stdio、常駐 HTTP、内蔵 manager・director の実装案であり、PR-1 の red の実行範囲は末尾に記す。#285 の本文は取得せず、指定された因果の地図の該当行と、#268、#280 の取り込み後のソースを照合した。

会話から明示的に workspace を委任された manager は、その担当の質問を扱える。通常のサーバーで利用者が渡す cwd は保存先を選ぶ手掛かりに限る。同じ workspace に属していても、起動根の外で登録した質問まで読める理由にはならない。

## 現行の入口と、先に読んでしまうもの

表は一登録名一行。別の入口を持つ view と同名の tell は別行にした。接頭辞 `takt_` は省略した。O は server.ts の operation。通常は起動根と cwd を realpath で比較する。manager の O では**この比較より先に** currentAssignment が台帳を読む。workspace ID 指定なら該当する一冊、repository 指定なら findWorkspaceForRepository が全冊を解析する（以下「M」）。W は workspaceOperation で cwd を使わず M を実行する。E は epicOperations.ts の登録ループで、M の後に担当種別と cwd、入力の member/replacement を判定する。空の workspace は cwd 照合を省く。G は goalOperation から O を呼び、承認後に接続も確認する。表の「先読み」は対象を許す前の内容読み取りであり、realpath や Git の根照会とは区別する。

| 道具 | 入口・今の判定 | 読む対象（代表） | 先読み |
|---|---|---|---|
| abort_epic | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| abort_goal | G・担当または起動根 | GoalStore の対象 goal | manager は M |
| add_epic_member | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| add_workspace_repository | W・現在の担当 | workspace.json | M、重複確認でも全台帳 |
| answer_goal_question | O・cwd | 対象 goal の作業記録または質問 | manager は M |
| approve_goal_proposal | O・cwd | 会話の goal proposal | 登録される全 toolSet で resolveProposalOwner が全台帳を解析 |
| approve_goal_registration | O・cwd | 会話の goal proposal | 登録される全 toolSet で resolveProposalOwner が全台帳を解析 |
| ask_goal_question | O・cwd | 対象 goal の作業記録または質問 | manager は M |
| ask_standalone_question | O・manager 担当／通常は Git 根と workspace メンバー | 担当の質問 JSON、通知用 project config | M または全台帳 |
| check_goal_completion | O・cwd | GoalStore の対象 goal | manager は M |
| cleanup_tasks | O・cwd | タスクキュー・対象タスク | manager は M |
| complete_epic | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| complete_goal | O・cwd | GoalStore の対象 goal | manager は M |
| create_epic | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| create_goal | O・cwd | GoalStore の対象 goal | manager は M |
| create_goal_proposal | O・cwd | 会話の goal proposal | 登録される全 toolSet で resolveProposalOwner が全台帳を解析 |
| enqueue_goal_task | O・cwd | タスクキュー・対象タスク、goal、runtime 割当設定、workflow 候補 | manager は M |
| enqueue_task | O・cwd | タスクキュー・対象タスク | manager は M |
| finish_goal | G・担当または起動根 | GoalStore の対象 goal | manager は M |
| get_epic | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| get_epic_verification_recovery | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| get_goal | O・cwd | GoalStore の対象 goal | manager は M |
| get_goal_diff | O・cwd | GoalStore の対象 goal | manager は M |
| get_goal_history | O・cwd | GoalStore の対象 goal | manager は M |
| get_goal_proposal | O・cwd | 会話の goal proposal | 登録される全 toolSet で resolveProposalOwner が全台帳を解析 |
| get_goal_question | O・cwd | 対象 goal の作業記録または質問 | manager は M |
| get_goal_registration_proposal | O・cwd | 会話の goal proposal | 登録される全 toolSet で resolveProposalOwner が全台帳を解析 |
| get_goal_relation | O・cwd | GoalStore の対象 goal | manager は M |
| get_run | O・cwd | TaskRunner、所有確認後の worktree の run 記録 | manager は M |
| get_workflow | O・cwd | 親、callPath の各段、並列を含む表示対象の子 YAML | manager は M、実ファイルの承認なし |
| list_epics | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| list_goal_proposals | O・cwd | 会話の goal proposal | 登録される全 toolSet で resolveProposalOwner が全台帳を解析 |
| list_goal_questions | O・cwd | 対象 goal の作業記録または質問 | manager は M |
| list_goal_registration_proposals | O・cwd | 会話の goal proposal | 登録される全 toolSet で resolveProposalOwner が全台帳を解析 |
| list_goal_work_log | O・cwd | 対象 goal の作業記録または質問 | manager は M |
| list_goals | O・cwd | GoalStore の対象 goal | manager は M |
| list_runtime_assignments | O・cwd | manager 設定、全体・project の runtime.yaml | manager は M、実ファイルの承認なし |
| list_standalone_inquiries | O・manager 担当／通常は Git 根と workspace メンバー | 担当の質問 JSON | M または全台帳、保存元フィルターより前に質問本文 |
| list_tasks | O・cwd | TaskRunner、所有確認後の worktree の run 記録 | manager は M |
| list_workflows | O・cwd | 候補ディレクトリ、workflow、manager 設定・画像元 | manager は M、配布元の個別承認なし |
| merge_goal_pr | O・cwd | GoalStore の対象 goal | manager は M |
| merge_goal_task | O・cwd | タスクキュー・対象タスク | manager は M |
| notify_goal | O・cwd | GoalStore の対象 goal | manager は M |
| pause_goal | G・担当または起動根 | GoalStore の対象 goal | manager は M |
| publish_pr_failed_goal_task | O・cwd | タスクキュー・対象タスク | manager は M |
| record_epic_verification_result | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| record_goal_work_log | O・cwd | 対象 goal の作業記録または質問 | manager は M |
| refresh_epic_targets | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| reject_goal_proposal | O・cwd | 会話の goal proposal | 登録される全 toolSet で resolveProposalOwner が全台帳を解析 |
| reject_goal_registration | O・cwd | 会話の goal proposal | 登録される全 toolSet で resolveProposalOwner が全台帳を解析 |
| remove_epic_member | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| remove_goal_task | O・cwd | タスクキュー・対象タスク | manager は M |
| remove_workspace_repository | W・現在の担当 | workspace.json、GoalStore、Epic | M |
| rename_workspace | W・現在の担当 | workspace.json | M |
| reopen_goal | O・cwd | GoalStore の対象 goal | manager は M |
| replace_epic_member | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| requeue_goal_task | O・cwd | タスクキュー・対象タスク、goal、runtime 割当設定 | manager は M |
| resume_goal | G・担当または起動根 | GoalStore の対象 goal | manager は M |
| retry_goal_task | O・cwd | タスクキュー・対象タスク、goal、runtime 割当設定 | manager は M |
| start_epic_verification | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| stop_goal_task | O・cwd | タスクキュー・対象タスク | manager は M |
| tell_run | O・cwd | manager の goal・タスク・作業記録 | manager は M |
| update_epic_definition | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| update_goal_branches | O・cwd | GoalStore の対象 goal | manager は M |
| verify_goal_specification | O・cwd | GoalStore の対象 goal | manager は M |
| wait_command | O・cwd | daemon への登録要求 | manager は M |
| withdraw_goal_question | O・cwd | 対象 goal の作業記録または質問 | manager は M |
| withdraw_standalone_inquiry | O・manager 担当／通常は Git 根と workspace メンバー | 担当の質問 JSON | M または全台帳、保存元フィルターより前に質問本文 |
| list_tasks (view=workspace) | W・manager 限定 | 担当 workspace.json | M |
| tell_run (通常) | O・cwd | run への指示対象 | cwd 承認後 |

director は別の MCP サーバーで13登録を持つ。以下の D は director/mcp.ts の guarded。起動した daemon が管理対象の一覧を委任し、個別の操作は manager・goal・宛先に応じて狭める。通常サーバーの70経路と合わせて83経路を扱う。

| director の道具 | 入口と現在の対象 | 担当の選択・先読み |
|---|---|---|
| add_manager | D、指定 repo の準備 | 要求バッチの prepare も承認対象 |
| fire_manager | D、指定 manager の解除 | manager の担当と未完了 goal |
| list_managers | D、manager 一覧 | 管理用全台帳 |
| list_goals | D、GoalStore | manager 解決後に cwd 所属照合 |
| get_goal | D、GoalStore | 同上 |
| list_manager_inquiries | D、担当の質問 | manager 解決後に質問を列挙 |
| tell_manager | D、daemon IPC | manager 解決 |
| notify_human | D、通知 | target 指定時に通知対象を解決 |
| list_goal_questions | D、goal の質問 | assertDirectorGoalTarget |
| get_goal_question | D、goal の質問 | 同上 |
| answer_goal_question | D、director 宛の質問 | 回答対象と宛先を照合 |
| set_goal_question_route | D、質問経路 | manager・goal と人の指示を照合 |
| escalate_goal_question | D、質問 | manager・goal・質問を照合 |

調査では `registerTool|registerEpicTools|workspaceOperation|goalOperation` から登録先を、`allowedProjectRoot|resolveAssignedProjectRoot|isInsideDirectory|readWorkspaceRegistry|findWorkspaceForRepository` から逆向きに呼び元を追った。#293 の stdio 再現（789-candidates-repro.md 件2）は通常の質問3種類で、無関係な台帳があるだけで失敗する。manager の M、W、E と重複照合は同じ読取り関数に達することをソースで確認した。proposal の一覧2名と作成で同じ断片が返ったのは一読目の stdio 記録による。取得・承認・棄却の6名はコードの照合まで。director の全件列挙には専用の管理委任を要求し、通常の MCP から発行できなくする。自動起動の finally も project config・task・goal を読むため、拒否時に後始末として走らせない。

## 操作中だけ有効な承認を読み手へ渡す

server.ts の operation が withTurn 内で要求ごとに次の値を作る。W と E も同じ入口を通す。W の入力は cwd 任意の汎用操作にせず、担当自身の管理操作として区別する。追加だけは manager が明示した追加候補の Git 根照会と所属照会を許す。追加前にその goal や質問を読む権限は与えない。空 workspace の Epic は workspace 内の記録だけを扱わせる。

```ts
type Subject = { kind: 'local' } | { kind: 'manager', identity: ManagerAssignmentIdentity, issuer: 'conversation' | 'external' } | { kind: 'director', grant: DirectorGrant }
type Scope = { subject: Subject, launch: LaunchDirectory, cwd?: CheckedCwd,
               owner?: VerifiedOwner, allowed: TargetPolicy }
type Kind = 'ledger' | 'question' | 'questionStore' | 'workflow' | 'config' | 'project' | 'proposal'
interface Approved<K extends Kind> { readonly [approvalBrand]: K }
readLedger(target: Approved<'ledger'>): Promise<Workspace>
listPending(target: Approved<'questionStore'>, page: Page): Promise<QuestionPage>
withdraw(target: Approved<'question'>, reason: string): Promise<GoalQuestion>
loadWorkflow(target: Approved<'workflow'>, scope: Scope): WorkflowConfig
```

approvalBrand、発行関数、実体との対応は関所のモジュールに閉じる。承認には要求 ID、用途（列挙・取得・変更）、所有者、正規化した対象、開いたハンドルまたはストアキーを結び付ける。発行したオブジェクトと属性をモジュール内の WeakMap に登録する。読み手は AsyncLocalStorage の現在の要求 ID、要求の有効期間、登録済みの実体、対象種別、用途を照合する。要求が所有する fd を reader の finally で閉じ、全 I/O の Promise を待ってから要求を失効させる。待機を挟む変更は commit 直前にも照合する。any、as never、古い要求の承認も I/O 前に拒む。読み手はこの承認だけを受け取り、別引数のパスを受け取らない。必須引数とし、undefined を全許可とする旧 API は MCP から公開しない。 src/features/mcp/scope/approval.ts は CheckedCwd・Approved<K>・Kind を export し、発行関数は内部に置く。scope/readers.ts は readLedger(target: Approved<'ledger'>) などの読み手を export する。reader が開始する I/O はすべて await する。

**#263 の根はプロセス起動時に決める。** CLI は createServerOptions で一度だけ起動根を開き、実パス・fd・dev/ino を stdio と HTTP の serverOptions に渡す。createTaktMcpServer は必須の起動根を受け取り、HTTP の新規セッションでも process.cwd() から作り直さない。内蔵 manager と director は接続生成時に委任元の根を同様に一度だけ捕捉し、要求の prepare から handler まで照合する。fd はセッションより長く保持し、接続元の終了時に閉じる。各操作の条件は「現在の根と起動時の fd が同じ実体」である。異なる根への更新・自動復旧は提供しない。#256 は完了済みで、実装の依存先はない。根は不変の入力として扱い、状態遷移仕様・Quint は追加しない。

POSIX の共通比較は根・対象・祖先の dev/ino（bigint）で同一と包含を判定する。Git の出力はバイト列から厳密に復号し、パス末尾の CR を無条件に除かない。Git の報告した根が実際に cwd の祖先であることも同じ比較で確かめる。管理ディレクトリの位置だけで権限を広げない。復号不能や対応を証明できない linked worktree は拒否し、特殊な管理ディレクトリを許す条件は別 issue に置く。

Node 標準 fs で通常ファイルを読むときは、候補の実パス・祖先と許可根を照合し、対象の dev/ino を控える。最終成分を O_NOFOLLOW と O_NONBLOCK で開き、fstat で通常ファイルかつ同じ dev/ino と確認する。open 後にも実パス・祖先・stat を照合し、一致した fd からだけ本文を読む。失敗時は読まずに fd を閉じる。試験用の I/O 境界で照合・open・fstat の間を止められるようにする。管理用のディレクトリと書込み先は管理プロセスだけが変更できることを前提とする。任意の親を別プロセスが繰り返し改名できる木には、複数回の stat で原子的な包含を証明できない。本設計が通常ファイルの読取りで保証するのは、祖先が操作中に変わらない場合の包含、外向きリンクの拒否、開いた fd の同一性までである。祖先を同時に差し替えられる木での読取り・列挙・更新の原子性は対象外とし、信頼する保存領域以外には書込み承認を発行しない。Windows は同等の実体照合を提供するまで対象の読取りを拒む。

**台帳を選ぶ根拠。** workspace.json の中身から所属を探す限り、他人の一冊を開かずに済ませることはできない。全体設定領域に管理側が所有する逆引き索引を置く。キーは canonical repository root から projectRegistry と同じ規則で得る project ID。値には照合用の根、登録時の dev/ino と workspace UUID を持たせる。管理側が世代ごとにキー別ファイルを作り、全件がそろってから現在世代のポインタを atomic rename する。初回は daemon または CLI の起動処理が移行を開始する。MCP 要求が旧台帳を走査することはない。移行は既存台帳を非公開の作業領域へコピーし、壊れた一冊は UUID ごとに隔離して件数と種類だけを報告する。重複した所属キーは未確定として記録し、正常な台帳で世代を公開する。隔離した UUID の委任・参照確認は拒む。壊れた台帳から所属を特定できない場合、索引未掲載の repo に旧 workspace の権限を与えない。隔離中は未掲載 repo を含む新規割当・再割当を保留し、欠落した所属を未所属の証明に使わない。隔離あり・キーなしは所属未確定とし、その repo の質問と proposal の作成・取得・変更はすべてストアに触れる前に固定診断で止める。初回公開まで待つのは所属が必要な操作だけで、通常サーバーの list_goals 等は独立して動く。空の新規領域は初期化時に空世代を作る。全台帳へのフォールバックは禁止する。 管理者は管理用 CLI で隔離 UUID を指定して台帳を修復するか、破棄を明示する。CLI は registry ロック下で残る台帳と所属キーを再検証し、隔離情報を含む新世代を一括公開する。最後の隔離が解消した世代から、未掲載 repo を単独担当として扱う。 未掲載 repo の manager は担当を毎回解決するので、担当が確定するまでその manager の操作をすべて止める。

作成・追加・削除・改名と移行を共通の registry ロックで直列化する。索引と対応する workspace.json を同一世代に収め、読者はポインタが指す確定世代だけを参照する。中断して残った未公開世代は参照しない。旧形式への二重書きをやめ、CLI と manager を含む全 writer/reader を同時に切り替える。[共有版の切替手順](../shared-takt-switch.md) に従って古い常駐をすべて終了する。公開後に旧 workspace.json を退避名へ変更する。管理用 readWorkspaceRegistry 自体を新世代に切り替え、旧走査 API を残さない。workspace の質問や Epic データは従来の UUID の位置に残す。読取り専用の操作と世代の掃除も同じロックを取り、ポインタ選択から必要なデータ取得まで世代を保持する。未公開世代作成中・ポインタ切替直前の中断では旧世代、直後・旧台帳退避中・掃除中の中断では新世代を読む。初回の再実行は公開済みポインタで退避処理を再開する。ロックは承認と影響を受けるストア操作に限り、daemon の応答や人の入力を待つ間は保持しない。IPC を挟む場合は受理側で世代と権限を再確認する。各中断点で並行読者と再起動を組み合わせ、ロック待ち時間も計測する。更新時はロック下で所属を確かめ、副作用の確定まで削除・再割当と競合させない。

通常の操作は起動根内と確認した Git 根のキー一つだけを読む。隔離のない確定世代でそのキーが存在しない場合だけ repository 単独を選ぶ。世代消失、EACCES、壊れたキー、保存した dev/ino と根の不一致は「所属未確定」。キーから承認した一冊だけを開き、UUID とメンバーを相互照合する。会話の起動元（TUI・daemon）が渡した委任と、外部 manager の自己申告を区別する。内蔵 HTTP は接続作成時の assignment と各セッションのヘッダーを照合し、不一致は拒否する。ヘッダーや外部プロセスの環境変数だけでは会話委任を発行しない。会話から repository を委任された manager だけが、自分と、発行元が委任の作成対象に明記した未所属 repo 一件で workspace を作れる。作成対象は TUI の workspace 作成確認で人が選び、発行元が委任に記録する。これは repository 委任だけで担当を増やすことを防ぐ条件である。委任が変わるターンには発行元が startManagerMcpConnection を新しい委任で作り直し、provider の MCP 設定を差し替える。withManagerAssignment で既存接続のヘッダーを書き換える経路は廃止する。更新前の要求には旧権限だけを認める。会話が発行した workspace 委任には任意の未所属 repo を一件ずつ追加する管理権を含める。追加時にも未所属を照合する。外部 manager は作成・追加とも拒否する。認可前に許すのは信頼する設定領域の世代ポインタ、当該キー、根と対象の同一性の確認だけ。台帳・設定・質問の本文は含めない。

**質問の保存元。** workspace を明示委任された manager と、その manager を扱う director は、担当 UUID のストアの全件を読める。限定読者が扱えるのは、担当が一致し、起動根内の登録元を証明できる質問だけである。起動根内の別の登録メンバーを cwd にしても同じ可視集合を返す。入れ子の独立 Git リポジトリは自身の担当を選び直す。

旧ストアは同じディレクトリに異なる登録元の JSON を置く。本文を開いてから operation.cwd を検査するだけでは前読みが残る。管理側が質問ロックの下で、担当・登録元 repo・質問 UUID の索引を作る。作成時は本文を atomic 作成してから索引を公開し、公開前の中断では限定読者から見えない。再試行で公開できるのも、登録時の owner の証拠を確認できた記録に限る。本文だけが残った場合は保全する。新規登録では、その時点で関所が検証した owner と登録元の実体を、質問 UUID に結び付けて管理側の索引に残す。旧質問では workspaces/<UUID>/inquiries にあることが workspace の帰属の証拠になる。明示委任の manager と director にはこの保存先の旧質問も返す。UUID だけでは登録元 repo を証明できないため、限定読者の件数・一覧・取り下げには含めない。projects/<パスのハッシュ>/inquiries にある移行前の質問はすべて保全し、全読者から隠す。operation.cwd や移行時の dev/ino から過去の owner を推定しない。限定一覧は承認した repo 別索引から ID を取り、本文・索引の owner、ID、登録元が一致するものだけを、従来の順序でページ化する。全件数もこの集合で数える。取り下げは同じ照合をロック下で行い、見えない ID と読めない限定記録には従来どおり not found を返す。更新で登録元を変えない。質問索引も CLI・daemon の起動移行で owner 単位に公開する。登録元索引が必要な操作は、その索引が未公開なら固定診断で止め、公開済みの別担当の操作は続ける。#280 の限定一覧の診断非表示、範囲外の記録を更新しない契約を保つ。

**登録案の9登録。** resolveProposalOwner の独自の全台帳照会を廃止する。作成は承認済み repo と会話に固定し、保存時に本文とは別の管理索引へ conversationId・revision・repositoryDirectory と実体識別を記録する。読取り・承認・棄却は索引から同じ担当と許可 repo を確認してから本文を開く。限定読者には出所不明を非公開とし、旧案は管理側が移行する。既存の会話 ID・revision の照合と IPC 受理側での更新直前の再検証を残す。作成で範囲外の既存案を書き換えることも拒む。本文と索引は同じロック・確定版で公開する。

**workflow と設定。** 直指定の YAML は選んだ project 内、名前検索は既存の project → user workflows → 有効な builtin の優先順、scope ref は指定済み repertoire の owner/repo/workflows 内を許す。利用者設定全体を workflow の根にはしない。登録された配布元ディレクトリ自体の外向き symlink も拒否する。親が読めても子、孫、並列 step、callPath、契約検証で先に開く子、facet 等の参照先は各々の用途で改めて承認する。配布元内の相対参照は同じ配布元内に限る。プロジェクトから配布元へは名前または scope ref で解決する。ロード済みキャッシュは承認を代替しない。候補列挙、config snapshot、通知設定、runtime.yaml、manager 画像の取得にも対象別の許可を先に渡す。全体 config/runtime は設定用に固定したファイル名だけを許す。

**診断。** 承認した台帳の欠損・読取り失敗・構文・スキーマ・ID 不一致は種類のみ返す。無関係な台帳は開かないので呼出結果にも影響しない。公開する YAML 診断は固定の種類と数値の行・列まで。JSON.parse や Zod の message、cause、YAML の行、絶対パスを応答に渡さない。safeExternalErrorMessage は既知の秘密を伏せるが、任意の入力抜粋を取り除けない。例外を public code に変える場所は読み手とし、外側の errorResult、workflowCallSummary の部分エラー、skippedInquiryFiles にも同じ公開形式を使う。

## 関所を迂回する変更を検出する

登録 API は tool 名、用途、handler の組を受け、Scope を組み立ててから handler を呼ぶ。SDK の registerTool を直接使えるのはこのアダプターだけ。TypeScript の負例で CheckedCwd を Approved に渡す、異種の Approved を渡す、引数を省略する、の3通りが型エラーになることを確認する。ESLint は MCP の依存先を再帰して、台帳・質問・workflow・設定の生の reader、fs、動的 import、brand の型アサーションを承認モジュールの外から追加したら落とす。CLI の reader を中継するだけの関数も到達可能性の対象にする。既存の対象外ストアにはファイルと呼出先の組を明記し、新しい経路を一括除外しない。 PR-1 の登録表は src/features/mcp/scope/registry.ts が export する MCP_TOOL_REGISTRATIONS（server・name・purpose）。createTaktMcpServer の options と createDirectorMcpServer の末尾の省略可能な引数に観測口を置く。どちらも observeApproval?<K extends Kind>(event: {requestId: string, tool: string, kind: K, purpose: string, target: Approved<K>}): void を受け、実際に発行した承認だけを要求の AsyncLocalStorage 内で同期通知する。

stdio で tools/list の実名と登録表を toolSet 別に突き合わせる。一読目の stdio 観測は all 50名、read-only 6名、manager 54名、和集合67名。wait_command は stdio に出ず、manager の pause/resume/abort/finish も接続条件付きである。requestDaemon と goalExecutionConnection を渡したサーバーでも tools/list と handler 呼出しを検査する。alias、view、Epic、director は呼出し時の要求 ID と、関所の発行イベントと要求 ID を突き合わせ、W/E が登録だけ合わせる迂回も検出する。操作ごとに fs とストアの最下層の読取りを記録し、外と判明した候補では open・一覧・parse・更新がすべて 0、祖先が固定され最終成分の照合が失敗した場合も本文 read・parse・更新が 0 であることを確認する。公開エラーの比較だけでは、読んで握りつぶす変更を検出できない。

| issue | この設計の完了条件 |
|---|---|
| #260 | 起動根が登録メンバーでも、明示委任がない呼出しは登録元別の許可だけを得る。 |
| #262 | cwd、台帳のメンバー、保存元、workflow の包含と同一性を一実装へ寄せる。Windows の完了判定は実機待ち。 |
| #263 | stdio・既存／新規 HTTP セッション・内蔵接続の全入口で起動時と同じ実体を要求し、操作時に根を差し替えない。 |
| #275 | 親・子・候補・依存ファイルの読取りに個別の対象承認を要求する。 |
| #278 | 同じ担当と起動根なら、根・サブディレクトリ・範囲内メンバーで同じ保存元集合を使う。 |
| #293 | 承認した所属キーから一冊だけ開く。範囲内の破損も入力抜粋を返さない。 |

## red で固定する観測

各行は試験一件（同じ契約の入力はパラメーター化する）。「外す箇所」は完成後の試験感度を確かめるための変更箇所。複数の照合を通る試験は、試す箇所以外を正例にし、その直前まで到達した記録を取る。たとえば proposal は入口通過後の IPC 側で revision を変え、HTTP は listener の根の捕捉回数と各要求の照合回数を別々に測る。既存の #268・#280 のうち根例外の全件許可を期待する試験と説明だけを新契約に更新する。manager、repository 単独、壊れた記録、ページ境界の既存の正例は引き続き回す。

| 試験名 | 現状で落ちる理由／観測 | 外すと試験が落ちる本番箇所 |
|---|---|---|
| 登録名と読取り用途がそろう | W/E は O を通らない。条件付き登録を含め要求 ID と承認イベントを照合 | 登録アダプターの W/E 接続 |
| cwd を台帳読取りに渡せない | light IT 内で ts.createProgram を使い、正例の診断が空で、CheckedCwd・異種の Approved・引数欠落の負例それぞれに期待した診断があることを確かめる | reader の非公開 brand |
| 別 workspace の壊れた台帳を開かない | 質問3操作・repository manager・追加で全冊を読む | キー別の台帳選択 |
| 自分の壊れた台帳は種類だけ返す | JSON/Zod 抜粋が届く。ask/withdraw は保存前に止める | ledger 公開エラー変換 |
| 未移行・確定未所属・隔離あり未掲載を区別する | 隔離あり未掲載の repo は質問・proposal を拒否。manager は各操作で担当を要するためその repo での goal 一覧も含め停止する。all の list_goals は成功 | 世代確認・単独担当への分岐 |
| 割当変更を中断しても二重所属しない | 現行形式には索引と本文の一括公開がない | writer ロックと世代ポインタ |
| 登録メンバーで起動しても他 repo の質問を開かない | 根例外は全件。一覧・件数・取り下げと保存不変を照合 | 限定索引の承認 |
| 入れ子の Git 根でも同じ担当の可視集合を保つ | 外のメンバーを含むと一律拒否 | owner と保存元別の交差判定 |
| 保存先と委任に応じて旧質問の可視性を決める | 正例は登録元が一致する新形式の索引付き質問と、明示 workspace 委任・director から読む UUID 保存先の旧質問。限定読者から後者を隠し、repository 専用の旧質問は全読者の件数・一覧・取り下げから外す。本文は保全 | 保存先別の owner 照合と登録元索引 |
| 外の workflow を直接にも呼び先からも開かない | 外部 YAML を解析。正例は user/builtin/repertoire と project | 候補・契約検証・callPath の対象承認 |
| runtime と子の診断は入力を含まない | runtime.yaml と子の部分エラーが parser message を返す | runtime loader と workflowCallSummary の公開診断 |
| 起動根の実体を替えると次の操作が止まる | 起動根の文字列を再解決する。通常・質問・manager で観測 | 起動時の識別子照合 |
| 固定した祖先の下で範囲外の実パス・リンク・fd の不一致を拒む | 台帳・質問・設定・workflow ごとに各照合への到達と本文 read 0 を確認。祖先の同時差し替えは試験対象外 | fstat・再照合と同じ fd からの読取り |
| 承認前の snapshot と拒否時の autoRun を止める | 起動根外の cwd の拒否で config reader・autoRun がともに 0、get_run・tell_run が worktree 所有確認で拒否された場合も autoRun は 0 回。成功時は従来回数 | server の snapshot と完了条件 |
| 発行元が許した場合だけ workspace を作成・追加できる | TUI で指定した repo だけで作成できる。委任変更ターンに接続を作り直し、その workspace 委任で別の未所属 repo の追加に成功。旧接続と接続更新失敗時は元 repo の権限だけ。外部 manager と異なるヘッダーは拒否、保存不変 | 委任元照合と接続更新 |
| proposal の9登録で別台帳と別 repo の案を読まない | 破損した他台帳と外の既存案を置き、全別名・read-only の該当名を通して read・更新 0 を確認 | proposal owner と revision 別の承認 |
| 既存・新規 HTTP セッションで同じ起動根を要求する | 両方で元の根を確認し、差替え後は両方拒否。内蔵 manager でも listener とセッションの識別子を比較 | createServerOptions と内蔵接続の根捕捉 |
| 偽造・失効した承認を実行時に拒否する | 偽造・終了済み・別用途は I/O が 0。開始済みの読取りは fd の解放まで待ち、待機後に委任を失った変更は commit が 0 | WeakMap と要求寿命の照合 |
| director の13登録は director の要求を通る | 通常サーバーから全件委任を得られず、director の個別読取りでは担当外 cwd を拒否 | director 登録と prepare の委任照合 |
| 世代移行後も Epic 参照のある goal は削除できない | 旧台帳を退避した状態で deleteFinishedGoal を拒否。director 一覧と起動選択も新世代を返す | deletion・director・startup の世代読取り |
| 所属不要の操作は各 PR で別台帳を開かない | all の list_goals は別台帳が壊れても成功する。既存の成功を固定し、余分な台帳 read を検出 | owner の遅延解決 |
| 台帳破損を隔離して健全な担当を移行する | 起動移行を2回流しても正常な所属キーは使え、隔離あり未掲載は固定診断。管理 CLI の修復・明示破棄の各経路で最後の隔離を解いた世代を公開し、未掲載 repo の質問・proposal が再開する。隔離が残る全件参照検査は削除を拒む | 移行時の隔離と参照検査 |
| 同じパスの別 repo に所属を継承しない | キーが同じでも識別子が異なれば台帳・質問を開かない | 索引値の実体照合 |
| 読取りと旧世代の掃除を競合させても所属が消えない | ポインタ読取り直後に掃除を挟み、待ち時間と owner を観測 | 読取りロックと掃除の排他 |
| 生の reader に届く新しい依存を lint で拒む | option のない takt plugin の規則 takt/mcp-approved-readers-only を src/__tests__/fixtures/mcp-scope-lint/ の負例（台帳の直接 import、別名の再 export を経た呼出し、動的 import、fs の直接読取り）に適用し、各例で同規則の診断を確認する | 許可一覧は scope/readers.ts の承認済み reader から用途別ストアへの辺、scope/approval.ts の根・実体照合用 fs、移行まで残す既存の呼出元・呼出先・symbol の完全一致のみ。ディレクトリ単位の例外を禁止し、PR ごとに移行した辺を削る |

Windows の大小文字を区別するディレクトリ、別ドライブ、UNC、junction は最終 PR の実機受け入れ項目とする。macOS の red 件数には含めない。

後続試験は一時 HOME、TAKT_CONFIG_DIR、一時 Git repo、GIT_ALLOW_PROTOCOL=file で実施する。診断の印は実行時に部品を連結する。daemon、外部 provider、共有ストアには接続しない。

## muse が直す場所

| ファイル（同じ責務の呼出先を含む） | 変更 |
|---|---|
| features/mcp/server.ts、epicOperations.ts | O/W/E と別名を登録アダプターに束ね、承認前の snapshot と拒否時の autoRun をなくす。 |
| features/mcp/operations.ts、standaloneInquiryScope.ts、新規 scope モジュール | 起動根、担当、許可対象を保持し、同一性と包含を共通化。根例外を削除する。 |
| infra/config/global/workspaceRegistry.ts、features/manager/assignment.ts、workspaceOperations.ts | 世代別台帳と逆引きを実装。管理用移行入口、全 writer、削除や重複確認も切り替える。 |
| infra/goals/standalone-inquiries.ts、features/mcp/standaloneInquiryOperations.ts | UUID 保存先の旧質問を workspace 全件読者に返す。限定読者は登録元索引を使い、repository 専用の旧記録は保全して隠す。登録・一覧・取り下げを承認済み owner と登録元に束縛する。 |
| features/mcp/workflowOperations.ts、infra/config/loaders/workflow{Resolver,CallResolver,ResolvedLoader,FileLoader}.ts | 候補探索から契約検証、facet 解決まで reader を引き回し、各段で承認する。 |
| features/manager/{workflowSelection,runtimeAssignmentSelection}.ts、infra/config/runtime-provider/loader.ts、MCP の config snapshot | 設定・画像の承認と公開用の固定診断を snapshot 構築前から適用する。 |
| features/mcp の goal/task 各操作、features/manager/autoRun.ts | 生の cwd を受ける MCP 境界を CheckedCwd に替え、後段の対象別 reader に承認を渡す。既存の task worktree 所有確認を維持する。 |
| eslint 設定と MCP 登録用アダプター | red 25 の依存規則と reader の未 await I/O の禁止を検査する。 |
| app/mcp/index.ts、features/manager/managerMcpConnection.ts、features/director/conversationRuntime.ts | 起動時または接続作成時に根を捕捉し、既存・新規 HTTP セッションに共有する。ヘッダーは接続の委任と照合する。 |
| features/manager/workspaceOperations.ts、TUI の workspace 作成確認、features/manager/turnExecutor.ts・managerMcpConnection.ts | 発行元が作成対象に指定した repo と入力を照合する。workspace 委任は未所属 repo の追加を許す。委任変更時は接続を作り直し provider 設定を差し替える。 |
| features/mcp/goalProposalOperations.ts、会話の proposal ストアと IPC 受理側 | 9登録に共通の承認を渡し、保存元索引と revision を更新時にも照合する。 |
| features/director/mcp.ts、managers.ts | director の13登録とバッチの prepare を専用委任で共通アダプターにつなぐ。 |
| infra/goals/deletion.ts、features/director/managers.ts、features/manager/startupResolution.ts、infra/epics/service.ts | 管理用全件照会を同じ世代に統一する。隔離台帳などで全件の Epic 参照を検証できなければ goal を削除しない。 |
| 共通 scope の POSIX reader と Windows 分岐 | open と fstat 前後に試験から待機できる I/O 依存を渡す。Windows は実機項目合格まで固定診断で拒否する。 |
| daemon・CLI の起動入口、workspaceRegistry.ts | 自動移行・破損隔離・旧台帳退避・掃除を実装し、管理 CLI の修復・明示破棄と世代再公開を同じロックで行う。 |

ファイル名の起点は src/。muse の受け持ちは本番実装と lint 設定。試験は red の担当が持つ。

## PR の順と判断を上げる点

相対値の基準を #280 の質問ストアと Git 照会の修正（3）に置く。#268 のように stdio 登録からストアまで複数の契約を変える単位は 5、永続形式の移行と全 writer の切替まで伴う単位は 8 とする。 red 番号は試験表の先頭を1とする。

| 順 | 内容 | 大きさ | マージ時の境界 | red 番号 |
|---|---|---:|---|---|
| 1 | 全入口の登録・型・lint | 5 | director を含む。owner は用途に応じて遅延解決し、既存 reader への許容は現存する呼出辺だけ。無条件に Approved を発行しない。list_goals の対照試験を以後も必須にする。 | 1・2・14・18（偽造・失効の拒否）・19・21・25 |
| 2 | #263 の起動根と POSIX 読取り | 5 | CLI の stdio・HTTP と内蔵接続を同時に切替え、新規セッションの根を固定する。Windows の未対応操作は拒否する。 | 12・13・17、18 の fd 解放待ち |
| 3 | #293 の台帳・発行元・proposal | 8 | 起動移行と全 reader/writer、委任更新、proposal を同時に切替える。PR4 より前でも、旧接続の repo 委任で workspace 全件を読めたらマージしない。 | 3〜6・15・16・20・22〜24、18 の委任失効後の commit 0 |
| 4 | #260・#278 の質問 | 8 | 登録元別の索引、旧記録の移行、3操作、説明文をそろえる。 | 7〜9 |
| 5 | #275 と runtime 設定 | 5 | 親・子・依存先と部分エラーを同時に切替え、旧 reader の許容を削る。 | 10・11 |
| 6 | #262 の Windows 実機 | 2 | まず拒否の確認と実体照合の受け入れ検証を行う。Windows 用 reader の開発は別見積もりとし、同等の保証を確認してから有効にする。 | Windows 実機確認 |

初版からの見積もり変更は、director と依存制約を含む最初の PR と、HTTP の全セッション・POSIX の読取りを含む #263 を各3から5にしたこと。台帳と質問は移行を伴うため各8を維持する。

**変更履歴の案（実装リリース用）。** repository 専用の保存先にある移行前の質問は、すべて見えなくなります。記録は保存されますが、一覧の件数に含まれず、取り下げもできません。

**上げる点。** takt-dash の外部接続は all で、起動 cwd が根になる。本家と異なる限定一覧を利用者が workspace 全件と受け取り、対応が済んだと誤解する可能性がある。配備ごとの cwd と影響件数は未確認。 隔離した台帳が一冊でも残る間は、所属のないすべての repo で質問と proposal が止まる。

## PR-1 の red が固定する契約と、後続で確かめる範囲

以下は red 枝の `62ed552f0` の実行記録と試験に合わせた実装条件である。PR-1 の7行に対応する60件のうち、記録では31件が失敗、29件が成功した。この設計変更では試験を再実行していない。

**登録表と用途（red 1・19）。** `MCP_TOOL_REGISTRATIONS` は通常サーバーと director の2種類を識別する配列とする。通常側の名前の集合は stdio の all・read-only・manager と、daemon 接続を渡した manager の和集合68名に一致する。director 側は13名と一致する。view=workspace と通常の tell の経路は同名の行にまとめても、別行にしてもよい（通常側68行または70行）。比較の単位は server と name。toolSet 別の実際の公開制限は引き続き tools/list で確かめる。登録表に toolSet 欄は要求しない。

登録の purpose は列挙・取得・変更の3種類とし、代表はそれぞれ list_goals・get_goal・create_goal。値を表す文字列の綴りは試験で固定しない。director の list_goals・get_goal は通常側と同じ用途を使う。成功した各呼出しで、その server・name に登録された用途の承認を少なくとも一つ発行する。同じ呼出しで台帳取得など別用途の承認を併せて発行できる。すべてのイベントの tool は呼び出された名前（別名もそのまま）、requestId は呼出し内で共通、呼出し間で一意の文字列とする。JSON-RPC の ID との一致は要求しない。

**発行と通知。** director の13登録を含むすべての handler が、実際に扱う対象について MCP の関所で承認を得てから読み手や状態変更の処理に渡す。fire_manager や set_goal_question_route の処理を差し替えても発行を観測できる。notify_human は target を持つ場合はその対象、持たない場合も director 自身の通知操作について承認を得る。現 red が呼ぶのは goal の target を持つ場合である。prepare で委任を拒んだ場合は、承認も repository の照会も行わない。

WeakMap への登録直後、発行した実体そのものを target に入れ、要求の AsyncLocalStorage が有効な呼出しスタックで observeApproval を同期に呼ぶ。通知を受けた試験はその場で readLedger を開始できる。通知を後でまとめて送ることはできない。director の観測関数は createDirectorMcpServer の turnScope の次の引数、通常側は options.observeApproval で渡す。実行時に発行を観測した範囲は通常側21呼出しと director 13呼出し。通常側の残りについては登録名の一致までを確認した。

**台帳の読み手（red 2・18・21）。** manager の list_tasks(view=workspace) は対象 workspace 一冊に対して kind が ledger、用途が取得の承認を出す。readLedger が受け付けるのは当該要求・当該対象の取得承認だけであり、Promise<Workspace> を返す。manager の list_goals は goal を列挙するため project の承認も出す。all の list_goals は所属を要求せず、別台帳が壊れていても finally まで含めて workspaces 配下の fs 呼出しは0とする（red 21 が観測するのは all だけ）。型の試験では誤った引数2例は呼出し行の TS2345、省略は TS2554、正例は診断なしを確認する。

失効、偽造（空オブジェクト・展開コピー・prototype・JSON コピー）、別要求、別種別は fs と開いたハンドルの I/O 前に拒否する。同一要求・同一種別で用途だけ違う承認も同じ扱いとする。PR-1 の red 18 はこの最後のケースを観測していない。PR-3 の台帳更新で変更用の ledger 承認を発行する際、同じ要求中にその実体を readLedger に渡して拒否と I/O 0 を確認する。先行 PR で用途照合を省いてよいという意味ではない。

observeApproval は発行だけを通知する。reader が同じイベントを再通知すると、試験の通知内から reader を呼ぶときに再入してしまう。reader 側は有効性確認後の実 I/O と返値を観測する。PR-1 では readLedger の成功時の workspace ID と I/O、拒否時の I/O 0 が対象。ほかのストアは対応する PR の読取り試験で同様に確認する。専用の reader イベントは追加しない。

**拒否時の副作用（red 14）。** 起動根外の cwd は設定取得より前に拒否する。worktree の所有確認自体が設定を読むため、get_run・tell_run の所有確認失敗で 0 回を要求するのは autoRun。成功時は既存の launchAfterOperation と readOnly の条件を維持する。snapshot の回数は project/global の trace reader で測り、試験中の manager の workflow・runtime 割当一覧では各1回、ほかの成功例では0回とする。

**lint（red 25）。** eslint.config.js の plugin 名は takt、規則名は mcp-approved-readers-only。option は持たず、error 指定だけで有効になる。再 export の負例は呼出し側だけを lint して診断する。承認済み reader だけを呼ぶ正例は通す。PR-1 の5例が観測するのはこの正例と4つの依存違反までである。

brand の型アサーションを承認モジュールの外で禁じること、reader が開始した I/O をすべて await すること、既存の依存を呼出元・呼出先・symbol の完全一致でのみ許すことは PR-1 から適用する。これら3条件の専用の負例は現 red 25 に含まれない。PR-2 の reader 移行時に、関所外からの Approved への型アサーション、未 await の読取り、許可辺の3要素を一つずつ変えた依存を fixture に加え、正規の辺だけが通ることを確かめる。
