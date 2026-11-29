# takt-mcp がファイルを開く前に、誰にどの対象を許したかを決める

対象は #285 のうち #260・#262・#263・#275・#278・#293。基点は integration/takt-mcp の `54b2f0c13f87b733c67ed69398b5b6ede836b31c`。stdio の実装案であり、以下の red はまだ実行していない。#285 の本文は取得せず、指定された因果の地図の該当行と、#268、#280 の取り込み後のソースを照合した。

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
| approve_goal_proposal | O・cwd | 会話の goal proposal | manager は M |
| approve_goal_registration | O・cwd | 会話の goal proposal | manager は M |
| ask_goal_question | O・cwd | 対象 goal の作業記録または質問 | manager は M |
| ask_standalone_question | O・manager 担当／通常は Git 根と workspace メンバー | 担当の質問 JSON、通知用 project config | M または全台帳 |
| check_goal_completion | O・cwd | GoalStore の対象 goal | manager は M |
| cleanup_tasks | O・cwd | タスクキュー・対象タスク | manager は M |
| complete_epic | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| complete_goal | O・cwd | GoalStore の対象 goal | manager は M |
| create_epic | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| create_goal | O・cwd | GoalStore の対象 goal | manager は M |
| create_goal_proposal | O・cwd | 会話の goal proposal | manager は M |
| enqueue_goal_task | O・cwd | タスクキュー・対象タスク、goal、runtime 割当設定、workflow 候補 | manager は M |
| enqueue_task | O・cwd | タスクキュー・対象タスク | manager は M |
| finish_goal | G・担当または起動根 | GoalStore の対象 goal | manager は M |
| get_epic | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| get_epic_verification_recovery | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| get_goal | O・cwd | GoalStore の対象 goal | manager は M |
| get_goal_diff | O・cwd | GoalStore の対象 goal | manager は M |
| get_goal_history | O・cwd | GoalStore の対象 goal | manager は M |
| get_goal_proposal | O・cwd | 会話の goal proposal | manager は M |
| get_goal_question | O・cwd | 対象 goal の作業記録または質問 | manager は M |
| get_goal_registration_proposal | O・cwd | 会話の goal proposal | manager は M |
| get_goal_relation | O・cwd | GoalStore の対象 goal | manager は M |
| get_run | O・cwd | TaskRunner、所有確認後の worktree の run 記録 | manager は M |
| get_workflow | O・cwd | 親、callPath の各段、並列を含む表示対象の子 YAML | manager は M、実ファイルの承認なし |
| list_epics | E・委任先とメンバー | workspace の Epic ストア、操作に応じてメンバー goal | M |
| list_goal_proposals | O・cwd | 会話の goal proposal | manager は M |
| list_goal_questions | O・cwd | 対象 goal の作業記録または質問 | manager は M |
| list_goal_registration_proposals | O・cwd | 会話の goal proposal | manager は M |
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
| reject_goal_proposal | O・cwd | 会話の goal proposal | manager は M |
| reject_goal_registration | O・cwd | 会話の goal proposal | manager は M |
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

調査では `registerTool|registerEpicTools|workspaceOperation|goalOperation` から登録先を、`allowedProjectRoot|resolveAssignedProjectRoot|isInsideDirectory|readWorkspaceRegistry|findWorkspaceForRepository` から逆向きに呼び元を追った。#293 の stdio 再現（789-candidates-repro.md 件2）は通常の質問3種類で、無関係な台帳があるだけで失敗する。manager の M、W、E と重複照合は同じ読取り関数に達することをソースで確認した。manager の起動時の選択画面や director の管理用全件列挙は MCP の委任ではない。自動起動の finally も project config・task・goal を読むため、拒否時に後始末として走らせない。

## 操作中だけ有効な承認を読み手へ渡す

