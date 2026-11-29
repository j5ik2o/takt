# daemon・takt-mcp・takt の子に、動いている TAKT の bin を PATH の先頭で渡す

対象：項目410（takt-dash の項目391・中将の項目331 の続き）。元の頼みは `~/.orca/bots/takt/memory/handoff/daemon-path-prepend.md`。枝 `j5ik2o/takt-410-daemon-path`、起点は `integration/takt-mcp` の先端 `4ad87f64e5c5db2247e6c727f3bea7d41a7e4fe9`。

## 結論

共有 TAKT の daemon が npm の takt 0.77.0 で動く道は2つあり、今回の直しで防げるのは片方だけである。

- **daemon の置き換わり（daemon そのものが 0.77.0 になる）**　npm の 0.77.0 の `takt` か `takt-mcp` が `PATH` から起き、daemon を要る操作をすると、動いているフォークの daemon を止めて自分の daemon を起こす。止める相手が `--resident` でも止める。以後、全プロジェクトのタスクを 0.77.0 が実行し、`task_finish_hook` のある `.takt/config.yaml` を読んで即失敗する。直し (a) は 0.77.0 のコードを変えられないので、この道を防げない。直し (b) の検査で見つけるだけになる。
- **子の取り違え（daemon はフォークだが、子が名前で 0.77.0 を呼ぶ）**　フォークの daemon は、起こした側の `PATH` をそのまま持つ。TAKT 自身の子（ターン用のプロセス、worker pool の project host、takt-mcp の内蔵の MCP）は `process.execPath` と自分のモジュールからの相対の場所で起きるので、必ずフォークのコードで動く。0.77.0 になるのは、`takt` を名前で探す子（エージェントのシェル、終了フック、system step のコマンド、wait command、名前で書いた MCP サーバー）だけである。直し (a) はこの道を塞ぐ。

takt-dash が `task_finish_hook` のキーを戻してよいかは、直し (a) の反映だけでは決まらない。daemon の置き換わりを起こす起こし方（下の表の5・5'・7）が残っていないことと、直し (b) の検査が `ok` になることも条件になる。この点は「上げる点」の1番目に置いた。

## 1. 今の動き

### 子はどこから PATH を継ぐか

daemon・takt-mcp・takt の CLI が起こす子を、起こす関数ごとに並べた。「継ぐ」は、起こす時点の `process.env` を丸ごと写して渡すことを指す。モジュールを読み込む時点で `PATH` を写し取っている所は無い（`src/` には、モジュールの最上位で `process.env` を読む所が無かった。`process.env.PATH` を直接読むのも、`deepseek-harness/npm-command.ts:54` の関数の中だけだった）。

| 起こす関数 | 場所 | 起こすもの | 渡す env | takt の実体 |
|---|---|---|---|---|
| `ensureDaemon` | `src/features/daemon/lifecycle.ts:89-93` | daemon（`process.execPath` + `daemonEntryPath()`） | `buildChildProcessEnv()`（`child-process-env.ts:24-38`、丸ごと写す）+ `TAKT_CONFIG_DIR` | 起こした側と同じ配置のコード |
| `runDaemonForeground` | `lifecycle.ts:122` | `takt daemon` の前景の daemon | `buildChildProcessEnv()` | 同上 |
| `TurnProcessHost` の `launch` | `src/features/daemon/turnProcessHost.ts:164-167` | ターン用のプロセス | `{ ...process.env, TAKT_CONFIG_DIR, Slack のトークンを消す }` | daemon と同じ配置 |
| `ProjectHost` | `src/infra/worker-pool/projectHost.ts:25-30` | worker pool の project host | `{ ...process.env, TAKT_CONFIG_DIR, NODE_OPTIONS, ... }` | daemon と同じ配置 |
| `createRemoteTaskExecutor` | `src/features/workerPool/remoteTaskExecutor.ts:25-29, 82-84` | 遠隔のタスクの子 | `takt worker` の起動時の `process.env`（`workerCommands.ts:29`）から CLI の場所の変数を消したもの + 資格情報 | `takt worker` と同じ配置 |
| `AsyncProcess.launch` / `AsyncCommand.run` | `src/infra/daemon/process.ts:103-104`、`src/infra/daemon/command.ts:14-15` | `ps`、`git`、`gh`（`watchers/pullRequests.ts:35-37` は `env: process.env`） | 呼び出し側が渡す `request.env` | 関係しない（takt を起こさない） |
| `startWaitCommand` | `src/features/daemon/waitCommandProcess.ts:23-27` | wait command（`shell: true`） | 指定なし＝`process.env` を継ぐ | **名前で探す** |
| `runBoundedCommand` | `src/shared/utils/bounded-command-runner.ts:7-18` | 終了フック（`taskFinishHook.ts:148`）、品質ゲートなどの固定コマンド | `buildCommandEnv`：`PATH` などの許可した変数だけ | **名前で探す** |
| `buildSdkEnv` | `src/infra/claude/options-builder.ts:44-53` | Claude SDK の子（Claude Code とそのシェル） | `process.env` + 先頭に `dirname(process.execPath)` | **名前で探す** |
| codex の起動 | `src/infra/codex/session-config.ts:35, 53-54, 74-77` | codex の CLI とそのシェル | `buildChildProcessEnv()` を元にし、シェルの `PATH` もそこから取る | **名前で探す** |
| opencode のサーバー | `src/infra/opencode/server-process.ts:141` | `opencode serve`（共有のプール）とそのシェル | `buildEnvWithNestedObservabilitySnapshot(process.env, ...)` | **名前で探す** |
| devin・kiro の起動 | `src/infra/devin/process.ts:39-40`、`src/infra/kiro/process.ts:19-20` | それぞれの CLI | `PATH` を含む許可リスト | **名前で探す** |
| `createTaskStateMcpServers` | `src/features/interactive/taskStateMcp.ts:23-29` | 内蔵の takt-mcp | `process.execPath` + 相対の場所 | 同じ配置 |
| `spawnCentralWorker` | `src/features/web-ui/central-worker-spawn.ts:262-272` | Web UI の中央のワーカー | `buildChildProcessEnv(process.env, { centralExecution: true })` | 同じ配置 |
| `loopAnalysis`、`updateCheck` | `src/features/tasks/execute/loopAnalysis.ts:103`、`src/app/cli/updateCheck.ts:37` | 解析・更新確認の子 | 継ぐ | 同じ配置 |

