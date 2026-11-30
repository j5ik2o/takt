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
| T1（manager-config:105,119,121） | manager の既定値が false、プロジェクトの値が優先 | 他の既定値、設定の読み取り・保存は維持。3.4節に従い両方の設定値で manager の返り値にキーが無い |
| P1 新規取り込み（it-goal-mcp:1078） | clone と meta が消える | (A)、2.2節。中のファイルと meta が残る。completed と作業記録1件の増加は維持 |
| P1 取り込み済み（it-goal-mcp:1078） | clone と meta が消える | (A)、2.2節。中のファイルと meta が残る。completed と作業記録が増えないことは維持 |
| N2（it-goal-mcp:1146） | A のみ消える | (A)、2.5節。A も中身・meta が残る。後続・未取り込みのクローンの内容と状態の照合も維持 |
| P2（it-goal-mcp:1178） | rm が試され、失敗が cleanupWarning に入る | (A)、7.1節。削除を試さず、警告なし、保存した場所の文と通知が全文一致 |
| outside path（it-goal-mcp:1204） | 外の場所と理由を cleanupWarning に入れる | (A)、7.1節。警告なし、場所未確認の文と通知が全文一致。外のクローン・meta はそのまま |
| outward symlink（it-goal-mcp:1204） | 外を指すリンクと理由を cleanupWarning に入れる | (A)、2.2節と7.1節。リンクと記録の実パスは同じ。警告なし、場所未確認の文と通知が全文一致 |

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
| it-list-filtered-delete:178（比較1、claim=false） | claim しなければ3資源が消える | session だけが claim の有無に従う。HEAD と meta のバイト列が残る | 6.3 R12 |
| it-list-filtered-delete:178（比較1、claim=true） | claim しなければ3資源が消える | session だけが claim の有無に従う。HEAD と meta のバイト列が残る | 6.3 R12 |
| it-list-filtered-delete:178（比較2、claim=false） | claim しなければ3資源が消える | session だけが claim の有無に従う。HEAD と meta のバイト列が残る | 6.3 R12 |
| it-list-filtered-delete:178（比較2、claim=true） | claim しなければ3資源が消える | session だけが claim の有無に従う。HEAD と meta のバイト列が残る | 6.3 R12 |
| it-list-filtered-delete:178（比較3、claim=false） | claim しなければ3資源が消える | session だけが claim の有無に従う。HEAD と meta のバイト列が残る | 6.3 R12 |
| it-list-filtered-delete:178（比較3、claim=true） | claim しなければ3資源が消える | session だけが claim の有無に従う。HEAD と meta のバイト列が残る | 6.3 R12 |
| it-list-filtered-delete:190 | クローンが既に無い場合、meta・session も消える | meta のバイト列は同じ、session は消える | 2.2・R12 |
| it-list-filtered-delete:230 | 選んだ3資源が消える | session は消え、HEAD・meta のバイト列と別記録・成果物が残る。場所未確認の文 | 2.2・R12 |
| it-list-filtered-delete:317 | meta だけが指すクローンと meta が消える | 両方の内容が同じで所有不明の文 | 2.2・R12 |
| it-list-filtered-delete:377 | PR のクローンが消える | 作業リポジトリの HEAD のコミットが残り、root の枝はそのまま | R12 |
| it-list-filtered-delete:396 | 所有するプロジェクトの3資源が消える | session が消え、所有側の HEAD・meta が同じ。呼び出し側の記録はそのまま | R12 |
| it-completed-task-root-branch:312 | 取り込んだ枝と全資源が消える | 枝・session・記録は消え、スライドと meta のバイト列は同じ | R14 |
| it-completed-task-root-branch:344（HEAD=matching、merged=true） | 全資源が消える | session が消え、スライドと meta のバイト列は同じ。枝の判定を維持 | R14 |
| it-completed-task-root-branch:344（HEAD=matching、merged=false） | 全資源が消える | session が消え、スライドと meta のバイト列は同じ。枝の判定を維持 | R14 |
| it-completed-task-root-branch:344（HEAD=different、merged=true） | 全資源が消える | session が消え、スライドと meta のバイト列は同じ。枝の判定を維持 | R14 |
| it-completed-task-root-branch:344（HEAD=different、merged=false） | 全資源が消える | session が消え、スライドと meta のバイト列は同じ。枝の判定を維持 | R14 |
| it-completed-task-root-branch:344（HEAD=detached、merged=true） | 全資源が消える | session が消え、スライドと meta のバイト列は同じ。枝の判定を維持 | R14 |
| it-completed-task-root-branch:344（HEAD=detached、merged=false） | 全資源が消える | session が消え、スライドと meta のバイト列は同じ。枝の判定を維持 | R14 |
| it-completed-task-root-branch:374 | 未取り込みの枝は残りクローンの資源は消える | 枝・スライドと meta の中身が残り、session・記録は消える | R14 |
| taskDeleteActions:278 | PR クローンが消える | note.txt の元の内容が残る | R15 |
| taskDeleteActions:439 | 単一の削除で枝の処理を確認 | 枝の期待を維持し、実ファイルが残ることも確認 | R15 |
| taskDeleteActions:577 | 一括の削除で枝の処理を確認 | 枝の期待を維持し、実ファイルが残ることも確認 | R15 |
| taskDeleteActions.test.ts:633（f02baa61b、選択中の claim） | work.txt の有無が claim と一致 | 選択前後のバイト列が一致 | (A)、§1 の3。現行実装で claim=false は削除後の ENOENT で失敗、true は成功 |
| taskDeleteActions.test.ts:674（f02baa61b、確認中の再キューと claim） | PR クローン内の work.txt の有無が claim と一致 | 確認前後のバイト列が一致 | (A)、§1 の6。現行実装で claim=false は削除後の ENOENT で失敗、true は成功 |
| deleteSelectedTasks:219,222 | validate → rm → 記録を外す | validate → 記録を外す。rm は0回、main の処理も0回 | R16 |
| listTasksInteractiveStatusActions:291 | 失敗した PR タスクで生のパスを表示 | 場所を確認できない入力ではパスが表示に出ない。PR と選択肢は維持 | 6.4・R19 |
| taskBranchLifecycleActions:116,120（resume=undefined） | orphan の片付けが Git より先 | unlink は session に限る。枝の処理を維持 | R17 |
| taskBranchLifecycleActions:116,120（resume=false） | orphan の片付けが Git より先 | unlink は session に限る。枝の処理を維持 | R17 |
| taskBranchLifecycleActions:116,120（resume=true） | orphan の片付けが Git より先 | unlink は session に限る。枝の処理を維持 | R17 |
| taskBranchLifecycleActions:150,152,159（resume=undefined） | rm・unlink・orphan・Git の順 | rm と meta の unlink は0件、session の unlink が Git より先 | R17 |
| taskBranchLifecycleActions:150,152,159（resume=false） | rm・unlink・orphan・Git の順 | rm と meta の unlink は0件、session の unlink が Git より先 | R17 |
| taskBranchLifecycleActions:150,152,159（resume=true） | rm・unlink・orphan・Git の順 | rm と meta の unlink は0件、session の unlink が Git より先 | R17 |
| taskBranchLifecycleActions:206,208（quiet=undefined） | 安全に枝を消せない場合も rm と orphan を呼ぶ | rm と meta の unlink は0件、session と枝の警告は従来どおり | R17 |
| taskBranchLifecycleActions:206,208（quiet=false） | 安全に枝を消せない場合も rm と orphan を呼ぶ | rm と meta の unlink は0件、session と枝の警告は従来どおり | R17 |
| taskBranchLifecycleActions:206,208（quiet=true） | 安全に枝を消せない場合も rm と orphan を呼ぶ | rm と meta の unlink は0件、session と枝の警告は従来どおり | R17 |
| taskBranchLifecycleActions:239,241 | Git の検査失敗後に rm・orphan が走り例外を表示 | 両資源が残る。決まった枝名の失敗文だけを表示 | R17 |
| taskBranchLifecycleActions:252 | orphan の失敗を作り、rm の後で停止 | session の unlink を失敗させると枝に進まず、クローン・meta が残る | R17 |
| taskBranchLifecycleActions:271 | パスを持たない pending タスクで orphan を呼ぶ | meta の unlink は0件。共有する枝は残る | R17 |
| taskBranchLifecycleActions:289（branchExists=false） | 残った枝・orphan を再処理 | 枝だけ条件に従い処理。クローンと meta は消さない | R17 |
| taskBranchLifecycleActions:289（branchExists=true） | 残った枝・orphan を再処理 | 枝だけ条件に従い処理。クローンと meta は消さない | R17 |
| taskBranchLifecycleActions:297 | ref が読めないと orphan を呼ばない | false を返し、meta の unlink は0件 | R17 |
| taskBranchLifecycleActions:309 | orphan の失敗を次回でやり直す | ref の検査の失敗をやり直す。既に消えた枝を消し直さず meta に触れない | R17 |
| taskBranchLifecycleActions:318 | 枝も meta も無ければ orphan を呼ばない | Git の削除も meta の unlink も0件 | R17 |
| taskBranchLifecycleActions:325 | 不要な meta の検査の失敗で false | クローンと枝が無ければ成功、meta を消さない | R17 |
| taskBranchLifecycleActions:341,343（directory/session/meta=false,false,false） | 残ったディレクトリと meta の数だけ削除 | ディレクトリ・meta の削除は0回、session の有無でだけ unlink の回数が変わる | R17 |
| taskBranchLifecycleActions:341,343（directory/session/meta=false,false,true） | 残ったディレクトリと meta の数だけ削除 | ディレクトリ・meta の削除は0回、session の有無でだけ unlink の回数が変わる | R17 |
| taskBranchLifecycleActions:341,343（directory/session/meta=false,true,false） | 残ったディレクトリと meta の数だけ削除 | ディレクトリ・meta の削除は0回、session の有無でだけ unlink の回数が変わる | R17 |
| taskBranchLifecycleActions:341,343（directory/session/meta=false,true,true） | 残ったディレクトリと meta の数だけ削除 | ディレクトリ・meta の削除は0回、session の有無でだけ unlink の回数が変わる | R17 |
| taskBranchLifecycleActions:341,343（directory/session/meta=true,false,false） | 残ったディレクトリと meta の数だけ削除 | ディレクトリ・meta の削除は0回、session の有無でだけ unlink の回数が変わる | R17 |
| taskBranchLifecycleActions:341,343（directory/session/meta=true,false,true） | 残ったディレクトリと meta の数だけ削除 | ディレクトリ・meta の削除は0回、session の有無でだけ unlink の回数が変わる | R17 |
| taskBranchLifecycleActions:341,343（directory/session/meta=true,true,false） | 残ったディレクトリと meta の数だけ削除 | ディレクトリ・meta の削除は0回、session の有無でだけ unlink の回数が変わる | R17 |
| taskBranchLifecycleActions:341,343（directory/session/meta=true,true,true） | 残ったディレクトリと meta の数だけ削除 | ディレクトリ・meta の削除は0回、session の有無でだけ unlink の回数が変わる | R17 |

