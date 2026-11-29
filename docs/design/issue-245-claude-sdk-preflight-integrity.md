# #245 の設計：claude-sdk の起動前の確認で、照合した CLI をそのまま起動し、照合の前に SDK を評価せず、中断の後に起動しない

- issue: https://github.com/j5ik2o/takt/issues/245
- 穴を入れた直し：https://github.com/j5ik2o/takt/pull/146 （`takt install claude-sdk` で入れた SDK の CLI を、起動前の確認でも見つける）。本家へのドラフトの準備では `7bee15afb`
- 材料：本家へのドラフト G1 を開く前の読み `~/.orca/bots/takt/memory/handoff/upstream-drafts/G1-146-read.md`、元帥の線での分け直し `reclassify-20261129.md` の G1 の節、Codex の敵対的な読み `~/.orca/bots/takt/memory/handoff/245-adversarial-read.md`（重2・中6・軽3）
- 木：統合ブランチ integration/takt-mcp の `8d76e36cf` をこの枝にマージした `a2371ed62`。最初の版は `274dbf02a` で書いた。この文書が引くファイル（`src/infra/claude/`、`src/infra/managed-providers/`、`managed/claude-sdk/`、`src/infra/providers/claude.ts`、`src/features/manager/conversationRuntime.ts`、`src/app/cli/commands.ts`）は2つの木のあいだで変わっていないので、行番号はどちらの木でも同じ。`scripts/test-classification.mjs` は7行増えたが、5 節で引く glob の行（`:1-7`）は同じ。本家の main は `1b1e6bb7c`
- Quint: `specs/quint/claude-sdk-preflight/`

## 結論

3つの穴は、どれも隔離した場所で再現した。3つとも重い。1 と 2 は、管理 SDK の照合という守りの仕組みを素通りする。3 は、中断を境に子のプロセスを生成しないという約束を破り、中断という守りの仕組みを素通りする。3 で確かめたのは子のプロセスが生成されることまでで、CLI が何かを処理することや、情報が漏れることは確かめていない。

この直しが守るのは、インストールのときに `.ready.json` に記録したファイル（claude-sdk では SDK の `package.json` とエントリー、CLI）の照合と、照合を終えてから起動・評価する順までである。照合の対象外の依存モジュールと、照合の後のファイルの書き換えは保証しない。同じ言い方を、エラーの文と G1 の本文にも入れる（2-2）。

直しは3つある。

1. 照合の側（`inspectManagedProvider`）が、ハッシュを取った CLI と SDK のエントリーの実パスを返す。起動前の確認はその CLI のパスを起動し、パッケージ解決をやめる。問い合わせ（`QueryExecutor`）は、CLI の明示の設定がなければ同じ CLI のパスを SDK に渡し、SDK は返ったエントリーのパスから読み込む。
2. 照合の途中で SDK を `import()` しない。必須の export の確認は、照合が通った後の読み込みに移す。インストールの最後と、`takt install` が入れ直しを省くかどうかの判断と、問い合わせなどでの読み込みの3か所で行う。
3. CLI を起動する直前に、もう一度 `throwIfAborted()` を呼ぶ。

問い合わせの側にも、中断済みかを確かめる前に `query()` を呼ぶ箇所がある（`src/infra/claude/executor.ts:336,362`）。統合ブランチの先端で流すと、中断済みのシグナルで CLI のプロセスが生成され、偽の CLI の1行目が実行された（1-5）。起動前の確認とは別の経路なので、この設計の範囲の外とし、別の issue にする。

`.ready.json` に記録するファイルの組は変えないので、`takt install claude-sdk` で入れ済みの利用者は入れ直さずに済む。

## 1. 今の動き

### 1-1. 照合した CLI と起動する CLI がずれる

照合の側は、管理世代の中の固定パスの CLI のハッシュを取る（`src/infra/managed-providers/package.ts:111-114`）。`ownedPath`（`:62-66`）がこのパスの実パスを求め、`node_modules` の中にあることを確かめてからハッシュを取るが、その実パスは返さない。

起動前の確認は、照合が通った後に、SDK のパッケージの場所から Node のパッケージ解決で CLI を探し直す（`src/infra/claude/sdk-runtime.ts:16-33`）。解決は、SDK のパッケージの下の `node_modules`、ネイティブパッケージの `package.json` の `exports`、管理世代より上の `node_modules` を見る。どれも照合の対象外である。照合の対象になるマニフェストは、管理用の `package.json` の `dependencies` に書いた `@anthropic-ai/claude-agent-sdk` のものだけで（`:98-101`）、ネイティブパッケージの `package.json` は入らない。

問い合わせの側も同じずれを持つ。`QueryExecutor.execute`（`src/infra/claude/executor.ts:140-142`）は管理 SDK を読み込むが、CLI の明示の設定がなければ `pathToClaudeCodeExecutable` を渡さない（`src/infra/claude/options-builder.ts:198-200`）。そのとき SDK 0.3.300 は、自分のファイルの場所から `createRequire(import.meta.url).resolve('<ネイティブパッケージ>/claude')` で CLI を探す（`node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs` の `FY` 関数と、`Q_=d.pathToClaudeCodeExecutable;if(!Q_){...}` の箇所）。本物の SDK 0.3.300 の `query()` を、一時の `node_modules` で流して確かめた（1-4 の後半）。

### 1-2. 照合の前に SDK を評価する

`installationFiles` は、SDK のエントリーファイルのハッシュを取った直後に、そのファイルを `import()` して必須の export を確かめる（`package.ts:103-110`）。保存済みのハッシュとの照合は、`installationFiles` が返った後の `verify` の136行目である。書き換わった SDK でも、拒む前に評価が終わっている。

この順は本家の main からあり、問い合わせ（`loader.ts:22-23` → `inspectManagedProvider`）と、タスクの前の確認（`preflight.ts:18`）の両方がこの順で照合していた。#146 で、起動前の確認（`sdk-runtime.ts:14`）もこの順で照合するようになった。

### 1-3. 中断の後に CLI のプロセスを生成する

`assertClaudeSdkRuntime` は、最初に中断を確かめ（`sdk-runtime.ts:39`）、管理 SDK の照合を待ち（`:40`）、そのまま `execFile` を呼ぶ（`:43`）。照合を待つあいだに中断されても、もう一度は確かめない。Node v24.22.3 の `execFile` は、中断済みのシグナルを渡されると、プロセスを生成してから次の tick で SIGTERM を送る。子には `--help` のほか、`cwd` と `env` も渡る。

### 1-4. 再現

`npm run build` した `dist` を、一時の `HOME` と `TAKT_CONFIG_DIR` の下で呼んだ。偽の npm で `installManagedSdk` を呼んで管理世代を作り、その後で場合ごとにファイルを変えてから `assertClaudeSdkRuntime` を呼んだ。偽の CLI は、起動されると自分の印のファイルを作る shell script である。`execFile` の呼び出しは `node:child_process` を差し替えて記録した（`syncBuiltinESMExports`）。スクリプトは付録に載せる。この再現は最初の版の木 `274dbf02a` で流した。

| 場合 | 入力 | 結果 | 起動された CLI |
|---|---|---|---|
| healthy（対照） | 変更なし | resolved | 照合した CLI |
| exports-remap | ネイティブパッケージの `package.json` に `"exports": {"./claude": "./claude-alt"}` を足し、`claude-alt` を管理世代の外の CLI への symlink にした | resolved | **管理世代の外の CLI**（`outside-claude`）。照合した CLI は起動されない |
| nested-copy | `node_modules/@anthropic-ai/claude-agent-sdk/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/` に別の `claude` を置いた | resolved | **入れ子の CLI** |
| parent-copy | `<TAKT_CONFIG_DIR>/claude-sdk/node_modules/` と `<TAKT_CONFIG_DIR>/node_modules/` に別の CLI を置いた | resolved | 照合した CLI。再現しない |
| tampered-sdk | SDK の `index.js` の末尾に、印のファイルを作る2行を足した | rejected（`Claude SDK is not installed or failed an integrity check. Run takt install claude-sdk.`、cause は `Managed SDK integrity check failed.`） | なし。ただし **足した2行は実行された**（印のファイルがある） |
| abort-during-inspect | 呼び出しの直後に `setImmediate` で中断した | rejected（`Cannot inspect Claude SDK CLI before startup`、cause は `The operation was aborted`） | 20 回とも、`execFile` を呼んだ時点でシグナルは中断済みで、`spawn` イベントが出た。偽の CLI が印を作ったのは 0 回 |