takt-mcp は、ゴールの中止で待機中のタスクの終了フックを自分のプロセスで流し、ゴールの再開で daemon を起こす（`src/features/mcp/goalExecutionOperations.ts:29-33`）。つまり takt-mcp の `PATH` は、終了フックと daemon の両方に渡る。

### 隔離した HOME で1回流して確かめた

隔離した `HOME` と `TAKT_CONFIG_DIR`（scratchpad の中）で、偽の `takt` を置いたディレクトリを `PATH` の先頭にして `ensureDaemon()` を呼んだ。使ったのは mise の npm の takt 0.77.0 の `dist`（この作業ツリーには `node_modules` が無いため）。`ps eww -p <daemon の PID>` で見た daemon の `PATH` は、呼んだ側の `PATH` と1字も違わなかった。`daemon.json` の `cliPath` は、npm の版のモジュールの実パス（`.../node_modules/.mise/takt@0.77.0_undici@8.13.1/node_modules/takt/dist/app/daemon/index.js`）だった。確かめた後に `stopDaemon()` で止め、プロセスが消えたことも見た。フォークの版の同じ箇所（`lifecycle.ts:89-93`）は 0.77.0 と同じ書き方なので、フォークでも同じになると読んだ。ただし、フォークの版は動かしていない。

### daemon を取り合う規則

daemon は `~/.takt/daemon.json`（正確には `TAKT_CONFIG_DIR` か `~/.takt` の実パス、`src/infra/daemon/ipcEndpoint.ts:8-11`）に1つだけ登録される。daemon を要る操作は、登録された daemon と自分を比べる。フォークの版も npm の版も `package.json` の版は `0.77.0` なので、比べて違いが出るのは `cliPath` だけである。

- フォークの版（`lifecycle.ts:29-32, 64-82`）は、`cliPath` が違えば止めて自分の daemon を起こす。相手が `--resident` なら止めずにエラーで終わる。
- npm の 0.77.0（`v0.77.0` の `src/features/daemon/lifecycle.ts:56-69`、配置済みの `dist/features/daemon/lifecycle.js:56, 72` も同じ）は、`cliPath` が違えば `--resident` でも止める。0.77.0 には `resident` の扱いが無い。

daemon を起こしたり置き換えたりする操作（`ensureDaemon` を呼ぶもの）は、フォークでも 0.77.0 でも次のとおりで、どちらも同じ場所から呼ぶ（0.77.0 は `v0.77.0` の同名のファイルで確かめた）。

- `takt manager` と `takt director`。会話の接続（`features/manager/conversationIpcClient.ts:205`、`features/director/runDirector.tsx:12`）で必ず呼ぶ。
- takt-mcp の道具のうち、ゴールの再開（`features/mcp/goalExecutionOperations.ts:32`）と、登録案の承認・取り下げ（`goalProposalOperations.ts:124`）。どちらも必ず呼ぶ。
- takt-mcp の道具のうち、タスクを積むもの（`goalOperations.ts:71`、`goalIntegrationOperations.ts:42`、`goalTaskRetryOperations.ts:138`、`server.ts:244`）と、manager の会話の中の操作（`conversationService.ts:343, 350, 384`、`conversationAnswers.ts:48`）。`ensureManagerRun`（`features/manager/autoRun.ts:35-40`）を通るので、そのプロジェクトで `manager.auto_run` が有効で、実行できる待機中のタスクがあるときだけ呼ぶ。

`takt daemon`（前景）は置き換えない。daemon が動いていれば `registerDaemonOwner` が登録を断り、新しい daemon はそのまま終わる（`runDaemon.ts:296-300`、0.77.0 は `runDaemon.ts:255`）。

### 起こし方ごとに、0.77.0 になるか

2026-11-29 の時点の設定を読んで判断した（`~/orca/workspaces/*/*/.mcp.json` の52件、`~/Library/LaunchAgents` の plist、ボットの家の `state/taktmcp.mjs`）。