R13 の失敗側は、実 CLI に削除できない記録を混ぜて終了コード・残る記録・例外文の秘匿を検査する。R17 は本物の Git クローンで削除・merge の両方を通し、間接的な削除も成果物と meta のバイト比較で検出する。G11 は PR 用の4操作を一つでも許すと終了コード・表示・Git の状態の比較で失敗する。

## PR 用クローン、削除の境界、作成失敗の後始末

| ファイル（各 .test.ts） | 実行 | 失敗 | 検出する変更 |
|---|---:|---:|---|
| merge-clone.integration | 94 | 16 | G4。prepare と merge の後でクローンを消す、記録から場所を消す、finish hook に場所を渡さない |
| resolveTask | 79 | 0 | G6。同期・非同期の作成に失敗した際に対象を残す、隣も消す、コールバック失敗時に対象か meta を残すと落ちる |
| clone | 90 | 3 | G6。外・直下・外向きリンクの判定。内外のファイル、meta、rm と unlink を照合 |
| clone-metadata-central | 7 | 2 | 中央の置き場直下と置き場自体で異なる結果を返し、両方で内容が残る |
| goal-integration-state | 185 | 7 | 取り込みの成功・取り込み済みの記録を手放す関数に渡す。拒否、競合、状態変更では呼ばない |
| cli-worktree、runAllTasks-concurrency | 7 + 39 | 0 | クローン作成と並列実行の従来の動作 |
| system-pr-sync-worktree、it-system-pr-sync-effects、system-step-services | 3 + 6 + 86 | 0 | PR 同期の一時クローンは今までどおり同じ場所を片付ける |
| manager-config 再実行 | 162 | 7 | T1 の既定のケースでも、戻り値からキーが消えたことを直接検査 |
| recursiveRemovalLint 再実行 | 40 | 37 | G5。RuleTester で通常の unlink と再帰削除を比較し、ESLint で実ファイルの設定を含めて検査 |
| 計 | 798 | 72 | manager-config と recursiveRemovalLint の初回分は最後の合計で二重に数えない |

