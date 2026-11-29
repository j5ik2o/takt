# PR-1 の red 記録

基点は ef2578d3e。統合枝の先端は 54b2f0c13。件数は Vitest が実行したテストで、除外されたものは数えていない。

## 取り込み、関所、設定、外部に出す文

| 対象 | 実行 | 失敗 | 修正前の差と守る振る舞い |
|---|---:|---:|---|
| it-goal-mcp の T2〜T10 と G2・G3 | 27 | 27 | 明示 false を含め、取り込み後にクローン、未保存ファイル、meta が残る。後続タスクの場所は返事・通知・記録に出さない |
| it-goal-mcp の移行6ケース | 6 | 6 | 次表 |
| manager-config の T1 と既存ケース | 162 | 6 | 生の設定は読め、manager の戻り値から削除のスイッチが無くなる |
| manager-notifications の T11 と既存ケース | 35 | 6 | 保持の説明を日英で照合。保持の情報が無いときは1文のまま |
| mcp-entrypoint の T12 と既存ケース、R20 | 114 | 2 | listTools が返すツールの説明、引数の説明・集合 |
| it-manager-conversation-plan の T13 と既存ケース、R21 | 78 | 4 | 組み立てた指示に両言語の保持と記録削除の文が含まれる |
| clone-retirement の G1 | 16 | 16 | retireClone の公開関数が無い。呼び出し前後で台帳、meta、置き場と外の目印を照合 |
| preserve-goal-worktree-warning の G10 | 5 | 3 | false がある3ケースで警告が出ない。true と未指定の2ケースが通る |
| recursiveRemovalLint の G5 | 39 | 36 | ESLint が削除を報告しない。通常のファイル削除・空ディレクトリの削除は3ケースとも通る |
| i18n の R23 | 11 | 11 | 保持と失敗の文が未登録。旧例外テンプレートが残る |

### 既存の期待を移した理由

| ケース | 元の期待 | 新しい期待と理由 |
|---|---|---|
| T1 | manager の既定値が false、プロジェクトの値が優先 | 他の既定値、設定の読み取り・保存は維持。3.4節に従い両方の設定値で manager の返り値にキーが無い |
| P1 新規取り込み | clone と meta が消える | (A)、2.2節。中のファイルと meta が残る。completed と作業記録1件の増加は維持 |
| P1 取り込み済み | clone と meta が消える | (A)、2.2節。中のファイルと meta が残る。completed と作業記録が増えないことは維持 |
| N2 | A のみ消える | (A)、2.5節。A も中身・meta が残る。後続・未取り込みのクローンの内容と状態の照合も維持 |
| P2 | rm が試され、失敗が cleanupWarning に入る | (A)、7.1節。削除を試さず、警告なし、保存した場所の文と通知が全文一致 |
| outside path | 外の場所と理由を cleanupWarning に入れる | (A)、7.1節。警告なし、場所未確認の文と通知が全文一致。外のクローン・meta はそのまま |
| outward symlink | 外を指すリンクと理由を cleanupWarning に入れる | (A)、2.2節と7.1節。リンクと記録の実パスは同じ。警告なし、場所未確認の文と通知が全文一致 |

設計との違いとして、6.2節の T5 に加え、指示で P1 から outward symlink までの6ケースを移行した。

## MCP で記録を外す経路

| 試験 | 実行 | 失敗 | 照合した動作 |
|---|---:|---:|---|
| it-goal-task-retry（R1〜R8、既存ケースを含む） | 59 | 17 | 取り込んだ結果、所有不明・場所未確認、拒否、作業記録の失敗 |
| it-mcp-task-cleanup（R9〜R11） | 24 | 7 | 一括プレビュー・実行・絞り込み、件数と返事の上限 |
| it-goal-mcp の R22 | 4 | 4 | 取り込み後の4つの入口で未保存のファイルが残る |

| 元のファイル・行 | 元の期待 | 新しい期待 | 理由 |
|---|---|---|---|
| it-goal-task-retry.test.ts:761 | クローンが消える | レビュー済みファイルのバイト列が残る | (A)、6.3節 R4 |
| it-goal-task-retry.test.ts:779 | 明示の discard の後はクローンが消える | 同じファイルの内容が残る | (A)、6.3節 R4 |
| it-goal-task-retry.test.ts:810 | 理由で作業記録が終わる | 理由と確認できた場所の保持の文が全文一致 | (A)、7.1節 |
| it-mcp-task-cleanup.test.ts:81 | 各行の goal_id が一致 | 各行の goalId が一致 | 6.3節 R9 の返事 |

## CLI の記録削除と完了タスクの操作

| 対象ファイル（各 .test.ts） | 実行 | 失敗 |
|---|---:|---:|
| it-list-filtered-delete（R12・R13） | 34 | 11 |
| it-completed-task-root-branch（R14） | 21 | 8 |
| taskDeleteActions（R15） | 35 | 2 |
| deleteSelectedTasks（R16） | 20 | 2 |
| taskBranchLifecycleActions（R17） | 44 | 18 |
| listNonInteractive-completedActions（R18・G11） | 35 | 6 |
| listTasksInteractiveStatusActions（R19） | 38 | 6 |
| 計 | 227 | 53 |