| # | 起こし方 | 起きる takt-mcp・CLI | daemon | daemon の `PATH` の先頭 | 0.77.0 になるか |
|---|---|---|---|---|---|
| 1 | takt-mcp の HTTP（launchd の `com.ideoplus.taktdash-mcp-http-single`） | フォーク（node の絶対パスとフォークの `dist`） | フォーク | plist の `PATH`。11-26 から先頭が `~/local/takt-custom/bin` | ならない。plist の先頭を外すと子の取り違え |
| 2 | `.mcp.json` の stdio、`env.PATH` の先頭がフォーク（takt-dash の作業ツリー50件） | フォーク | フォーク | `~/local/takt-custom/bin:${PATH}` | ならない |
| 3 | `.mcp.json` の stdio、`env.PATH` 無し（`takt-dash/takt-abort-audit`、`takt-dash/takt-codex-routing-takt-dash`） | フォーク | フォーク | Claude Code の `PATH`（mise の shims が先なら npm） | 子の取り違え |
| 4 | ボットの家の `state/taktmcp.mjs` で env を渡さないもの（`modern-ddd-book`） | フォーク | フォーク | ボットの `PATH`（MCP SDK の `StdioClientTransport` は env を省くと `PATH` を継ぐ） | この takt-mcp が daemon を起こしたとき（上の一覧の操作）、子の取り違え |
| 5 | シェルで名前の `takt manager` / `takt director`（mise の `_.path` が `PATH` に入らないシェル） | npm 0.77.0 | npm 0.77.0 | 起こしたシェルの `PATH` | **daemon の置き換わり**。動いているフォークの daemon を止める |
| 5' | シェルで名前の `takt daemon`（同上） | npm 0.77.0 | daemon が無いときだけ npm 0.77.0 | 起こしたシェルの `PATH` | 動いている daemon は止めない。無ければ npm の daemon が登録され、その後にフォークの manager などが来ると置き換える |
| 6 | シェルで絶対パスの `~/local/takt-custom/bin/takt manager`（`PATH` は npm が先） | フォーク | フォーク | 起こしたシェルの `PATH` | 子の取り違え |
| 7 | MCP の設定に `command: "takt-mcp"` と名前で書いたもの | `PATH` しだい | `PATH` しだい | 同左 | npm が先なら**daemon の置き換わり**。今回読んだ範囲では見つからなかった |
| 8 | フォークの daemon が動かすタスクの中で、エージェントが名前の `takt` / `takt-mcp` を呼ぶ | `PATH` しだい | — | daemon の `PATH` | 子の取り違え。呼んだのが `takt manager` なら daemon の置き換わりにもつながる |
| 9 | takt-dash の backend（launchd、`PATH` にフォークが無い） | 本番の `~/local/takt-dash-app/taktdash.config.json` の `mcpServers` は HTTP の1件（`mac-mini`）だけで、各プロジェクトの `writeServer` もそれを指す。stdio の takt-mcp を起こす設定は無い | — | — | 設定の上では関係しない。backend のコードがほかの形で takt-mcp を起こすかは読んでいない |

2026-11-26 に takt-dash中将が見た「`daemon.json` の `cliPath` が mise の 0.77.0」は daemon の置き換わりの跡である（その PID はもう動いていなかった）。どの起こし方だったかは記録が無く、分からない。

## 2. 直し方

### (a) エントリーポイントで1回、自分の bin を PATH の先頭に置く

利用者や別のツールが直接起動する3つのエントリーポイントで、処理を始める前に `process.env.PATH` の先頭へ、動いている TAKT のパッケージの `bin` を置く。子はどれも起こす時点の `process.env` を継ぐので（上の表）、子を起こす関数ごとに足す必要は無い。エントリーポイントで1回にすれば、子を起こす関数が新しく増えても、足し忘れが起きない。

| エントリーポイント | 置く場所 |
|---|---|
| daemon（`src/app/daemon/index.ts`） | `await runDaemon(...)` の前 |
| takt-mcp（`src/app/mcp/index.ts`） | `if (isDirectEntrypoint(import.meta.url))` の中、`connectTaktMcpServerToHttp()` の前。試験がこのモジュールを読み込んだだけでは `PATH` を変えない |
| takt の CLI（`src/app/cli/index.ts`） | 即時実行の非同期関数の最初の文の前 |

CLI も入れたのは、`takt run` を絶対パスで起こしたときも同じ子の取り違えが起きるためである（takt-dash の記録では、バッチの `takt run` は `cli/index.js run`）。頼みの範囲（daemon と takt-mcp）より広いので、「上げる点」に置いた。ターン用のプロセスと project host のエントリーポイント（`src/app/daemon-turn/`、`src/app/worker-pool-project/`）には置かない。daemon から先頭を置き済みの `PATH` を継ぐためである。`takt-acp`（`src/app/acp/index.ts`）には置かない。共有 TAKT の使い方に現れず、確かめる試験も重いので、今回の範囲の外にした。

**自分の bin の求め方。** 新しいモジュール `src/shared/utils/own-bin-path.ts` の位置から `fileURLToPath(new URL('../../../bin', import.meta.url))` で求める。`dist/shared/utils/` からも `src/shared/utils/` からも、パッケージの根の `bin` になる。Node は起動したモジュールのシンボリックリンクを解決するので、共有 TAKT なら `~/local/takt-custom/bin` ではなく、その向き先の `~/local/takt-custom-<SHA>/bin` になる。daemon 自身のコードと、子が名前で呼ぶ `takt` が同じ版のディレクトリにそろうので、この形を採る。リンクを張り替えた後も、古い daemon の子は古い版の `takt` を呼ぶ。daemon を止めて起こし直すまで、これは daemon 自身と同じである。npm で入れた版なら `<prefix>/lib/node_modules/takt/bin` になる。そこにある `takt` は同じパッケージなので害は無い。`bin` に `takt` があるかは確かめない。daemon のコードは同期の fs を禁じられていて（`scripts/daemon-lint-rules.mjs`）、無いときも `PATH` の項目が1つ増えるだけで済む。

