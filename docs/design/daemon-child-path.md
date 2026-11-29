# daemon・takt-mcp・takt の子に、動いている TAKT の bin を PATH の先頭で渡す

対象：項目410（takt-dash の項目391・中将の項目331 の続き）。元の頼みは `~/.orca/bots/takt/memory/handoff/daemon-path-prepend.md`。枝 `j5ik2o/takt-410-daemon-path`。最初の版は `integration/takt-mcp` の `4ad87f64e` を起点に書いた。この版は、敵対的な読み（`~/.orca/bots/takt/memory/handoff/410-adversarial-read.md`、重5・中7・軽3）を受けて直したもので、`integration/takt-mcp` の `8d76e36cf` を取り込んだ後の行番号で書いている（取り込みで変わったファイルは引き直した。変わらなかったファイルは `4ad87f64e` の行番号のまま）。読みの指摘ごとの扱いは付録 B にまとめた。

## 結論

共有 TAKT の daemon が npm の takt 0.77.0 で動く道は2つあり、今回の直しで防げるのは片方だけである。

- **daemon の置き換わり（daemon そのものが 0.77.0 になる）**　npm の 0.77.0 の `takt` か `takt-mcp` が `PATH` から起き、daemon を要る操作をしたときに起きる。どうなるかは、同じ設定ディレクトリの `daemon.json` の状態で決まる（1章の「daemon を取り合う規則」の表、実測は付録 A の E1）。
  - 記録が無い・記録の daemon が終わっている・`resident` を含まない記録で別配置の daemon が動いている：npm の daemon が登録される。動いていたフォークの daemon は SIGTERM で止まる。
  - 記録に `resident: true` がある：npm 0.77.0 の strict schema がこの記録を読めず、npm の操作そのものが、`resident` を `unrecognized_keys` とする ZodError で失敗する。フォークの daemon は止まらず、記録も変わらない。記録の daemon がもう終わっていても同じである。
  - 置き換わった後は、全プロジェクトのタスクを 0.77.0 が実行し、`task_finish_hook` のある `.takt/config.yaml` を読んで即失敗する（0.77.0 の `ProjectConfigSchema` はこのキーを拒む。E1g）。直し (a) は 0.77.0 のコードを変えられないので、この道を防げない。直し (b) の検査で、検査した時点の状態を見つけるだけになる。
- **子の取り違え（daemon はフォークだが、子が名前で 0.77.0 を呼ぶ）**　フォークの daemon は、起こした側の `PATH` をそのまま持つ。TAKT 自身の子（ターン用のプロセス、worker pool の project host、内蔵の MCP など）は `process.execPath` と自分のモジュールからの相対の場所で起きるので、必ずフォークのコードで動く。0.77.0 になるのは、`takt` を名前で探す子（エージェントのシェル、終了フック、system step のコマンド、wait command、名前で書いた MCP サーバー）だけである。直し (a) はこの道を塞ぐ。ただし、子の側で `PATH` を明示したとき（MCP サーバーの `env.PATH`、許可したカスタムの `runtime.prepare` が出力した `PATH` など）はそちらを優先し、塞がない（2 (c)）。

takt-dash が `task_finish_hook` のキーを戻してよいかは、直し (a) の反映だけでは決まらない。8章に、takt-dash中将に渡す確認の手順をまとめた。直し (b) の `ok` には「daemon が無い」場合も含まれるので、キーを戻す条件にはならない。期待の版の daemon が動いていると確かめた行（`ok: daemon PID <pid> runs ...`）が要る。

## 1. 今の動き

### 子はどこから PATH を継ぐか

daemon・takt-mcp・takt の CLI が起こす子を、起こす関数ごとに並べた。「継ぐ」は、起こす時点の `process.env` を丸ごと写して渡すことを指す。調べた経路では、どれも子を起こす時点で `PATH` を読んでいた。モジュールを読み込む時点で `PATH` を写し取って保持する所は、調べた範囲（`src/`）には無かった。外部の SDK が読み込み時に保持する可能性までは、エントリーポイントの直しでは防げない。

| 起こす関数 | 場所 | 起こすもの | 渡す env | takt の実体 |
|---|---|---|---|---|
| `ensureDaemon` | `src/features/daemon/lifecycle.ts:89-93` | daemon（`process.execPath` + `daemonEntryPath()`） | `buildChildProcessEnv()`（`child-process-env.ts:24-38`、丸ごと写す）+ `TAKT_CONFIG_DIR` | 起こした側と同じ配置のコード |
| `runDaemonForeground` | `lifecycle.ts:122` | `takt daemon` の前景の daemon | `buildChildProcessEnv()` | 同上 |
| `TurnProcessHost` の `launch` | `src/features/daemon/turnProcessHost.ts:167-169` | ターン用のプロセス | `{ ...process.env, TAKT_CONFIG_DIR, Slack のトークンを消す }` | daemon と同じ配置 |
| `ProjectHost` | `src/infra/worker-pool/projectHost.ts:25-30` | worker pool の project host | `{ ...process.env, TAKT_CONFIG_DIR, NODE_OPTIONS, ... }` | daemon と同じ配置 |
| `createRemoteTaskExecutor` | `src/features/workerPool/remoteTaskExecutor.ts:25-29, 73-84` | 遠隔のタスクの子 | `takt worker` の起動時の `process.env` から token を含む値を除いたもの（`workerCommands.ts:29`）+ 遠隔から受け取った `credentials.environment` | `takt worker` と同じ配置 |
| `createTaskStateMcpServers` | `src/features/interactive/taskStateMcp.ts:23-29` | 内蔵の takt-mcp | `process.execPath` + 相対の場所 | 同じ配置 |
| `spawnCentralWorker` | `src/features/web-ui/central-worker-spawn.ts:261-276` | Web UI の中央のワーカー | `buildChildProcessEnv(process.env, { centralExecution: true })`。設定ディレクトリなどは除くが `PATH` は残す | 同じ配置 |
| `loopAnalysis`、`updateCheck` | `src/features/tasks/execute/loopAnalysis.ts:96-103`、`src/app/cli/updateCheck.ts:36-40` | 解析・更新確認の子 | 継ぐ | 同じ配置 |
| `startWaitCommand` | `src/features/daemon/waitCommandProcess.ts:23-27` | wait command（`shell: true`） | 指定なし＝`process.env` を継ぐ | **名前で探す** |
| system step のコマンド | `src/infra/workflow/system/system-command-input.ts:22-40`、`DefaultSystemStepServices.ts` | system step の固定コマンド | `buildCommandEnv(process.env)`：`PATH` などの許可した変数だけ | **名前で探す** |
| `runBoundedCommand` | `src/shared/utils/bounded-command-runner.ts:7-18` | 終了フック（`taskFinishHook.ts:148-173`）、品質ゲートなどの固定コマンド | `buildCommandEnv`：`PATH` などの許可した変数だけ | **名前で探す** |
| `buildSdkEnv` | `src/infra/claude/options-builder.ts:44-53` | Claude SDK の子（Claude Code とそのシェル） | `process.env` + 先頭に `dirname(process.execPath)`。空の項目と重複を除く | **名前で探す** |
| codex（通常の経路） | `src/infra/codex/session-config.ts:35, 53-79` | codex の CLI とそのシェル | CLI には `buildChildProcessEnv()`。シェルには、その `PATH` を shell policy で `set` する。MCP のヘッダーが `PATH` を参照して filter が入るときは `set` しない | **名前で探す** |
| codex（MCP を隔離する経路） | `src/infra/codex/client.ts:389-395, 431-442`、`mcp-isolation.ts:95-120` | 同上 | CLI の env の `PATH` の先頭に、Codex SDK が持つ道具のディレクトリ（`cli-runtime.ts:19-48` の `pathDirs`）を置く | **名前で探す** |
| opencode・cursor・copilot・claude-headless | `src/infra/opencode/server-process.ts:135-145`、`cursor/client.ts:98-131`、`copilot/client.ts:129-179`、`claude-headless/headless-spawn.ts:19-27` | それぞれの CLI とそのシェル | 今の `process.env` を telemetry の補助関数に通したもの | **名前で探す** |
| claude-terminal | `src/infra/claude-terminal/tmux-backend.ts:76-114, 228` | tmux とその中の Claude Code | 今の `process.env` を telemetry の補助関数に通したもの。中央の実行では `buildChildProcessEnv()`。tmux の既存のサーバーでも、新しいセッションはクライアントの `PATH` を得た（読みの実測。ここでは流していない） | **名前で探す** |
| devin・kiro・deepseek-harness | `src/infra/devin/process.ts:109-117`、`src/infra/kiro/process.ts:56-63`、`deepseek-harness/client.ts:106, 443-455` | それぞれの CLI | `PATH` を含む許可リスト | **名前で探す** |
| pi | `src/infra/pi/client.ts:1349-1354` | Pi SDK の道具 | SDK の `context.env` | SDK しだい |
| `AsyncProcess.launch` / `AsyncCommand.run` | `src/infra/daemon/process.ts:94-104`、`src/infra/daemon/command.ts:14-15` | 汎用の起動処理。呼び出し元しだい（`ps`、`git`、`gh` など。`watchers/pullRequests.ts:35-37` は `env: process.env`） | 呼び出し元が渡す `request.env` | この表で挙げた呼び出し元は takt を起こさない |

takt-mcp は、ゴールの中止で待機中のタスクの終了フックを自分のプロセスで流し、ゴールの再開で daemon を起こす（`src/features/mcp/goalExecutionOperations.ts:23-35`）。つまり takt-mcp の `PATH` は、終了フックと daemon の両方に渡る。

**workflow の `runtime.prepare` は、TAKT のプロセスの `PATH` を書き換えうる。** prepare のスクリプトが標準出力に `PATH=...` を出すと、`prepareRuntimeEnvironment` がそれを TAKT のプロセスの `process.env` にそのまま代入する（`src/core/runtime/runtime-environment.ts:184-203, 254-267, 354-374`。保護する名前は `TMPDIR` などだけで、`PATH` は保護しない）。呼ぶのは engine の初期化と各 step である（`WorkflowEngine.ts:357`、`WorkflowRunLoop.ts:899, 1329`、`WorkflowEngineSetup.ts:196-201`）。以後、そのプロセスの system step のコマンド、終了フック、各プロバイダの子はその `PATH` を継ぐ。組み込みの preset（`node`・`gradle`、`src/core/runtime/presets/*.sh`）は `PATH` を出力しない。`PATH` を出力しうるのは、`workflow_runtime_prepare.custom_scripts: true` で明示的に許可したカスタムのスクリプトだけである（`docs/workflows.md:1091`）。代入した値は元に戻さないので、同じプロセスで続く別のタスクにも残る。これは今の動きで、今回は変えない。