| 基点のファイル・行（src/__tests__ 内、拡張子 .test.ts） | 元の期待 | 新しい期待 | 理由 |
|---|---|---|---|
| merge-clone.integration:776 | 成功した実行先が消える | code.txt が PR の元のバイト列と一致 | (A)、2.5・G4 |
| merge-clone.integration:810,814 | 再実行成功でクローンが消え、完了記録の場所も無い | 元のファイルが残り、完了記録が同じ場所を持つ | (A)、2.5・G4 |
| merge-clone.integration:836 | 準備中断から再開し成功するとクローンが消える | 成功後のファイルが元の内容と一致 | (A)、2.5・G4。作成失敗直後の852行は従来どおり |
| merge-clone.integration:943 | 相対 workflow の実行先が消える | パス解決を維持し code.txt が残る | (A)、2.5・G4 |
| merge-clone.integration:1004（smudge、allowGitFilters=false） | checkout filter の処理後にクローンが消える | 設定と filter の各組で元のファイルが残る。filter が実行されないことも維持 | (A)、2.5・G4 |
| merge-clone.integration:1004（smudge、allowGitFilters=true） | checkout filter の処理後にクローンが消える | 設定と filter の各組で元のファイルが残る。filter が実行されないことも維持 | (A)、2.5・G4 |
| merge-clone.integration:1004（process、allowGitFilters=false） | checkout filter の処理後にクローンが消える | 設定と filter の各組で元のファイルが残る。filter が実行されないことも維持 | (A)、2.5・G4 |
| merge-clone.integration:1004（process、allowGitFilters=true） | checkout filter の処理後にクローンが消える | 設定と filter の各組で元のファイルが残る。filter が実行されないことも維持 | (A)、2.5・G4 |
| merge-clone.integration:1233 | 失敗した1個目だけ残る | 1個目も2個目も残り、成功した2個目の内容を照合 | (A)、2.5・G4 |
| merge-clone.integration:1373（uncommitted） | 明示の discard でクローンが消える | 記録が外れ、未公開ファイルと元のファイルが残る | (A)、6.4・R8 |
| merge-clone.integration:1373（staged） | 明示の discard でクローンが消える | 記録が外れ、未公開ファイルと元のファイルが残る | (A)、6.4・R8 |
| merge-clone.integration:1373（unpushed） | 明示の discard でクローンが消える | 記録が外れ、未公開ファイルと元のファイルが残る | (A)、6.4・R8 |
| merge-clone.integration:1373（untracked-hidden-by-config） | 明示の discard でクローンが消える | 記録が外れ、未公開ファイルと元のファイルが残る | (A)、6.4・R8 |
| merge-clone.integration:1394 | 公開したクローンは discard なしで消える | 記録が外れ、公開したファイルと元のファイルが残る | (A)、2.5・R8 |
| clone:2643 | 置き場外でエラーログ、削除0件 | verified が false、rm・unlink は0件、置き場内外と meta の内容は同じ | (A)、2.2・G6 |
| clone:2664 | 直下なら正常に再帰削除 | verified が true、実パスと名前、内外と meta の内容が同じ | (A)、2.2・G6 |
| clone:2689 | 置き場から出るリンクでエラーログ、削除0件 | verified が false、rm・unlink は0件、内外と meta の内容は同じ | (A)、2.2・G6 |
| clone-metadata-central:90 | 中央のクローンと meta は消える | verified が true、中央の実パスと名前が一致し内外と meta が残る | (A)、2.2・G6 |
| clone-metadata-central:107 | 中央の置き場のルートは削除されず meta が残る | verified が false、ルートと内外の内容、meta のバイト列は同じ | (A)、2.2・G6 |
| goal-integration-state:374 | 記録更新の後に枝名で orphan を削除 | 対象のタスクを一度渡し、その結果を記録更新に使う | (A)、2.5・6.1 M2 |
| goal-integration-state:380,385 | 保存失敗時は orphan を呼ばず、再試行時に呼ぶ | 各回の対象で保持を判定。Git と作業記録の回数を維持 | (A)、2.5・6.1 M2 |
| goal-integration-state:392（changed SHA） | SHA・ゴール・状態で拒否すると orphan を呼ばない | 保持の判定も呼ばない | 2.5・6.1 M2 |
| goal-integration-state:392（different goal） | SHA・ゴール・状態で拒否すると orphan を呼ばない | 保持の判定も呼ばない | 2.5・6.1 M2 |
| goal-integration-state:392（still running） | SHA・ゴール・状態で拒否すると orphan を呼ばない | 保持の判定も呼ばない | 2.5・6.1 M2 |
| goal-integration-state:392（still pending） | SHA・ゴール・状態で拒否すると orphan を呼ばない | 保持の判定も呼ばない | 2.5・6.1 M2 |
| goal-integration-state:398（conflict） | conflict と checked_out の場合は orphan を呼ばない | 保持の判定も呼ばず記録はそのまま | 2.5・6.1 M2 |
| goal-integration-state:398（checked_out） | conflict と checked_out の場合は orphan を呼ばない | 保持の判定も呼ばず記録はそのまま | 2.5・6.1 M2 |
| goal-integration-state:406（pending） | pending・running の取り込み済みは orphan を呼ばない | 保持の判定も呼ばず更新しない | 2.5・6.1 M2 |
| goal-integration-state:406（running） | pending・running の取り込み済みは orphan を呼ばない | 保持の判定も呼ばず更新しない | 2.5・6.1 M2 |
| goal-integration-state:419（included=false） | 明示の true は orphan を呼ばない | 保持の判定を1回、記録・通知・meta を直接読まない期待を維持 | (A)、2.5・6.1 M2 |
| goal-integration-state:419（included=true） | 明示の true は orphan を呼ばない | 保持の判定を1回、記録・通知・meta を直接読まない期待を維持 | (A)、2.5・6.1 M2 |
| goal-integration-state:432（included=false） | 削除失敗時にパスと例外が cleanupWarning に入る | 場所が確認できなければ worktreeKept.pathUnverified、cleanupWarning は無い | (A)、7.1・6.1 M2 |
| goal-integration-state:432（included=true） | 削除失敗時にパスと例外が cleanupWarning に入る | 場所が確認できなければ worktreeKept.pathUnverified、cleanupWarning は無い | (A)、7.1・6.1 M2 |
| goal-integration-state:442 | Git の例外で orphan を呼ばない | 保持の判定も呼ばない | 2.5・6.1 M2 |
| goal-integration-state:454 | 途中で再開したタスクでは orphan を呼ばない | 保持の判定も呼ばない | 2.5・6.1 M2 |
| goal-integration-state:847 | failed の成果を取り込んだ後に orphan を呼ぶ | 取り込んだ記録を保持の判定に一度渡す | (A)、2.5・6.1 M2 |
| goal-integration-operations.test.ts:111（false） | preserveGoalWorktree=false を第8引数に渡す | 呼び出しは1回、既存の7引数が順序・値ともに一致 | 3.4節。取り込みの引数から保持設定を外す |
| goal-integration-operations.test.ts:111（true） | preserveGoalWorktree=true を第8引数に渡す | false と同じ7引数で1回呼び出す | 3.4節。設定によらず同じ SHA、通知方針、取消シグナルを渡す |