**重ねて足さない形。** 純粋な関数 `prependPathEntries(pathValue, entries, platform)` にする。

- 区切りは、`platform` が `win32` なら `;`、それ以外は `:`。
- 結果は `entries` を先頭に順に並べ、その後ろに元の `PATH` の空でない項目を元の順で並べ、同じ文字列は最初の1つだけ残したもの。`options-builder.ts:44-53` が今している `[...new Set([...先頭, ...元の項目])]` と同じ規則である。
- 元の `PATH` の空の項目（`a::b`、末尾の `:`）は除く。POSIX では空の項目は作業ディレクトリを意味するが、`options-builder` は今も除いているので、それに合わせた。
- 比べるのは文字列そのもの。末尾の `/` の有無、大文字と小文字、リンクの向き先はそろえない。そろえない分は重複が残るだけで、先頭に置く項目の位置は変わらない。
- `pathValue` が `undefined` か空文字で `entries` が空なら、`undefined` を返す（`PATH` を作らない）。
- 区切り文字（POSIX の `:`）を含む項目は `PATH` に書けないので、`ownBinPathEntries` はインストールの場所が区切り文字を含むとき空の配列を返す（`PATH` を変えない）。`prependPathEntries` 自体は渡された `entries` をそのまま使う。

このため、takt-mcp が先頭に置いた `PATH` を daemon が継いで、daemon がもう一度置いても、結果は変わらない。

**Windows では何もしない。** `bin/takt` は `#!/usr/bin/env node` の拡張子の無いファイルで、Windows の `PATHEXT` では名前で起動できない。npm が Windows で作る `takt.cmd` は prefix のディレクトリにあり、パッケージの中には無い。名前で起動できない場所を `PATH` に置かないため、`ownBinPathEntries('win32')` は空の配列を返し、エントリーポイントで呼ぶ関数は `PATH` を変えない。`options-builder` の Windows での `PATH` の扱いは今のまま変えない。

**Claude SDK の子。** `options-builder.ts:44-53` は `dirname(process.execPath)` を `PATH` の先頭に置く。エントリーポイントで自分の bin を置いても、その前に node のディレクトリが入る。node のディレクトリに `npm i -g` の `takt` があると、それが先に見つかる。そこで、ここも同じ関数で `[自分の bin, node のディレクトリ]` の順に置く。自分の bin には `node` が無いので、Claude Code が `#!/usr/bin/env node` で探す node は今と変わらない。既存の試験 `src/__tests__/claude-executor.test.ts:533` の「先頭が node のディレクトリ」は、「先頭が自分の bin、2番目が node のディレクトリ」に変わる（Sonnet が直す）。

### (b) check-takt-runtime.sh が、動いている daemon の実体を見る

4番目の確認を足す。ほかの3つと文言・終了コード（NG が1つでもあれば 1）の扱いはそろえる。

1. `daemon.json` の場所は `${TAKT_CONFIG_DIR:-$HOME/.takt}/daemon.json`。TAKT と同じ決め方にする。新しい引数は足さない。
2. ファイルが無ければ `ok: no daemon is running (<dir>/daemon.json is absent)`。
3. `node` で JSON を読み、`pid`（正の整数）と `cliPath`（空でない文字列）を取り出す。読めない・形が違うときは `NG: cannot read <dir>/daemon.json`。
4. その PID で daemon が動いているかは、`ps -ww -p "$pid" -o command=` の出力に、daemon の決まった末尾 `dist/app/daemon/index.js` が含まれるかで決める（`case "$cmd" in *dist/app/daemon/index.js*)`）。daemon は `node <daemon のファイル>` の形で起きるので（`lifecycle.ts:62, 91`、`122`）、動いていれば含まれる。`cliPath` の文字列そのものでは照合しない。起動の引数と記録した `cliPath` は、リンクの文字列と実パス（`docs/shared-takt-switch.md` の 30-34行）や、macOS の `/var` と `/private/var` のように食い違うことがあり、動いている daemon を「動いていない」と取り違えるからである。含まれなければ、プロセスが終わったか、その PID が別のプログラムに使い回されたかで、どちらも `daemon.json` が古いだけなので `ok: no daemon is running (<dir>/daemon.json names PID <pid>, which is not a TAKT daemon)` にする。11-26 の誤報（動いていない PID の `daemon.json` を見て 0.77.0 の daemon が動いていると判断した）を、この確認が繰り返さないための形である。`daemon.json` の `identity.startTime` は OS ごとの書式で、シェルで照合するには重いので使わない。
5. 動いているなら、記録した `cliPath` の実体（既存の `real_file`）と `$root/dist/app/daemon/index.js` の実体を比べる。同じなら `ok: daemon PID <pid> runs <cliPath> -> <root_real>/dist/app/daemon/index.js`。違えば `NG: daemon PID <pid> runs <cliPath> (<実体>), expected <root>/dist/app/daemon/index.js (<root_real>/dist/app/daemon/index.js)`。`cliPath` の親のディレクトリがもう無いときは `NG: daemon PID <pid> runs <cliPath>, which no longer exists`。
6. 版（`version`）は比べない。フォークも npm も `0.77.0` を名乗るためである。

この確認は daemon を止めない。止めるかは、確認を流した人が決める。冒頭のコメントの使い方の行（`sed -n '5,10p'` で表示する範囲）に4番目を書き足し、表示の範囲もそれに合わせる。