server.ts の operation が withTurn 内で要求ごとに次の値を作る。W と E も同じ入口を通す。W の入力は cwd 任意の汎用操作にせず、担当自身の管理操作として区別する。追加だけは manager が明示した追加候補の Git 根照会と所属照会を許す。追加前にその goal や質問を読む権限は与えない。空 workspace の Epic は workspace 内の記録だけを扱わせる。

```ts
type Subject = { kind: 'local' } | { kind: 'manager', identity: ManagerAssignmentIdentity }
type Scope = { subject: Subject, launch: LaunchDirectory, cwd?: CheckedCwd,
               owner?: VerifiedOwner, allowed: TargetPolicy }
type Kind = 'ledger' | 'question' | 'questionStore' | 'workflow' | 'config' | 'project'
interface Approved<K extends Kind> { readonly [approvalBrand]: K }
readLedger(target: Approved<'ledger'>): Promise<Workspace>
listPending(target: Approved<'questionStore'>, page: Page): Promise<QuestionPage>
withdraw(target: Approved<'question'>, reason: string): Promise<GoalQuestion>
loadWorkflow(target: Approved<'workflow'>, scope: Scope): WorkflowConfig
```

approvalBrand、発行関数、実体との対応は関所のモジュールに閉じる。承認には要求 ID、用途（列挙・取得・変更）、所有者、正規化した対象、開いたハンドルまたはストアキーを結び付ける。読み手は同じ要求と用途を確かめ、別引数のパスを受け取らない。必須引数とし、undefined を全許可とする旧 API は MCP から公開しない。

**根と対象の比較。** 起動時に実パスと開いた根ディレクトリの識別情報を保持する。#256 が提供する根の契約を取り込んだ後、各操作で現在の根を保持中の実体と照合する。同名の別ディレクトリ、識別不能、消失は再起動まで承認しない。操作が新しい根を採用する分岐は作らない。ここでは操作の前提条件を規定し、起動・復旧の状態機械は #256 に置くため Quint は追加しない。

実在する対象と許可した祖先の双方を同じ OS の実パスへ解決する。共通の compare が同一・子孫・範囲外のいずれかを返す。同一性は開いた実体の識別子（POSIX の dev/ino、Windows のボリュームと file ID）で照合する。子孫は実パス上の親をたどって同じ実体に達する場合に限る。文字列の小文字化、区切りの前方一致、ドライブ文字だけの一致を使わない。存在しない読み先には許可を発行しない。作成は承認済み親の下の検証済み単一名に限る。リンク先を再度パス名で開くと確認と読取りの間に差し替わる。固定した親からリンクを追わずに各成分を開いて同一性を照合し、最後に確認したハンドルから読む。この手段がない環境では、その対象の読取りを拒む。Git 根は照合済み cwd からだけ調べる。管理ディレクトリの信頼境界と Git 出力の厳密な復号は #256 の受け入れ条件に渡す。

**台帳を選ぶ根拠。** workspace.json の中身から所属を探す限り、他人の一冊を開かずに済ませることはできない。全体設定領域に管理側が所有する逆引き索引を置く。キーは canonical repository root から projectRegistry と同じ規則で得る project ID。値には照合用の根と workspace UUID を持たせる。管理側が世代ごとにキー別ファイルを作り、全件がそろってから現在世代のポインタを atomic rename する。初回は MCP の外で管理者が旧台帳を読み、重複・破損は移行エラーにする。旧データがあるのに未移行なら MCP は固定の「所属未確定」で停止する。空の新規領域は初期化時に空世代を作る。全台帳へのフォールバックは禁止する。

作成・追加・削除・改名と移行を共通の registry ロックで直列化する。索引と対応する workspace.json を同一世代に収め、読者はポインタが指す確定世代だけを参照する。中断して残った未公開世代は参照しない。旧形式への二重書きをやめ、CLI と manager を含む全 writer/reader を同時に切り替える。旧バイナリとの同時使用は移行条件で除く。workspace の質問や Epic データは従来の UUID の位置に残す。取得・更新中はロック下で所属を確かめ、副作用の確定まで削除・再割当と競合させない。

