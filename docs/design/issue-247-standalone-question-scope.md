# #247 の設計：単独の質問の担当を、許可範囲の中のリポジトリからだけ決める

- issue: https://github.com/j5ik2o/takt/issues/247
- 穴を持ち込んだ直し：[#96](https://github.com/j5ik2o/takt/pull/96)（ゴールに属さない質問の担当を、呼び出しの引数 `cwd` のリポジトリから決める）
- 材料：本家へのドラフト（D2）の準備の実測 `~/.orca/bots/takt/memory/handoff/upstream-drafts/D2-96.md` の P7〜P10 と、再判定 `reclassify-20261129.md` の D2 の節
- 木：統合ブランチ integration/takt-mcp の 8d76e36cf。行番号はこの木のもの。本家の main は 1b1e6bb7c
- Quint：使わない（4 を参照）

## 結論

manager 以外のサーバー（`toolSet` が `all` か `read-only`）で単独の質問の担当を決めるときに、cwd を含む Git リポジトリの根がサーバーの許可範囲（`allowedProjectRoot`）の中にあることを確かめる。外にあれば、3つの道具（登録・一覧・取り下げ）をエラーで止める。許可範囲の中で近い根に寄せることはしない。

直すのは P8 だけである。P7（入れ子のリポジトリ）と P9（linked worktree）は許可範囲の中で起きるので中とし、`docs/known-gaps.md` に1行ずつ書いた。

## 1. 今の動き

### コードの経路

manager 以外のサーバーでは、`operation`（`src/features/mcp/server.ts:213-220`）が担当を `undefined` のままにし、許可範囲を起動時の `allowedProjectRoot` のままにする。`assertCwdAllowedByMcpRoot`（`server.ts:220`、本体は `operations.ts:273-277`）が確かめるのは、渡された cwd そのものが許可範囲の中にあるかだけである。

その後、3つの道具は `assignmentForStandaloneInquiry`（`server.ts:203-207`）で担当を決める。

1. `resolveGitRepositoryDirectory(cwd)`（`src/infra/task/gitRepositoryDirectory.ts:6-13`）で `git rev-parse --show-toplevel` の結果を realpath にする
2. その根を `resolveCurrentManagerAssignment`（`src/features/manager/assignment.ts:29-38`）に渡す。根が workspace に属していれば workspace の担当、属していなければリポジトリ単独の担当になる

この根を許可範囲と比べる所が無い。登録（`server.ts:362-370`）は、続けて `resolveAssignedProjectRoot`（`assignment.ts:40-50`）で同じ根を求め、それを cwd にして `askTaktStandaloneQuestion` に渡す。保存した後、`sendSavedStandaloneQuestionNotification`（`src/features/manager/notifications.ts:16-21`）が、その cwd の `.takt/config.yaml` を `resolveManagerConfig` で読む。質問の保存先は担当ごとに分かれる（`src/infra/goals/standalone-inquiries.ts:159-164`）。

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
| 比べるための形 | 許可範囲＝A（リポジトリの根）。W＝{A, `<O>`}。W に `from-O` | 一覧は `from-O` | **同じ** |
| P9 | 許可範囲＝`<R>`。A は manager を使ったことがあり（`managerUsed`）、`A-seed` がある。cwd＝`<R>/a-wt`（A の linked worktree） | 一覧は空（`A-seed` は出ない）。登録は成功し、worktree 自身の保存先に入る（`operation.cwd`＝`<R>/a-wt`）。`readDaemonProjectRoutes` が返す `<R>` の下の経路は `<R>/project-a` だけで、worktree は無い | 一覧も登録も `git rev-parse --show-toplevel … not a git repository` |
| 設定の誤り | 許可範囲＝A。`A/.takt/config.yaml` を壊れた YAML にする。cwd＝A で同じ登録を2回 | 2回とも `Configuration error` を返すが、A の保存先に同じ質問が2件残る | **同じ** |

P7〜P9 はどれも、issue のとおりに再現した。範囲から外すものは無い。P9 で測ったのは、worktree が daemon の経路に無いことまでで、質問が TUI・Slack で人に届かないことは測っていない。

最後の行（設定の誤り）は #247 の範囲の外だが、P8 の設定を調べているときに見つけた。通知の前に保存するので、エラーを見て登録し直すと質問が重なる。本家にもある。

## 2. 重さ

元帥の線の重い4つ（秘密が漏れる・データを失う・許可の範囲の外に届く・守りの仕組みを素通りする）と照らした。

| 穴 | 当たるもの | 重さ | 扱い |
|---|---|---|---|
| P8 | 許可の範囲の外に届く。許可範囲 `A/packages/x` のサーバーが、範囲の上にある A の担当の質問を読み、取り下げ、登録できる。登録の通知は範囲の外の `A/.takt/config.yaml` を読む | 重 | この設計で直す |
| P8 の workspace 版 | 許可の範囲の外に届く。範囲の外の `<O>` から登録した質問まで読める。本家の main からある | 重 | P8 と同じ直しで閉じる（3 を参照） |
| P7 | 当たらない。入れ子の `A/nested` は許可範囲の中にある。今まで通っていた A の質問の一覧・取り下げが、`A/nested` の cwd では通らなくなる | 中 | known-gaps |
| P9 | 当たらない。worktree は許可範囲の中にあり、保存したデータも残る。daemon の経路に乗らず、人に届かない見込み | 中 | known-gaps |
| schemas.ts:185 の文言 | 当たらない。入力の説明が実装と食い違う | 軽 | P8 の直しで cwd の意味が変わるので、同じ変更で書き直す（3 を参照） |
| 設定の誤りで登録が重なる | 当たらない。データは失わず、重なるだけ | 中 | known-gaps（本家にもある） |
| リポジトリの根で起動したサーバーが、workspace の他のリポジトリの質問を読む（比べるための形） | 判断を上げる。下を参照 | — | この設計では変えない |

最後の行は、再判定の表の P10 の別条件（workspace の一部が許可範囲の外）と同じ形で、再判定は重（c）と見ている。統合ブランチと本家の両方で、許可範囲＝A のサーバーが、範囲の外の `<O>` から登録した `from-O` を一覧に出した。

この設計では、これを workspace の設計どおりの共有と見て、変えない。workspace は人が `takt_add_workspace_repository` などで明示して作る担当の単位で、単独の質問の保存先も workspace に1つである（`standalone-inquiries.ts:159-164`）。manager の会話のサーバーも同じ単位で質問を扱う。ここを許可範囲で絞ると、リポジトリの根で起動するいちばん普通の形が、本家より狭くなる。P8 の直しは「cwd のリポジトリの根が許可範囲の中にあるか」を見るので、この形には当たらない。重と見るなら別の issue にする（上げる点の1）。

## 3. 直し方

### 担当を決める範囲

`assignmentForStandaloneInquiry`（`server.ts:203-207`）で、`resolveGitRepositoryDirectory(cwd)` の結果を `isPathAllowedByMcpRoot(repositoryDirectory, operationDeps.allowedProjectRoot)`（`operations.ts:264-271`）で確かめる。外なら `resolveCurrentManagerAssignment` を呼ぶ前に例外を投げる。

```ts
const assignmentForStandaloneInquiry = async (cwd: string, assignment: ManagerAssignment | undefined): Promise<ManagerAssignment> => {
  if (assignment !== undefined) return assignment;
  const repositoryDirectory = await resolveGitRepositoryDirectory(cwd);
  if (!isPathAllowedByMcpRoot(repositoryDirectory, operationDeps.allowedProjectRoot)) {
    throw new Error(`Git repository of cwd is outside the allowed project root; start takt-mcp at the repository root or above it: ${repositoryDirectory}`);
  }
  return resolveCurrentManagerAssignment({ kind: 'repository', repositoryDirectory }, globalConfigDirectory);
};
```

- 3つの道具は、どれも最初にこの関数を呼ぶ。一覧・取り下げは保存先を開く前に、登録は保存と通知の前に止まる
- 根が許可範囲と同じとき（普通の形）と、根が許可範囲の中にあるとき（`<R>` で起動した共有のサーバー、P7、P9）は、今と変わらない
- エラー文のパスは `errorResult` の `safeExternalErrorMessage` が `[path]` に置き換える。今の `not assigned` のエラーと同じ扱いになる
- 根をこの関数から返して、登録の `resolveAssignedProjectRoot` の2回目の `git rev-parse` を省く形も考えた。これは速さの話で穴とは関係が無いので、採らない

### 許可範囲の外の根を渡されたときの応答

エラーにする。許可範囲の中で最も近い根に寄せる形は採らない。

P8 では、許可範囲の中に cwd を含むリポジトリの根が無い。寄せる先は、起動したディレクトリそのもの（#96 の前の担当 `{ kind: 'repository', repositoryDirectory: allowedProjectRoot }`）しかない。その担当は `resolveCurrentManagerAssignment` の中の `findWorkspaceForRepository`（`src/infra/config/global/workspaceRegistry.ts:78-80`）が `--show-toplevel` を求め直すので、A が workspace に属せば W になる。本家の再現（P8 の workspace 版）で、この形が `<O>` の質問まで読むことを確かめた。属さなければ、どの daemon の経路にも乗らない保存先になり、登録は `not assigned` で失敗する。寄せても穴が残るか、人に届かない保存先ができるかのどちらかである。

### 通知が読む設定の cwd

追加の仕組みは要らない。登録の cwd は `resolveAssignedProjectRoot(input.cwd, current)` が返す根で、上の確認と同じ `--show-toplevel` の結果である。確認を通った根は許可範囲の中にあるので、`sendSavedStandaloneQuestionNotification` が読む `.takt/config.yaml` も許可範囲の中になる。これは red の R2 で固める。

### 既存の呼び方との互換

- **manager の会話から**：`managerMcpConnection.ts:14` は `toolSet: 'manager'` で作るので、担当が `undefined` にならず、この確認を通らない。変わらない
- **takt-mcp の stdio と HTTP の常駐サーバー**：どちらも `allowedProjectRoot` を渡さず、`process.cwd()` の realpath が許可範囲になる（`src/app/mcp/index.ts:73-83`、`server.ts:176`）。リポジトリの根、またはリポジトリの上の親フォルダで起動していれば変わらない。リポジトリに `.mcp.json` は無く、起動するディレクトリは MCP クライアントが決める
- **リポジトリの下の階層で起動したサーバー**：変わるのはここだけである。workspace に属さないリポジトリでは、本家と比べて一覧が「空」から「エラー」に変わる。登録は本家でもエラーで、取り下げは本家でも `not found` だった。workspace に属するリポジトリでは、本家で読めた W の質問が読めなくなる（上げる点の2）
- **試験**：既存の試験は、許可範囲をリポジトリの根か、リポジトリの上の親にしている（`it-goal-mcp-stdio.test.ts:94`、`:1706`）。どちらも通るはずである

### 文言

cwd の意味が「許可範囲の中のリポジトリ」に変わるので、同じ変更で次の説明を書き直す。

- `src/features/mcp/schemas.ts:185` の cwd の説明（古い `The current manager assignment selects the standalone inquiry owner.`）
- `server.ts:364`、`:373`、`:379` の3つの道具の説明
- `docs/cli-reference.md:374` と `docs/cli-reference.ja.md:374` の許可範囲の説明に、単独の質問の道具ではリポジトリの根も許可範囲の中にある必要があることを1文足す

## 4. 状態遷移

触れない。質問の状態（pending・answered・withdrawn）の遷移も、保存の順序も変えず、どの担当の保存先を開くかの前に、パスの包含を1つ確かめるだけだからである。同じ理由で Quint のモデルも作らない。

## 5. red のテストと本番の直し

### red のテスト（Sonnet）

ファイルはどれも `src/__tests__/it-goal-mcp-stdio.test.ts` で、describe `standalone inquiries through a shared non-manager MCP server`（`:1672`）に足す。この describe は親フォルダを許可範囲にした共有のサーバーを作るので、R1〜R3 と G3 は `createTaktMcpServer` を自分の許可範囲で作り直す。このファイルは heavy IT（`scripts/test-classification.mjs:27`、`tsconfig.tests.json:437`）なので、`npm test -- src/__tests__/it-goal-mcp-stdio.test.ts` で絞って流し、`releaseVerificationWiring.test.ts` も単独で流す。

| # | 試験の名前 | 何を確かめるか | 本番のどこを外せば落ちるか |
|---|---|---|---|
| R1 | `rejects listing, withdrawing and asking when the repository of cwd lies above the allowed root` | 許可範囲＝`projectA/packages/x`、A の保存先に1件。一覧・取り下げ・登録がどれも `isError` で、文に `outside the allowed project root` を含み、`projectA` のパスを含まない。A の保存先は元の1件だけで、pending のまま | `assignmentForStandaloneInquiry` の確認。外すと一覧が A の1件を返す |
| R2 | `does not read the configuration of the repository above the allowed root when asking` | R1 と同じ起動で `projectA/.takt/config.yaml` を壊れた YAML にする。登録のエラー文が `outside the allowed project root` で、`Configuration error` を含まない。A の保存先は空 | 同じ確認。外すと `Configuration error` が返り、A に質問が残る |
| R3 | `rejects the workspace of the repository above the allowed root` | `createWorkspace` で W＝{projectA, projectB}、W に1件。許可範囲＝`projectA/packages/x` で一覧と登録が `isError`。W の保存先は元の1件だけ | 同じ確認。外すと一覧が W の1件を返す。本家でも落ちる（本家からある穴） |
| G1 | 既存 `lists, creates and withdraws the inquiries of the project given by cwd, not of the server root`（`:1720`） | 親フォルダを許可範囲にしたサーバーで、A・B それぞれの担当で扱う。直す前も後も緑 | 確認を「根＝許可範囲」と強くしすぎると落ちる |
| G2 | 既存 `reads and withdraws only the assigned repository with %s tools`（`:292`） | manager と all の両方で、担当の外は扱えない。直す前も後も緑 | manager の側の経路を変えると落ちる |
| G3 | `keeps serving a subdirectory cwd when the allowed root is the repository root` | 許可範囲＝projectA、cwd＝`projectA/sub`。一覧が A の1件を返し、登録は A の保存先に入って `operation.cwd`＝projectA。直す前も後も緑 | 確かめる対象を根でなく cwd と取り違える、または根と許可範囲の一致を求めると落ちる |

P7 と P9 の今の動きを固める試験は足さない。強くしすぎた確認は G1 と G3 で捕まえられる。今の動きを試験で固めると、known-gaps の行を直すときに試験を書き換えることになる。

### 本番の直し（muse）

| # | ファイル | 何を変えるか | 緑になる試験 |
|---|---|---|---|
| M1 | `src/features/mcp/server.ts:203-207` | `assignmentForStandaloneInquiry` に 3 の確認を足す。`isPathAllowedByMcpRoot` を `./operations.js` の import（`:86`）に足す | R1、R2、R3 |
| M2 | `src/features/mcp/server.ts:364`、`:373`、`:379` | 3つの道具の説明に、cwd を含む Git リポジトリが MCP の許可範囲の中にある必要があることを書く | なし（説明の文字列） |
| M3 | `src/features/mcp/schemas.ts:185` | cwd の説明を、cwd を含むリポジトリの担当が持ち主を決めること、そのリポジトリが許可範囲の中にある必要があることに書き直す | なし |
| M4 | `docs/cli-reference.md:374`、`docs/cli-reference.ja.md:374` | 単独の質問の道具では、cwd を含む Git リポジトリの根も許可範囲の中にある必要があることを1文足す | なし |

M1 を入れたら、R1〜R3 と G1〜G3 を含むファイルを絞って流し、`npm run lint` と `npm test` を通す。

## 6. 本家の main（1b1e6bb7c）

本家の3つの道具は、manager 以外のサーバーでも `assignment ?? await currentAssignment()` で起動時の担当を使う（本家の `src/features/mcp/server.ts:304-324`、起動時の担当は `:169-171`）。cwd は担当の決め方に使わない。

- **P8（workspace でない形）は本家に無い。** 再現の表のとおり、一覧は空、取り下げは `not found`、登録は `not assigned` だった。#96 が持ち込んだ形である
- **P8 の workspace 版は本家にもある。** 起動時の担当を求める `findWorkspaceForRepository` が `--show-toplevel` を求め直すので、`A/packages/x` で起動しても W の担当になる。一覧は `<O>` の質問を返し、登録は A の設定を読む
- P7 と P9 は本家に無い。本家では P7 の入れ子は A の担当のままで、P9 の親フォルダでの起動は git のエラーになる
- 設定の誤りで登録が重なる穴は本家にもある

D2 を出し直すときは、#96 とこの直しを合わせたものを出す。本文には、本家にもある P8 の workspace 版をこの直しが閉じることと、リポジトリの下の階層で起動した workspace の利用者には、W の質問が読めなくなる変更になることを書く。

## known-gaps に足した行

`docs/known-gaps.md` に節「単独の質問の担当（#247）」を作り、3行足した（P7、P9、設定の誤りで登録が重なる穴）。P8 は直すので書かない。schemas.ts の文言は M3 で直すので書かない。

## 確かめていないこと

- サブモジュールを cwd にした P7。`--show-toplevel` が入れ子と同じ形を返す見込みで、測っていない
- P7・P9 で入った質問が TUI・daemon・Slack で人に届かないこと。worktree が `readDaemonProjectRoutes` に無いことまでを測った
- 3 の確認を入れた木での再現。本番のコードは書かない決まりなので、R1〜R3 の緑は muse の直しの後に確かめる
- 本家の利用者が、manager 以外の `takt-mcp` をリポジトリの下の階層で起動しているか