Node の素の動きも確かめた。中断済みのシグナルで `execFile(process.execPath, ['-e', ''])` を呼ぶと、`pid` が付き、`spawn` イベントが出て、コールバックは `AbortError` を受け取った。

abort-during-inspect で偽の CLI が印を作らなかったのは、この偽の CLI とこの環境での観測にすぎない。別の CLI や別の負荷で、SIGTERM の前に CLI のコードが動かないとは言えない。

parent-copy が再現しないのは、固定パスの CLI が照合に通るには管理世代の中に実在する必要があり、パッケージ解決はそれを上の `node_modules` より先に見つけるからである。この形は範囲から外す。ただし 3 節の直しでパッケージ解決そのものをやめるので、直しの後もこの形は起きない。

問い合わせの側は、本物の SDK 0.3.300 を一時の `node_modules` に写し、exports-remap と同じ形の偽のネイティブパッケージを置いて `query()` を呼んだ。`env` は `PATH` だけにした。偽の CLI は自分の名前と引数を記録して終わる。

| 場合 | 入力 | 起動された CLI |
|---|---|---|
| unset | `pathToClaudeCodeExecutable` を渡さない | **`exports` が指す CLI**（`alt --output-format stream-json --verbose --input-format stream-json`）。固定パスの CLI は起動されない |
| explicit | `pathToClaudeCodeExecutable` に別の偽の CLI を渡す | 渡した CLI（`explicit --output-format stream-json ...`） |

どちらも、偽の CLI が終了コード 1 で終わるので `Claude Code process exited with code 1` で拒まれた。SDK は、パスを渡されるとそのパスをそのまま起動する。3-1 で問い合わせに `cliPath` を渡せば、問い合わせのずれも無くなる。

Linux の libc の候補は流していない。コードからは次のように読める。照合は1つの候補だけを見る（glibc なら無印、musl なら `-musl`、`package.ts:112`）。起動前の確認は2つの候補を順に試し（`sdk-runtime.ts:21-22`）、最初の候補の解決が `MODULE_NOT_FOUND` なら次の候補に進む。照合した側の `package.json` の `exports` を、無いファイルを指すように書き換えると、照合していない別の libc の候補が起動されうる。exports-remap と同じ種類の素通りで、3 節の直しで同時に無くなる。

### 1-5. 問い合わせの側の中断（この設計の範囲の外）

`QueryExecutor.executeOnce` は `query()` を呼んで（`executor.ts:336`）から、シグナルが中断済みかを確かめて interrupt する（`:362-364`）。その前の `loadManagedSdk`（`:141`）の前後でも中断を確かめない。

統合ブランチの先端で1回ずつ流した。`a2371ed62` の `src` は `8d76e36cf` と同じで、その木で `npm run build` した `dist` を使った。偽の npm は、本物の SDK 0.3.300 を管理世代に写し、ネイティブパッケージの `claude` に偽の CLI を置く。偽の CLI は、自分の名前と引数を1行書いて終了コード 1 で終わる。`execute` を呼ぶ前にシグナルを中断し、`spawn` と `execFile` を差し替えて記録した。プロセスの環境変数は `env -i` で `HOME`・`TMPDIR`・`PATH` だけにした。Node は v24.22.3。スクリプトは付録に載せる。

| 入力 | 出力 |
|---|---|
| 中断済みのシグナル、`pathToClaudeCodeExecutable` なし | `execute` は `{ success: false, interrupted: true, error: 'Query interrupted' }` を返した。`spawn` が管理世代の `claude` で1回呼ばれ（呼んだ時点で SDK が渡したシグナルは中断されていない）、`spawn` イベントが出た。偽の CLI は `managed-cli --output-format stream-json --verbose --input-format stream-json --setting-sources=project --permission-mode=acceptEdits --include-partial-messages` を書き、終了コード 1 で自分から終わった |
| 中断済みのシグナル、`pathToClaudeCodeExecutable` に別の偽の CLI | 同じ結果。起動されたのは渡した `explicit-claude` で、同じ引数の行を書いた |

中断済みのシグナルでも子のプロセスが生成され、偽の CLI の1行目まで実行された。偽の CLI はすぐ終わるので、SDK の interrupt がその後で子を止めたかどうかは、この観測からは分からない。本物の CLI がこの間に何をするかも確かめていない。

この経路は起動前の確認ではなく問い合わせの経路で、直す場所も違う（`executeOnce` か `execute` の始め）。この設計の範囲の外にし、別の issue にする。known-gaps には書かない。

## 2. 重さと、この直しが守る範囲

### 2-1. 重さ

| 穴 | 重さ | 理由 |
|---|---|---|
| 1. 照合した CLI と起動する CLI のずれ | **重（守りの仕組みを素通りする）** | 照合が通ったまま、照合していないファイルを起動する。exports-remap では、管理世代の外のファイルを起動した。照合が防ぐはずの「書き換わった管理世代」と同じ書き込みの権限で起こせる |
| 2. 照合の前の SDK の評価 | **重（守りの仕組みを素通りする）** | 照合で拒む SDK のコードが、拒む前に実行される。tampered-sdk で、足したコードが実行されたことを確かめた |
| 3. 中断の後のプロセスの生成 | **重（守りの仕組みを素通りする）** | 中断を境に子のプロセスを生成しない、という約束を破る。abort-during-inspect で、中断済みのシグナルのまま子が生成されることを 20 回とも確かめた。子には `cwd` と `env` も渡る。CLI がそのあいだに何かを処理することや、情報が漏れることは確かめていない |

最初の版は 3 を中とし、偽の CLI が 20 回とも印を作らなかったことを根拠にした。その観測は、別の CLI や別の環境でも CLI のコードが動かないことを保証しない。中断は、子を生成しないための守りの仕組みなので、元帥の線の「守りの仕組みを素通りする」に当たる。

### 2-2. この直しが守る範囲

この直しが守るのは、次の2つである。

- インストールのときに `.ready.json` に記録したファイルが、記録と一致すること。claude-sdk で記録するのは、SDK の `package.json` とエントリー、CLI の3つである。ネイティブパッケージの `package.json` は記録しない（1-1）
- その照合を終えてから、CLI を起動し、SDK を評価すること

照合の対象外の依存モジュール（SDK のエントリーが読み込むほかのファイル）は保証しない。照合を終えた後に、同じパスのファイルが書き換わる場合も保証しない。takt は手元の道具で、改ざんへの耐性はうたわない（CLAUDE.md の約束）。依存モジュールの照合は known-gaps に1行足した（8 節）。

同じ言い方を3か所でそろえる。

| 場所 | 文 |
|---|---|
| この設計（結論と、この節） | この直しが守るのは、インストールのときに `.ready.json` に記録したファイル（claude-sdk では SDK の `package.json` とエントリー、CLI）の照合と、照合を終えてから起動・評価する順までである。照合の対象外の依存モジュールと、照合の後のファイルの書き換えは保証しない。 |
| エラーの文（3-5 の E3 の cause。muse がこのとおりに書く。E3 は4つの provider で共通なので、ファイルの列挙は入れない） | `The integrity check covers the files recorded in .ready.json at install time and checks them before they are launched or evaluated; other dependency modules and changes made after the check are not covered.` |
| G1 の本文に入れる1文の案 | 管理 SDK の照合が守るのは、インストールのときに `.ready.json` に記録したファイル（claude-sdk では SDK の `package.json` とエントリー、CLI）の照合と、照合を終えてから起動・評価する順までで、照合の対象外の依存モジュールと、照合の後のファイルの書き換えは保証しません。 |

## 3. 直し方

### 3-1. 照合したファイルの実パスを、照合の側から受け取る

`ManagedProviderInstallation`（`package.ts:17-21`）に2つの欄を足す。

- `entries?: string[]`：ハッシュを取った SDK のエントリーの実パス。`MANAGED_MODULES[provider]` と同じ順に並べる
- `cliPath?: string`：ハッシュを取った CLI の実パス。claude-sdk のときだけ入る

値の流れは次のとおり。