**遠隔の資格情報。** 通常の設定（`remoteCredentials.ts:5-37`）は、参照元の変数を読んで、決まった資格情報のキーに入れて送る。参照元に `PATH` と書いても、送られるのは資格情報のキーである。一方、受け取る側（`remoteTaskExecutor.ts:77`）は `credentials.environment` を丸ごと展開するので、独自の応答が `PATH` というキーを送れば、子の `PATH` を上書きする。これは通常の設定では起きない。

### 最初の版で1回流したこと

最初の版では、隔離した `HOME` と `TAKT_CONFIG_DIR` で、偽の `takt` を置いたディレクトリを `PATH` の先頭にして npm 0.77.0 の `ensureDaemon()` を呼び、daemon の `PATH` が呼んだ側と同じことを見た。そのときは `ps eww` で daemon の環境を読んだ。この方法は、環境変数を丸ごと出すので、今は使わない。`PATH` を確かめるときは、隔離した場所で自分が起こした子の中で `PATH` だけを読む（8章の手順もこの形にした）。フォークの版の同じ箇所（`lifecycle.ts:89-93`）は 0.77.0 と同じ書き方である。ただし、フォークの版は動かしていない（作業ツリーに `dist` と `node_modules` が無い）。

### daemon を取り合う規則

daemon は `daemon.json`（`TAKT_CONFIG_DIR` か `~/.takt` の実パスの下、`src/infra/daemon/ipcEndpoint.ts:8-11`）に1つだけ登録される。daemon を要る操作は、登録された daemon と自分を比べる。フォークの版も npm の版も `package.json` の版は `0.77.0` なので、比べて違いが出るのは `cliPath` だけである。

- フォークの版の記録は `resident` を任意で持つ（`src/infra/daemon/owner.ts:9-14`。`takt daemon --resident` で起こした daemon だけが `resident: true` を書く、`runDaemon.ts:313-315`）。`cliPath` が違えば、相手が `resident` でなければ止めて自分の daemon を起こし、`resident` ならエラーで終わる（`lifecycle.ts:29-32, 63-83`）。
- npm の 0.77.0 の記録の schema（配置済みの `dist/infra/daemon/owner.js:7-11`）は `resident` を持たない strict schema である。記録を読む `readDaemonOwner` が `resident` を含む記録で例外を投げるので、`ensureDaemon`（`dist/features/daemon/lifecycle.js:51-52`）も前景の daemon の登録（`dist/features/daemon/runDaemon.js:291`）も、そこで失敗する。`resident` を含まない記録なら、`cliPath` が違えば止めて自分の daemon を起こす（`lifecycle.js:53-73`）。

同じ設定ディレクトリで、`daemon.json` の状態ごとに、npm 0.77.0 の操作がどうなるかを実測した（付録 A の E1）。フォークの欄はコードを読んだだけである。

| 記録の状態 | npm の `ensureDaemon`（表の5・7・8から） | npm の前景の `takt daemon`（表の5'） | フォークの `ensureDaemon`（別配置から） |
|---|---|---|---|
| 記録が無い | npm の daemon を起こして登録する（E1a） | 自分が登録して動き続ける（E1h） | フォークの daemon を起こす |
| `resident` を含まない記録で、PID が終わっている | npm の daemon を起こして登録する（E1f） | 登録して動き続ける（コードから。`registerDaemonOwner` が終わった記録を上書きする） | フォークの daemon を起こす |
| `resident` を含まない記録で、別配置の daemon が動いている | 動いている daemon を SIGTERM で止め、別の PID で npm の daemon を登録する（E1b） | 登録を断られ、終了コード 0 で黙って終わる。動いている daemon と記録はそのまま（E1i） | 止めて自分の daemon を起こす。npm の daemon の記録には `resident` が無いので、npm の daemon も止める |
| `resident: true` の記録で、daemon が動いている | `resident` を `unrecognized_keys` とする ZodError で失敗する。daemon も記録もそのまま（E1c） | 同じ例外で終了コード 1。daemon も記録もそのまま（E1e） | エラーで終わり、止めない |
| `resident: true` の記録で、PID が終わっている | 同じ例外で失敗する。記録はそのまま（E1d） | 同じ例外で失敗する（コードから。登録の前に記録を読む） | 終わった記録として扱い、フォークの daemon を起こす |

共有 TAKT の daemon が今どの状態か（`--resident` で起こしたものか、`ensureDaemon` が起こしたものか）は、この直しでは確かめていない。動いている daemon に触れない決まりのためである。表の1〜4のように takt-mcp や manager が起こした daemon は `resident` を持たない。

### daemon を要る操作

daemon を起こしたり置き換えたりするのは、`ensureDaemon` を呼ぶ操作である。フォークでも 0.77.0 でも同じ場所から呼ぶ。HTTP や stdio で takt-mcp に接続しただけでは daemon を起こさない（`src/app/mcp/index.ts:80-86, 142-160`）。

- `takt manager` と `takt director`。TTY であること、担当先の選択、設定の読み込みを通った後に、会話の接続（`features/manager/conversationIpcClient.ts:205`、`features/manager/runManager.tsx:14-47`、`features/director/runDirector.tsx:9-14`）で呼ぶ。途中で終わったときは呼ばない。
- takt-mcp の道具のうち、ゴールの再開（`goalExecutionOperations.ts:32`）と、登録案の作成・承認・取り下げ（`goalProposalOperations.ts:119-127` の `client.connect()`。作成は 261-274行、承認・取り下げは 223-234行から入る）。承認・取り下げは、入力や保留中の案の確かめで早く終わったときは呼ばない。
- takt-mcp の道具のうち、タスクを積むもの（`goalOperations.ts`、`goalIntegrationOperations.ts`、`goalTaskRetryOperations.ts`、`server.ts`）と、manager の会話の中の操作。`ensureManagerRun`（`features/manager/autoRun.ts:17-40`）を通るので、そのプロジェクトで `manager.auto_run` が有効で、対象のゴールに属する実行できる待機中のタスクがあり、すでに実行している owner がいないときだけ呼ぶ。

### 起こし方ごとに、0.77.0 になるか

2026-11-29 の時点の設定を読んで判断した（`~/orca/workspaces/*/*/.mcp.json` の52件、`~/Library/LaunchAgents` の plist、ボットの家の `state/taktmcp.mjs`）。daemon の `PATH` は、その daemon を**新しく起こした**起こし方の `PATH` である。同じ配置の daemon がすでに動いていれば、後から来た起こし方はそれを再利用し、daemon の `PATH` は変わらない。別配置の daemon が動いているときにどうなるかは、上の表のとおり記録の状態で決まる。

| # | 起こし方 | 起きる takt-mcp・CLI | daemon を新しく起こしたときの `PATH` の先頭 | 0.77.0 になるか |
|---|---|---|---|---|
| 1 | takt-mcp の HTTP（launchd の `com.ideoplus.taktdash-mcp-http-single`） | フォーク（node の絶対パスとフォークの `dist`） | plist の `PATH`。11-26 から先頭が `~/local/takt-custom/bin` | ならない。plist の先頭を外すと子の取り違え |
| 2 | `.mcp.json` の stdio、`env.PATH` の先頭がフォーク（takt-dash の作業ツリー50件） | フォーク | `~/local/takt-custom/bin:${PATH}` | ならない |
| 3 | `.mcp.json` の stdio、`env.PATH` 無し（`takt-dash/takt-abort-audit`、`takt-dash/takt-codex-routing-takt-dash`） | フォーク | Claude Code の `PATH`（mise の shims が先なら npm） | 子の取り違え |
| 4 | ボットの家の `state/taktmcp.mjs` で env を渡さないもの（`modern-ddd-book`） | フォーク | ボットの `PATH`（MCP SDK の `StdioClientTransport` は env を省くと `PATH` を継ぐ） | この takt-mcp が daemon を新しく起こしたとき、子の取り違え |
| 5 | シェルで名前の `takt manager` / `takt director`（mise の `_.path` が `PATH` に入らないシェル） | npm 0.77.0 | 起こしたシェルの `PATH` | 記録の状態しだい。記録が無い・終わっている・`resident` の無い記録なら **daemon の置き換わり**。`resident: true` の記録なら npm の manager がエラーで終わり、置き換わらない |
| 5' | シェルで名前の `takt daemon`（同上） | npm 0.77.0 | 起こしたシェルの `PATH` | 記録が無い・終わっているときだけ npm の daemon が登録される。別配置の daemon が動いていれば何もせず終わる。`resident: true` の記録なら失敗する |
| 6 | シェルで絶対パスの `~/local/takt-custom/bin/takt manager`（`PATH` は npm が先） | フォーク | 起こしたシェルの `PATH` | 子の取り違え |
| 7 | MCP の設定に `command: "takt-mcp"` と名前で書いたもの | `PATH` しだい | 同左 | npm が先なら、5 と同じく記録の状態しだいで **daemon の置き換わり**。今回読んだ範囲では見つからなかった |
| 8 | フォークの daemon が動かすタスクの中で、エージェントが名前の `takt` / `takt-mcp` を呼ぶ | `PATH` しだい | daemon の `PATH` | 子の取り違え。呼んだのが npm の `takt manager` なら、5 と同じく記録の状態しだいで daemon の置き換わりにもつながる |
| 9 | takt-dash の backend（launchd、`PATH` にフォークが無い） | 本番の `~/local/takt-dash-app/taktdash.config.json` の `mcpServers` は HTTP の1件（`mac-mini`）だけで、各プロジェクトの `writeServer` もそれを指す。stdio の takt-mcp を起こす設定は無い | — | 設定の上では関係しない。backend のコードがほかの形で takt-mcp を起こすかは読んでいない |

表の3・4の起こし方で daemon が新しく起きた後は、表の1・2を起こし直しても daemon の `PATH` は変わらない。daemon を起こし直すまで、汚れた `PATH` が残る。

2026-11-26 に takt-dash中将が見た「`daemon.json` の `cliPath` が mise の 0.77.0（その PID はもう動いていなかった）」から言えるのは、その設定ディレクトリに npm の daemon が登録されたことまでである。直前が未登録だったのか、`resident` の無いフォークの daemon が動いていたのかは分からない。どの起こし方だったかも記録が無い。

## 2. 直し方

### (a) エントリーポイントで1回、自分の bin を PATH の先頭に置く

利用者や別のツールが直接起動する3つのエントリーポイントで、処理を始める前に `process.env.PATH` の先頭へ、動いている TAKT のパッケージの `bin` を置く。子はどれも起こす時点の `process.env` を継ぐので（上の表）、子を起こす関数ごとに足す必要は無い。エントリーポイントで1回にすれば、子を起こす関数が新しく増えても、足し忘れが起きない。

| エントリーポイント | 置く場所 |
|---|---|
| daemon（`src/app/daemon/index.ts`） | `await runDaemon(...)` の前 |
| takt-mcp（`src/app/mcp/index.ts`） | `if (isDirectEntrypoint(import.meta.url))` の中、`connectTaktMcpServerToHttp()` の前。試験がこのモジュールを読み込んだだけでは `PATH` を変えない |
| takt の CLI（`src/app/cli/index.ts`） | 即時実行の非同期関数の最初の文の前 |

