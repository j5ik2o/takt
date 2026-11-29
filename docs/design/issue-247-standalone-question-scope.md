# #247 の設計：単独の質問の担当を、許可範囲の中のリポジトリからだけ決める

- issue: https://github.com/j5ik2o/takt/issues/247
- 穴を持ち込んだ直し：[#96](https://github.com/j5ik2o/takt/pull/96)（ゴールに属さない質問の担当を、呼び出しの引数 `cwd` のリポジトリから決める）
- 材料：本家へのドラフト（D2）の準備の実測 `~/.orca/bots/takt/memory/handoff/upstream-drafts/D2-96.md` の P7〜P10 と、再判定 `reclassify-20261129.md` の D2 の節
- 木：統合ブランチ integration/takt-mcp の 8d76e36cf（8d76e36cf36ab50225d3c08d169408fc45723e6a）。行番号はこの木のもの。本家の main は 1b1e6bb7c
- Quint：使わない（4 を参照）

## 結論

manager 以外のサーバー（単独の質問の道具を持つのは `toolSet: 'all'` だけ）で単独の質問の担当を決めるときに、2つを確かめる。

1. cwd を含む Git リポジトリの根が、サーバーの許可範囲（`allowedProjectRoot`）の中にある
2. その根が workspace に属すなら、workspace のリポジトリがすべて許可範囲の中にある。ただし、許可範囲そのものが workspace のリポジトリの根なら通す。リポジトリの根で起動したサーバーが workspace の質問を扱う、本家からの形である

どちらかが外れたら、3つの道具（登録・一覧・取り下げ）をエラーで止める。許可範囲の中で近い根に寄せることはしない。

直すのは、許可範囲の外に届く2つである。1つは P8（リポジトリの下の階層で起動したサーバー）で、もう1つは、親フォルダで起動したサーバーから、許可範囲の外のリポジトリを含む workspace に届く形（再判定の P10 の別条件）である。P7（入れ子のリポジトリ）と P9（linked worktree）は許可範囲の中で起きるので中とし、`docs/known-gaps.md` に1行ずつ書いた。

## 1. 今の動き

### コードの経路

manager 以外のサーバーでは、`operation`（`src/features/mcp/server.ts:213-220`）が担当を `undefined` のままにし、許可範囲を起動時の `allowedProjectRoot` のままにする。`assertCwdAllowedByMcpRoot`（`server.ts:220`、本体は `operations.ts:273-277`）が確かめるのは、渡された cwd そのものが許可範囲の中にあるかだけである。3つの道具は `if (options.toolSet !== 'read-only')`（`server.ts:361`）の中で登録するので、`read-only` のサーバーには無い。

その後、3つの道具は `assignmentForStandaloneInquiry`（`server.ts:203-207`）で担当を決める。

1. `resolveGitRepositoryDirectory(cwd)`（`src/infra/task/gitRepositoryDirectory.ts:6-13`）で `git rev-parse --show-toplevel` の結果を realpath にする
2. その根を `resolveCurrentManagerAssignment`（`src/features/manager/assignment.ts:29-38`）に渡す。根が workspace に属していれば workspace の担当、属していなければリポジトリ単独の担当になる

この根も、workspace のほかのリポジトリも、許可範囲と比べる所が無い。登録（`server.ts:362-370`）は、続けて `resolveAssignedProjectRoot`（`assignment.ts:40-50`）で同じ根を求め、それを cwd にして `askTaktStandaloneQuestion` に渡す。保存した後、`sendSavedStandaloneQuestionNotification`（`src/features/manager/notifications.ts:16-21`）が、その cwd の `.takt/config.yaml` を `resolveManagerConfig` で読む。質問の保存先は担当ごとに分かれ、workspace なら workspace に1つである（`src/infra/goals/standalone-inquiries.ts:159-164`）。

cwd は許可範囲の中にあり、`--show-toplevel` は cwd 自身かその上を返す。そのため、根が許可範囲の外になるのは、根が許可範囲より上にあるとき、つまりリポジトリの下の階層でサーバーを起動したときだけである。

### 隔離した場所で流した再現

scratchpad に使い捨てのスクリプトを置き、`tsx` で木の `src` を直接読み込んで流した（リポジトリには入れていない）。サーバーは `createTaktMcpServer` を `InMemoryTransport` でつなぎ、`toolSet: 'all'` で作った。HOME と TAKT_CONFIG_DIR は一時の場所で、`GIT_CONFIG_GLOBAL=/dev/null` にした。同じスクリプトを、統合ブランチの先端と、本家の main の一時の作業ツリー（node_modules はこの木のものをリンク）の両方で流した。

表の `<R>` はどの Git リポジトリにも入らない一時の親フォルダ、`A` は `<R>/project-a` のリポジトリ、`<O>` は `<R>` の外のリポジトリである。エラー文のパスは、MCP の応答の時点で `[path]` に置き換わっている。

| # | 入力 | 統合ブランチ 8d76e36cf | 本家 1b1e6bb7c |
|---|---|---|---|
| P7 | 許可範囲＝A。A に `A-seed`。cwd＝A の中の入れ子のリポジトリ `A/nested` | 一覧は空。`A-seed` の取り下げは `not found`。登録は成功し、`A/nested` の保存先に入る（`operation.cwd`＝`A/nested`）。cwd＝A の一覧は `A-seed` を返す | 一覧は `A-seed`。取り下げは成功。登録は `Git repository is not assigned to this manager` |
| P8 | 許可範囲＝`A/packages/x`。A に `A-seed` と `A-seed-2`。cwd＝`A/packages/x` | 一覧は `A-seed-2,A-seed`。`A-seed` の取り下げは成功し、A の保存先で withdrawn になる。登録は成功し、A の保存先に入る（`operation.cwd`＝A） | 一覧は空。取り下げは `not found`。登録は `not assigned`。A の保存先は変わらない |
| P8 の設定 | P8 と同じ起動で、`A/.takt/config.yaml` を壊れた YAML にする | 登録は `Configuration error: failed to parse [path] …` を返す。A の設定を読んでいる。質問は A の保存先に残る | `not assigned`。A の保存先は空 |
| P8 の workspace 版 | 許可範囲＝`A/packages/x`。workspace W＝{A, `<O>`}。W に `<O>` から登録した `from-O` | 一覧は `from-O`。登録は成功し、W の保存先に入る（`operation.cwd`＝A） | **同じ** |
| 親フォルダからの workspace | 許可範囲＝`<R>`。W＝{A, `<O>`}。W に `from-O`。cwd＝A | 一覧は `from-O`。`from-O` の取り下げは成功し、W の保存先で withdrawn になる | git のエラー（P9 の行と同じく `<R>` で起動すると担当を求められない。D2 の P10 でも同じ） |
| 根からの workspace | 許可範囲＝A（リポジトリの根）。W＝{A, `<O>`}。W に `from-O` | 一覧は `from-O` | **同じ** |
| P9 | 許可範囲＝`<R>`。A は manager を使ったことがあり（`managerUsed`）、`A-seed` がある。cwd＝`<R>/a-wt`（A の linked worktree） | 一覧は空（`A-seed` は出ない）。登録は成功し、worktree 自身の保存先に入る（`operation.cwd`＝`<R>/a-wt`）。`readDaemonProjectRoutes` が返す `<R>` の下の経路は `<R>/project-a` だけで、worktree は無い | 一覧も登録も `git rev-parse --show-toplevel … not a git repository` |
| 設定の誤り | 許可範囲＝A。`A/.takt/config.yaml` を壊れた YAML にする。cwd＝A で同じ登録を2回 | 2回とも `Configuration error` を返すが、A の保存先に同じ質問が2件残る | **同じ** |

P7〜P9 はどれも、issue のとおりに再現した。範囲から外すものは無い。P9 で測ったのは、worktree が daemon の経路に無いことまでで、質問が TUI・Slack で人に届かないことは測っていない。

「親フォルダからの workspace」は issue に無い行で、再判定の P10 の別条件をコードからの判断でなく実行で確かめたものである。最後の行（設定の誤り）も #247 の範囲の外だが、P8 の設定を調べているときに見つけた。通知の前に保存するので、エラーを見て登録し直すと質問が重なる。本家にもある。

## 2. 重さ

元帥の線の重い4つ（秘密が漏れる・データを失う・許可の範囲の外に届く・守りの仕組みを素通りする）と照らした。

| 穴 | 当たるもの | 重さ | 扱い |
|---|---|---|---|
| P8 | 許可の範囲の外に届く。許可範囲 `A/packages/x` のサーバーが、範囲の上にある A の担当の質問を読み、取り下げ、登録できる。登録の通知は範囲の外の `A/.takt/config.yaml` を読む | 重。#96 から | この設計で直す（確認 1） |
| 親フォルダからの workspace | 許可の範囲の外に届く。許可範囲 `<R>` のサーバーが、範囲の外の `<O>` から登録した質問を読み、取り下げられる | 重。#96 から | この設計で直す（確認 2） |
| P8 の workspace 版 | 許可の範囲の外に届く。範囲の外の `<O>` から登録した質問まで読める | 重。本家からある | 確認 1 で一緒に閉じる |
| P7 | 当たらない。入れ子の `A/nested` は許可範囲の中にある。今まで通っていた A の質問の一覧・取り下げが、`A/nested` の cwd では通らなくなる | 中 | known-gaps |
| P9 | 当たらない。worktree は許可範囲の中にあり、保存したデータも残る。daemon の経路に乗らず、人に届かない見込み | 中 | known-gaps |
| schemas.ts:185 の文言 | 当たらない。入力の説明が実装と食い違う | 軽 | 直しで cwd の意味が変わるので、同じ変更で書き直す（3 を参照） |
| 設定の誤りで登録が重なる | 当たらない。データは失わず、重なるだけ | 中 | known-gaps（本家にもある） |
| 根からの workspace | 範囲の外の `<O>` の質問を読む点では同じ形だが、本家からあり、workspace の設計どおりの共有と見る | 判断を上げる | この設計では変えない |

最後の行は、上げる点の1に書いた。workspace は人が `takt_add_workspace_repository` などで明示して作る担当の単位で、単独の質問の保存先も workspace に1つである。manager の会話のサーバーも同じ単位で質問を扱う。リポジトリの根で起動したサーバーは、本家でも起動時の担当として workspace を持つ（本家の `server.ts:169-171`）。ここを許可範囲で絞ると、いちばん普通の起動の形が本家より狭くなる。

## 3. 直し方

### 担当を決める範囲

`assignmentForStandaloneInquiry`（`server.ts:203-207`）に、結論の2つの確認を足す。

```ts
const assignmentForStandaloneInquiry = async (cwd: string, assignment: ManagerAssignment | undefined): Promise<ManagerAssignment> => {
  if (assignment !== undefined) return assignment;
  const allowedRoot = operationDeps.allowedProjectRoot!;
  const repositoryDirectory = await resolveGitRepositoryDirectory(cwd);
  if (!isPathAllowedByMcpRoot(repositoryDirectory, allowedRoot)) {
    throw new Error(`Git repository of cwd is outside the allowed project root; start takt-mcp at the repository root or above it: ${repositoryDirectory}`);
  }
  const current = await resolveCurrentManagerAssignment({ kind: 'repository', repositoryDirectory }, globalConfigDirectory);
  if (current.kind === 'workspace' && !current.repositoryDirectories.includes(allowedRoot)
    && !current.repositoryDirectories.every((directory) => isInside(directory, allowedRoot))) {
    throw new Error(`Workspace of cwd has repositories outside the allowed project root: ${current.name}`);
  }
  return current;
};
```

- `isInside` は、保存済みのパスと許可範囲を `path.relative` で比べる、realpath を取らない判定にする。workspace に保存したパスは作るときに realpath にしてある（`workspaceRegistry.ts` の `createWorkspace`）。`isPathAllowedByMcpRoot` は `realpathSync` を呼ぶので、消えたリポジトリが workspace に残っていると例外になる。消えたリポジトリは、許可範囲の外のパスなら外として扱う
- `current.repositoryDirectories.includes(allowedRoot)` が、リポジトリの根で起動したサーバーの形である。許可範囲は realpath なので、保存済みのパスと文字列で比べられる
- 3つの道具は、どれも最初にこの関数を呼ぶ。一覧・取り下げは保存先を開く前に、登録は保存と通知の前に止まる
- 根が許可範囲と同じとき（普通の形）と、根が許可範囲の中にあるとき（`<R>` で起動した共有のサーバー、P7、P9）で、workspace に属さないものは今と変わらない
- エラー文のパスは `errorResult` の `safeExternalErrorMessage` が `[path]` に置き換える。今の `not assigned` のエラーと同じ扱いになる。workspace の名前は人が付けたもので、manager の道具でも返している
- 根をこの関数から返して、登録の `resolveAssignedProjectRoot` の2回目の `git rev-parse` を省く形も考えた。これは速さの話で穴とは関係が無いので、採らない

### 許可範囲の外の根を渡されたときの応答

エラーにする。許可範囲の中で最も近い根に寄せる形は採らない。

P8 では、許可範囲の中に cwd を含むリポジトリの根が無い。寄せる先は、起動したディレクトリそのもの（#96 の前の担当 `{ kind: 'repository', repositoryDirectory: allowedProjectRoot }`）しかない。その担当は `resolveCurrentManagerAssignment` の中の `findWorkspaceForRepository`（`src/infra/config/global/workspaceRegistry.ts:78-80`）が `--show-toplevel` を求め直すので、A が workspace に属せば W になる。本家の再現（P8 の workspace 版）で、この形が `<O>` の質問まで読むことを確かめた。属さなければ、どの daemon の経路にも乗らない保存先になり、登録は `not assigned` で失敗する。寄せても穴が残るか、人に届かない保存先ができるかのどちらかである。

親フォルダからの workspace でも、寄せる先は無い。workspace の質問は workspace に1つの保存先にあり、許可範囲の中のリポジトリから登録したものだけを選んで見せる仕組みは無い（保存した cwd で絞らない）。

### 通知が読む設定の cwd

追加の仕組みは要らない。登録の cwd は `resolveAssignedProjectRoot(input.cwd, current)` が返す根で、確認 1 と同じ `--show-toplevel` の結果である。確認を通った根は許可範囲の中にあるので、`sendSavedStandaloneQuestionNotification` が読む `.takt/config.yaml` も許可範囲の中になる。これは red の R2 で固める。

### 既存の呼び方との互換

本番で `createTaktMcpServer` を呼ぶのは、`src/app/mcp/index.ts:91`（stdio）、`:147`（HTTP の常駐）、`src/features/manager/managerMcpConnection.ts:14`（manager）の3か所だけである。`takt-mcp` のエントリポイントを子プロセスとして起動するのは `src/features/interactive/taskStateMcp.ts:23-28` だけで、`--tool-set read-only` を付けている。

- **manager の会話から**：`toolSet: 'manager'` で作るので、担当が `undefined` にならず、この確認を通らない。変わらない
- **takt-mcp の stdio と HTTP の常駐サーバー**：どちらも `allowedProjectRoot` を渡さず、`process.cwd()` の realpath が許可範囲になる（`src/app/mcp/index.ts:73-83`、`server.ts:176`）。起動するディレクトリは MCP クライアントか人が決める。リポジトリに `.mcp.json` は無い
  - リポジトリの根で起動した形は、workspace に属していても変わらない
  - 親フォルダで起動した形は、workspace に属さないリポジトリと、リポジトリがすべて許可範囲の中にある workspace では変わらない。許可範囲の外のリポジトリを含む workspace はエラーになる。本家ではこの起動で担当を求められず、どの cwd でも git のエラーだった
  - リポジトリの下の階層で起動した形はエラーになる。workspace に属さないリポジトリでは、本家と比べて一覧が「空」から「エラー」に変わる。登録は本家でもエラーで、取り下げは本家でも `not found` だった。workspace に属するリポジトリでは、本家で読めた W の質問が読めなくなる（上げる点の2）
- **試験**：既存の試験は、許可範囲をリポジトリの根か、リポジトリの上の親にしていて、workspace を使っていない（`it-goal-mcp-stdio.test.ts:94`、`:1706`）。どちらも通るはずである

### 文言

cwd の意味が「許可範囲の中のリポジトリ」に変わるので、同じ変更で次の説明を書き直す（上げる点の3）。

- `src/features/mcp/schemas.ts:185` の cwd の説明（古い `The current manager assignment selects the standalone inquiry owner.`）
- `server.ts:364`、`:373`、`:379` の3つの道具の説明
- `docs/cli-reference.md:374` と `docs/cli-reference.ja.md:374` の許可範囲の説明に、単独の質問の道具ではリポジトリの根（workspace なら workspace のリポジトリ）も許可範囲の中にある必要があることを1文足す

## 4. 状態遷移

触れない。質問の状態（pending・answered・withdrawn）の遷移も、保存の順序も変えず、どの担当の保存先を開くかの前に、パスの包含を確かめるだけだからである。同じ理由で Quint のモデルも作らない。

## 5. red のテストと本番の直し

### red のテスト（Sonnet）

ファイルはどれも `src/__tests__/it-goal-mcp-stdio.test.ts` で、describe `standalone inquiries through a shared non-manager MCP server`（`:1672`）に足す。この describe は `.tmp` の下の親フォルダを許可範囲にした共有のサーバーを作る。R1〜R3、G3、G5 は `createTaktMcpServer` を自分の許可範囲で作り直す。R4 と G5 の「許可範囲の外のリポジトリ」は、親フォルダとは別に `.tmp` の下へ `mkdtemp` で作る。このファイルは heavy IT（`scripts/test-classification.mjs:27`、`tsconfig.tests.json:437`）なので、`npm test -- src/__tests__/it-goal-mcp-stdio.test.ts` で絞って流し、`releaseVerificationWiring.test.ts` も単独で流す。

| # | 試験の名前 | 何を確かめるか | 本番のどこを外せば落ちるか |
|---|---|---|---|
| R1 | `rejects listing, withdrawing and asking when the repository of cwd lies above the allowed root` | 許可範囲＝`projectA/packages/x`、A の保存先に1件。一覧・取り下げ・登録がどれも `isError` で、文に `outside the allowed project root` を含み、`projectA` のパスを含まない。A の保存先は元の1件だけで、pending のまま | 確認 1。外すと一覧が A の1件を返す |
| R2 | `does not read the configuration of the repository above the allowed root when asking` | R1 と同じ起動で `projectA/.takt/config.yaml` を壊れた YAML にする。登録のエラー文が `outside the allowed project root` で、`Configuration error` を含まない。A の保存先は空 | 確認 1。外すと `Configuration error` が返り、A に質問が残る |
| R3 | `rejects the workspace of the repository above the allowed root` | `createWorkspace` で W＝{projectA, projectB}、W に1件。許可範囲＝`projectA/packages/x` で一覧と登録が `isError`。W の保存先は元の1件だけ | 確認 1。外すと一覧が W の1件を返す。本家でも落ちる（本家からある穴） |
| R4 | `rejects a workspace with repositories outside the allowed root from a server started above its repositories` | 共有のサーバー（許可範囲＝親フォルダ）。W＝{projectA, 外のリポジトリ}、W に外のリポジトリから登録した1件。cwd＝projectA の一覧・取り下げ・登録が `isError`。W の保存先は元の1件だけで、pending のまま | 確認 2。外すと一覧が W の1件を返し、取り下げが通る |
| G1 | 既存 `lists, creates and withdraws the inquiries of the project given by cwd, not of the server root`（`:1720`） | 親フォルダを許可範囲にしたサーバーで、A・B それぞれの担当で扱う。直す前も後も緑 | 確認 1 を「根＝許可範囲」と強くしすぎると落ちる |
| G2 | 既存 `reads and withdraws only the assigned repository with %s tools`（`:292`） | manager と all の両方で、担当の外は扱えない。直す前も後も緑 | manager の側の経路を変えると落ちる |
| G3 | `keeps serving a subdirectory cwd when the allowed root is the repository root` | 許可範囲＝projectA、cwd＝`projectA/sub`。一覧が A の1件を返し、登録は A の保存先に入って `operation.cwd`＝projectA。直す前も後も緑 | 確認 1 の対象を根でなく cwd と取り違える、または根と許可範囲の一致を求めると落ちる |
| G4 | `keeps serving a workspace whose repositories are all inside the allowed root` | 共有のサーバー。W＝{projectA, projectB}、W に1件。cwd＝projectA と projectB の一覧が W の1件を返し、projectB からの登録は W の保存先に入る。直す前も後も緑 | 確認 2 で workspace をすべて拒むと落ちる |
| G5 | `keeps serving the workspace from a server started at one of its repositories` | 許可範囲＝projectA。W＝{projectA, 外のリポジトリ}、W に外のリポジトリから登録した1件。cwd＝projectA の一覧が W の1件を返す。直す前も後も緑で、本家と同じ | 確認 2 の「許可範囲そのものが workspace のリポジトリ」の条件を落とすと落ちる |

P7 と P9 の今の動きを固める試験は足さない。強くしすぎた確認は G1 と G3 で捕まえられる。今の動きを試験で固めると、known-gaps の行を直すときに試験を書き換えることになる。

### 本番の直し（muse）

| # | ファイル | 何を変えるか | 緑になる試験 |
|---|---|---|---|
| M1 | `src/features/mcp/server.ts:203-207` | `assignmentForStandaloneInquiry` に 3 の確認 1 と確認 2 を足す。`isPathAllowedByMcpRoot` を `./operations.js` の import（`:86`）に足す。確認 2 の判定は realpath を取らない | R1〜R4 |
| M2 | `src/features/mcp/server.ts:364`、`:373`、`:379` | 3つの道具の説明に、cwd を含む Git リポジトリ（workspace なら workspace のリポジトリ）が MCP の許可範囲の中にある必要があることを書く | なし（説明の文字列） |
| M3 | `src/features/mcp/schemas.ts:185` | cwd の説明を、cwd を含むリポジトリの担当が持ち主を決めること、そのリポジトリが許可範囲の中にある必要があることに書き直す | なし |
| M4 | `docs/cli-reference.md:374`、`docs/cli-reference.ja.md:374` | 3 の文言の1文を足す | なし |

M1 を入れたら、R1〜R4 と G1〜G5 を含むファイルを絞って流し、`npm run lint` と `npm test` を通す。

## 6. 本家の main（1b1e6bb7c）

本家の3つの道具は、manager 以外のサーバーでも `assignment ?? await currentAssignment()` で起動時の担当を使う（本家の `src/features/mcp/server.ts:304-324`、起動時の担当は `:169-171`）。cwd は担当の決め方に使わない。

- **P8（workspace でない形）は本家に無い。** 再現の表のとおり、一覧は空、取り下げは `not found`、登録は `not assigned` だった。#96 が持ち込んだ形である
- **親フォルダからの workspace も本家に無い。** 本家では親フォルダで起動すると担当を求められず、git のエラーになる。これも #96 が持ち込んだ形である
- **P8 の workspace 版は本家にもある。** 起動時の担当を求める `findWorkspaceForRepository` が `--show-toplevel` を求め直すので、`A/packages/x` で起動しても W の担当になる。一覧は `<O>` の質問を返し、登録は A の設定を読む
- **根からの workspace も本家にある。** 本家の設計どおりの形で、この直しでも変えない
- P7 と P9 は本家に無い。本家では P7 の入れ子は A の担当のままで、P9 の親フォルダでの起動は git のエラーになる
- 設定の誤りで登録が重なる穴は本家にもある

#96 とこの直しを合わせると、#96 が持ち込んだ重いもの（P8 と親フォルダからの workspace）は残らない。D2 を出し直すときは、この2つを合わせたものを出す。本文には、本家にもある P8 の workspace 版をこの直しが閉じることを書く。リポジトリの下の階層で起動した workspace の利用者には、W の質問が読めなくなる変更になることも書く。P7 と P9 は中として「この PR で直さないこと」に書く。

## known-gaps に足した行

`docs/known-gaps.md` に節「単独の質問の担当（#247）」を作り、3行足した。P7、P9、設定の誤りで登録が重なる穴の3つである。重いものは直すので書かない。schemas.ts の文言は M3 で直すので書かない。

## 上げる点

1. **根からの workspace を変えない。** リポジトリの根で起動したサーバーが、許可範囲の外のリポジトリから登録した workspace の質問を扱う形は、本家からあり、workspace の設計どおりの共有と見た。再判定の線で重と見るなら、本家にもある穴として別の issue にする
2. **リポジトリの下の階層で起動したサーバーは、workspace の質問を読めなくなる。** 本家より狭くなるのはこの形だけで、P8 の workspace 版を閉じる代わりである
3. **schemas.ts の文言を known-gaps に回さず、直しに入れた。** 元帥の決めでは軽いものは known-gaps だが、直しで cwd の意味が変わるので、残すと古い文がもう1つ増える。M2・M4 も同じ理由で muse の範囲に入れた
4. **親フォルダからの workspace を直しに入れた。** issue の P8 には無いが、再判定の表の P10 の別条件で重（c）とされ、実行で再現したので、P8 と同じ直しに含めた
5. **known-gaps の3行目は #96 から来た穴ではない。** 設定の誤りで登録が重なる穴は本家にもあるが、見つけた経緯から #247 の行として書いた

## 確かめていないこと

- サブモジュールを cwd にした P7。`--show-toplevel` が入れ子と同じ形を返す見込みで、測っていない
- P7・P9 で入った質問が TUI・daemon・Slack で人に届かないこと。worktree が `readDaemonProjectRoutes` に無いことまでを測った
- 3 の確認を入れた木での再現。本番のコードは書かない決まりなので、R1〜R4 の緑は muse の直しの後に確かめる
- 本家の利用者が、manager 以外の `takt-mcp` をリポジトリの下の階層や、許可範囲の外のリポジトリを含む workspace の親フォルダで起動しているか