- `installationFiles` は、`ownedPath` が返した実パスを、ハッシュと一緒に返す。戻り値は `{ files, entries, cliPath }` にする。
- `verify` は `{ entries, cliPath }` を返し、`inspectManagedProvider` は `ready` と `stale` の結果にそれを入れる。
- `sdk-runtime.ts` の `resolveBundledCli` は、`inspectManagedProvider('claude-sdk')` の `cliPath` をそのまま返す。`state` が `missing` か、`cliPath` が無ければ、今と同じ E1 のエラー（3-5）を投げる。`createRequire`、候補の並べ方、`existsSync`、`--force` を勧めるエラー文は消す。
- `loadManagedSdk`（`loader.ts:36-43`）は、`managedModulePath` で探し直さず、`entries` のパスを `import()` する。claude-sdk のときは `cliPath` も返す。戻り値の型は、claude-sdk のときだけ `cliPath: string` を必ず持つ形にする（`{ directory; modules; stale } & (P extends 'claude-sdk' ? { cliPath: string } : {})`）。照合の結果に `entries` か、claude-sdk の `cliPath` が無ければ、`query()` を呼ぶ前に E5 で拒む。
- `QueryExecutor.execute` は、`options.pathToClaudeCodeExecutable` が無ければ `loaded.cliPath` を入れる（`executor.ts:143` の `executionOptions` を作る所）。SDK はそのパスをそのまま起動する。`loadManagedSdk` が投げれば、今と同じく `query()` の前に失敗を返す（`:141-142`）。

照合が終わった後で、パッケージ解決も `package.json` の `exports` の読み直しもしない。世代の内容が変わらない間は、起動する CLI と読み込むエントリーは、ハッシュを取ったファイルと同じになる。ネイティブパッケージの `package.json`、入れ子の `node_modules`、上の `node_modules`、別の libc の候補は、どれも起動先に関わらなくなる。

照合の後に同じパスのファイルが書き換わる隙は残る。ハッシュを取ったハンドルは閉じ、起動と読み込みはパスで開き直すからである。2-2 のとおり、この隙は保証の外に置く。パスを返すことで隙を塞いだとは書かない。

### 3-2. 照合を終えるまで SDK を評価しない

`installationFiles` から `import()` を外し、ハッシュを取るだけの関数にする。必須の export の確認（`package.ts:106-109`）は、新しい関数 `importManagedModules(provider, entries)` に移す。この関数は `entries` を順に `import()` し、`MANAGED_MODULES[provider]` の `required` を確かめ、読み込んだモジュールを返す。受け入れる条件は今と同じで、`function` か `object` なら通す。欠けていれば `Managed SDK export is missing: <名前>`（E4）を投げる。呼ぶのは次の3か所で、どれも照合が通った後である。

- `installManagedSdk` で、`verify(provider, stage, assets)`（`:199`）の後、`rename`（`:201`）の前。インストールで export の欠けた SDK を拒み、世代を公開しない動きは今のまま残る。
- `installManagedSdk` で入れ直しを省くかを決める所（`:181`）。今は `inspectManagedProvider` が `ready` なら省く。直しの後は、`ready` で、かつ `importManagedModules` が通ったときだけ省く。通らなければ、`--force` と同じく入れ直す。
- `loadManagedSdk` で、`entries` を読み込む所。読み込みや export の確認に失敗したら、E3 を cause にした `ManagedProviderInstallRequiredError`（E2）を投げる。

`verify` は、マーカーとの照合とファイルのハッシュの照合だけになる。起動前の確認は SDK を評価しなくなり、問い合わせとタスクの前の確認でも、照合に落ちた SDK は評価されない。

この形にすると、`inspectManagedProvider` の `ready` は「記録したファイルがマーカーと一致する」だけを意味し、「読み込める」までは含まなくなる。記録の外の依存モジュールが欠けた世代は、今は照合の中の `import()` が失敗して `missing` になるが、直しの後は `ready` になる。最初の版は「マーカーは export を確かめたインストールでしか書かれないので、この違いは表に出ない」と書いたが、インストールの後に依存が欠ける場合には成り立たない。`ready` と `stale` を見る呼び出し元ごとに、直しの後の動きを決める。

| 呼び出し元 | 直しの後 |
|---|---|
| `installManagedSdk` の入れ直しの省略（`package.ts:181`） | 読み込みも確かめてから省く。依存の欠けた世代は、普通の `takt install <provider>` で入れ直される。今の「`takt install` で直る」という約束を保つ |
| `loadManagedSdk`（問い合わせ。codex・opencode・pi も同じ） | 読み込みに失敗すると E2 で拒み、`Run takt install <provider>` を案内する。上の行のとおり、その案内で直る |
| `checkManagedProviders`（タスクの前の確認、`preflight.ts:18-19`） | ファイルの照合だけを見る。依存の欠けた世代は通り、最初の問い合わせが E2 で拒む。今はタスクの前の確認で入れ直しを勧めていたので、案内が出る時点が遅れる |
| `takt update`（`commands.ts:212`） | 今と同じく `stale` のときだけ入れ直す。同じ版で読み込めない世代は対象外で、`takt install` で直す |

`installationFiles` は codex・opencode・pi でも使う。この3つも、照合の前に SDK を評価しなくなる。

### 3-3. 起動の直前に中断を確かめる

`assertClaudeSdkRuntime` で、起動するパスを決めた後、`new Promise` で `execFile` を呼ぶ直前に `abortSignal?.throwIfAborted()` を足す。この行から `execFile` までに `await` は無い。中断されていれば、シグナルの理由（`signal.reason`）をそのまま投げる。今の最初の確認（`:39`）と同じ投げ方になる。

### 3-4. 起動前の確認と問い合わせが別の世代を使う場合

起動前の確認（`sdk-runtime.ts:14`）と問い合わせ（`loader.ts:23`）は、それぞれ現行の世代を読み直す。そのあいだに `takt install --force` などで世代が切り替わると、2つは別の世代の CLI を使う。manager は、実行器を作るときに1回だけ起動前の確認をし、その実行器を後のターンで使い回す（`conversationRuntime.ts:47-57,68-76`）ので、切り替えの後のターンはすべてこの形になる。

約束は「どの経路も、自分で照合した CLI を起動する」とする。起動前の確認は、そのとき現行の世代の CLI が必要なフラグを持つかを確かめるだけで、問い合わせの照合の代わりにはならない。問い合わせは、自分で照合した世代の `cliPath` を起動する。切り替えの後の世代の CLI がフラグを持たなければ、問い合わせが CLI のエラーで失敗する。同じ takt が入れた世代は、同じマニフェストとロックファイルから入るので、CLI の版も同じである。別の版の takt が入れた世代なら、問い合わせの照合が `stale` を返し、今と同じ警告を出す。

確認した世代を問い合わせに渡す案は採らない。provider の `preflight` と、manager が使い回す実行器のあいだに、世代を受け渡す経路を新しく作ることになる。

### 3-5. エラーの文

muse は次の文言で書く。E1・E4・E6・E7 は今と同じで、E2 は「or failed to load」を足し、E3 と E5 は新しく足す。

| # | 場面 | 投げる所 | message | cause |
|---|---|---|---|---|
| E1 | 起動前の確認で、管理 SDK が無い、照合に落ちた、`cliPath` が無い | `sdk-runtime.ts` の `resolveBundledCli` | `Claude SDK is not installed or failed an integrity check. Run \`takt install claude-sdk\`.` | `inspectManagedProvider` の `cause`（あれば） |
| E2 | 読み込みで、管理 SDK が無い、照合に落ちた、読み込めない | `loader.ts` の `ManagedProviderInstallRequiredError` | `Managed provider <provider> is not installed, failed an integrity check, or failed to load. Run \`takt install <provider>\`.` | 照合の `cause`、または E3、または E5 |
| E3 | 記録したファイルは照合に通ったが、`import()` か export の確認に失敗した | `loader.ts` の `loadManagedSdk` | `Managed SDK failed to load although its recorded files passed the integrity check. The integrity check covers the files recorded in .ready.json at install time and checks them before they are launched or evaluated; other dependency modules and changes made after the check are not covered.` | 元のエラー（`ERR_MODULE_NOT_FOUND` や E4） |
| E4 | 必須の export が無い | `package.ts` の `importManagedModules` | `Managed SDK export is missing: <name>` | なし |
| E5 | 照合の結果に `entries` か、claude-sdk の `cliPath` が無い | `loader.ts` の `loadManagedSdk` | `Managed SDK integrity check returned no verified path.` | なし |
| E6 | インストールで必須の export が無い | `installManagedSdk`（stage での `importManagedModules`） | E4 と同じ。stage を消し、世代を公開しない | なし |
| E7 | 記録したファイルがマーカーと違う | `package.ts` の `verify` | `Managed SDK integrity check failed.` | なし |