CLI も入れたのは、`takt run` を絶対パスで起こしたときも同じ子の取り違えが起きるためである（takt-dash の記録では、バッチの `takt run` は `cli/index.js run`）。`takt worker` も CLI から起きるので、遠隔のタスクの子もこれを継ぐ。頼みの範囲（daemon と takt-mcp）より広いので、「上げる点」に置いた。ターン用のプロセスと project host のエントリーポイント（`src/app/daemon-turn/`、`src/app/worker-pool-project/`）には置かない。daemon から先頭を置き済みの `PATH` を継ぐためである。`takt-acp`（`src/app/acp/index.ts`）には置かない。共有 TAKT の使い方に現れず、確かめる試験も重いので、今回の範囲の外にした。

すでに動いている daemon と takt-mcp には効かない。直しを入れた版を配置した後、daemon と、同じ設定ディレクトリを使う常駐のクライアントを起こし直して初めて効く（8章）。

**自分の bin の求め方。** 新しいモジュール `src/shared/utils/own-bin-path.ts` の位置から `fileURLToPath(new URL('../../../bin', import.meta.url))` で求める。`dist/shared/utils/` からも `src/shared/utils/` からも、パッケージの根の `bin` になる。

- Node は起動したモジュールのシンボリックリンクを解決するので、共有 TAKT なら `~/local/takt-custom/bin` ではなく、その向き先の `~/local/takt-custom-<SHA>/bin` になる（実測 E4a）。daemon 自身のコードと、子が名前で呼ぶ `takt` が同じ版のディレクトリにそろうので、この形を採る。リンクを張り替えた後も、古い daemon の子は古い版の `takt` を呼ぶ。daemon を止めて起こし直すまで、これは daemon 自身と同じである。
- `node --preserve-symlinks-main --preserve-symlinks` で起動したときは、リンクの文字列のまま `~/local/takt-custom/bin` になる（実測 E4b）。この起動の仕方は保証の外に置く。張り替えた後は新しい版の `takt` を呼ぶことになる。
- npm で入れた版なら `<prefix>/lib/node_modules/takt/bin` になる。そこにある `takt` は同じパッケージなので害は無い。
- `bin/takt` があるか・実行できるかは、起動時に確かめない。daemon のコードは同期の fs を禁じられていて（`scripts/daemon-lint-rules.mjs`）、無いときは `PATH` の検索が次の項目へ進むだけである。配置に実行できる `bin/takt` があることは `check-takt-runtime.sh` の1番目（`PATH` の `takt` が `--root` の `bin/takt` に解決されること）で、リポジトリの `bin/takt` と `bin/takt-mcp` が実行できることは U3 で押さえる。配置の `bin/takt-mcp` は検査しない。
- `bin/takt` の shebang（`#!/usr/bin/env node`）は `node` を `PATH` から探す。先頭に1項目を足すだけなので、`node` の見つかり方は変わらない。
- 別の配置から起きた TAKT が先に置いた `bin` は、同じ文字列でなければ後ろに残る。先頭は自分の `bin` なので、名前の `takt` は自分の版になる。

**先頭に置く関数。** 純粋な関数 `prependPathEntries(pathValue: string, entries: readonly string[], platform)` にする。

- 区切りは、`platform` が `win32` なら `;`、それ以外は `:`。
- `entries` が空なら、`pathValue` をそのまま返す。
- 結果は、`entries`（同じ文字列は最初の1つだけ）を先頭に順に並べ、その後ろに元の `PATH` の項目を元の順で並べたもの。元の項目からは、`entries` のどれかと同じ文字列の項目だけを除く。それ以外の項目（空の項目、`entries` 以外の重複）は手を付けない。
- `pathValue` が空文字なら、元の項目は無いものとして扱う（`entries` だけを返す。空の項目を作らない）。
- 比べるのは文字列そのもの。末尾の `/` の有無、大文字と小文字、リンクの向き先はそろえない。そろえない分は重複が残るだけで、先頭に置く項目の位置は変わらない。
- `entries` の各項目は空でなく、区切り文字を含まないことを呼び出し側が守る（`ownBinPathEntries` がそれを保証する）。

空の項目を残すのは、POSIX では空の項目が作業ディレクトリを意味し、作業ディレクトリのコマンドを名前で呼ぶ使い方を壊さないためである（実測 E6c。`:/usr/bin:/bin` なら作業ディレクトリのコマンドが見つかり、空の項目を除くと見つからない）。最初の版は `options-builder` に合わせて空の項目を除いていたが、子の取り違えを塞ぐという目的には要らない変更なので、やめた。

**エントリーポイントで呼ぶ関数。** `putOwnBinFirstOnProcessPath(env = process.env, entries = ownBinPathEntries())` は、次のどれかなら何もしない（`env.PATH` を1字も変えず、キーも足さない）。

- `entries` が空（Windows、インストールの場所が区切り文字を含む）。
- `env.PATH` が未設定か空文字。未設定のとき、Node の `spawn` と `sh` は OS の既定の探索で `sed` や `sh` を見つけるが、`PATH` を自分の `bin` だけにすると見つけられなくなる（実測 E6a・E6b）。既定の探索を保つため、`PATH` を作らない。

それ以外なら `env.PATH = prependPathEntries(env.PATH, entries)` にする。

`ownBinPathEntries(platform = process.platform, directory = ownBinDirectory())` は、`platform` が `win32` のとき、または `directory` が区切り文字（POSIX の `:`）を含むとき、空の配列を返す。それ以外は `[directory]` を返す。

このため、takt-mcp が先頭に置いた `PATH` を daemon が継いで、daemon がもう一度置いても、結果は変わらない。

**Windows では何もしない。** `bin/takt` は `#!/usr/bin/env node` の拡張子の無いファイルで、Windows の `PATHEXT` では名前で起動できない。npm が Windows で作る `takt.cmd` は prefix のディレクトリにあり、パッケージの中には無い。名前で起動できない場所を `PATH` に置かないため、`ownBinPathEntries('win32')` は空の配列を返し、エントリーポイントで呼ぶ関数は `PATH` を変えない。大文字と小文字の違う `Path` のキーにも触れない。

**Claude SDK の子。** `options-builder.ts:44-53` は今、`dirname(process.execPath)` を `PATH` の先頭に置き、空の項目と重複を除いている。エントリーポイントで自分の bin を置いても、その前に node のディレクトリが入る。node のディレクトリに `npm i -g` の `takt` があると（mise の node で `npm i -g` するとそこに入る）、それが先に見つかる。そこで、ここだけは先頭に置く項目を `[...ownBinPathEntries(), dirname(process.execPath)]` に変える。それ以外の今の規則（空の項目と重複を除く、Windows の扱い、node のディレクトリが区切り文字を含むときの扱い）は変えない。Windows では `ownBinPathEntries` が空なので、今と1字も変わらない。自分の bin には `node` が無いので、Claude Code が `#!/usr/bin/env node` で探す node は今と変わらない。

この関数は prepare の後に呼ばれ、prepare が出力した `PATH` の前に node のディレクトリを置いている。今も prepare より node のディレクトリを優先しているので、自分の bin もその並びに入れ、prepare より前に置く。prepare の優先を保つのは、Claude SDK の子以外である（2 (c)）。既存の試験 `src/__tests__/claude-executor.test.ts:533` の「先頭が node のディレクトリ」は、POSIX では「先頭が自分の bin、2番目が node のディレクトリ」に変わる（Sonnet が直す）。

### (b) check-takt-runtime.sh が、動いている daemon の実体を見る

4番目の確認を足す。ほかの3つと文言・終了コード（NG が1つでもあれば 1）の扱いはそろえる。新しい引数は足さない。生死の判定は、シェルの `ps` の表示の照合ではなく、TAKT 自身の記録の読み方とプロセスの照合を使う。`ps` の表示の照合では、別のプログラムの引数に同じ末尾があれば daemon と取り違え、記録の開始時刻が違っても区別できず、`ps` が失敗すると「daemon ではない」に落ちる（実測 E3a・E3b・E3e）。Linux で `ps` の表示幅に頼ることもなくなる。

1. `daemon.json` の場所は `${TAKT_CONFIG_DIR:-$HOME/.takt}/daemon.json`。TAKT と同じ決め方にする。
2. 2番目の確認と同じく `node --input-type=module -e` で、`$root_real/dist/infra/daemon/owner.js` の `readDaemonOwner` と `$root_real/dist/infra/daemon/process.js` の `observeProcess` を読み込んで使う。どちらも読むだけで、ファイルを書かない（`ensurePrivateDirectory` を呼ぶ `resolveDaemonConfigDirectory` は使わない）。読み込めないときは `NG: cannot load the daemon owner reader from <root_real>/dist/infra/daemon`。
3. `readDaemonOwner` の結果で分ける。
   - 記録が無い：`ok: no daemon is running (<file> is absent)`。
   - 例外（壊れた JSON、schema に合わない、大きすぎる、通常のファイルでない）：`NG: cannot read <file>: <例外の1行目>`。
4. 記録の `pid` と `identity.startTime` で `observeProcess` を呼ぶ。その直後に `readDaemonOwner` をもう一度呼び、記録が1回目と違えば（`JSON.stringify` で比べる）`NG: <file> changed while checking; run the check again`。取り直しの繰り返しはしない。
   - `dead`（PID が終わった、または同じ PID の今のプロセスの開始時刻が記録と違う）：`ok: no daemon is running (<file> names PID <pid>, which has exited or now belongs to another process)`。
   - `unknown`（開始時刻を観測できない、書式が分からない）：`NG: cannot verify daemon PID <pid> from <file>: <reason>`。
   - `alive`：5 へ。
5. 期待する実体は `$root_real/dist/app/daemon/index.js` の実パス（`fs.realpathSync`）。このファイルが無ければ `NG: <root>/dist/app/daemon/index.js does not exist`。
6. 記録の `cliPath` は、**引き直さずに記録した文字列のまま**比べる。daemon は起動時に自分のモジュールの実パスを記録する（`runDaemon.ts:313-314`。Node がリンクを解決するので実パスになる）。記録側を引き直すと、旧配置のディレクトリそのものを新配置へのリンクに置き換えたとき、旧 daemon を新配置と取り違える（実測 E4d）。フォークの `isCurrentInstallation`（`lifecycle.ts:25-32`）も記録側を引き直さない。
   - `cliPath` のファイルが無い（`fs.existsSync` が false。親のディレクトリごと消えた場合も、最後のファイルだけ消えた場合も）：`NG: daemon PID <pid> runs <cliPath>, which no longer exists`。
   - `cliPath` が期待する実体と同じ文字列：`ok: daemon PID <pid> runs <cliPath>`。
   - 違う：`NG: daemon PID <pid> runs <cliPath>, expected <期待する実体>`。リンクを保つオプションで起動した daemon は `cliPath` がリンクの文字列になるので、ここで NG になる。安全側に倒すので、そのままにする。