goal-integration-operations の34件中、移行した2件だけが現行実装から第8引数を受け取って失敗した。FreshClone のモックを移した4ファイルは、変更前後とも同じ121件が成功した。

PR 同期用の一時クローンの試験では、元の公開関数で観測していた削除先と呼び出し回数を、移設後の fs.rmSync でも同じ期待で確認する。作成の失敗で消える3経路は G6 の守りの試験で、削除を止めると失敗する。いずれも一時ディレクトリで Git の file プロトコルを使って実行した。

G1 の16条件は削除や meta の書き換えを1つでも戻すとディレクトリ全体の比較で落ちる。G2・G3 は同じ枝の後続クローンを meta の所有者だと扱う変更を検出する。G10 は警告の重複、設定パスや別の値の表示を検出する。G5 の正常なファイル削除3件は通り、規則を実装した後もこれらを禁止すると落ちる。

### 最終確認

- R3・R5 は対象・比較先の両クローンについて、ディレクトリの一覧、リンクの指す先、ファイルの全バイトを追加で比較した。再実行は2件中2件失敗。
- it-goal-mcp は P1・N2 など6ケースと、P3 の2ケース・N1 を同じスナップショットで再実行し、9件中6件失敗。P3 と N1 の3件は成功。
- `npm run build` と `npx tsc -p tsconfig.tests.json --noEmit` は終了コード0。`npm test -- src/__tests__/releaseVerificationWiring.test.ts` は単独で98件実行、失敗0件。
- 最終判定に採用した対象は、同じケースの再実行を1件と数えて1,505件。228件が失敗し、1,277件が成功した。このうち98件は分類の確認。最終コミットで確かめ直した分は798件に上記の2件・9件と分類98件を加えた907件で、失敗80件。
- PR-1 の G1〜G6・G10・G11、T1〜T13、R1〜R23 に試験を置いた。新しい関数と lint 規則はこの基点に存在せず、それらを実装した後の green は未検証。