E1 に範囲の文を入れないのは、起動前の確認が SDK を読み込まず、読み込みの失敗が起きないからである。範囲の文が要るのは、照合に通ったのに読み込めない、という利用者が戸惑う場面（E3）だけにした。

### 3-6. 互換

| 利用の形 | 直しの後 |
|---|---|
| `takt install claude-sdk` で入れた利用者 | `.ready.json` の `files` のキーと値は変わらない。入れ直さずに照合に通り、照合したのと同じ CLI を起動する。`ready` と `stale` のどちらでも `cliPath` を返す |
| CLI の明示の設定 | 明示の設定は、環境変数 `TAKT_CLAUDE_CLI_PATH`、グローバル設定の `claude_cli_path` の順に見る（`globalConfigResolvers.ts:34-44`）。起動前の確認は設定したパスを起動し、管理 SDK を照合しない（`sdk-runtime.ts:40` の `\|\|`）。問い合わせは設定したパスを SDK に渡し、管理 SDK は引き続き必要。今と同じ |
| takt 自身の `node_modules` の SDK | 統合ブランチでは、#146 から起動前の確認でも問い合わせでも使っていない。この直しでも、takt 自身の SDK に戻る経路は足さない |
| Windows の管理 CLI | 固定パスは今も `claude.exe`（`package.ts:114`）。現行の世代のリンクはジャンクションで（`generation.ts:81-82`）、`ownedPath` が実パスに直し、`node_modules` の外を指せば照合で拒む。`execFile` はシェルを介さないので、空白を含む絶対パスもそのまま渡る |
| Windows の明示の `.cmd` | 今も起動前の確認で失敗する。Node はシェルなしの `execFile` で `.bat` と `.cmd` を起動しない。この直しで対応を増やさない。どのエラーで拒むかは流していない |
| Linux の libc | 候補を決めるのは照合の側の1か所だけにする。今の `package.ts:112-114` を純粋な関数 `claudeNativeExecutable(platform, arch, glibcVersionRuntime)` に切り出し、`installationFiles` から呼ぶ。もう1つの候補へ進む動きは無くなる。今も、照合する候補が無ければ `ownedPath` の `realpath` が失敗して照合に落ちるので、もう1つの候補だけで正しく動く環境は今も無い |
| Android | `installManagedSdk` が対応外の platform として拒む（`package.ts:173-174`）。`sdk-runtime.ts` の Android の分岐は消える |

Windows と libc の受け入れの条件は、次の5つとする。管理 CLI の `claude.exe` をジャンクションの先から起動できる。空白を含むパスの下の管理 CLI を起動できる。明示の `.cmd` は今と同じく拒む。glibc では無印の候補を選ぶ。musl では `-musl` の候補を選ぶ。libc の2つは R20 の純粋な関数の試験で、Windows の3つは R21・R22 で確かめる（5 節）。

## 4. 状態遷移と Quint

中断と起動の順に触れるので、`specs/quint/claude-sdk-preflight/` にモデルを置いた。1回の `assertClaudeSdkRuntime` の呼び出しを、開始・ハッシュ・照合と起動・help の終わりの4つの action と、いつでも割り込める中断で表す。入力は、CLI の明示の設定、書き換えた SDK、パッケージ解決が別の CLI を指すこと、の3つを init で選ぶ。不変条件は、中断した呼び出しが CLI のプロセスを生成しない（`noSpawnAfterAbort`）、明示の設定が無ければ照合したファイルを起動する（`launchesHashedCli`）、照合で拒む SDK を評価しない（`noEvalOfRejectedSdk`）の3つである。

この直しでモデルの遷移は変えない。重さの書き直し（重1）と範囲の絞り込み（重2）は、モデルが表す1回の呼び出しの動きを変えないからである。変えたのは次の3つで、Codex の軽1 に応えた。

- 呼び出しが終わった後の `finished` に届くことを確かめる witness `wFinished` を足した
- README の対応表に、`finished`（終わった後に同じ状態を繰り返すモデル用の遷移）、`pc`・観測の変数・`lastAction`（モデル用の状態で、本番に対応する変数は無い）の行を足した
- README とモデルの説明で、`probe` が中断以外の失敗（help の失敗、フラグの不足）を扱わないこと、`noEvalOfRejectedSdk` が見るのは記録したファイルの照合と順だけで、照合の対象外の依存モジュールは見ないことを書いた

中断の時点は次の3つに分かれ、直しの後はどれも動きが1つに決まる。

1. 呼ぶ前に中断済み：最初の `throwIfAborted()` が投げる。照合も起動もしない（既存の試験 `does not launch a help probe when already aborted`）
2. 照合を待つあいだに中断：起動の直前の `throwIfAborted()` が投げる。起動しない（5 節の R10）
3. 起動の後に中断：`execFile` に渡したシグナルが子のプロセスを止める。Node の動きで、今と同じ

4つの確認をやり直した。コマンドと出力は spec の README にある。

- (a) 壊した版で違反する：直しを1つずつ外した版（`noSecondAbortCheck`・`noVerifiedPath`・`evalBeforeCompare`）は、それぞれ自分の不変条件だけに違反する。`current` は3つとも違反する。`fixed` に違反は無い。`quint verify` でも `noSecondAbortCheck` は反例を返し、`fixed` は8手まで違反が無い
- (b) 各 action に届く：`fixed` で8つの witness がすべて届いた。`wFinished` を足したので、`finished` も含めて全 action と、開始・照合・help の終わりの分岐をすべて通る
- (c) 本番との対応表：README の「Correspondence to the code」。モデル用の遷移と状態にも行を付け、対応の無い要素に理由を書いた。`compare` は、本番の照合の待ち、待ちから戻る所、起動の直前の確認をまとめて1手にしている。これが正しいのは、起動の直前の `throwIfAborted()` から `execFile` までに `await` が無いとき（3-3）だけである
- (d) 範囲：1回の呼び出しだけ。問い合わせ（`QueryExecutor`）と、その中断の扱い（1-5）、世代の切り替え（3-4）、照合から起動・import までの隙、インストールと読み込みでの export の確認、照合の対象外の依存モジュール、help の中身は入れていない

## 5. red の試験と本番の直し

### Sonnet に頼む red の試験

新しく足す試験と変えた試験は `tsconfig.tests.json` に入れる。`claude-sdk-runtime-managed.integration.test.ts`・`managed-provider-integrity.integration.test.ts`・新しい `claude-sdk-runtime-managed-windows.integration.test.ts` は、ファイル名の glob で heavy の並列の IT になる（`scripts/test-classification.mjs:1-7`）。足したら、そのファイルを単独で流し、`releaseVerificationWiring.test.ts` も単独で流す。偽の CLI と偽の npm は、既存の `claude-sdk-runtime-managed.integration.test.ts` の `beforeEach` を使い回す。偽の npm には、ネイティブパッケージの `package.json` を書くこと（付録の `npm.cjs` と同じ）と、SDK の `index.js` が `./dep.js` を読み込む形を足す（R15・R16 で使う）。

fixture の決まりを3つ置く。

- R3・R4 は、公開した世代を `inspectManagedProvider` や `loadManagedSdk` で一度も読む前に書き換える。今のコードは照合の中で `import()` するので、先に照合を呼ぶと、そのモジュールがキャッシュに入り、書き換えた後の評価が起きず、今のコードでも通ってしまう。`managed-provider-integrity.integration.test.ts` の `installedBinary()`（`:75-81`）は先に照合を呼ぶので、R4 では使わない。パスは `managedPackageRoot('claude-sdk')` の下の `sdk` から組み立てる
- 各試験は自分の設定の場所（`test-setup.ts` が試験ごとに分ける）に新しい世代を入れる。ほかの試験の世代を使い回さない
- R7・R13・R15・R16 は、`package.ts` をモックせず、照合の本体を本物のまま通す