通常の操作は起動根内と確認した Git 根のキー一つだけを読む。確定世代でそのキーが存在しない場合だけ repository 単独を選ぶ。EACCES、壊れたキー、根の不一致は「所属未確定」。キーから承認した一冊だけを開き、UUID とメンバーを相互照合する。明示された workspace ID はそれ自体を一冊の委任として扱う。repository 指定の manager は所属を知っても全 workspace 読取りには昇格させない。workspace 管理操作で担当を切り替える既存経路では、権限の発行元が明示委任を更新したときだけ全件を許す。候補の追加を呼ぶだけで自己昇格できないよう、repository 委任では workspace 作成・他 repo の追加を拒む。認可前に許すのは信頼する設定領域の世代ポインタ、当該キー、根と対象の同一性の確認だけ。台帳・設定・質問の本文は含めない。

**質問の保存元。** manager の明示 workspace 委任はその UUID の質問ストア全体、それ以外は「その担当」かつ「起動根内の現在の登録元」に限る。起動根内の別の登録メンバーを cwd にしても同じ可視集合を返す。外のメンバーが混じるだけで内側の質問まで拒まない。入れ子の独立 Git リポジトリは自身の担当を選び直す。同じ repo のサブディレクトリは同じ登録元になる。

旧ストアは同じディレクトリに異なる登録元の JSON を置く。本文を開いてから operation.cwd を検査するだけでは前読みが残る。管理側が質問ロックの下で、担当・登録元 repo・質問 UUID の索引を作る。作成時は本文を atomic 作成してから索引を公開し、公開前の中断では限定読者から見えない。再試行は既存 ID・本文との一致を確認して登録を完了する。移行はローカルの管理操作で既存の operation.cwd を検証して同じ索引を生成する。元が欠落・不明・壊れた記録は全件委任でだけ扱う。限定一覧は承認した repo 別索引から ID を取り、本文・索引の owner、ID、登録元が一致するものだけを、従来の順序でページ化する。全件数もこの集合で数える。取り下げは同じ照合をロック下で行い、見えない ID と読めない限定記録には従来どおり not found を返す。更新で登録元を変えない。索引生成前の限定操作は拒否し、空一覧で成功させない。#280 の限定一覧の診断非表示、範囲外の記録を更新しない契約を保つ。

**workflow と設定。** 直指定の YAML は選んだ project 内、名前検索は既存の project → user workflows → 有効な builtin の優先順、scope ref は指定済み repertoire の owner/repo/workflows 内を許す。利用者設定全体を workflow の根にはしない。登録された配布元ディレクトリ自体の外向き symlink も拒否する。親が読めても子、孫、並列 step、callPath、契約検証で先に開く子、facet 等の参照先は各々の用途で改めて承認する。配布元内の相対参照は同じ配布元内に限る。プロジェクトから配布元へは名前または scope ref で解決する。ロード済みキャッシュは承認を代替しない。候補列挙、config snapshot、通知設定、runtime.yaml、manager 画像の取得にも対象別の許可を先に渡す。全体 config/runtime は設定用に固定したファイル名だけを許す。

**診断。** 承認した台帳の欠損・読取り失敗・構文・スキーマ・ID 不一致は種類のみ返す。無関係な台帳は開かないので呼出結果にも影響しない。公開する YAML 診断は固定の種類と数値の行・列まで。JSON.parse や Zod の message、cause、YAML の行、絶対パスを応答に渡さない。safeExternalErrorMessage は既知の秘密を伏せるが、任意の入力抜粋を取り除けない。例外を public code に変える場所は読み手とし、外側の errorResult、workflowCallSummary の部分エラー、skippedInquiryFiles にも同じ公開形式を使う。

## 関所を迂回する変更を検出する