## PR #300 の CI で見つかった既存試験（PR-1）

基点 `ece56c17f`、CI run `46290309050`。表の行番号は移行前の試験を指す。

| 試験と行 | ケース | 元の期待・モック → 新しい期待・モック | 根拠 |
|---|---|---|---|
| goal-task-retry-operations.test.ts:63 | removes stopped failed work without a saved result and records the reason | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:63 | removes stopped exceeded work without a saved result and records the reason | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:78 | checks Git containment before cleaning up a saved completed result | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:78 | checks Git containment before cleaning up a saved pr_failed result | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:78 | checks Git containment before cleaning up a saved failed result | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:78 | checks Git containment before cleaning up a saved exceeded result | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:88 | cancels pending work while its goal is paused and records the reason | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:101 | discards an unintegrated completed result only with an explicit discard flag | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:101 | discards an unintegrated pr_failed result only with an explicit discard flag | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:101 | discards an unintegrated failed result only with an explicit discard flag | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:101 | discards an unintegrated exceeded result only with an explicit discard flag | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:117 | requires explicit discard for a completed result without a saved SHA (workflow: undefined) | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:117 | requires explicit discard for a pr_failed result without a saved SHA (workflow: undefined) | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:117 | requires explicit discard for a failed result without a saved SHA (workflow: completed) | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:149 | removes a pending PR merge task without treating it as unintegrated goal work | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:149 | removes a completed PR merge task without treating it as unintegrated goal work | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:168 | requires explicit discard for unpublished work in a pending PR merge clone | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:168 | requires explicit discard for unpublished work in a completed PR merge clone | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:168 | requires explicit discard for unpublished work in a failed PR merge clone | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:168 | requires explicit discard for unpublished work in a exceeded PR merge clone | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:168 | requires explicit discard for unpublished work in a pr_failed PR merge clone | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:182 | handles a PR merge clone with published before removal | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| goal-task-retry-operations.test.ts:182 | handles a PR merge clone with missing before removal | 削除モックの true → deleteTaskResourcesWithRetirement の成功と retirement.outcome が none。操作結果の期待は維持 | 決め (A)、§2.3・2.5。呼び出し先と戻り値の移行 |
| taskDeleteOperations.test.ts:89 | delegates each selected task to deleteTaskResources and returns results without CLI effects | 通常復帰の結果に retirement.outcome が none を追加。例外の結果は従来どおり | 決め (A)、§2.3。場所を持たない記録の結果 |
| taskDeleteOperations.test.ts:104 | returns false and thrown failures per task and continues to subsequent tasks | 通常復帰の結果に retirement.outcome が none を追加。例外の結果は従来どおり | 決め (A)、§2.3。場所を持たない記録の結果 |
| merge-caccia.test.ts:328 | paused → active で再実行に成功 | 公開状態を調べて clone が消える → 調べずにディレクトリと再試行前の目印のバイト列を保持 | 決め (A)、§1・2.5。マージ成功後も保持 |
| it-task-list-terminal-output.test.ts:190 | 通常の名前、記録がない場合の single | 例外を含むため名前が2回 → 固定の失敗文に安全な名前が1回 | §7.1。端末に例外文を出さない |
| it-task-list-terminal-output.test.ts:190 | 通常の名前、記録がない場合の all | 例外を含むため名前が2回 → 固定の失敗文に安全な名前が1回 | §7.1。端末に例外文を出さない |
| it-task-list-terminal-output.test.ts:202 | 通常の名前、一括片付け失敗 | Failed to cleanup → Failed to delete task と安全な名前。対象の記録は保持 | §7.1。失敗文の統一 |
| it-task-list-terminal-output.test.ts:190 | 端末制御文字を含む名前、記録がない場合の single | 例外を含むため名前が2回 → 固定の失敗文に安全な名前が1回 | §7.1。端末に例外文を出さない |
| it-task-list-terminal-output.test.ts:190 | 端末制御文字を含む名前、記録がない場合の all | 例外を含むため名前が2回 → 固定の失敗文に安全な名前が1回 | §7.1。端末に例外文を出さない |
| it-task-list-terminal-output.test.ts:202 | 端末制御文字を含む名前、一括片付け失敗 | Failed to cleanup → Failed to delete task と安全な名前。対象の記録は保持 | §7.1。失敗文の統一 |
| merge-method-propagation.integration.test.ts:190 | rebase | 成功後に clone が消える → ディレクトリが残り、Provider 呼び出し時と終了後の code.txt がバイト単位で一致 | 決め (A)、§1・2.5。方式・引数も検証 |
| merge-method-propagation.integration.test.ts:190 | merge | 成功後に clone が消える → ディレクトリが残り、Provider 呼び出し時と終了後の code.txt がバイト単位で一致 | 決め (A)、§1・2.5。方式・引数も検証 |