### (c) 子が自分で PATH を決めるときの優先順

強い順に次のとおり。TAKT は 2 を足すだけで、1 を書き換えない。

1. 子の側で明示した `PATH`。MCP サーバーの設定の `env.PATH`（`src/core/models/mcp-schemas.ts:15`。各プロバイダへそのまま渡す、例 `src/infra/providers/mcp/claude-sdk.ts:71`）、`[sh, -c, 'PATH=... cmd']` のようにコマンドの中で設定したもの、子のシェルの初期化ファイルが組み直すもの。
2. TAKT がエントリーポイントで先頭に置く、自分の bin。
3. 起こした側から継いだ `PATH`。

タスクやワークフローに子の env を指定する設定は、今のスキーマには無い（`src/core/models/` で `env` を持つのは MCP サーバーの設定だけ）。終了フックにも env の指定は無く、TAKT のプロセスの `PATH` を許可リストで渡す（`bounded-command-runner.ts:7-18`）ので、2 の先頭がそのまま届く。遠隔のタスクで、遠隔の資格情報（`remoteTaskExecutor.ts:77`）に `PATH` という名前が入っていれば、それが勝つ。資格情報の名前に `PATH` は想定していないので、扱わない。

1 のうち、子のシェルの初期化は TAKT の外である。オーナーの `~/.config/zsh/.zshenv` は、mise の shims が `PATH` に無いときだけ shims を先頭に足す（49-54行）。daemon の `PATH` に shims が無いと、非対話の `zsh -c` で shims が自分の bin より前に入り、`takt` が npm の版になる。これは直し (a) では防げない。

### 守る不変条件

- POSIX で、daemon・takt-mcp・takt の CLI が起こす子の `PATH` は、子の側で明示した場合（(c) の 1）を除き、動いている TAKT のパッケージの `bin` で始まる。その項目は `PATH` の中に1回だけある。
- 先頭に置いた後の残りの項目は、元の `PATH` の空でない項目の初出の順のままで、項目が消えたり増えたりしない（先頭に置いた項目を除く）。
- 先頭に置く処理を何回重ねても、1回のときと同じ `PATH` になる。
- Windows では `PATH` を変えない。
- 4番目の確認は、`daemon.json` が無い・古い（PID が終わった、別のプログラムに使い回された）ときに NG を出さない。動いている TAKT の daemon の実体が `--root` の実体と違うときは、必ず NG を出す。
- daemon の起動・置き換えの規則、`daemon.json` の中身、TAKT 自身の子（`process.execPath` で起こすもの）の起こし方は変わらない。

### 壊しうる入力

- `PATH`：未設定、空文字、区切りだけ（`:`）、空の項目（`a::b`、先頭・末尾の `:`）、重複、自分の bin がすでに途中にある、自分の bin と末尾の `/` だけ違う項目、とても長い `PATH`、Unicode や空白を含む項目。U1・U2 で押さえる。
- インストールの場所：区切り文字 `:` を含む（U3'）、空白・Unicode を含む、シンボリックリンク経由（共有 TAKT の形）、`bin` が無い配置。
- 重ね方：takt-mcp → daemon → ターン用のプロセスのように、置き済みの `PATH` を継いでもう一度置く（U2 の性質 (4)、H1）。
- `daemon.json`：無い、壊れた JSON、`pid` が整数でない・負、`cliPath` が空・空白を含む・glob の記号を含む、`cliPath` の親のディレクトリが消えた、PID が終わった、PID が別のプログラムに使い回された、起動の引数と `cliPath` の文字列が違う（リンクと実パス、`/var` と `/private/var`）、`TAKT_CONFIG_DIR` がある（S1〜S7）。
- 並行：検査の途中で daemon が終わる・入れ替わる。検査は1回読んだ時点の判断を出すだけで、正しさは次の実行で取り戻せるので、扱わない。

### 影響

- 公開 API：変わらない。新しいモジュールは内部のもので、CLI の引数も設定のキーも増えない。
- 保存データ：変わらない。`daemon.json` は読むだけ。
- 利用者に見える動き：子の `PATH` の先頭に1項目増え、空の項目が消える。`takt` を名前で呼ぶ子が、動いている TAKT と同じ版を起動するようになる。
- 守りの仕組み：`check-takt-runtime.sh` は、これまで `ok` だった場面（ほかの配置の daemon が動いている、`daemon.json` が読めない）で NG を出すようになる。厳しくなる方向だけで、緩めるものは無い。
- 上流：何もしない（7）。

## 3. 状態遷移に触れるか

触れない。daemon の起動・置き換え（`ensureDaemon` の分かれ道）も子の起動の順序も変えず、変えるのは各エントリーポイントで1回だけ行う環境変数の純粋な変換と、読むだけの検査だからである。npm の版とフォークの版が互いの daemon を止め合う動き（daemon の置き換わり）は、以前からある動きで、今回は変えない。これを直すには daemon の置き換えの規則を変えることになり、その時は Quint で書く（「上げる点」の2番目）。

## 4. red の試験（Sonnet が書く）