7. 版（`version`）は比べない。フォークも npm も `0.77.0` を名乗るためである。
8. node の部分には、設定ディレクトリ（`${TAKT_CONFIG_DIR:-$HOME/.takt}`）を引数で渡す。`readDaemonOwner` はディレクトリを取るためである。行の中の `<file>` は `<dir>/daemon.json` と出す。node の部分は `ok:` か `NG:` で始まる1行だけを出す。シェルはその行を出し、`NG:` なら `failed=1` にする。node が行を出さずに終わったときは `NG: cannot check the daemon (<file>)`。

`ok:` の行は3種類あり、意味が違う。`ok: daemon PID <pid> runs ...` だけが「期待の版の daemon が動いている」を確かめた行である。`ok: no daemon is running (...)` は、その時点で daemon が無いことしか言わない。直後にどの版の daemon が起きるかは分からない（実測 E5b。不在の `ok` の後に npm の `ensureDaemon` が npm の daemon を起こし、再検査は NG になった）。どの結果も、検査した時点の観測である。また、記録の PID と開始時刻が今のプロセスと合えば、そのプロセスが本当に daemon かは確かめない。daemon は自分の PID と開始時刻を書くので、合うのは記録を手で作った場合だけで、それは扱わない。

この確認は daemon を止めない。止めるかは、確認を流した人が決める。冒頭のコメントの使い方の行（`sed -n '5,10p'` で表示する範囲）に4番目を書き足し、表示の範囲もそれに合わせる。中身を上書きして同じパスのまま版を変える配置は、この確認では見分けられない。見分けるには、起動時に記録するビルドの識別子が要る（「上げる点」の7番目）。

### (c) 子が自分で PATH を決めるときの優先順

強い順に次のとおり。TAKT は 2 を足すだけで、1 を書き換えない。例外は下の2つだけである。

1. 子の側や設定で明示した `PATH`。
   - MCP サーバーの設定の `env.PATH`（`src/core/models/mcp-schemas.ts:15`。各プロバイダへそのまま渡す、例 `src/infra/providers/mcp/claude-sdk.ts:71`）。
   - 許可したカスタムの `runtime.prepare` が出力した `PATH`（1章）。TAKT のプロセスの `PATH` そのものを置き換えるので、その後に起きる system step のコマンド、終了フック、Claude SDK 以外のプロバイダの子はこの `PATH` を使う。自分の bin が先頭に来るとは限らない。
   - `[sh, -c, 'PATH=... cmd']` のようにコマンドの中で設定したもの、子のシェルの初期化ファイルが組み直すもの。
   - 遠隔の資格情報の独自の応答が送った `PATH`（1章）。
2. TAKT がエントリーポイントで先頭に置く、自分の bin。
3. 起こした側から継いだ `PATH`。

例外：

- **Claude SDK の子。** prepare が `PATH` を出力した後でも、自分の bin と node のディレクトリをその前に置く（2 (a)）。今も node のディレクトリを prepare より前に置いているので、prepare との関係は今と同じである。
- **codex の MCP を隔離する経路。** Codex SDK が持つ道具のディレクトリ（`pathDirs`）を自分の bin より前に置く。そこは codex のパッケージの中で、`takt` は無い。通常の経路で MCP のヘッダーが `PATH` を参照して filter が入るときは、codex のシェルの `PATH` は codex の shell policy が決める（TAKT は `set` しない）。

1 のうち、子のシェルの初期化は TAKT の外である。オーナーの `~/.config/zsh/.zshenv` は、mise の shims が `PATH` に無いときだけ shims を先頭に足す（49-54行）。daemon の `PATH` に shims が無いと、非対話の `zsh -c` で shims が自分の bin より前に入り、`takt` が npm の版になる。これは直し (a) では防げない。外部の SDK（Pi、DeepSeek、opencode など）が内側で子の env をどう作るか、エージェントのシェルがログインシェルの設定から `PATH` を組み直すかも、保証の外に置く。

### 守る不変条件

- POSIX で、`PATH` が設定されていて空でなく、インストールの場所が区切り文字を含まないとき、daemon・takt-mcp・takt の CLI のプロセスの `PATH` は、動いている TAKT のパッケージの `bin` で始まる。その項目は `PATH` の中に1回だけある。その後に起こす子も、(c) の 1 と例外を除いて、同じ `PATH` を継ぐ。
- 先頭に置いた後の残りの項目は、元の `PATH` の項目から先頭に置いた項目と同じ文字列のものを除いたもので、順も中身（空の項目、ほかの重複）もそのままである。
- 先頭に置く処理を何回重ねても、1回のときと同じ `PATH` になる。
- 足す項目が無いとき（Windows、区切り文字を含む場所）と、`PATH` が未設定か空のときは、`PATH` を1字も変えず、キーも足さない。
- Claude SDK の子の `PATH` は、POSIX では自分の bin、node のディレクトリの順で始まる。Windows では今と同じである。
- 4番目の確認は、記録の PID・開始時刻を TAKT と同じ規則で照合する。動いている TAKT の daemon の記録した実体が `--root` の実体と違うとき、記録が読めないとき、照合できないときは、必ず NG を出す。記録が無い・記録の daemon が終わった（開始時刻の違うプロセスが PID を使っている場合を含む）ときは NG を出さず、期待の版を確かめた行とは別の行を出す。
- daemon の起動・置き換えの規則、`daemon.json` の中身、TAKT 自身の子（`process.execPath` で起こすもの）の起こし方は変わらない。

### 壊しうる入力

- `PATH`：未設定、空文字、区切りだけ（`:`）、空の項目（`a::b`、先頭・末尾の `:`）、`entries` 以外の重複、自分の bin がすでに途中にある・2回ある、自分の bin と末尾の `/` だけ違う項目、とても長い `PATH`、Unicode や空白を含む項目、Windows の `a;;a;b;`。U1・U2・U5 で押さえる。
- インストールの場所：区切り文字 `:` を含む（U3'・U5）、空白・Unicode を含む、シンボリックリンク経由（共有 TAKT の形）、リンクを保つオプションでの起動（保証の外）、`bin/takt` が無い・実行できない配置。
- 重ね方：takt-mcp → daemon → ターン用のプロセスのように、置き済みの `PATH` を継いでもう一度置く（U2 の性質 (4)、H1）。prepare が `PATH` を出力する（(c) の 1。Claude SDK の子は U4）。
- `daemon.json`：無い、壊れた JSON、schema に合わない、`cliPath` が空・空白を含む・glob の記号を含む、`cliPath` の親のディレクトリが消えた、最後のファイルだけ消えた、旧配置のディレクトリが新配置へのリンクに置き換わった、PID が終わった、PID を開始時刻の違う別のプログラムが使っている（その引数に daemon と同じ末尾がある場合を含む）、開始時刻を観測できない、起動の引数と `cliPath` の文字列が違う（リンクと実パス、`/var` と `/private/var`）、`--root` 側に daemon のファイルが無い、`TAKT_CONFIG_DIR` がある（S1〜S13）。
- 並行：検査の途中で記録が入れ替わる。2回読んで違えば NG にする。照合した後に daemon が入れ替わることは防げない。検査の結果はその時点の観測で、正しさは次の実行で取り戻す。

### 影響

- 公開 API：変わらない。新しいモジュールは内部のもので、CLI の引数も設定のキーも増えない。
- 保存データ：変わらない。`daemon.json` は読むだけ。
- 利用者に見える動き：daemon・takt-mcp・CLI とその子の `PATH` の先頭に1項目増える。ほかの項目は変わらない（空の項目も残る）。`takt` を名前で呼ぶ子が、動いている TAKT と同じ版を起動するようになる。Claude SDK の子は、先頭に自分の bin が1項目増える（空の項目を除くのは今と同じ）。すでに動いている daemon と takt-mcp には、起こし直すまで効かない。
- 守りの仕組み：`check-takt-runtime.sh` は、これまで `ok` だった場面（ほかの配置の daemon が動いている、`daemon.json` が読めない・照合できない）で NG を出すようになる。厳しくなる方向だけで、緩めるものは無い。
- 上流：何もしない（7）。

## 3. 状態遷移に触れるか

触れない。daemon の起動・置き換え（`ensureDaemon` の分かれ道、`lifecycle.ts:63-83`）と登録（`owner.ts:27-49`）を書き換えず、変えるのは各エントリーポイントで1回だけ行う環境変数の変換と、読むだけの検査だからである。そのため Quint は使わない。ただし、実行されるコマンドやフックの成否は `PATH` で変わるので、「タスクの状態に影響しない」とまでは言わない。環境の組み立ては PBT（U2）、検査の前後で記録が変わる場合は限定した IT で押さえる。npm の版とフォークの版が互いの daemon を止め合う動き（daemon の置き換わり）は以前からある動きで、今回は変えない。これを止めるために所有や置き換えの規則を変えるなら、同時の起動、失効、再接続と記録の競合を扱う別の設計にし、その時は Quint で書く（「上げる点」の2番目）。

## 4. red の試験（Sonnet が書く）

試験はどれも、`src/__tests__/test-setup.ts` が用意する隔離した設定の根と、試験ごとの一時の `HOME` の中で動かし、provider は `mock` にする。H と S は `HOME` と `TAKT_CONFIG_DIR` をそれぞれ明示し、`PATH` とあわせて、自分で起こす子にもそのまま渡す。自前で組む spawn の env から、試験のプロセスの隔離していない値を漏らさない。偽の npm の takt は、一時のディレクトリに置いた `#!/bin/sh` の実行ファイルで作る。作り物の秘密は使わない（要るときは実行時に部品をつないで作る）。

- 新しい試験のファイルは `tsconfig.tests.json` に足す。既存の S のファイルはすでに入っている。heavy の IT は `it-*.test.ts` の名前で `scripts/test-classification.mjs` の glob に入る。足したら `releaseVerificationWiring.test.ts` を単独で流し、heavy の IT は対象を指定して1回流す。heavy の IT は `dist` を読むので、先に `npm run build` が要る。
- H と S は POSIX だけで流す（Windows では skip）。
- 期待値のパスは実パス化したものを使い、リンクの文字列は入力にだけ残す（macOS の `/var` と `/private/var`）。落ちたときは、試験が組んだ `PATH`、起動の引数、出力の実値を出す。
- 意図した assert の失敗と、ビルド・起動・fixture の失敗を、ログで区別できるようにする。H は、エントリーポイントを通ったことと目的の副作用（ターンが走った、フックが走った）を先に確かめてから、記録された `takt` を見る。
- S の `daemon.json` は、本物の所有者の schema（`dist/infra/daemon/owner.js` の `DaemonOwnerSchema` に通る形）で書く。開始時刻は、起こした子の PID を `dist/infra/daemon/process.js` の `readProcessOwner` で読んで使う。S の偽の子は spawn の後に PID を取り、試験の後は自分の child handle から止めて reap する。
- S は全件、前の3つの確認が `ok:` であることも確かめる（偽の配置に `bin/takt`、`dist/core/models/config-schemas.js`、`DEPLOYED_FROM_COMMIT` を置く）。4番目の行は、行の中身まで確かめる。
- `command -v takt` は見つけた実行ファイルの**パス**を出す。H はそのパスを記録して比べる。