goal-task-retry-operations の cleanup failure も同じモックを通るため、false を返す形から success が false の結果を返す形に移した。失敗時の期待は従来どおり。

**（ロ）本番の不具合 1件。** `goal-task-retry-operations.test.ts:131` の拒否の期待を維持した。クローンが無く、理由が128 KiBのとき、接頭辞を含む作業記録が上限を超えるため、タスクを外す前に拒否する必要がある。現行の `src/features/mcp/goalTaskRemovalOperations.ts:110` は先にタスクを外し、125行から呼ぶ `removalSummary`（42行）が、保持の一文が空でも理由を短縮して成功を返す。#272 §3.3 と R6 の短縮は保持の一文を足して上限を超えた場合に適用する。この不具合は旧モックが削除処理で例外を起こしていたために見えなかった。

指定の5ファイルは移行前に164件中34件失敗。移行後は163件成功、上記の本番不具合だけが失敗した。全 unit は700ファイルで15,537件成功、同じ1件が失敗、1件スキップ。releaseVerificationWiring は単独で98件全件成功した。

light IT 全体は257ファイルで6,460件成功、1件失敗。削除の設計とは別に、`private-file-lock-orphan.pbt.test.ts:193` で非同期ロックが30 ms以内に取得できず、モデルの「処理を実行して解放時に readError」と実測の「処理を実行せず timeout」が食い違った（seed `-485375732`、path `30`）。単独で再実行した別のランダム入力では1件成功した。ロックとその試験はこの移行の対象外。端末表示の最終版も単独で63件全件成功した。

## PR #300 の3回目の回帰試験

基点 `ce758f34b` で、追加13件のうち11件が失敗し、対照の2件が成功した。