試験はどれも、`src/__tests__/test-setup.ts` が用意する隔離した設定の根と、試験ごとの一時の `HOME` の中で動かし、provider は `mock` にする。偽の npm の takt は、一時のディレクトリに置いた `#!/bin/sh` の `echo FAKE-NPM-TAKT "$@"` で作る。作り物の秘密は使わない（要るときは実行時に部品をつないで作る）。新しい試験のファイルは `tsconfig.tests.json` に足す。heavy の IT は `it-*.test.ts` の名前で `scripts/test-classification.mjs` の glob に入る。足したら `releaseVerificationWiring.test.ts` を単独で流し、heavy の IT は対象を指定して1回流す。heavy の IT は `dist` を読むので、先に `npm run build` が要る。

| # | ファイル・試験の名前 | 確かめること | 本番のどこを外すと落ちるか |
|---|---|---|---|
| U1 | `src/__tests__/own-bin-path.test.ts`「puts the entries first, once, and keeps the other non-empty segments in order」 | 固定例：`undefined`、`''`、`':'`、`'a::b:'`、先頭の項目が途中にある、同じ項目が2つある、末尾の `/` だけ違う項目は別に残る、`win32` は `;` で区切る、`entries` が空で `PATH` が空なら `undefined` | `prependPathEntries` が無い・重複を消さない・空の項目を残す |
| U2 | `src/__tests__/own-bin-path.pbt.test.ts`「prependPathEntries keeps the head, uniqueness, order and idempotence」 | fast-check で、区切り文字・空の項目・重複・`entries` の重なりを含む任意の `PATH` に対し、(1) 先頭が `entries`（重複を除いた順）(2) 全体に重複が無い (3) 残りは元の空でない項目の初出の順 (4) 2回かけても1回と同じ (5) 項目の集合は「元の空でない項目 ∪ entries」。除外なし | 同上。どの性質も1つずつ外した版で落ちる |
| U3 | `src/__tests__/own-bin-path.test.ts`「ownBinPathEntries names the package bin that holds bin/takt, and nothing on win32」 | POSIX では1件で、その場所に `takt` がある（リポジトリの `bin/takt`）。`'win32'` では空 | 相対の深さを間違える・Windows で何かを返す |
| U3' | 同じファイル「ownBinPathEntries returns nothing when the install path contains the PATH delimiter」 | `ownBinPathEntries('linux', '/tmp/a:b/bin')` が空の配列（M1 の引数の形） | 区切り文字の確かめが無い |
| U4 | `src/__tests__/claude-executor.test.ts` の既存の「現在の Node.js 実行ディレクトリを PATH の先頭に追加する」を直す | POSIX では `sdkOptions.env.PATH` の1番目が自分の bin、2番目が `dirname(process.execPath)`、どちらも1回だけ。win32 では今のまま1番目が `dirname(process.execPath)` | `options-builder.ts` を変えない（今の1番目は node のディレクトリ） |
| H1 | `src/__tests__/it-daemon-child-path.test.ts`「a daemon started from a PATH where another takt comes first gives its turn process this install's takt」 | `src/__tests__/helpers/manager-daemon-tui.ts` の `managerDaemonFixture` と同じ組み立てで、manager のプロセスの `PATH` を `[偽の npm の bin, dirname(process.execPath), /usr/bin, /bin]` にして会話を1回送る。preload（`NODE_OPTIONS` で daemon とターン用のプロセスまで届く）の `MockProvider` の呼び出しの中で、`/bin/sh -c 'command -v takt'` の結果と `PATH` の先頭を記録する。どちらもリポジトリの `bin`（`bin/takt`）であること | `src/app/daemon/index.ts` の呼び出し（manager は `runManager` を直接呼ぶので CLI のエントリーポイントを通らず、daemon のエントリーポイントだけを確かめる） |
| H2 | 同じファイル「takt-mcp over stdio runs a finish hook that resolves takt to this install」 | `src/__tests__/it-goal-mcp-stdio.test.ts` の組み立てで、`node dist/app/mcp/index.js` を偽の npm が先の `PATH` で起こす。待機中のタスクを持つゴールを `takt_abort_goal` で中止する。プロジェクトの `task_finish_hook` は `[/bin/sh, -c, 'command -v takt > "$TAKT_FINISH_PROJECT_DIR/which-takt"']`。`which-takt` の中身がリポジトリの `bin/takt` であること | `src/app/mcp/index.ts` の呼び出し |
| H3 | 同じファイル「takt run started from a PATH where another takt comes first runs the finish hook with this install's takt」 | `src/__tests__/it-claim-lock-release-run.test.ts` の組み立てで、`node dist/app/cli/index.js run` を偽の npm が先の `PATH` で起こす。待機中のタスク1件、`provider: mock`、H2 と同じ終了フック。`which-takt` がリポジトリの `bin/takt` であること | `src/app/cli/index.ts` の呼び出し |
| S1 | `src/__tests__/it-check-takt-runtime.test.ts`「fails and names the daemon's path when a daemon from another install is running」 | 一時の場所に別の配置 `npm-takt/dist/app/daemon/index.js`（中身は `setInterval(() => {}, 1e9)`）を作り、`process.execPath` でそれを起こす。`$HOME/.takt/daemon.json` に、その PID・`version: '0.77.0'`・その `cliPath` を書く。`PATH` は共有 TAKT のリンクの `bin`。`NG:` の行に `cliPath` が出て、終了コード 1。子は `afterEach` で止める | 4番目の確認が無い（今は終了コード 0） |
| S2 | 同じファイル「passes when the running daemon runs this install through the link」 | S1 と同じ作りで、偽の daemon をリンクの向き先の `dist/app/daemon/index.js` に置き、`cliPath` は実パス。`version` も S1 と同じ `0.77.0`。偽の daemon は**リンクの文字列の場所**（`<link>/dist/app/daemon/index.js`）で起こし、`daemon.json` の `cliPath` は実パスにする（起動の引数と記録が食い違う形）。出力に `ok: daemon PID <pid> runs` の行があり、終了コード 0 | 4番目が版で比べる・リンクを解決しない・`cliPath` の文字列でコマンドの行を照合する（最後の形だと「no daemon is running」の行で緑になるので、行の中身まで確かめる） |
| S3 | 同じファイル「passes when daemon.json names a process that has exited」 | 終わった子の PID で `daemon.json` を書く。出力に `ok: no daemon is running (` と `names PID <pid>, which is not a TAKT daemon` があり、0 | 4番目が PID の生死を見ない（見張り） |
| S4 | 同じファイル「passes when daemon.json's PID now runs another program」 | 試験のプロセス自身の PID（コマンドの行に `dist/app/daemon/index.js` を含まない）と別の配置の `cliPath` を書く。S3 と同じ `ok:` の行があり、0 | 4番目が `kill -0` だけで判断する（見張り） |
| S5 | 同じファイル「fails when daemon.json cannot be read」 | 壊れた JSON を置く。`NG: cannot read` で 1 | 4番目が無い |
| S6 | 同じファイル「fails when the running daemon's program directory no longer exists」 | S1 の偽の daemon を起こした後に、その配置のディレクトリを消す。`NG:` に `no longer exists` が出て 1 | 4番目が無い |
| S7 | 同じファイル「reads daemon.json from TAKT_CONFIG_DIR when it is set」 | S1 の `daemon.json` を `$HOME/.takt` ではなく `TAKT_CONFIG_DIR` の場所に置く。NG で 1 | 4番目が `TAKT_CONFIG_DIR` を見ない |