| # | ファイル・試験の名前 | 確かめること | 本番のどこを外すと落ちるか |
|---|---|---|---|
| U1 | `src/__tests__/own-bin-path.test.ts`「puts the entries first, once, and leaves every other segment as it was」 | `prependPathEntries` の固定例：`'a::b:'` に `['/own']` で `'/own:a::b:'`（空の項目が残る）、`'a:/own:b:/own'` で `'/own:a:b'`、`'a:a'` で `'/own:a:a'`（ほかの重複は残る）、`'/own/'` は別の項目として残る、`''` で `'/own'`、`win32` は `;` で区切る（`'a;;a;b;'` に `['C:\\own']`）、`entries` が空なら `'a::a:b:'` をそのまま返す | 関数が無い・先頭に置かない・自分の bin を2回残す・空の項目やほかの重複を消す・`''` で空の項目を作る |
| U2 | `src/__tests__/own-bin-path.pbt.test.ts`「prependPathEntries keeps the head, the rest and idempotence」 | fast-check で、区切り文字・空の項目・重複を含む任意の `pathValue` と、空でなく区切り文字を含まない項目の `entries`（重なりを含む）に対し、(1) 先頭が `entries`（重複を除いた順）(2) `entries` の各項目がちょうど1回 (3) 残りは、元の項目から `entries` と同じものを除いた列と順も中身も同じ (4) 2回かけても1回と同じ (5) `entries` が空なら `pathValue` と同じ。`entries` の項目に区切り文字を含む入力は、呼び出し側の約束の外なので生成しない | 同上。性質の (1)〜(5) は、それぞれ U1 の別の変異（先頭に置かない、2回残す、ほかを消す、重ねると増える、空でも組み直す）に対応する |
| U3 | 同じ `own-bin-path.test.ts`「ownBinPathEntries names the package bin that holds an executable bin/takt, and nothing on win32」 | POSIX では1件で、その場所に実行できる `takt` と `takt-mcp` がある（リポジトリの `bin/`）。`'win32'` では空 | 相対の深さを間違える・Windows で何かを返す |
| U3' | 同じファイル「ownBinPathEntries returns nothing when the install path contains the PATH delimiter」 | `ownBinPathEntries('linux', '/tmp/a:b/bin')` が空の配列 | 区切り文字の確かめが無い |
| U5 | 同じファイル「putOwnBinFirstOnProcessPath leaves PATH untouched when there is nothing to add or no PATH」 | `env` の物を渡して確かめる。`entries` が空なら `PATH: 'a::a:b:'` が1字も変わらない。`PATH` が無い `env` に `['/own']` でも `PATH` のキーが増えない。`PATH: ''` もそのまま。`PATH: '/usr/bin'` なら `'/own:/usr/bin'` になる | 足す項目が無いときも組み直す・未設定の `PATH` を作る・`''` を `'/own'` にする |
| U4 | `src/__tests__/claude-executor.test.ts` の既存の「現在の Node.js 実行ディレクトリを PATH の先頭に追加する」を直す | POSIX では `sdkOptions.env.PATH` の1番目が自分の bin、2番目が `dirname(process.execPath)`、どちらも1回だけ。元の `PATH` にも自分の bin と node のディレクトリを途中に置き、重複が消えることを見る。元の `PATH` の先頭に偽の bin を置いた場合（prepare が出力した形）でも、1番目は自分の bin。win32 では今のまま1番目が `dirname(process.execPath)` | `options-builder.ts` を変えない（今の1番目は node のディレクトリ）・自分の bin を重ねる |
| H1 | `src/__tests__/it-daemon-child-path.test.ts`「a daemon started from a PATH where another takt comes first gives its turn process this install's takt」 | `src/__tests__/helpers/manager-daemon-tui.ts` の `managerDaemonFixture` と同じ組み立てで、本物の daemon（`dist/app/daemon/index.js`）を `ensureDaemon` で起こし、会話を1回送る。manager のプロセスの `PATH` を `[偽の npm の bin, dirname(process.execPath), /usr/bin, /bin]` にする。preload（`NODE_OPTIONS` で daemon とターン用のプロセスまで届く）の `MockProvider` の呼び出しの中で、自分の PID と `process.argv[1]`（ターン用のプロセスのスクリプト）、`PATH` の先頭、`/bin/sh -c 'command -v takt'` の結果を1回だけ記録する。先に、記録したのがターン用のプロセスで、ターンが終わったことを確かめる。次に、`PATH` の先頭と `command -v takt` がリポジトリの `bin`・`bin/takt` で、偽の bin ではないこと | `src/app/daemon/index.ts` の呼び出し（manager は `runManager` を直接呼ぶので CLI のエントリーポイントを通らず、daemon のエントリーポイントだけを確かめる）。preload や親が `PATH` を直す組み立てにすると空振りするので、しない |
| H2 | 同じファイル「takt-mcp over stdio runs a finish hook that resolves takt to this install」 | 新しい `HOME`・設定・リポジトリで、`node dist/app/mcp/index.js` を本物の stdio で、偽の npm が先の `PATH` で起こす（`InMemoryTransport` やモックの道具の応答は使わない。M3 のエントリーポイントを通らないため）。待機中のタスクを持つゴールを `takt_abort_goal` で中止する。プロジェクトの `task_finish_hook` は `[/bin/sh, -c, 'command -v takt > "$TAKT_FINISH_PROJECT_DIR/which-takt"']`。先に、中止の結果と、タスクが pending から抜けたことを確かめる。次に、`which-takt` の中身がリポジトリの `bin/takt` | `src/app/mcp/index.ts` の呼び出し |
| H3 | 同じファイル「takt run started from a PATH where another takt comes first runs the finish hook with this install's takt」 | `src/__tests__/it-claim-lock-release-run.test.ts` の組み立てから、ロックの障害を起こす preload を外したもので、`node dist/app/cli/index.js run` を偽の npm が先の `PATH` で起こす。更新の通知は無効にする。待機中のタスク1件、`provider: mock`、H2 と同じ終了フック。`PATH` を組み直す prepare は使わない。先に、終了コード 0 とタスクの完了を確かめる。次に、`which-takt` がリポジトリの `bin/takt` | `src/app/cli/index.ts` の呼び出し |
| S1 | `src/__tests__/it-check-takt-runtime.test.ts`「fails and names the daemon's path when a daemon from another install is running」 | 別の配置 `npm-takt/dist/app/daemon/index.js`（中身は `setInterval(() => {}, 1e9)`）を `process.execPath` で起こし、`$HOME/.takt/daemon.json` にその PID・開始時刻・`version: '0.77.0'`・その実パスの `cliPath` を書く。`--root` の偽の配置も同じ `0.77.0`。`NG: daemon PID <pid> runs <cliPath>, expected` の行で、終了コード 1 | 4番目の確認が無い（今は終了コード 0、実測 E5a）・版で比べる |
| S2 | 同じファイル「passes when the running daemon runs this install through the link」 | 偽の daemon をリンクの向き先の `dist/app/daemon/index.js` に置き、**リンクの文字列の場所**で起こす。`daemon.json` の `cliPath` は実パス（起動の引数と記録が食い違う形）、`version` は S1 と同じ。`ok: daemon PID <pid> runs <実パス>` の行があり、終了コード 0 | `cliPath` の文字列でコマンドの行を照合する・期待側のリンクを解決しない。S1 と対で、版だけの比較も落とす |
| S3 | 同じファイル「passes when daemon.json names a process that has exited」 | 終わって reap した子の PID と開始時刻で書く。`which has exited or now belongs to another process` の `ok:` 行があり、`ok: daemon PID` の行は無い。終了コード 0 | 終わった記録を生きていると扱う・NG にする |
| S4 | 同じファイル「passes when daemon.json's PID now runs another program」 | 試験のプロセス自身の PID と、`readProcessOwner` が返した開始時刻の数の部分だけを変えたもの（macOS の `darwin-start-v2:<秒>` なら秒から100を引く、Linux の `linux-start-v3:<boot>:<tick>` なら tick から1を引く。書式を変えると `unknown` になり、NG に落ちる）と、別の配置の `cliPath` を書く。S3 と同じ `ok:` 行で 0 | 開始時刻を見ずに `kill -0` だけで判断する（その変異だと S1 と同じ NG になる） |
| S5 | 同じファイル「fails when daemon.json cannot be read」 | 壊れた JSON を置く。`NG: cannot read <file>:` で 1 | 4番目が無い・読めない記録を不在として扱う |
| S6 | 同じファイル「fails when the running daemon's program directory no longer exists」 | S1 の偽の daemon を起こした後に、その配置のディレクトリを消す。`which no longer exists` の NG で 1 | 記録のファイルの有無を見ない |
| S7 | 同じファイル「reads daemon.json from TAKT_CONFIG_DIR when it is set」 | `$HOME/.takt` には `--root` の配置の偽の daemon の正常な記録（S2 と同じ形で `ok` になるもの）を置き、`TAKT_CONFIG_DIR` には S1 の記録を置く。NG で 1 | 4番目が `TAKT_CONFIG_DIR` を見ない（その変異だと `ok` になる） |
| S8 | 同じファイル「treats a PID reused by a program with the daemon's path in its arguments as stale」 | `node -e 'setInterval(() => {}, 1e9)' <別の配置>/dist/app/daemon/index.js` を起こし、その PID と、S4 と同じく数の部分だけを変えた開始時刻で書く。S3 と同じ `ok:` 行で 0（実測 E3a・E3b） | 生死を `ps` の表示の部分一致で決める（その変異だと daemon として比べ、NG になる） |
| S9 | 同じファイル「fails when the daemon's start time cannot be verified」 | 生きている偽の daemon の PID と、書式の分からない開始時刻（例 `not-a-start-time`）で書く。`NG: cannot verify daemon PID` で 1（実測 E3c） | 照合できない記録を不在や古い記録として扱う（設計の最初の版の規則。実測 E3e） |
| S10 | 同じファイル「fails when the old install directory was replaced by a link to this install」 | 旧配置 `takt-custom-aaa` の偽の daemon を起こし、`cliPath` にその実パスを書く。`--root` は `takt-custom-bbb` を指すリンク。旧配置のディレクトリを別名に移し、同じ名前で `takt-custom-bbb` へのリンクを置く。`expected` の NG で 1（実測 E4d） | 記録側の `cliPath` を引き直して比べる |
| S11 | 同じファイル「fails when only the daemon's program file was removed」 | S1 の偽の daemon を起こした後に、`dist/app/daemon/index.js` だけを消す（親は残す）。`which no longer exists` の NG で 1 | 親のディレクトリの有無だけを見る（最初の版の `real_file` は親があれば文字列を返す。実測 E4e） |
| S12 | 同じファイル「fails when the expected install has no daemon program」 | S2 と同じ正常な daemon を起こした後に、`--root` の配置の `dist/app/daemon/index.js` を消す。`does not exist` の NG で 1 | 期待側の対象のファイルの有無を見ない |
| S13 | 同じファイル「reports no daemon and the verified daemon on different lines, and a daemon started after an absent check fails the next check」 | 記録が無い状態で流し、`ok: no daemon is running (<file> is absent)` があり、`ok: daemon PID` の行が無い（0）。続けて S1 の別配置の偽の daemon を起こして記録を書き、もう一度流すと NG で 1（実測 E5b の順） | 不在と期待の版を確かめたことを同じ行で出す・不在を NG にする |