| 項目 | 試験で確認した動き | 基点での結果 |
|---|---|---|
| 1 | PR 同期セッションの削除に失敗しても、エラーをログに残して戻る。checkout と削除の両方に失敗した場合は checkout のエラーを返す。syncWithRootEffect と resolveConflictsWithAiEffect は push が済んでいれば成功を返す | 4件失敗。削除の例外が呼び出し元まで伝わった |
| 2 | 所有を確認できないクローンの作業ログを保存できなかった場合も、MCP の返事に ownershipUnverified と所有が分からない旨の案内を残す | 1件失敗。フラグが消え、案内が場所を確認できない場合の文になった |
| 3 | クローンが無く、作業ログの保存だけが失敗した場合は、タスク記録を外した結果にクローンを残したとは書かない | 1件失敗。workLogError がクローンを残したと伝えた |
| 4 | 作業場所の記録が無く meta だけある場合、lstat の ENOTDIR と ENOENT を区別する | ENOTDIR は1件失敗（none を返した）、ENOENT は1件成功 |
| 5 | 確認済みの場所の祖先に改行と ESC があっても、端末向けの案内では改行を可視化し、ANSI 制御シーケンスを取り除く | 1件失敗。生のパスが表示文に入った |
| 6 | silent のマージでも retireClone を呼び、場所を確認できた場合も所有を確認できなかった場合も保持の通知を出さない | 2件失敗。判定後にどちらの通知も出た |
| 7 | retireClone 内の removeCloneMeta の別名呼び出しを lint が報告し、loadCloneMeta の読み込みは許す | 別名での削除は1件失敗（報告なし）、読み込みは1件成功 |
| 8 | listNonInteractive-completedActions の子プロセスの timeout に scaledMs(30000) を使う | 変更前後とも35件すべて成功 |

変更対象7ファイルで266件中255件成功、11件失敗。releaseVerificationWiring は単独で98件すべて成功した。

## PR-2　遠隔 worker の作業場所（#271）

基点は f02baa61b。G7 は loopback の一時ポートを使い、実 worker のプロセス・作業場所・daemon の台帳はテスト専用ディレクトリに置いた。G8 は本番の WorkerRequestSchema と RemoteProjectRequestSchema を通す。

| ファイル（src/__tests__ 内） | 実行 | 失敗 | 観測 |
|---|---:|---:|---|
| it-worker-pool-remote.test.ts の G7 | 6 | 5 | 現行の remove は mp4 ごとクローンを消す。作業場所が既に無いときの返事に retirement が無く、予約に remote_retained が保存されない |
| 同ファイルの通信・認証・接続維持と子 worker の既存ケース | 16 | 0 | 版定数を使った正常入力が従来どおり通る |
| worker-pool-remote-protocol.test.ts | 30 | 8 | G8 の12ケースのうち8件失敗。inspect の正常形、error の正常形、禁止された組合せを含む |
| worker-pool-remote-client.test.ts | 10 | 0 | クライアントの接続・割当・停止 |
| worker-pool-remote-runtime.test.ts | 95 | 0 | daemon の状態遷移と実行の照合 |
| worker-pool-remote-post-save.test.ts | 2 | 0 | 保存後の応答 |
| worker-pool-remote-task.test.ts | 35 | 0 | 古い予約 ID の ack は無視し、正しい予約の ack が書かれる |
| 計（再実行を除く） | 194 | 13 | G7・G8 自体は18件中13件失敗 |

G7 の互換性試験では、版1の接続フレームを本番のサーバーへ送ると、拒否を期待した場所で remove が届いて失敗した。逆方向は、版1のハンドシェイクだけを受け付ける試験用サーバーに本番の runRemoteWorker が接続する。現行 worker は版1なので接続が成立し、remove を含む旧版の応答を受け取って失敗した。テスト用 executor が受信を観測する。worker の親ディレクトリを一時的に読めなくしたケースは現行でも成功し、エラー受信後の予約と記録、ack の不在、60秒後の予約解除と記録の保持を確認した。

### PR-2 の移行表

行番号は f02baa61b のもの。版の正常入力は設計2.8節の版上げに追随させ、版1の拒否だけを独立した G7 で固定した。

| ファイル・行 | 元の入力・期待 | 新しい入力・期待 | 理由 |
|---|---|---|---|
| worker-pool-remote-protocol.test.ts:51 | connect の版は1 | WORKER_PROTOCOL_VERSION | canExecute の検査を維持 |
| worker-pool-remote-protocol.test.ts:66 | pull の正常版は1 | WORKER_PROTOCOL_VERSION | 正常な pull の全文一致を維持 |
| worker-pool-remote-protocol.test.ts:68 | 未知版2を拒否 | WORKER_PROTOCOL_VERSION + 1 を拒否 | 版上げ後も未知版を検査 |
| worker-pool-remote-protocol.test.ts:73 | complete の版は1 | WORKER_PROTOCOL_VERSION | 成果物の無い完了が拒否される理由を維持 |
| worker-pool-remote-runtime.test.ts:103 | 正常な envelope の版は1 | WORKER_PROTOCOL_VERSION | 状態遷移の比較を維持 |
| worker-pool-remote-post-save.test.ts:89 | 正常な envelope の版は1 | WORKER_PROTOCOL_VERSION | 保存後の応答の比較を維持 |
| worker-pool-remote-client.test.ts:34 | 正常な envelope の版は1 | WORKER_PROTOCOL_VERSION | 接続・割当の比較を維持 |
| fixtures/worker-pool-remote-process.ts:32 | 子 worker が版1を送る | WORKER_PROTOCOL_VERSION | 子プロセスを使う正常系を維持 |
| it-worker-pool-remote.test.ts:85 | 通信失敗の入力は版1 | WORKER_PROTOCOL_VERSION | 認証拒否との区別を維持 |
| it-worker-pool-remote.test.ts:192 | 接続継続試験の版は1 | WORKER_PROTOCOL_VERSION | 状態保存の成否と TCP 接続の比較を維持 |
| it-worker-pool-remote.test.ts:440 | 無効トークンの送信フレームは版1 | WORKER_PROTOCOL_VERSION | 認証の理由で接続を拒否する期待を維持 |
| it-worker-pool-remote.test.ts:478 | 登録の再確認に使う版は1 | WORKER_PROTOCOL_VERSION | 登録を外した場合の比較を維持 |
| it-worker-pool-remote.test.ts:1016 | 失敗した作業場所が消える | ディレクトリと mp4 のバイト列が残り、記録だけが外れる。返事・60秒未満・次のタスクの実行も確認 | (A)、2.8・7.2・G7 |
| worker-pool-remote-task.test.ts:83 | 予約 ID が異なる cleanup に retained が無い | retained: true の正常な形式で ID だけを変える | 2.8・G8。予約 ID の比較を維持 |
| worker-pool-remote-task.test.ts:85 | 正しい予約 ID の cleanup に retained が無い | 同じ ack に正しい ID と retained: true を渡す | 2.8・G8。remote_ack と retryReservation の比較を維持 |