S1〜S7 は、既存の `run()` の `env` に `TAKT_CONFIG_DIR` を足せるようにする。`ps -ww` は macOS と Linux の両方で使える。H1〜H3 は、直す前は偽の npm の `takt` が記録されて落ちる。

## 5. 本番の直し（muse が書く）

| # | ファイル | 関数・箇所 | 中身 |
|---|---|---|---|
| M1 | `src/shared/utils/own-bin-path.ts`（新規） | `ownBinDirectory()`、`ownBinPathEntries(platform = process.platform, directory = ownBinDirectory())`、`prependPathEntries(pathValue, entries, platform = process.platform)`、`putOwnBinFirstOnProcessPath()` | 2 (a) の規則どおり。`ownBinPathEntries` は `win32` か、`directory` が区切り文字を含むとき空の配列を返す。`putOwnBinFirstOnProcessPath` は `process.env.PATH = prependPathEntries(process.env.PATH, ownBinPathEntries())` を、結果が `undefined` でないときだけ行う。同期の fs を使わない |
| M2 | `src/app/daemon/index.ts` | `await runDaemon(...)` の前 | `putOwnBinFirstOnProcessPath()` を呼ぶ |
| M3 | `src/app/mcp/index.ts` | `if (isDirectEntrypoint(import.meta.url))` の中の先頭 | 同上 |
| M4 | `src/app/cli/index.ts` | 即時実行の非同期関数の最初の文の前 | 同上 |
| M5 | `src/infra/claude/options-builder.ts` | `buildSdkEnv` の 44-53行 | `prependPathEntries(env.PATH, [...ownBinPathEntries(), dirname(process.execPath)])` に置き換える。結果が `undefined` なら `env.PATH` に代入しない |
| M6 | `scripts/check-takt-runtime.sh` | 3番目の確認の後、`exit $failed` の前。冒頭のコメントと `usage()` の表示の範囲 | 2 (b) の 1〜6 のとおり。文言も 2 (b) のとおり |

muse への頼みの文には、「設計の規則に当たる判断が要ったら、足さずに頼んだボットへ返す」と「テストのファイルを書き換えない、弱めない、消さない」をそのまま入れる。

## 6. 利用者向けの文書の文案（Opus が書く）

英語・日本語・中国語の3つがあるのは `docs/cli-reference*.md` と `docs/configuration*.md` である。`task_finish_hook` の節は英語と日本語だけにあり、中国語の版には無い。`docs/shared-takt-switch.md` はフォークだけの日本語の文書である。

1. `docs/cli-reference.md`・`.ja.md`・`.zh-CN.md` の daemon の段落（英語は 123行の「A command that needs the daemon reuses ...」）の後に、1段落を足す。

   > 日本語：`takt`、`takt-mcp`、daemon は、起こすコマンドの `PATH` の先頭に、動いている TAKT のインストールの `bin` ディレクトリを置きます。タスクのエージェントや終了フックが名前で `takt` を呼ぶと、`PATH` に別の版の `takt` があっても、動いている TAKT と同じ版が起動します。シンボリックリンクから起動したときは、リンク先のディレクトリの `bin` を置きます。Windows では置きません。

   > English: `takt`, `takt-mcp`, and the daemon put the `bin` directory of the running TAKT installation at the front of the `PATH` they pass to the commands they start. When a task's agent or a finish hook runs `takt` by name, it starts the same installation as the running TAKT, even if another `takt` is on `PATH`. When TAKT was started through a symbolic link, the `bin` directory of the link's target is used. This does not apply on Windows.

   > 中文：`takt`、`takt-mcp` 和 daemon 会把正在运行的 TAKT 安装目录中的 `bin` 目录放在其启动的命令的 `PATH` 最前面。任务中的 agent 或结束钩子按名称调用 `takt` 时，即使 `PATH` 中有其他版本的 `takt`，也会启动与正在运行的 TAKT 相同的安装。通过符号链接启动时，使用链接目标目录中的 `bin`。Windows 上不做此处理。