H1〜H3 は、直す前は偽の npm の `takt` が記録されて落ちる。S1・S5〜S7・S9〜S12 は、直す前は4番目が無いので `NG:` の行が無く、終了コード 0 で落ちる。S2・S3・S4・S8・S13 は、直す前も終了コード 0 だが、4番目の行が無いので落ちる。S1〜S13 は、既存の `run()` の `env` に `TAKT_CONFIG_DIR` を足せるようにする。

足さない試験：

- prepare が `PATH` を出力したとき、system step のコマンドと終了フックが prepare の `takt` を使うことを固定する試験（読みの重2の確かめ方）。prepare のコードは変えず、prepare の `PATH` が勝つことは設計で決めた例外として書くだけなので、守る変更が無い。
- 検査の途中で記録が入れ替わる場合（2 (b) の 4）。2回の読みの間に確実に入れ替える手段が試験に無く、時間に頼る試験になるため。

## 5. 本番の直し（muse が書く）

| # | ファイル | 関数・箇所 | 中身 |
|---|---|---|---|
| M1 | `src/shared/utils/own-bin-path.ts`（新規） | `ownBinDirectory()`、`ownBinPathEntries(platform = process.platform, directory = ownBinDirectory())`、`prependPathEntries(pathValue: string, entries: readonly string[], platform = process.platform)`、`putOwnBinFirstOnProcessPath(env: NodeJS.ProcessEnv = process.env, entries = ownBinPathEntries())` | 2 (a) の規則どおり。`ownBinDirectory` は `fileURLToPath(new URL('../../../bin', import.meta.url))`。`ownBinPathEntries` は `win32` か、`directory` が `:` を含むとき `[]`、それ以外は `[directory]`。`prependPathEntries` は `entries` が空なら `pathValue` を返す。それ以外は、`entries` の重複を除いた列の後ろに、`pathValue`（空文字なら項目なし）を区切りで分けた列から `entries` と同じ文字列を除いたものを続けて、区切りでつなぐ。`putOwnBinFirstOnProcessPath` は `entries` が空か、`env.PATH` が `undefined` か `''` なら何もしない。それ以外は `env.PATH = prependPathEntries(env.PATH, entries)`。同期の fs を使わない |
| M2 | `src/app/daemon/index.ts` | `await runDaemon(...)` の前 | `putOwnBinFirstOnProcessPath()` を呼ぶ |
| M3 | `src/app/mcp/index.ts` | `if (isDirectEntrypoint(import.meta.url))` の中の先頭 | 同上。モジュールの最上位では呼ばない |
| M4 | `src/app/cli/index.ts` | 即時実行の非同期関数の最初の文の前 | 同上 |
| M5 | `src/infra/claude/options-builder.ts` | `buildSdkEnv` の 44-53行 | 先頭に置く項目の列 `prependedEntries` を `[process.execPath ? dirname(process.execPath) : undefined]` から `[...ownBinPathEntries(), process.execPath ? dirname(process.execPath) : undefined]` に変える。それ以外（空の項目と重複を除く `Set`、`delimiter`、代入の条件）は変えない |
| M6 | `scripts/check-takt-runtime.sh` | 3番目の確認の後、`exit $failed` の前。冒頭のコメントと `usage()` の表示の範囲 | 2 (b) の 1〜8 のとおり。文言も 2 (b) のとおり。node の部分は2番目の確認と同じく `node --input-type=module -e '...' "$root_real" "$config_dir"` の形にし（`$config_dir` は `${TAKT_CONFIG_DIR:-$HOME/.takt}`）、引数で渡す（シェルの文字列に値を埋め込まない）。`observeProcess` に渡す `IoOptions` は `{ signal: new AbortController().signal, timeoutMs: 5000 }` |

muse への頼みの文には、「設計の規則に当たる判断が要ったら、足さずに頼んだボットへ返す」と「テストのファイルを書き換えない、弱めない、消さない」をそのまま入れる。

## 6. 利用者向けの文書の文案（Opus が書く）

英語・日本語・中国語の3つがあるのは `docs/cli-reference*.md` と `docs/configuration*.md` である。`task_finish_hook` の節は英語と日本語だけにあり、中国語の版には無い。`docs/shared-takt-switch.md` はフォークだけの日本語の文書である。

1. `docs/cli-reference.md`・`.ja.md`・`.zh-CN.md` の daemon の段落（英語は 123行の「A command that needs the daemon reuses ...」、日本語は 124行）の後に、1段落を足す。

   > 日本語：`takt`、`takt-mcp`、daemon は、起動したときに、自分の `PATH` の先頭へ、動いている TAKT のインストールの `bin` ディレクトリを置きます。起動するコマンドはこの `PATH` を受け継ぐので、タスクのエージェントや終了フックが名前で `takt` を呼ぶと、`PATH` に別の `takt` があっても、動いている TAKT と同じインストールが起動します。シンボリックリンクから起動したときは、リンク先のディレクトリの `bin` を置きます。`PATH` のほかの項目は、順番も空の項目もそのまま残します。Windows、`PATH` が未設定か空のとき、インストールの場所に `:` を含むときは置きません。MCP サーバーの設定の `env.PATH` と、ワークフローの `runtime.prepare` のスクリプトが出力した `PATH` は、そのまま使います。ただし Claude Code に渡す `PATH` には、その場合も先頭にこの `bin` と Node.js のディレクトリを置きます（Windows では、今までどおり Node.js のディレクトリだけです）。すでに動いている daemon には、起動し直すまで反映されません。

   > English: When `takt`, `takt-mcp`, or the daemon starts, it puts the `bin` directory of the running TAKT installation at the front of its own `PATH`. The commands it starts inherit this `PATH`, so when a task's agent or a finish hook runs `takt` by name, it starts the same installation as the running TAKT, even if another `takt` is on `PATH`. When TAKT was started through a symbolic link, the `bin` directory of the link's target is used. The other entries of `PATH` stay as they are, including their order and any empty entries. Nothing is added on Windows, when `PATH` is unset or empty, or when the installation path contains `:`. A `PATH` set in an MCP server's `env.PATH`, or printed by a workflow's `runtime.prepare` script, is used as it is, except that the `PATH` passed to Claude Code still starts with this `bin` directory and the Node.js directory (on Windows, only the Node.js directory, as before). A daemon that is already running picks up the change only after it is restarted.

   > 中文：`takt`、`takt-mcp` 和 daemon 启动时，会把正在运行的 TAKT 安装目录中的 `bin` 目录放在自身 `PATH` 的最前面。它们启动的命令会继承这个 `PATH`，因此任务中的 agent 或结束钩子按名称调用 `takt` 时，即使 `PATH` 中有其他 `takt`，也会启动与正在运行的 TAKT 相同的安装。通过符号链接启动时，使用链接目标目录中的 `bin`。`PATH` 中的其他条目保持原样，包括顺序和空条目。在 Windows 上、`PATH` 未设置或为空时、安装路径包含 `:` 时，不做此处理。MCP 服务器配置中的 `env.PATH`，以及工作流 `runtime.prepare` 脚本输出的 `PATH`，会按原样使用；但传给 Claude Code 的 `PATH` 仍会以这个 `bin` 目录和 Node.js 目录开头（在 Windows 上与以前一样，只有 Node.js 目录）。已经在运行的 daemon 需要重启后才会生效。

2. `docs/configuration.md` と `.ja.md` の終了フックの「渡す環境変数」の項（英語は 586行、日本語は 582行）に、1文を足す（中国語の版にはこの節が無い）。

   > 日本語：`PATH` の先頭は、動いている TAKT の `bin` ディレクトリです。ワークフローの `runtime.prepare` が `PATH` を出力したときはその `PATH` で、Windows と、TAKT の `PATH` が未設定か空のときは先頭に置きません。

   > English: `PATH` starts with the `bin` directory of the running TAKT installation. When a workflow's `runtime.prepare` printed a `PATH`, that `PATH` is passed instead, and nothing is added on Windows or when TAKT's own `PATH` is unset or empty.

3. `docs/shared-takt-switch.md` の「run の前の確認」の「次の3つ」を「次の4つ」にし、4番目を足す。案：

   > 4. 動いている daemon が、共有 TAKT から起動したものであること。`~/.takt/daemon.json`（`TAKT_CONFIG_DIR` があればその下）の記録を TAKT と同じ規則で読み、記録の PID と開始時刻が今のプロセスと合うかを確かめてから、記録した `cliPath` を、リンクを解決した `~/local/takt-custom/dist/app/daemon/index.js` と比べます。結果の行は3つに分かれます。`ok: daemon PID <pid> runs ...` は、共有 TAKT の daemon が動いていることを確かめた行です。`ok: no daemon is running (...)` は、その時点で daemon が無い（記録が無い、記録の daemon が終わっている）ことしか言いません。記録が読めない・照合できない・別の配置の daemon が動いているときは `NG:` です。フォークと npm の版はどちらも `0.77.0` を名乗るので、版の番号では比べません。どの行も確認した時点の状態で、その後に別の版の daemon が起きることは防げません。

   同じ文書の「共有 TAKT を更新したとき」の「3つとも `ok:`」も「4つとも `ok:`」に直し、「終了フックを使うプロジェクトでは、4番目が `ok: daemon PID` の行であることまで確かめます」と1文足す。「プロジェクトで共有 TAKT を使うように固定する」の節には、次の段落を足す。

   > npm で入れた `takt` 0.77.0 の `takt manager`・`takt director` や、名前で起きた `takt-mcp` が daemon を要る操作をすると、共有 TAKT の daemon がどうなるかは `daemon.json` の記録で決まります。`takt daemon --resident` で起動していない daemon（manager や `takt-mcp` が自動で起動したもの）は止められ、npm の版の daemon に置き換わります。`takt daemon --resident` で起動した daemon は止まらず、npm の版の操作がエラーで終わります。置き換わった後は、`task_finish_hook` のあるプロジェクトのタスクが失敗します。npm の版の `takt` が `PATH` で先に見つかるシェルから、これらのコマンドを起動しないでください。