登録 API は tool 名、用途、handler の組を受け、Scope を組み立ててから handler を呼ぶ。SDK の registerTool を直接使えるのはこのアダプターだけ。TypeScript の負例で CheckedCwd を Approved に渡す、異種の Approved を渡す、引数を省略する、の3通りが型エラーになることを確認する。ESLint は MCP の依存先を再帰して、台帳・質問・workflow・設定の生の reader、fs、動的 import、brand の型アサーションを承認モジュールの外から追加したら落とす。CLI の reader を中継するだけの関数も到達可能性の対象にする。既存の対象外ストアにはファイルと呼出先の組を明記し、新しい経路を一括除外しない。

stdio で tools/list の実名と登録表を toolSet 別に突き合わせる。条件付きの接続、alias、view、Epic の動的登録も含める。操作ごとに fs とストアの最下層の読取りを記録し、外の対象では open・一覧・parse・更新の回数がすべて 0 であることを確認する。公開エラーの比較だけでは、読んで握りつぶす変更を検出できない。

| issue | この設計の完了条件 |
|---|---|
| #260 | 起動根が登録メンバーでも、明示委任がない呼出しは登録元別の許可だけを得る。 |
| #262 | cwd、台帳のメンバー、保存元、workflow の包含と同一性を一実装へ寄せる。Windows の完了判定は実機待ち。 |
| #263 | #256 の後、全入口で起動時と同じ実体を要求し、操作時に根を差し替えない。 |
| #275 | 親・子・候補・依存ファイルの読取りに個別の対象承認を要求する。 |
| #278 | 同じ担当と起動根なら、根・サブディレクトリ・範囲内メンバーで同じ保存元集合を使う。 |
| #293 | 承認した所属キーから一冊だけ開く。範囲内の破損も入力抜粋を返さない。 |

## red で固定する観測

各行は試験一件（同じ契約の入力はパラメーター化する）。「外す箇所」は完成後の試験感度を確かめるための変更箇所。既存の #268・#280 のうち根例外の全件許可を期待する試験と説明だけを新契約に更新する。manager、repository 単独、壊れた記録、ページ境界の既存の正例は引き続き回す。

| 試験名 | 現状で落ちる理由／観測 | 外すと試験が落ちる本番箇所 |
|---|---|---|
| 登録名と読取り用途がそろう | W/E は O を通らない | 登録アダプターの W/E 接続 |
| cwd を台帳読取りに渡せない | 現 API が素のディレクトリを受ける | reader の非公開 brand |
| 別 workspace の壊れた台帳を開かない | 質問3操作・repository manager・追加で全冊を読む | キー別の台帳選択 |
| 自分の壊れた台帳は種類だけ返す | JSON/Zod 抜粋が届く。ask/withdraw は保存前に止める | ledger 公開エラー変換 |
| 未移行と確定済み未所属を区別する | 完了世代が存在しない | 世代確認・単独担当への分岐 |
| 割当変更を中断しても二重所属しない | 現行形式には索引と本文の一括公開がない | writer ロックと世代ポインタ |
| 登録メンバーで起動しても他 repo の質問を開かない | 根例外は全件。一覧・件数・取り下げと保存不変を照合 | 限定索引の承認 |
| 入れ子の Git 根でも同じ担当の可視集合を保つ | 外のメンバーを含むと一律拒否 | owner と保存元別の交差判定 |
| 出所不明の旧記録は限定読者から見えない | 全件例外では見える。明示委任は従来どおり読める | 質問移行と委任種別 |
| 外の workflow を直接にも呼び先からも開かない | 外部 YAML を解析。正例は user/builtin/repertoire と project | 候補・契約検証・callPath の対象承認 |
| runtime と子の診断は入力を含まない | runtime.yaml と子の部分エラーが parser message を返す | runtime loader と workflowCallSummary の公開診断 |
| 起動根の実体を替えると次の操作が止まる | 起動根の文字列を再解決する。通常・質問・manager で観測 | 起動時の識別子照合 |
| Windows の異なる実体を区別する | 相対パス比較だけでは大小文字を区別するディレクトリの識別を保証できない | OS の実体比較 |
| 承認後のリンク差し替えで外を開かない | パス名で再度開く。台帳・質問・設定・workflow を観測 | ハンドルからの読取り |