| # | ファイル | 試験の名前 | 何を確かめるか | 今のコード | 本番のどこを外せば落ちるか |
|---|---|---|---|---|---|
| R1 | `src/__tests__/claude-sdk-runtime-managed.integration.test.ts` | `launches the integrity-checked CLI when the native package manifest maps ./claude elsewhere` | インストールの後、ネイティブパッケージの `package.json` に `exports` を足し、`./claude` を管理世代の外の CLI への symlink に向ける。確認は通り、照合した CLI の印があり、外の CLI の印が無い | 落ちる | `sdk-runtime.ts` が `cliPath` でなくパッケージ解決で CLI を決める（3-1） |
| R2 | 同上 | `launches the integrity-checked CLI when a nested native package sits under the SDK package` | SDK のパッケージの下の `node_modules` に別の CLI を置く。照合した CLI の印があり、入れ子の CLI の印が無い | 落ちる | 同上 |
| R3 | 同上 | `does not evaluate a modified SDK entry during preflight` | 公開した世代を読む前に、SDK の `index.js` に印を作る2行を足す。確認は `Run \`takt install claude-sdk\`.` で拒まれ、印が無い | 落ちる | `installationFiles` か `verify` が照合の前に `import()` する（3-2） |
| R4 | `src/__tests__/managed-provider-integrity.integration.test.ts` | `does not evaluate a modified SDK entry while inspecting the installation` | R3 と同じ書き換えの後、`inspectManagedProvider('claude-sdk')` が `missing` を返し、印が無い。問い合わせとタスクの前の確認が使う経路 | 落ちる | 同上 |
| R5 | 同上 | `returns the real paths of the CLI and the SDK entry it hashed` | 偽の npm が、ネイティブパッケージの `claude` を `node_modules` の中の別のファイルへの symlink にする。`cliPath` が symlink の先の実パスと一致し、固定パスとは違い、その相対パスが `.ready.json` の `files` のキーにある。`entries[0]` が SDK のエントリーの実パスと一致する | 落ちる | `installationFiles` か `inspectManagedProvider` が実パスを返さない、または固定パスを返す（3-1） |
| R6 | `src/__tests__/claude-sdk-runtime-managed.integration.test.ts` | `refuses to install an SDK whose entry lacks a required export and keeps the current generation` | 正常な世代を入れた後、偽の npm が `query` の無い `index.js` を書くように切り替え、`--force` で入れる。`Managed SDK export is missing: query` で拒み、現行のリンクは前の世代のままで、新しい `sdk-*` が残らず、起動前の確認は通る | 通る | `installManagedSdk` で、stage に `importManagedModules` を呼ばない（3-2） |
| R7 | `src/__tests__/managed-provider-integrity.integration.test.ts` | `asks for takt install when a verified SDK lacks a required export` | 正常な世代を入れた後、SDK の `index.js` を `query` の無いものに書き換え、`.ready.json` のそのファイルのハッシュも書き換えて照合が通る形にする。`loadManagedSdk('claude-sdk')` が E2 で拒み、cause が E3、その cause が E4 | 落ちる（cause が E4 だけで E3 が無い） | `loadManagedSdk` が読み込みの後に export を確かめない、または E3 で包まない（3-2、3-5） |
| R8 | `src/__tests__/claude-sdk-runtime.test.ts` | `launches the CLI path returned by the integrity check` | `inspect` の mock が `cliPath: '/managed/sdk-real/claude'` を返す。`execFile` の第1引数がそのパスで、`/managed` からの `createRequire` が呼ばれない（`doubles.origins` が空）。今の `inspects the native executable bundled with the takt-managed SDK when no CLI override is configured` と置き換える | 落ちる | 3-1 の `sdk-runtime.ts` |
| R9 | 同上 | `asks for takt install claude-sdk when the integrity check returns no CLI path` | `inspect` が `{ state: 'ready', directory }` だけを返す。E1 で拒み、`execFile` を呼ばない。今の `rejects missing optional native packages before launching a process` と置き換える | 落ちる | 3-1 の `sdk-runtime.ts`（`cliPath` が無いときの分岐） |
| R10 | 同上 | `does not launch the help probe when aborted while the integrity check is pending` | `inspect` を外から解決できる Promise にし、`inspect` が呼ばれたことを確かめてから中断し、`cliPath` 付きで解決する。`signal.reason` で拒み、`execFile` を呼ばない | 落ちる | 3-3 の `throwIfAborted()` |
| R11 | `src/__tests__/claude-executor.test.ts` | `passes the integrity-checked CLI path to the SDK query when claude_cli_path is not set` | この試験の中でだけ、`helpers/managed-sdk.ts` の `loadManagedSdk` が `cliPath: '/managed/claude'` を返すようにする。`query` に渡る `pathToClaudeCodeExecutable` がそのパスになる | 落ちる | 3-1 の `executor.ts` |
| R12 | 同上 | `keeps the configured claude_cli_path over the managed CLI path` | loader が `cliPath: '/managed/claude'` を返し、`pathToClaudeCodeExecutable` に `/configured/claude` を設定する。`query` に `/configured/claude` が渡る。2つのパスは違う値にする | 通る | `executor.ts` で `loaded.cliPath` を設定より優先する |
| R13 | `src/__tests__/managed-provider-integrity.integration.test.ts` | `loads the verified SDK and returns the hashed CLI path` | 正常な世代で、`loadManagedSdk('claude-sdk')` の `modules[0].query` が関数で、`cliPath` が `inspectManagedProvider` の `cliPath` と、固定パスの実パスに一致する。公開した世代を初めて読み込む正常系の対照も兼ねる | 落ちる | `loadManagedSdk` が `cliPath` を返さない（3-1）。R11 は loader を丸ごと mock するので、これが無いと気づけない |
| R14 | `src/__tests__/managed-provider-loader-exports.test.ts`（新） | `refuses a claude-sdk inspection without a verified CLI path before loading` | `package.js` を mock し、`inspectManagedProvider` が `{ state: 'ready', directory, entries }` だけを返す。`loadManagedSdk('claude-sdk')` が E2 で拒み、cause が E5 | 落ちる | `loadManagedSdk` が `cliPath` の無い結果をそのまま返す（3-1） |
| R15 | `src/__tests__/managed-provider-integrity.integration.test.ts` | `reports ready but asks for takt install when an unrecorded dependency is missing` | 正常な世代を入れた後、記録の外の `dep.js` を消す。`inspectManagedProvider` は `ready`、`loadManagedSdk` は E2 で拒み、cause が E3、その cause の `code` が `ERR_MODULE_NOT_FOUND` | 落ちる（今は `missing`） | 範囲の絞り込みを外して照合に `import()` を戻す（3-2）、または E3 で包まない |
| R16 | 同上 | `repairs an installation that passes the file check but fails to load with a plain takt install` | R15 と同じ世代に、`--force` なしで `installManagedSdk` を呼ぶ。新しい世代が現行になり、`loadManagedSdk` が通る | 通る | 入れ直しを省く所で `importManagedModules` を呼ばない（3-2） |
| R17 | `src/__tests__/claude-sdk-runtime.test.ts` | `accepts a stale installation that passed its integrity check, as the query does`（今の試験を書き直す） | `inspect` が `{ state: 'stale', directory, cliPath: '/managed/sdk-old/claude' }` を返す。`execFile` の第1引数がそのパス | 落ちる | `stale` のときに `cliPath` を使わない（3-1） |
| R18 | 同上 | `does not inspect the managed SDK when claude_cli_path is configured` | `pathToClaudeCodeExecutable` を渡すと、`inspect` を呼ばず、そのパスを起動する | 通る | 明示の設定より先に管理 SDK を照合する（3-6） |
| R19 | `src/__tests__/managed-provider-loader-exports.test.ts`（新） | `imports the entry paths returned by the integrity check` | `inspectManagedProvider` が `entries` に試験用のモジュールのパスを返す。`loadManagedSdk` の `modules[0]` がそのモジュールで、`managedModulePath` を呼ばない | 落ちる | `loadManagedSdk` がエントリーを探し直す（3-1） |
| R20 | `src/__tests__/managed-provider-claude-native.test.ts`（新） | `selects the native CLI the integrity check hashes for each platform` | `claudeNativeExecutable` が、linux x64 で glibc の版があれば `@anthropic-ai/claude-agent-sdk-linux-x64/claude`、無ければ `-musl` の側、darwin arm64 で `@anthropic-ai/claude-agent-sdk-darwin-arm64/claude`、win32 x64 で `@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe` を返す | 落ちる（関数が無い） | 候補の選び方を変える（3-6） |
| R21 | `src/__tests__/claude-sdk-runtime-managed-windows.integration.test.ts`（新。win32 でだけ流す） | `launches the managed claude.exe through the generation junction under a path with a space` | 空白を含む一時の場所を設定の場所にし、偽の npm が `process.execPath` を `claude.exe` に写す。`inspectManagedProvider` の `cliPath` が空白を含む実パスで、`assertClaudeSdkRuntime({})` が通る | 落ちる（`cliPath` が無い） | 3-1 と 3-6 の Windows の扱い |
| R22 | 同上 | `rejects a configured .cmd CLI as before` | `pathToClaudeCodeExecutable` に `.cmd` を渡す。確認が拒まれ、プロセスが起動しない。エラーの文言は Windows で流して決める（Node が `.cmd` を同期で拒むなら、`Cannot inspect Claude SDK CLI before startup` で包まれない） | 通る見込み | `.cmd` を通す動きを足す（3-6） |