## 7. 上流 nrslib/takt の同じ経路

同じ抜けがある（記録だけで、上流へは何もしない）。上流の `main`（`1b1e6bb7c`、2026-11-28）でも、`ensureDaemon` は `buildChildProcessEnv()` で起こした側の `PATH` を渡し（`src/features/daemon/lifecycle.ts:89-93`）、daemon のエントリーポイント（`src/app/daemon/index.ts`）は `PATH` に触れない。`options-builder` が node のディレクトリだけを先頭に置くのも同じである。上流の `main` は `--resident` の daemon を止めない形になっていて、記録の schema も `resident` を受け付ける。npm の 0.77.0 にはまだ入っていない。

## 8. takt-dash中将に渡す、キーを戻す前の確認の手順

takt-dash が `task_finish_hook` のキーを戻す前に、次の4つを順に確かめる。どれも、確かめた時点の状態についての結果である。表の5・5'・7・8の起こし方（npm の版の `takt` が `PATH` で先に見つかる所からの起動）が残っていれば、後で daemon が置き換わることはありうる。混在した起動を将来にわたって防ぐことは、この手順では保証しない（「上げる点」の1番目・2番目）。

1. **対象のビルドに、フックの実装とこの直しが入っていること。** 共有 TAKT のフォークのチェックアウトで、次の2つが両方 `ok:` で終わること。`--contains` は1回に1つしか取らないので、2回流す。

   ```bash
   /path/to/takt/scripts/check-takt-runtime.sh --key task_finish_hook --repo /path/to/takt --contains b1acb58ac
   /path/to/takt/scripts/check-takt-runtime.sh --key task_finish_hook --repo /path/to/takt --contains <410 の直しのコミット>
   ```

   2本目が通るのは、muse の直し（M1〜M6）が統合ブランチに入り、共有 TAKT に配置された後である。

2. **takt-dash が使う起こし方を、実際の起動の仕方で起こし直すこと。** 直しは、起動したプロセスにしか効かない。配置の後に、古い版から起動した daemon と常駐のクライアントを閉じ、次の起こし方をそれぞれの起動元から起こし直す。
   - takt-mcp の HTTP（launchd の `com.ideoplus.taktdash-mcp-http-single`）。
   - 同じ設定ディレクトリ（`~/.takt`）を使う stdio の takt-mcp（`.mcp.json` から起きる Claude Code のセッションなど）。表の3・4のように `env.PATH` を持たない設定も含める。
   - バッチの `takt run`（takt-dash の記録では `cli/index.js run`）。
   - 共有 TAKT の daemon。`takt daemon stop` で止め、上の起こし方のどれかから起こすか、運用で決めた起動の仕方（`takt daemon --resident` など）で起こす。手順は `docs/shared-takt-switch.md` の「手順」の、常駐するコマンドを閉じる所と同じである。

3. **期待の版の daemon が動いていること。** 2 の後に、キーを使うプロジェクトで `check-takt-runtime.sh --key task_finish_hook` を流し、4番目が `ok: daemon PID <pid> runs <共有 TAKT の版のディレクトリ>/dist/app/daemon/index.js` であること。`ok: no daemon is running (...)` はこの条件を満たさない。その場合は、takt-dash が実際に使う経路（HTTP の takt-mcp の、daemon を要る道具など）で daemon を起こしてから、もう一度流す。

4. **キーを入れた隔離プロジェクトで、実際の経路から mock の1タスクを最後まで流し、フックの結果まで見ること。** 本番のプロジェクトとは別の、新しい git リポジトリを作る。takt-mcp の道具は、許したプロジェクトの根（既定は takt-mcp の作業ディレクトリ、`src/features/mcp/server.ts:176`）の外のディレクトリを `assertCwdAllowedByMcpRoot` で断るので、HTTP の takt-mcp で流すときは、その根の中に置く。`.takt/config.yaml` に次を書く。

   ```yaml
   provider: mock
   task_finish_hook:
     command: [/bin/sh, -c, 'command -v takt > "$TAKT_FINISH_PROJECT_DIR/which-takt"; echo "$TAKT_FINISH_STATUS" >> "$TAKT_FINISH_PROJECT_DIR/finished.log"']
   ```

   takt-dash が使う経路（HTTP の takt-mcp、stdio の takt-mcp、バッチの `takt run`）から、それぞれ1タスクを積んで最後まで流す。各回の後に、`finished.log` に `completed` が1行増え、`which-takt` が `<共有 TAKT の版のディレクトリ>/bin/takt` であることを見る。`which-takt` は、フックの子の中で `PATH` から `takt` を探した結果だけを書くので、環境変数を丸ごと出さずに済む。最後に 3 をもう一度流し、4番目の行の PID が 3 と同じであることを見る（途中で daemon が置き換わっていない）。

## 上げる点

1. **daemon の置き換わりは直し (a) で防げない。** npm の 0.77.0 の `takt manager`・`takt director` か、名前で起きた npm の `takt-mcp` の daemon を要る道具（1章の一覧）が1回あれば、共有 TAKT の daemon が `resident` で無いときは止まり、0.77.0 の daemon に替わる。takt-dash がキーを戻す条件は、8章の4つにした。最初の版は「`--resident` でも止める」と書いていたが、実測で誤りだった（E1c〜E1e）。
2. **daemon の取り合いを止める直しは、別の件にした。** フォークの版から npm の版の daemon を見分けて止めない、などの直しは daemon の置き換えの規則を変えるので、Quint で書いてから別の項目で扱うのがよい。同じ設定ディレクトリに旧版のクライアントを残したままキーを戻すなら、`PATH` を変えても所有の規則の衝突は残る。運用で全ての起動元を固定できるか、daemon を分けることが、別件にできる条件である。
3. **共有 TAKT の daemon を `takt daemon --resident` で起こす運用は、置き換わりを止める。** npm の 0.77.0 は `resident: true` の記録を読めずに失敗するので（E1c〜E1e）、黙って置き換わる代わりに、npm の版の操作がエラーで見える。ただしこれは 0.77.0 の strict schema による偶然の振る舞いで、npm の版が上流の `resident` の扱いを取り込めば変わる。フォークの別の配置の manager もエラーで止まるので、版を切り替えるときは `takt daemon stop` が要る。採るかは takt-dash中将の判断になる。
4. **CLI のエントリーポイントも範囲に入れた。** 頼みは daemon と takt-mcp だったが、`takt run` を絶対パスで起こしたときも同じ子の取り違えが起きるため。CLI 全体の `PATH` が変わるが、変わるのは先頭の1項目だけで、空の項目と未設定の `PATH` は今のまま残すので、それらに頼る既存の使い方は壊さない。`takt-acp` は入れていない。
5. **自分の bin は、リンクではなく版のディレクトリを指す。** 共有 TAKT では `~/local/takt-custom-<SHA>/bin` になる。リンクを張り替えても、古い daemon の子は古い版の `takt` を呼ぶ。daemon 自身が古い版なので、そろっている方を選んだ。ロールバックや容量の整理で旧配置を先に消すと、旧 daemon の子の名前の解決は後ろの項目（npm など）に落ちうる。旧 daemon とそのターンが終わるまで、旧配置を残す運用が要る。
6. **空の `PATH` の項目は残す。** 最初の版は除いていたが、作業ディレクトリのコマンドを名前で呼ぶ使い方を壊すので、やめた（E6c）。Claude SDK の子だけは、今と同じく空の項目を除く（今の動きを変えない）。
7. **同じパスのまま中身を上書きする配置は、4番目の確認で見分けられない。** 共有 TAKT は版ごとにディレクトリを作るので、今の運用では起きない。見分けるなら、daemon が起動時に記録するビルドの識別子が要る。`daemon.json` の中身を変えることになるので、今回は入れていない。
8. **prepare の `PATH` は、Claude SDK の子以外では TAKT の先頭より優先する。** 読みの推しどおり、prepare の優先を保ち、保証の例外として文案にも書いた。prepare を使うワークフローで同じ版の `takt` を確実に使わせたいなら、prepare のスクリプトが元の `PATH` の後ろに足す形で出力する必要がある。
9. **表の3・4の起こし方は、直し (a) の反映前でも設定で直せる。** takt-dash の2つの作業ツリーの `.mcp.json` と、`modern-ddd-book` のボットの `state/taktmcp.mjs` に、`env.PATH` の先頭の共有 TAKT が無い。ただし設定を変えても、起動済みの stdio のプロセスと、それらが起こした daemon の `PATH` は変わらない。変えた起動元の起こし直しと、共有 daemon を誰がいつ起こし直すかがそろうまで、直ったとは扱えない。直すかは各中将の判断になる。

## 確かめていないこと

- フォークの版の daemon は動かしていない。実測は npm の 0.77.0 の `dist` と、偽の配置と、現行の `check-takt-runtime.sh` で行った。フォークの記録の読み方と照合は、npm の同名の関数（`resident` の扱いを除いて同じ書き方）で代わりに動かした。表のフォークの欄はコードを読んだだけである。
- npm 0.77.0 は `ensureDaemon()` と前景の daemon を直接呼んで確かめた。`takt manager` を TTY から起こす道は流していない。
- 2 (b) の 4番目は、最初の版の規則を写した試作（scratch だけに置いた）で E5b を確かめただけで、この版の規則（Node で `observeProcess` を使う形）はまだ書かれていない。
- Linux と Windows。Linux の `observeProcess` は `/proc` を読むので `ps` の表示幅には頼らないが、実機では流していない。
- エージェントのシェルが `PATH` を組み直すか。Claude Code の Bash の道具が、ログインシェルの設定から `PATH` を作り直すかは確かめていない。`~/.zshenv` は読んだだけで、実際の `HOME` でシェルを起こしてはいない。
- 外部の SDK（Codex の内側のコマンドの解決、Pi、DeepSeek、opencode）が子の `PATH` をどう扱うか。
- 起こし方の表は、`~/orca/workspaces/*/*` の `.mcp.json`、`~/Library/LaunchAgents` の plist、ボットの家の `state/taktmcp.mjs` を読んだ範囲である。ほかの場所の MCP の設定（各エージェントのユーザー設定など）に、名前で書いた `takt-mcp` があるかは調べきれていない。
- 共有 TAKT の daemon が今 `resident` で動いているか。11-26 に 0.77.0 の daemon を起こしたのが、どの起こし方だったか。
- takt-dash の backend のコードが、設定の `mcpServers` とは別の形で takt-mcp を起こすか。
- red の試験は書いておらず、流していない（Sonnet の仕事）。作業ツリーに `dist` と `node_modules` が無い。
- 実測の道具は scratchpad にだけあり、リポジトリには入れていない。消えたら付録 A の入力から組み直す。
- この文書の日本語は natural-japanese の lint と calques だけを流した。段落ごとの書き出しと `newfacts.py` は流していない。
- npm 0.77.0 の例外の文言は、ZodError の `code`（`unrecognized_keys`）とキー（`resident`）だけを見た。`message` の文字列は出していない。