移行箇所はすべて `src/__tests__/<ファイル>.test.ts` の元の行番号。(A) に従い、表の「記録」はタスクの記録を指す。

| ファイル・行 | 元の期待 | 新しい期待 | 設計 |
|---|---|---|---|
| it-list-filtered-delete:151 | 先に錠を取った削除がクローンを消す | 同じ錠の中で記録が外れ、sentinel は同じ | 6.3 R12 |
| it-list-filtered-delete:178 | claim しなければ3資源が消える | session だけが claim の有無に従う。HEAD と meta のバイト列が残る | 6.3 R12 |
| it-list-filtered-delete:190 | クローンが既に無い場合、meta・session も消える | meta のバイト列は同じ、session は消える | 2.2・R12 |
| it-list-filtered-delete:230 | 選んだ3資源が消える | session は消え、HEAD・meta のバイト列と別記録・成果物が残る。場所未確認の文 | 2.2・R12 |
| it-list-filtered-delete:317 | meta だけが指すクローンと meta が消える | 両方の内容が同じで所有不明の文 | 2.2・R12 |
| it-list-filtered-delete:377 | PR のクローンが消える | 作業リポジトリの HEAD のコミットが残り、root の枝はそのまま | R12 |
| it-list-filtered-delete:396 | 所有するプロジェクトの3資源が消える | session が消え、所有側の HEAD・meta が同じ。呼び出し側の記録はそのまま | R12 |
| it-completed-task-root-branch:312 | 取り込んだ枝と全資源が消える | 枝・session・記録は消え、スライドと meta のバイト列は同じ | R14 |
| it-completed-task-root-branch:344 | 全資源が消える（HEAD と取り込みの6組） | 各組で session が消え、スライドと meta のバイト列は同じ。枝の判定を維持 | R14 |
| it-completed-task-root-branch:374 | 未取り込みの枝は残りクローンの資源は消える | 枝・スライドと meta の中身が残り、session・記録は消える | R14 |
| taskDeleteActions:278 | PR クローンが消える | note.txt の元の内容が残る | R15 |
| taskDeleteActions:439 | 単一の削除で枝の処理を確認 | 枝の期待を維持し、実ファイルが残ることも確認 | R15 |
| taskDeleteActions:577 | 一括の削除で枝の処理を確認 | 枝の期待を維持し、実ファイルが残ることも確認 | R15 |
| deleteSelectedTasks:219,222 | validate → rm → 記録を外す | validate → 記録を外す。rm は0回、main の処理も0回 | R16 |
| listTasksInteractiveStatusActions:291 | 失敗した PR タスクで生のパスを表示 | 場所を確認できない入力ではパスが表示に出ない。PR と選択肢は維持 | 6.4・R19 |
| taskBranchLifecycleActions:116,120 | orphan の片付けが Git より先 | unlink は session に限る。枝の処理を維持 | R17 |
| taskBranchLifecycleActions:150,152,159 | rm・unlink・orphan・Git の順 | rm と meta の unlink は0件、session の unlink が Git より先 | R17 |
| taskBranchLifecycleActions:206,208 | 安全に枝を消せない場合も rm と orphan を呼ぶ | rm と meta の unlink は0件、session と枝の警告は従来どおり | R17 |
| taskBranchLifecycleActions:239,241 | Git の検査失敗後に rm・orphan が走り例外を表示 | 両資源が残る。決まった枝名の失敗文だけを表示 | R17 |
| taskBranchLifecycleActions:252 | orphan の失敗を作り、rm の後で停止 | session の unlink を失敗させると枝に進まず、クローン・meta が残る | R17 |
| taskBranchLifecycleActions:271 | パスを持たない pending タスクで orphan を呼ぶ | meta の unlink は0件。共有する枝は残る | R17 |
| taskBranchLifecycleActions:289 | 残った枝・orphan を再処理 | 枝だけ条件に従い処理。クローンと meta は消さない | R17 |
| taskBranchLifecycleActions:297 | ref が読めないと orphan を呼ばない | false を返し、meta の unlink は0件 | R17 |
| taskBranchLifecycleActions:309 | orphan の失敗を次回でやり直す | ref の検査の失敗をやり直す。既に消えた枝を消し直さず meta に触れない | R17 |
| taskBranchLifecycleActions:318 | 枝も meta も無ければ orphan を呼ばない | Git の削除も meta の unlink も0件 | R17 |
| taskBranchLifecycleActions:325 | 不要な meta の検査の失敗で false | クローンと枝が無ければ成功、meta を消さない | R17 |
| taskBranchLifecycleActions:341,343 | 残ったディレクトリと meta の数だけ削除 | ディレクトリ・meta の削除は0回、session の有無でだけ unlink の回数が変わる | R17 |

R13 の失敗側は、実 CLI に削除できない記録を混ぜて終了コード・残る記録・例外文の秘匿を検査する。R17 は本物の Git クローンで削除・merge の両方を通し、間接的な削除も成果物と meta のバイト比較で検出する。G11 は PR 用の4操作を一つでも許すと終了コード・表示・Git の状態の比較で失敗する。