R21・R22 は Windows でしか意味がないので、`.github/workflows/ci.yml` の `windows-private-artifacts` の `npm test --` の並び（`:245`）に、このファイルを足す。

数は22件で、今のコードで落ちるものが17件、今も通り、直しの一部を外したときに落ちるものが5件（R6・R12・R16・R18・R22）ある。R22 は Windows で流していないので見込みである。直しの後に要らなくなる試験の mock（`claude-sdk-runtime.test.ts` の `node:module` と `node:fs`、`claude-sdk-runtime-managed.integration.test.ts` の `node:module`）は、muse の直しの後に Sonnet が外す。試験のファイルは muse が触らない。

### muse に頼む本番の直し

| # | ファイル | 直すこと | 通す試験 |
|---|---|---|---|
| M1 | `src/infra/managed-providers/package.ts` | `ManagedProviderInstallation` に `entries` と `cliPath` を足す。`installationFiles` から `import()` を外し、`{ files, entries, cliPath }` を返す。`verify` が `{ entries, cliPath }` を返し、`inspectManagedProvider` が `ready` と `stale` の結果に入れる。`claudeNativeExecutable` を切り出して export する。`importManagedModules` を足し、`installManagedSdk` で stage の `verify` の後と、入れ直しを省く判断の所で呼ぶ | R3〜R7、R13、R15、R16、R20、R21 |
| M2 | `src/infra/managed-providers/loader.ts` | `loadManagedSdk` が `entries` を `importManagedModules` で読み込み、失敗を E3 で包んで E2 で投げる。`entries` か claude-sdk の `cliPath` が無ければ E5 を cause にして E2 で投げる。claude-sdk のときは `cliPath: string` を返す型にする。E2 の message に `or failed to load` を足す | R7、R13〜R15、R19 |
| M3 | `src/infra/claude/sdk-runtime.ts` | `resolveBundledCli` を `cliPath` を返すだけにし、パッケージ解決と Android・libc の分岐を消す。`execFile` の直前に `throwIfAborted()` を足す | R1、R2、R8〜R10、R17、R18、R21、R22 |
| M4 | `src/infra/claude/executor.ts` | `execute` で、`options.pathToClaudeCodeExecutable` が無ければ `loaded.cliPath` を入れる | R11、R12 |

## 6. 本家の main（`1b1e6bb7c`）と G1 の本文

`src/infra/claude/`、`src/infra/managed-providers/`、`managed/claude-sdk/`、`src/infra/providers/claude.ts` を `git diff --stat 1b1e6bb7c 274dbf02a` で比べると、差は `sdk-runtime.ts` だけだった。本家の main を取り込んだ統合ブランチの先端 `8d76e36cf` と `1b1e6bb7c` を同じパスで比べても、差は `sdk-runtime.ts` だけだった。管理 SDK の版も同じ 0.3.300 である。リポジトリ全体の差は比べていない。

- 起動前の確認の3つの穴は、本家の main には無い。本家の `sdk-runtime.ts:6-27` は takt 自身の `node_modules` から CLI を探して起動し、管理 SDK を照合しない。`:30` の `throwIfAborted()` から `:34` の `execFile` まで `await` も無い。3つとも #146（`7bee15afb`）で入る。
- 照合の前の SDK の評価（1-2）は、本家の main の問い合わせとタスクの前の確認にある（`package.ts:103-110,136`）。
- 問い合わせの CLI のずれ（1-1 の後半）も、本家の main にある。`options-builder.ts:198-200` は明示の設定が無ければ `pathToClaudeCodeExecutable` を渡さず、同じ版の SDK が自分でパッケージ解決をする。本物の SDK で流したのは 1-4 の後半のとおりで、本家の main の takt を通しては流していない。

G1 を出し直すときは、#245 の直しを #146 と一緒に入れ、本文で次のように分けて書く。

- 起動前の確認の3つは #146 が持ち込む穴で、同じ PR で塞いだ。本家の main の起動前の確認は takt 自身の SDK の CLI を起動するので、G1 はそれを管理世代の照合済みの CLI に切り替える、という互換の説明も残す
- 照合の前の評価と、問い合わせが照合していない CLI を起動しうることは本家の main からあり、同じ直しで塞がる
- 2-2 の G1 の1文を入れ、照合が守る範囲を書く

## 7. 決めたこと

- 3 を重とした（2-1）。影響は「子の生成を確かめた。CLI の処理や情報の流出は確かめていない」まで書く
- 問い合わせの側の中断（1-5）は範囲の外にした。統合ブランチの先端で1回ずつ流し、子の生成と偽の CLI の1行目の実行を確かめた。別の issue にする
- この直しが守る範囲を、記録したファイルの照合と照合の順に絞った（2-2）。依存全体の照合は known-gaps に書いた
- 問い合わせの CLI のずれも、この直しに入れた（3-1 の `executor.ts`）。起動前の確認だけを直すと、確認で照合した CLI を確かめた後に、問い合わせが別の CLI を起動する
- 照合の順の直し（3-2）を、起動前の確認だけでなく `inspectManagedProvider` 全体に当てた。起動前の確認にだけ「評価しない」の切り替えを足す案もあるが、照合の前の評価は問い合わせとタスクの前の確認にも残り、切り替えの引数が1つ増える。export の確認を照合の後の読み込みに移すほうが単純で、codex・opencode・pi の照合の順も同時に直る

Codex の中6 と軽3 は次のように扱った。中1 と中3 は塞いでおらず、中1 は範囲の外、中3 は約束として明記した。

| 指摘 | 扱い |
|---|---|
| 中1 照合の後のファイルの同一性 | 照合が CLI とエントリーの実パスを返し、起動と読み込みはそれを使い、探し直さない（3-1）。同じパスの書き換えの隙は残る。塞いではおらず、保証の外と明記した（2-2） |
| 中2 `ready` の意味と入れ直しの省略 | 入れ直しを省く前に読み込みも確かめ、普通の `takt install` で直る約束を保つ（3-2）。最初の版の「違いは表に出ない」は消した。タスクの前の確認で案内が出る時点が遅れることを書いた |
| 中3 起動前の確認と問い合わせが別の世代を選ぶ | 塞いではいない。「どの経路も自分で照合した CLI を起動する」を約束として明記し、manager の使い回しも含めて書いた（3-4）。世代を受け渡す案は採らない |
| 中4 問い合わせの `cliPath` の必須と M2 の試験 | claude-sdk の読み込みの結果は `cliPath: string` を必ず持つ型にし、無ければ `query()` の前に E5 で拒む（3-1）。本物の loader の R13 と、パスの無い結果を拒む R14 を足した |
| 中5 Windows の明示のパスと libc | 受け入れの条件を5つ置いた（3-6）。`.cmd` は今の制約として書き、対応を増やさない。libc の候補は照合の側の1か所で決め、R20 で確かめる。Windows は R21・R22 を CI の Windows の job に足す |
| 中6 red が初回の読み込みと復旧の経路を通る | fixture の決まりを3つ置き（5 節）、正常系の対照 R13、復旧の経路 R15・R16、既存の世代を保つ R6 を足した。R7 は照合の本体を mock しない形に変えた |
| 軽1 Quint の対応表 | `wFinished` を足し、モデル用の遷移と状態の行を README に足した。`probe` が中断以外の失敗を扱わないことも書いた（4 節） |
| 軽2 試験の mock の整理 | Sonnet に置いた。muse は試験のファイルに触らない（5 節） |
| 軽3 旧マーカー・`stale`・明示の設定の互換 | 旧マーカーは記録の組が同じなので変えない。`stale` でも `cliPath` を使う試験を R17 に、明示の設定で照合を呼ばない試験を R18 に置いた。R12 のパスは違う値にした |

## 8. known-gaps に足した行

`docs/known-gaps.md` は統合ブランチに入ったので、行の案でなく、行そのものを足した。足したのは、照合の対象外の依存モジュールの1行だけである。

最初の版の案にあったほかの3行は、次のように扱った。