後続試験は一時 HOME、TAKT_CONFIG_DIR、一時 Git repo、GIT_ALLOW_PROTOCOL=file で実施する。診断の印は実行時に部品を連結する。daemon、外部 provider、共有ストアには接続しない。

## muse が直す場所

| ファイル（同じ責務の呼出先を含む） | 変更 |
|---|---|
| features/mcp/server.ts、epicOperations.ts | O/W/E と別名を登録アダプターに束ね、承認前の snapshot と拒否時の autoRun をなくす。 |
| features/mcp/operations.ts、standaloneInquiryScope.ts、新規 scope モジュール | 起動根、担当、許可対象を保持し、同一性と包含を共通化。根例外を削除する。 |
| infra/config/global/workspaceRegistry.ts、features/manager/assignment.ts、workspaceOperations.ts | 世代別台帳と逆引きを実装。管理用移行入口、全 writer、削除や重複確認も切り替える。 |
| infra/goals/standalone-inquiries.ts、features/mcp/standaloneInquiryOperations.ts | 旧記録を管理側で索引化。登録・一覧・取り下げを承認済み owner と登録元に束縛する。 |
| features/mcp/workflowOperations.ts、infra/config/loaders/workflow{Resolver,CallResolver,ResolvedLoader,FileLoader}.ts | 候補探索から契約検証、facet 解決まで reader を引き回し、各段で承認する。 |
| features/manager/{workflowSelection,runtimeAssignmentSelection}.ts、infra/config/runtime-provider/loader.ts、MCP の config snapshot | 設定・画像の承認と公開用の固定診断を snapshot 構築前から適用する。 |
| features/mcp の goal/task 各操作、features/manager/autoRun.ts | 生の cwd を受ける MCP 境界を CheckedCwd に替え、後段の対象別 reader に承認を渡す。既存の task worktree 所有確認を維持する。 |
| eslint 設定と MCP 登録用アダプター | 型の負例と依存制約に対応する公開面だけを持たせる。 |

ファイル名の起点は src/。muse の受け持ちは本番実装と lint 設定。試験は red の担当が持つ。

## PR の順と判断を上げる点

相対値の基準を #280 の質問ストアと Git 照会の修正（3）に置く。#268 のように stdio 登録からストアまで複数の契約を変える単位は 5、永続形式の移行と全 writer の切替まで伴う単位は 8 とする。

| 順 | 内容 | 大きさ | マージ時の境界 |
|---|---|---:|---|
| 1 | 登録と比較、Scope 型 | 3 | 全登録の棚卸しと型を通し、既存の委任を維持する。 |
| 2 | #293 の台帳移行・所属確定 | 8 | 移行、読取り、更新、固定診断を一緒に出す。 |
| 3 | #260・#278 の保存元別質問 | 8 | 質問の移行、索引を使う3操作、tool description を同時に切り替える。 |
| 4 | #275 と runtime 設定、read 経路の lint | 5 | 親・子・依存先と部分エラーを一緒に通す。 |
| 5 | #263 の起動時の実体照合 | 3 | #256 の後に適用。前4本を待たせない。 |
| 6 | #262 の Windows 実機 | 2 | 最後に Windows の case-sensitive directory、別ドライブ、UNC、junction で確認する。 |

レビューで判断を上げるのは、① repository 委任から workspace の作成・追加に進めた既存 manager の互換性、② 旧 writer の停止が必要な移行と、旧質問の登録元を証明できない場合の扱い、③ OS ごとの安全なファイルオープンを提供できない環境での機能制限。以上の判断は本案に織り込み済み。別会話での敵対的な読み、指摘反映後の二読目の順とし、二読目にも重い指摘が残る機能は承認を狭めて閉じる。