## 付録 A　実測の入力と結果（2026-11-29、macOS）

場所は scratchpad の下に試験ごとに作った `runs/<名前>/{home,config}`。子に渡した env は `HOME`（隔離した場所）、`TAKT_CONFIG_DIR`（隔離した場所）、`PATH`（node のディレクトリと `/usr/bin:/bin`）、`LANG=C`、`TMPDIR` だけで、`config.yaml` は `provider: mock`。npm 0.77.0 は mise の `npm-takt/0.77.0` の配置済みの `dist`（以下 `<npm>`）を直接読み込んだ。偽の daemon は `<配置>/dist/app/daemon/index.js` に `setInterval(() => {}, 1e9)` を置いたもので、`process.execPath` で起こした。記録の開始時刻は `<npm>/dist/infra/daemon/process.js` の `readProcessOwner` で読んだ。最後に、自分が起こしたプロセスが残っていないことを確かめた（0件）。`PATH` の値や環境変数は出していない。

| # | 入力 | 結果 |
|---|---|---|
| E1a | 記録が無い設定で `<npm>` の `ensureDaemon()` | 解決し、`daemon.json` に npm の PID・`cliPath`（`<npm>/dist/app/daemon/index.js`）。`resident` 無し。`stopDaemon()` で止まった |
| E1b | `resident` 無しの記録で、別配置の偽の daemon が動いている。`ensureDaemon()` | 偽の daemon は SIGTERM で終わり、別の PID で npm の daemon が登録された。`stopDaemon()` で止まった |
| E1b（1回目） | 同上。ただし試験の道具が `spawnSync` で待っていた | `Daemon did not stop`。止めた偽の子を道具が reap できず、ゾンビとして生きて見えた。道具の不備で、上の行が直した後の結果 |
| E1c | `resident: true` の記録で、偽の daemon が動いている。`ensureDaemon()` | `unrecognized_keys`（`resident`）の例外。偽の daemon は生きていて、記録は1字も変わらない |
| E1d | `resident: true` の記録で、PID は終わっている。`ensureDaemon()` | 同じ例外。記録は変わらない |
| E1e | E1c と同じ状態で `node <npm>/dist/app/daemon/index.js`（前景の daemon） | 終了コード 1。`owner.js:15` の `DaemonOwnerSchema.parse` の例外。偽の daemon と記録はそのまま |
| E1f | `resident` 無しの記録で、PID は終わっている。`ensureDaemon()` | 解決し、npm の daemon が登録された |
| E1g | `<npm>` の `ProjectConfigSchema.safeParse({ task_finish_hook: { command: ['/bin/true'] } })` | 拒否（`unrecognized_keys task_finish_hook`） |
| E1h | 記録が無い設定で前景の daemon | 前景の子の PID で登録され、動き続けた。`stopDaemon()` で終了コード 0 で終わった |
| E1i | `resident` 無しの記録で、別配置の偽の daemon が動いている。前景の daemon | 終了コード 0、標準エラーは空。偽の daemon と記録はそのまま |
| E3a | `node -e 'setInterval(...)' /not/a/daemon/dist/app/daemon/index.js` を起こし、`ps -ww -p <pid> -o command=` | `.../node -e setInterval(() => {}, 1e9) /not/a/daemon/dist/app/daemon/index.js`。最初の版の `case *dist/app/daemon/index.js*` に一致した |
| E3b | 生きた偽の daemon に、本当の開始時刻と、100秒ずらした開始時刻で `observeProcess` | 一致は `alive`、ずらすと `dead`。最初の版の `ps` の照合は、どちらも daemon と判定する |
| E3c | 生きた PID と開始時刻 `garbage` で `observeProcess` | `unknown`（`Unrecognized process identity format`） |
| E3d | 引数 `[<runs>/e3/a b/dist/app/daemon/index.js]` と `[-e ..., <runs>/e3/a, b/dist/app/daemon/index.js]` の2つを起こし、`ps` | どちらも `... <runs>/e3/a b/dist/app/daemon/index.js` で終わり、引数の境目は表示から分からない |
| E3e | 終了コード 1 を返す偽の `ps` を `PATH` に置き、最初の版の4番目の規則を生きた偽の daemon の PID で | `ok: no daemon is running (names PID ..., which is not a TAKT daemon)` |
| E4a | `takt-custom -> takt-custom-aaa` のリンクの場所で、`import.meta.url` を出す偽の daemon を起こす | `import.meta.url` は `takt-custom-aaa/...`（実パス）、`ps` はリンクの文字列 `takt-custom/...` |
| E4b | 同じものを `--preserve-symlinks-main --preserve-symlinks` で | `import.meta.url` はリンクの文字列 `takt-custom/...` |
| E4c | E4a の後にリンクを `takt-custom-bbb` へ張り替え、`ps` の文字列を `realpath` | `takt-custom-bbb/...`。動いている子は旧配置のコードのまま生きている |
| E4d | 記録 `cliPath` = `takt-custom-aaa/dist/app/daemon/index.js`（実パス）。`takt-custom-aaa` を別名に移し、同じ名前で `takt-custom-bbb` へのリンクを置く。`--root` は `takt-custom`（`bbb` を指す） | 今の `real_file`（`scripts/check-takt-runtime.sh:45-56`）で記録を引き直すと `takt-custom-bbb/...` になり、`--root` の実体と同じと判定した。記録を引き直さない比較は違うと判定した。旧 daemon の子は生きている |
| E4e | `real_file <runs>/e4/takt-custom-bbb/dist/app/daemon/missing.js` | 終了コード 0 で、その文字列を返した（最後のファイルが無くても、親があれば通る） |
| E5a | 前の3つの確認が通る偽の `--root` と、別配置の偽の daemon の記録で、今の `check-takt-runtime.sh --root <偽>` | 終了コード 0、出力は `ok:` の3行だけで、daemon の行は無い |
| E5b | 最初の版の4番目を写した試作を、記録が無い状態で → `<npm>` の `ensureDaemon()` → 試作をもう一度 | 1回目は `ok: no daemon is running (.../daemon.json is absent)` で 0。npm の daemon が起き、2回目は `NG: daemon PID ... runs <npm>/dist/app/daemon/index.js` で 1。`stopDaemon()` で止めた |
| E6a | `PATH` の無い env で、Node の `spawnSync('sed')` と `spawnSync('sh')` | どちらも起動した（OS の既定の探索） |
| E6b | `PATH` を偽の自分の bin だけにして同じ | どちらも `ENOENT` |
| E6c | 作業ディレクトリに実行ファイル `cwdtool` を置き、`PATH=":/usr/bin:/bin"` と `PATH="/usr/bin:/bin"` で `/bin/sh -c cwdtool` | 前者は見つかり（終了コード 0）、後者は 127 |

使った道具は scratchpad の `exp410/tools/run.mjs`（E1a〜E1g、E3、E4、E5）と `run2.mjs`（E1h、E1i、E6）で、リポジトリには入れていない。

## 付録 B　敵対的な読みの指摘の扱い

| 指摘 | 扱い | 直した所 |
|---|---|---|
| 重1　npm 0.77.0 は `resident: true` の記録で止まる | 直した。実測（E1a〜E1i）で記録の状態ごとの表を作り、表の5・5'・7・8と結論・上げる点・文案を直した。11-26 から言えることを絞った | 結論、1章「daemon を取り合う規則」「起こし方ごとに」、6章の3、上げる点1・3 |
| 重2　`runtime.prepare` が `PATH` を上書きする | 直した。前提は変えず、prepare の優先を保つ例外として書いた。Claude SDK の子は今と同じく prepare より前に置く例外にした。試験は足さない（理由は4章） | 1章、2 (a) の Claude SDK、2 (c)、6章の1・2、上げる点8 |
| 重3　`ps` の部分一致 | 直した。4番目の生死の判定を、TAKT の `readDaemonOwner` と `observeProcess` に置き換えた。観測不能と壊れた記録は NG、2回の読みで入れ替わりを見る | 2 (b)、不変条件、S8・S9 |
| 重4　`cliPath` を引き直す | 直した。記録側は引き直さず、期待側は対象のファイルの存在を確かめて実パス化する。リンクを保つオプションは NG に倒す | 2 (a) の bin の求め方、2 (b) の 5・6、S10〜S12 |
| 重5　`ok` でもキー復帰の条件はそろわない | 直した。不在の `ok` と確かめた `ok` を別の行にし、takt-dash中将に渡す手順を8章にまとめた | 2 (b) の 8 の後、8章、S13 |
| 中1　新規起動と再利用が混ざる | 直した。起こし方の表に、新しく起こしたときの `PATH` だと書き、daemon を要る操作の条件（TTY、早期の終了、auto-run の条件）と作成の道具を足した | 1章「daemon を要る操作」「起こし方ごとに」、上げる点9 |
| 中2　Windows と区切り文字の例外にも整理が入る | 直した。足す項目が無いときと `PATH` が未設定・空のときは何もしない。空の項目は残す。Claude SDK の Node のディレクトリの区切り文字は今の扱いのまま | 2 (a)、U1・U5、上げる点6 |
| 中3　Codex の2つの経路 | 直した。子の表と 2 (c) の例外に分けて書いた。ほかのプロバイダの env の作り方も表に足した。外部 SDK の内側は保証の外 | 1章の表、2 (c) |
| 中4　Node のリンク解決と配置の条件 | 直した。リンクを保つオプションは保証の外。`bin/takt` の存在は起動時に確かめず、検査の1番目と U3 で押さえる | 2 (a)、U3、上げる点5 |
| 中5　H の red は入口と副作用を確かめて成り立つ | 直した。H1〜H3 で、エントリーポイントを通ったことと副作用を先に確かめ、`command -v` のパスを記録する形にした | 4章の H1〜H3 と前置き |
| 中6　S の判定に反例が残る | 直した。前の3つの確認、本物の schema の fixture、開始時刻、観測不能、記録側のリンク、ファイルだけの消失、期待側の欠落、S7 の正常な HOME を足した | 4章の S1〜S13 |
| 中7　遠隔の資格情報 | 直した。通常の設定と独自の応答の境目を分けて書いた。独自の応答は 2 (c) の 1 に入れ、制限はしない | 1章、2 (c) |
| 軽1　試験の件数 | 直した。今は22件（U 6件、H 3件、S 13件） | 4章 |
| 軽2　macOS のパスの正規化 | 直した。期待値は実パス、リンクは入力だけ。落ちたときに実値を出す | 4章の前置き |
| 軽3　モジュールの最上位の説明 | 直した。「調べた経路では子を起こす時点で読む」とし、外部 SDK まで防げるとは書かない | 1章の冒頭 |
| 反対の読み1〜6 | 1・2 は上げる点1・2、3 は上げる点4、4 は上げる点5、5 は空の項目を残す形に変えた（上げる点6）、6 は上げる点9に入れた | 上げる点 |