- 照合から起動・import までの隙：2-2 で保証の外と明記した。takt は改ざんへの耐性をうたわないので、台帳には足さない
- 問い合わせの側の中断：別の issue にする（1-5）。台帳には書かない
- 起動前の確認の中断：この直しで塞ぐので、行は要らない

## 9. 確かめていないこと

- Windows と Linux では流していない。libc の候補とジャンクションの扱いはコードから読んだ
- 本物の SDK の配布物での takt の通し。起動前の確認の再現は偽の SDK と偽の CLI で行った。問い合わせのずれの再現は本物の SDK の `query()` と偽の CLI で、takt を通していない。問い合わせの中断の再現（1-5）は takt の `QueryExecutor` と本物の SDK を通したが、CLI は偽のものである
- 3 で、本物の CLI（Bun で作られた大きなバイナリ）が SIGTERM の前に何かするか。偽の shell script では 20 回とも何もしなかった
- 1-5 で、SDK の interrupt が子を止めるか。偽の CLI はすぐ自分で終わった
- 本家の main の takt を通した再現はしていない
- 改変した依存モジュールの評価や、本物の SDK で照合の対象外になるファイルの範囲は測っていない
- 3-4 の、世代の切り替えの後の動き（同じ takt が入れた世代は CLI の版が同じこと、別の版の takt が入れた世代は `stale` になること）はコードから読んだ。世代を切り替えて流してはいない
- R22 の、明示の `.cmd` を拒むときのエラーの文言
- red と muse の直しはまだ無いので、表の「今のコード」と「外せば落ちるか」は、コードを読んだ見込みである
- 最初の版の再現の build は load average が 54 のときに始めた（決まりの 50 を超えていた）。その後の再現は軽い node の呼び出しだけで、24〜46 のあいだで流した。この版の build と 1-5 の再現は 11〜14 のあいだで流した

## 付録：再現のスクリプト

起動前の確認の再現の3つのスクリプトは、scratchpad に置いて流した。リポジトリには入れていない。流し方は次のとおり。`<repo>` は `npm run build` した作業ツリー。

```sh
export HOME=<一時の場所>/home
PATH="<repo>/bin:$PATH" node --import ./spy.mjs repro.mjs <repo> <場合>
node primitive.mjs
```

`repro.mjs`：

```js
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [repo, kind] = process.argv.slice(2);
const work = realpathSync(mkdtempSync(join(process.env.TMPDIR, 'r245-')));
process.env.TAKT_CONFIG_DIR = join(work, 'config');
const ran = (name) => join(work, `${name}-ran`);
const cli = (name) => `#!/bin/sh\n: > ${JSON.stringify(ran(name))}\necho "--tools --strict-mcp-config --json-schema"\n`;
const fakeCli = join(work, 'claude');
writeFileSync(fakeCli, cli('managed'), { mode: 0o755 });
const npm = join(work, 'npm.cjs');
writeFileSync(npm, `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const name = '@anthropic-ai/claude-agent-sdk'; const sdk = path.join('node_modules', name);
fs.mkdirSync(sdk, { recursive: true });
fs.writeFileSync(path.join(sdk, 'package.json'), JSON.stringify({ name, version: manifest.dependencies[name], type: 'module', exports: './index.js' }));
fs.writeFileSync(path.join(sdk, 'index.js'), 'export function query() {}\\nexport class AbortError extends Error {}\\n');
const nativeName = name + '-' + process.platform + '-' + process.arch;
const native = path.join('node_modules', nativeName);
fs.mkdirSync(native, { recursive: true });
fs.writeFileSync(path.join(native, 'package.json'), JSON.stringify({ name: nativeName, version: manifest.dependencies[name] }));
fs.copyFileSync(${JSON.stringify(fakeCli)}, path.join(native, 'claude')); fs.chmodSync(path.join(native, 'claude'), 0o755);
`, { mode: 0o755 });