### PR-2 の MCP 説明と manager の案内（#271）

| 試験と行 | 元の期待 | 新しい期待と理由 |
|---|---|---|
| mcp-entrypoint.test.ts:813 | 遠隔の worker が作業場所を消すと説明する | 設計 2.8 節に合わせ、worker が作業場所を残し、結果が `worktreeKept: { remoteWorker: true }` を返すと説明する。ほかの文を含め全文一致で照合する。 |
| it-manager-conversation-plan.test.ts:455（ja） | 手元に残した場所を worktreeKept で返すと案内する | 設計 2.8・7 節に合わせ、path の検証条件と遠隔で残す場合の remoteWorker を含む指定文を instructions と knowledge の双方で照合する。 |
| it-manager-conversation-plan.test.ts:462（en） | 手元に残した場所を worktreeKept で返すと英語で案内する | 日本語と同じ条件を英語の指定文で照合し、組み立てたプロンプトにも両方の案内が入ることを確かめる。 |

基点 `9860703f0` の本番で、mcp-entrypoint は114件中1件失敗（説明の遠隔部分）、it-manager-conversation-plan は78件中2件失敗（ja・en とも instructions と knowledge に指定文がない）。releaseVerificationWiring は単独で98件すべて成功し、試験の型検査も通った。

## PR-3　Web UI の delete と merge（#282）

G9 では同じ中央台帳に別々の run のタスクを2つ作った。対象の操作が成功したこと、対象の記録だけが外れたことをまず確認する。delete・merge の両方で対象のクローン、コミットした change.txt、中央の meta、対象と隣の run の reports/review.md を照合する。merge では root の HEAD に取り込まれたファイルも照合する。

| ファイル（src/__tests__ 内） | 実行 | 失敗 | 観測 |
|---|---:|---:|---|
| web-ui.integration.test.ts | 4 | 3 | delete・merge は記録を外すが、対象のクローン・meta・レポートも消す。worktree=false でも対象のレポートが消える。未コミット変更・誤ったベース枝などを拒否する守りのケースは通る |
| it-web-ui-retry-dom.test.ts | 4 | 4 | 本番 app.js のアクションをテスト用 DOM から呼び、window.confirm の引数を全文照合。delete・merge と日本語・英語の4組で旧文面を受け取った |
| 計 | 8 | 7 | G9 の7件がすべて red |

| 基点のファイル・行 | 元の期待 | 新しい期待 | 理由 |
|---|---|---|---|
| web-ui.integration.test.ts:2758 | クローンの lstat が ENOENT | コミットした change.txt が削除前のバイト列と一致する | (A)、2.7・G9 |
| web-ui.integration.test.ts:2759 | 中央の meta の lstat が ENOENT | meta が削除前のバイト列と一致する | (A)、中央に残るクローンの索引を保つ |
| web-ui.integration.test.ts:2760 | 対象の run が ENOENT | その run の reports/review.md が元の内容と一致する。対象の記録は外れる | 2.7・G9 |
| web-ui.integration.test.ts:2815 | worktree=false の run が ENOENT | 同じ run の reports/review.md が元の内容と一致する。プロジェクト保持と記録削除の比較も維持 | 2.7。run はクローンの外にあり、中央台帳の deleteTask で残す |

PR-2・PR-3 の確認では npm run build が成功し、releaseVerificationWiring.test.ts は npm test で単独実行して98件中98件成功した。どちらの PR も既存の分類済みファイルに試験を追加した。

最終ツリーの npx tsc -p tsconfig.tests.json --noEmit は終了コード0。対象の判定は2つの PR を合わせて202件中20件失敗で、独立した配線試験98件を加えると300件中20件失敗だった。