2. `docs/configuration.md` と `.ja.md` の終了フックの「渡す環境変数」の項に、1文を足す（中国語の版にはこの節が無い）。

   > 日本語：`PATH` の先頭は、動いている TAKT の `bin` ディレクトリです（Windows を除く）。

   > English: `PATH` starts with the `bin` directory of the running TAKT installation (except on Windows).

3. `docs/shared-takt-switch.md` の「run の前の確認」の「次の3つ」を「次の4つ」にし、4番目を足す。案：

   > 4. 動いている daemon が、共有 TAKT から起動したものであること。`~/.takt/daemon.json`（`TAKT_CONFIG_DIR` があればその下）の `cliPath` を、リンクを解決した後で `~/local/takt-custom/dist/app/daemon/index.js` と比べます。daemon が動いていないとき、`daemon.json` の PID のプロセスが daemon でなくなっているときは `ok:` です。フォークと npm の版はどちらも `0.77.0` を名乗るので、版の番号では比べません。

   同じ文書の「共有 TAKT を更新したとき」の「3つとも `ok:`」も「4つとも」に直す。npm の版の `takt manager` や `takt-mcp` を起こすと、動いている共有 TAKT の daemon が `--resident` でも止まり、npm の版の daemon に置き換わることも、「プロジェクトで共有 TAKT を使うように固定する」の節に1段落で足す。

## 7. 上流 nrslib/takt の同じ経路

同じ抜けがある（記録だけで、上流へは何もしない）。上流の `main`（`1b1e6bb7c`、2026-11-28）でも、`ensureDaemon` は `buildChildProcessEnv()` で起こした側の `PATH` を渡し（`src/features/daemon/lifecycle.ts:89-93`）、daemon のエントリーポイント（`src/app/daemon/index.ts`）は `PATH` に触れない。`options-builder` が node のディレクトリだけを先頭に置くのも同じである。上流の `main` は `--resident` の daemon を止めない形になっているが、npm の 0.77.0 にはまだ入っていない。

## 上げる点

1. **daemon の置き換わりは直し (a) で防げない。** npm の 0.77.0 の `takt manager`・`takt director` か、名前で起きた npm の `takt-mcp` の daemon を要る道具（ゴールの再開、登録案の承認・取り下げ、`manager.auto_run` のプロジェクトでタスクを積む操作など、1章の一覧）が1回あれば、共有 TAKT の daemon は `--resident` でも止まり、0.77.0 の daemon に替わる。takt-dash がキーを戻す条件に、(b) の検査が `ok` であることと、表の5・5'・7の起こし方を使わないことを入れるよう勧める。
2. **daemon の取り合いを止める直しは、別の件にした。** フォークの版から npm の版の daemon を見分けて止めない、などの直しは daemon の置き換えの規則を変えるので、Quint で書いてから別の項目で扱うのがよい。
3. **CLI のエントリーポイントも範囲に入れた。** 頼みは daemon と takt-mcp だったが、`takt run` を絶対パスで起こしたときも同じ子の取り違えが起きるため。`takt-acp` は入れていない。
4. **自分の bin は、リンクではなく版のディレクトリを指す。** 共有 TAKT では `~/local/takt-custom-<SHA>/bin` になる。リンクを張り替えても、古い daemon の子は古い版の `takt` を呼ぶ。daemon 自身が古い版なので、そろっている方を選んだ。
5. **空の `PATH` の項目を除く。** POSIX では作業ディレクトリを意味する項目が、daemon などの子の `PATH` から消える。今の `options-builder` と同じ扱いにした。
6. **表の3・4の起こし方は、直し (a) の反映前でも今すぐ直せる。** takt-dash の2つの作業ツリーの `.mcp.json` と、`modern-ddd-book` のボットの `state/taktmcp.mjs` に、`env.PATH` の先頭の共有 TAKT が無い。直すかは各中将の判断になる。

## 確かめていないこと

- フォークの版の daemon は動かしていない。実測は npm の 0.77.0 の `dist` で、フォークについては同じ書き方であることをコードで読んだだけである。
- エージェントのシェルが `PATH` を組み直すか。Claude Code の Bash の道具が、ログインシェルの設定から `PATH` を作り直すかは確かめていない。`~/.zshenv` は読んだだけで、実際の `HOME` でシェルを起こしてはいない。
- `ps -ww -o command=` が、Linux の CI でコマンドの行を切らずに返すか。
- 起こし方の表は、`~/orca/workspaces/*/*` の `.mcp.json`、`~/Library/LaunchAgents` の plist、ボットの家の `state/taktmcp.mjs` を読んだ範囲である。ほかの場所の MCP の設定（各エージェントのユーザー設定など）に、名前で書いた `takt-mcp` があるかは調べきれていない。
- 11-26 に 0.77.0 の daemon を起こしたのが、どの起こし方だったか。
- cursor・copilot・pi・deepseek-harness のプロバイダが子の env をどう作るかは、行まで読んでいない。`src/` に、モジュールの最上位で `PATH` を写し取る所が無いことだけを確かめた。
- takt-dash の backend のコードが、設定の `mcpServers` とは別の形で takt-mcp を起こすか。