const { installManagedSdk, managedPackageRoot } = await import(join(repo, 'dist/infra/managed-providers/package.js'));
const { assertClaudeSdkRuntime } = await import(join(repo, 'dist/infra/claude/sdk-runtime.js'));
await installManagedSdk('claude-sdk', { npmPath: npm });
const generation = realpathSync(join(managedPackageRoot('claude-sdk'), 'sdk'));
const nativeName = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
const nativeDir = join(generation, 'node_modules', nativeName);
const sdkDir = join(generation, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
const options = { tools: ['Read'], strictMcpConfig: true };
let signal;
const input = {};
switch (kind) {
  case 'healthy': break;
  case 'exports-remap': {
    const outside = join(work, 'outside-claude');
    writeFileSync(outside, cli('outside'), { mode: 0o755 });
    symlinkSync(outside, join(nativeDir, 'claude-alt'));
    const manifestPath = join(nativeDir, 'package.json');
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, 'utf8')), exports: { './claude': './claude-alt' } }));
    input.nativeManifest = readFileSync(manifestPath, 'utf8');
    break;
  }
  case 'nested-copy': {
    const nested = join(sdkDir, 'node_modules', nativeName);
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'package.json'), JSON.stringify({ name: nativeName, version: '0.0.0' }));
    writeFileSync(join(nested, 'claude'), cli('nested'), { mode: 0o755 });
    input.nested = nested.slice(work.length);
    break;
  }
  case 'parent-copy': {
    for (const base of [join(managedPackageRoot('claude-sdk'), 'node_modules'), join(process.env.TAKT_CONFIG_DIR, 'node_modules')]) {
      const parent = join(base, nativeName);
      mkdirSync(parent, { recursive: true });
      writeFileSync(join(parent, 'package.json'), JSON.stringify({ name: nativeName, version: '0.0.0' }));
      writeFileSync(join(parent, 'claude'), cli('parent'), { mode: 0o755 });
    }
    break;
  }
  case 'tampered-sdk': {
    appendFileSync(join(sdkDir, 'index.js'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(ran('sdk-eval'))}, '');\n`);
    break;
  }
  case 'abort-during-inspect': {
    const controller = new AbortController();
    signal = controller.signal;
    setImmediate(() => controller.abort(new Error('turn cancelled')));
    break;
  }
  default: throw new Error(`unknown case ${kind}`);
}

let outcome;
try {
  await assertClaudeSdkRuntime(options, signal);
  outcome = 'resolved';
} catch (error) {
  outcome = `rejected: ${error.message}${error.cause ? ` | cause: ${error.cause.message ?? error.cause}` : ''}`;
}
await new Promise((r) => setTimeout(r, 300));
const ranNames = ['managed', 'outside', 'nested', 'parent', 'sdk-eval'].filter((n) => existsSync(ran(n)));
console.log(JSON.stringify({ case: kind, input, outcome, ran: ranNames, execFile: globalThis.__execFileCalls }));
```

`spy.mjs`：

```js
import { createRequire, syncBuiltinESMExports } from 'node:module';
const cp = createRequire(import.meta.url)('node:child_process');
const original = cp.execFile;
globalThis.__execFileCalls = [];
cp.execFile = function (...args) {
  const opts = args.find((a) => a && typeof a === 'object' && !Array.isArray(a));
  const record = { file: String(args[0]).split('/').pop(), signalAbortedAtCall: opts?.signal?.aborted ?? null, spawned: false };
  globalThis.__execFileCalls.push(record);
  const child = original.apply(this, args);
  record.pid = child.pid !== undefined;
  child.on('spawn', () => { record.spawned = true; });
  return child;
};
syncBuiltinESMExports();
```

`primitive.mjs`：

```js
import { execFile } from 'node:child_process';
const c = new AbortController(); c.abort();
const child = execFile(process.execPath, ['-e', ''], { signal: c.signal }, (e) => console.log(JSON.stringify({ node: process.version, pidAssigned: child.pid !== undefined, spawnEvent: spawned, error: e?.name })));
let spawned = false; child.on('spawn', () => { spawned = true; });
```

出力（`<work>` は一時の場所）：

```text
{"case":"healthy","input":{},"outcome":"resolved","ran":["managed"],"execFile":[{"file":"claude","signalAbortedAtCall":null,"spawned":true,"pid":true}]}
{"case":"exports-remap","input":{"nativeManifest":"{\"name\":\"@anthropic-ai/claude-agent-sdk-darwin-arm64\",\"version\":\"0.3.300\",\"exports\":{\"./claude\":\"./claude-alt\"}}"},"outcome":"resolved","ran":["outside"],"execFile":[{"file":"outside-claude","signalAbortedAtCall":null,"spawned":true,"pid":true}]}
{"case":"nested-copy","input":{"nested":"/config/claude-sdk/sdk-<uuid>/node_modules/@anthropic-ai/claude-agent-sdk/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64"},"outcome":"resolved","ran":["nested"],"execFile":[{"file":"claude","signalAbortedAtCall":null,"spawned":true,"pid":true}]}
{"case":"parent-copy","input":{},"outcome":"resolved","ran":["managed"],"execFile":[{"file":"claude","signalAbortedAtCall":null,"spawned":true,"pid":true}]}
{"case":"tampered-sdk","input":{},"outcome":"rejected: Claude SDK is not installed or failed an integrity check. Run `takt install claude-sdk`. | cause: Managed SDK integrity check failed.","ran":["sdk-eval"],"execFile":[]}
{"case":"abort-during-inspect","input":{},"outcome":"rejected: Cannot inspect Claude SDK CLI before startup | cause: The operation was aborted","ran":[],"execFile":[{"file":"claude","signalAbortedAtCall":true,"spawned":true,"pid":true}]}
abort-during-inspect を 20 回: {"runs":20,"abortedAtCall":20,"spawned":20,"cliRan":0}
{"node":"v24.22.3","pidAssigned":true,"spawnEvent":true,"error":"AbortError"}
```

問い合わせの側の再現（1-4 の後半）。`<w>` は一時の場所、`<repo>` は `npm ci` した作業ツリー。

```sh
mkdir -p <w>/node_modules/@anthropic-ai
cp -R <repo>/node_modules/@anthropic-ai/claude-agent-sdk <w>/node_modules/@anthropic-ai/
N=<w>/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64; mkdir -p $N
for n in hashed alt explicit; do printf '#!/bin/sh\necho "%s $*" >> <w>/launched\nexit 1\n' $n > <w>/$n-claude; chmod 755 <w>/$n-claude; done
cp <w>/hashed-claude $N/claude; ln -s <w>/alt-claude $N/claude-alt
echo '{"name":"@anthropic-ai/claude-agent-sdk-darwin-arm64","version":"0.3.300","exports":{"./claude":"./claude-alt"}}' > $N/package.json
for m in unset explicit; do HOME=<w>/home node q.mjs <w>/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs <w>/explicit-claude $m; done
cat <w>/launched
```

`q.mjs`：

```js
import { pathToFileURL } from 'node:url';
const [sdkEntry, explicit, mode] = process.argv.slice(2);
const { query } = await import(pathToFileURL(sdkEntry).href);
const options = { env: { PATH: '/usr/bin:/bin' }, cwd: process.env.TMPDIR, ...(mode === 'explicit' ? { pathToClaudeCodeExecutable: explicit } : {}) };
try {
  for await (const _ of query({ prompt: 'x', options })) { /* the fake CLI exits */ }
  console.log(mode, 'done');
} catch (e) { console.log(mode, 'error:', String(e.message).slice(0, 160)); }
```

出力：

```text
unset error: Claude Code process exited with code 1
explicit error: Claude Code process exited with code 1
alt --output-format stream-json --verbose --input-format stream-json
explicit --output-format stream-json --verbose --input-format stream-json
```

### 問い合わせの側の中断（1-5）

`<repo>` は `a2371ed62` で `npm ci` と `npm run build` をした作業ツリー、`<w>` は一時の場所。`spy.mjs` と `repro.mjs` は scratchpad に置いて流した。

```sh
mkdir -p <w>/home <w>/tmp
for m in unset explicit; do
  env -i HOME=<w>/home TMPDIR=<w>/tmp PATH="<repo>/bin:/usr/bin:/bin:<node の bin>" node --import ./spy.mjs repro.mjs <repo> $m
done
```

`spy.mjs`：

```js
import { createRequire, syncBuiltinESMExports } from 'node:module';
const cp = createRequire(import.meta.url)('node:child_process');
globalThis.__spawnCalls = [];
for (const name of ['spawn', 'execFile']) {
  const original = cp[name];
  cp[name] = function (...args) {
    const opts = args.find((a, i) => i > 0 && a && typeof a === 'object' && !Array.isArray(a));
    const record = { fn: name, file: String(args[0]).split('/').pop(), signalAbortedAtCall: opts?.signal?.aborted ?? null, spawnEvent: false };
    globalThis.__spawnCalls.push(record);
    const child = original.apply(this, args);
    record.pidAssigned = child.pid !== undefined;
    child.on('spawn', () => { record.spawnEvent = true; });
    child.on('exit', (code, signal) => { record.exit = { code, signal }; });
    return child;
  };
}
syncBuiltinESMExports();
```

`repro.mjs`：

```js
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [repo, mode] = process.argv.slice(2);
const work = realpathSync(mkdtempSync(join(process.env.TMPDIR, 'q245-')));
process.env.TAKT_CONFIG_DIR = join(work, 'config');
const launched = join(work, 'launched');
const fakeCli = join(work, 'claude');
writeFileSync(fakeCli, `#!/bin/sh\necho "managed-cli $*" >> ${JSON.stringify(launched)}\nexit 1\n`, { mode: 0o755 });
const realSdk = join(repo, 'node_modules/@anthropic-ai/claude-agent-sdk');
const npm = join(work, 'npm.cjs');
writeFileSync(npm, `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const name = '@anthropic-ai/claude-agent-sdk';
fs.cpSync(${JSON.stringify(realSdk)}, path.join('node_modules', name), { recursive: true });
const nativeName = name + '-' + process.platform + '-' + process.arch;
const native = path.join('node_modules', nativeName);
fs.mkdirSync(native, { recursive: true });
fs.writeFileSync(path.join(native, 'package.json'), JSON.stringify({ name: nativeName, version: manifest.dependencies[name] }));
fs.copyFileSync(${JSON.stringify(fakeCli)}, path.join(native, 'claude')); fs.chmodSync(path.join(native, 'claude'), 0o755);
`, { mode: 0o755 });

const { installManagedSdk } = await import(join(repo, 'dist/infra/managed-providers/package.js'));
const { QueryExecutor } = await import(join(repo, 'dist/infra/claude/executor.js'));
await installManagedSdk('claude-sdk', { npmPath: npm });
globalThis.__spawnCalls.length = 0;
const controller = new AbortController();
controller.abort(new Error('turn cancelled'));
const input = { abortSignalAbortedBeforeExecute: controller.signal.aborted, pathToClaudeCodeExecutable: mode === 'explicit' ? 'explicit fake CLI' : 'unset' };
const explicit = join(work, 'explicit-claude');
writeFileSync(explicit, `#!/bin/sh\necho "explicit-cli $*" >> ${JSON.stringify(launched)}\nexit 1\n`, { mode: 0o755 });
const cwd = join(work, 'cwd'); mkdirSync(cwd);
const result = await new QueryExecutor().execute('x', {
  cwd, abortSignal: controller.signal,
  ...(mode === 'explicit' ? { pathToClaudeCodeExecutable: explicit } : {}),
});
await new Promise((r) => setTimeout(r, 500));
console.log(JSON.stringify({
  mode, input,
  output: { success: result.success, interrupted: result.interrupted ?? null, error: result.error ?? null },
  childProcessCalls: globalThis.__spawnCalls,
  cliWroteLaunchLine: existsSync(launched) ? readFileSync(launched, 'utf8').trim().split('\n') : [],
}));
```

出力：

```text
{"mode":"unset","input":{"abortSignalAbortedBeforeExecute":true,"pathToClaudeCodeExecutable":"unset"},"output":{"success":false,"interrupted":true,"error":"Query interrupted"},"childProcessCalls":[{"fn":"spawn","file":"claude","signalAbortedAtCall":false,"spawnEvent":true,"pidAssigned":true,"exit":{"code":1,"signal":null}}],"cliWroteLaunchLine":["managed-cli --output-format stream-json --verbose --input-format stream-json --setting-sources=project --permission-mode=acceptEdits --include-partial-messages"]}
{"mode":"explicit","input":{"abortSignalAbortedBeforeExecute":true,"pathToClaudeCodeExecutable":"explicit fake CLI"},"output":{"success":false,"interrupted":true,"error":"Query interrupted"},"childProcessCalls":[{"fn":"spawn","file":"explicit-claude","signalAbortedAtCall":false,"spawnEvent":true,"pidAssigned":true,"exit":{"code":1,"signal":null}}],"cliWroteLaunchLine":["explicit-cli --output-format stream-json --verbose --input-format stream-json --setting-sources=project --permission-mode=acceptEdits --include-partial-messages"]}
```
