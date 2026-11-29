# #247 の設計：単独の質問の担当を、許可範囲の中のリポジトリからだけ決める

- issue: https://github.com/j5ik2o/takt/issues/247
- 穴を持ち込んだ直し：[#96](https://github.com/j5ik2o/takt/pull/96)（ゴールに属さない質問の担当を、呼び出しの引数 `cwd` のリポジトリから決める）
- 材料：本家へのドラフト（D2）の準備の実測 `~/.orca/bots/takt/memory/handoff/upstream-drafts/D2-96.md` の P7〜P10、再判定 `reclassify-20261129.md` の D2 の節、敵対的な読み `~/.orca/bots/takt/memory/handoff/247-adversarial-read.md`（重4・中4・軽1）、2回目の読み `247-adversarial-read2.md`（重3・中5・軽3）
- 番号の呼び方：「読みの重N」「読みの中N」は1回目の読みの番号、「2回目の重N」「2回目の中N」「2回目の軽N」は2回目の読みの番号である。1回目の重1（根の例外）は [#260](https://github.com/j5ik2o/takt/issues/260) で扱う
- 木：統合ブランチ integration/takt-mcp の c3d7a02da。`src` は 8d76e36cf（8d76e36cf36ab50225d3c08d169408fc45723e6a）と同じで、行番号はこの木のもの。本家の main は 1b1e6bb7c
- 版：3版。初版（ad8b7da25、46f04399c）への敵対的な読みを受けて 6 の決めで直し（2版）、2版への2回目の読みを受けて 9〜11 を足した
- Quint：使わない（5 を参照）
- 後の直し：2節の根の例外が成り立つ条件と、4節の `resolveStandaloneInquiryScope` と `withdraw` の形は、#268 のマージ後に見つかった後退（[#273](https://github.com/j5ik2o/takt/issues/273)、[#274](https://github.com/j5ik2o/takt/issues/274)）を受けて `docs/design/issue-273-274-standalone-scope-regressions.md` で改めた。根の例外は、cwd の Git の根が許可範囲と同じで、許可範囲で起動した Git も同じ作業ツリーと管理ディレクトリを見つけるときだけに狭めた（その設計の2版）。根と管理ディレクトリは別々の Git の照会から取り、改行を含むパスのリポジトリでは根の例外を使わない（その設計の3版）。4節の「文言」の、根の例外と起動の案内についての中身も、その設計の2節の「説明の文」で改めた。範囲の外のメンバーで拒むときのエラーの文は2つに分け、どちらにもパスを入れない（その設計の3版の後の直し）。cwd が許可範囲の中の別のメンバーのときに、狭めずに workspace 全体を扱う方法は [#278](https://github.com/j5ik2o/takt/issues/278) で扱う

## 結論

manager 以外のサーバー（単独の質問の道具を持つのは `toolSet: 'all'` だけ）で単独の質問の道具を呼んだとき、起動時に1回だけ実パスにした許可範囲と比べて、次の4つを確かめる。

1. cwd を含む Git リポジトリの根が、許可範囲の中にある
2. その根が workspace に属すなら、workspace のメンバーがすべて許可範囲の中にある。メンバーの場所は、呼ばれたときの実パスで見る。ただし、許可範囲が、今あるメンバーの根のどれかの実パスと同じなら通す（根の例外。読みの重1 として今回の範囲の外に置き、[#260](https://github.com/j5ik2o/takt/issues/260) で扱う）
3. 根の例外でない workspace では、保存済みの質問のうち、登録元（記録の `operation.cwd`）が許可範囲の中にあるものだけを扱う。一覧はそれ以外を数えずに省き、取り下げはそれ以外の ID をエラーにする
4. 登録では、根の `.takt/config.yaml` の実体が許可範囲の中にあることを確かめ、通知の設定を読んでから質問を保存する

1・2・4 が外れたら、道具をエラーで止める。許可範囲の中で近い根に寄せることはしない。確かめた根と担当は1つの値にまとめ、担当・保存先・通知の設定へそのまま渡す。1回の呼び出しの中で、Git の根や workspace を求め直さない。

あわせて、全体の設定と根の設定の解析のエラーから、設定ファイルの行を外す（2回目の重2、10 を参照）。エラー文に残すのは、どの設定か、yaml のエラーの種類、行と列までである。

直すのは、リポジトリの下の階層や親フォルダから、許可範囲の外に届く形である。初版の P8 と「親フォルダからの workspace」に加え、敵対的な読みの重2（元メンバーが登録した質問）、重3（確かめたパスと使うパスのずれ）、重4（設定ファイルのシンボリックリンク）を同じ直しで閉じる。設定の読み込みを保存の前に移すので、`docs/known-gaps.md` にある「設定を読めないと登録が重なる」穴も閉じる。

2回目の読みの重1（Windows で大文字小文字だけ違う別の場所を範囲の中と見る）と重3（起動した場所の参照先が後から変わると、許可範囲も変わる）は、この直しでは守らず、別の issue にする（9 を参照）。どちらも先端で再現を確かめた（付録）。

リポジトリの根から起動したサーバーが workspace 全体の質問に届く形（読みの重1）は、本家にもあり、オーナーの使い方に関わる設計の判断なので、別の issue [#260](https://github.com/j5ik2o/takt/issues/260) にする（2 を参照）。

## 1. 今の動き

### コードの経路

manager 以外のサーバーでは、`operation`（`src/features/mcp/server.ts:213-220`）が担当を `undefined` のままにし、許可範囲を起動時の `allowedProjectRoot` のままにする。`assertCwdAllowedByMcpRoot`（`server.ts:220`、本体は `operations.ts:264-277`）が確かめるのは、渡された cwd そのものが許可範囲の中にあるかだけである。3つの道具は `if (options.toolSet !== 'read-only')`（`server.ts:361`）の中で登録するので、`read-only` のサーバーには無い。

その後、3つの道具は `assignmentForStandaloneInquiry`（`server.ts:203-207`）で担当を決める。

1. `resolveGitRepositoryDirectory(cwd)`（`src/infra/task/gitRepositoryDirectory.ts:6-13`）で `git rev-parse --show-toplevel` の結果を実パスにする
2. その根を `resolveCurrentManagerAssignment`（`src/features/manager/assignment.ts:29-38`）に渡す。中の `findWorkspaceForRepository`（`src/infra/config/global/workspaceRegistry.ts:78-81`）が、もう一度 `git rev-parse` を実行して workspace を探す。属していれば workspace の担当、属していなければリポジトリ単独の担当になる

この根も、workspace のほかのリポジトリも、許可範囲と比べる所が無い。登録（`server.ts:362-370`）は、続けて `resolveAssignedProjectRoot`（`assignment.ts:40-50`）で3回目の `git rev-parse` を実行して根を求め、それを cwd にして `askTaktStandaloneQuestion`（`src/features/mcp/standaloneInquiryOperations.ts:9-19`）に渡す。この関数は、質問を保存してから `sendSavedStandaloneQuestionNotification`（`src/features/manager/notifications.ts:16-21`）を呼び、その cwd の `.takt/config.yaml` を `resolveManagerConfig` で読む。質問の保存先は担当ごとに分かれ、workspace なら workspace に1つである（`src/infra/goals/standalone-inquiries.ts:159-164`）。保存先は、記録の `operation.cwd` に登録元の根を残すが、一覧（`:97-125`）も取り下げ（`:152-157`）もその値を見ない。

パスの実パスの取り方は、処理ごとに違う。許可範囲は `fs.realpathSync`（`server.ts:176`）で、`isPathAllowedByMcpRoot`（`operations.ts:264-270`）も呼ばれるたびに `fs.realpathSync` で両方を取り直す。Git の根と workspace のメンバーは `node:fs/promises` の `realpath` で取る。Node v24.22.3 の macOS で、大文字小文字だけが違う表記 `mixedcase` を渡すと、`fs.realpathSync` は `mixedcase` のまま返し、`fs.realpathSync.native` と `fs/promises` の `realpath` は実際の表記 `MixedCase` を返した。

通常のチェックアウトでは、`--show-toplevel` は cwd 自身かその上を返す。そのため、根が許可範囲の外になるのは、リポジトリの下の階層でサーバーを起動したときである。Git の管理ディレクトリを別に置く設定などでは、この関係が成り立たないこともある。直しでは、この関係に頼らず、根を直に許可範囲と比べる。

### 隔離した場所で流した再現

scratchpad に使い捨てのスクリプトを置き、`tsx` で木の `src` を直接読み込んで流した（リポジトリには入れていない）。サーバーは `createTaktMcpServer` を `InMemoryTransport` でつなぎ、`toolSet: 'all'` で作った。HOME と TAKT_CONFIG_DIR は一時の場所で、`GIT_CONFIG_GLOBAL=/dev/null` にした。同じスクリプトを、統合ブランチと本家の main の両方で流した。本家の木は `git archive 1b1e6bb7c` で `src` を取り出し、`node_modules` と `vendor/faceted-prompting` はこの木のものをリンクした（`vendor` は 1b1e6bb7c との差分が無い）。

表の `<R>` はどの Git リポジトリにも入らない一時の親フォルダ、`A` は `<R>/project-a` のリポジトリ、`<O>` は `<R>` の外のリポジトリである。エラー文のパスは、MCP の応答の時点で `[path]` に置き換わっている。P7〜P9 と設定の誤りの行は初版の再現（8d76e36cf）で、`src` は今の先端と同じである。

| # | 入力 | 統合ブランチ | 本家 1b1e6bb7c |
|---|---|---|---|
| P7 | 許可範囲＝A。A に `A-seed`。cwd＝A の中の入れ子のリポジトリ `A/nested` | 一覧は空。`A-seed` の取り下げは `not found`。登録は成功し、`A/nested` の保存先に入る（`operation.cwd`＝`A/nested`）。cwd＝A の一覧は `A-seed` を返す | 一覧は `A-seed`。取り下げは成功。登録は `Git repository is not assigned to this manager` |
| P8 | 許可範囲＝`A/packages/x`。A に `A-seed` と `A-seed-2`。cwd＝`A/packages/x` | 一覧は `A-seed,A-seed-2`。`A-seed` の取り下げは成功し、A の保存先で withdrawn になる。登録は成功し、A の保存先に入る（`operation.cwd`＝A） | 一覧は空。取り下げは `not found`。登録は `not assigned`。A の保存先は変わらない |
| P8 の設定 | P8 と同じ起動で、`A/.takt/config.yaml` を壊れた YAML にする | 登録は `Configuration error: failed to parse [path] …` を返す。A の設定を読んでいる。質問は A の保存先に残る | `not assigned`。A の保存先は空 |
| P8 の workspace 版 | 許可範囲＝`A/packages/x`。workspace W＝{A, `<O>`}。W に `<O>` から登録した `from-O` | 一覧は `from-O`。登録は成功し、W の保存先に入る（`operation.cwd`＝A） | **同じ** |
| 親フォルダからの workspace | 許可範囲＝`<R>`。W＝{A, `<O>`}。W に `from-O`。cwd＝A | 一覧は `from-O`。`from-O` の取り下げは成功し、W の保存先で withdrawn になる | git のエラー（`<R>` で起動すると担当を求められない。D2 の P10 でも同じ） |
| 根からの workspace（読みの重1） | 下の「読みの重1 の再現」を参照 | 3つの道具がどれも通る | **同じ** |
| P9 | 許可範囲＝`<R>`。A は manager を使ったことがあり（`managerUsed`）、`A-seed` がある。cwd＝`<R>/a-wt`（A の linked worktree） | 一覧は空（`A-seed` は出ない）。登録は成功し、worktree 自身の保存先に入る（`operation.cwd`＝`<R>/a-wt`）。`readDaemonProjectRoutes` が返す `<R>` の下の経路は `<R>/project-a` だけで、worktree は無い | 一覧も登録も `git rev-parse --show-toplevel … not a git repository` |
| 設定の誤り | 許可範囲＝A。`A/.takt/config.yaml` を壊れた YAML にする。cwd＝A で同じ登録を2回 | 2回とも `Configuration error` を返すが、A の保存先に同じ質問が2件残る | **同じ** |
| 設定のリンク（重4） | 許可範囲＝A（リポジトリの根）。`A/.takt/config.yaml` を、A の外のファイルへのシンボリックリンクにする。リンク先は壊れた YAML で、1行目に `token: OUTSIDE-SECRET-LINE`、2行目に `manager: [broken` | 先端 c3d7a02da で測った。登録は `Configuration error: failed to parse [path] … at line 3, column 1:` に続けて、リンク先の行 `manager: [broken` を返す。`token` の行は応答に出なかった。A の保存先に質問が1件残る | 測っていない |

P7〜P9 はどれも、issue のとおりに再現した。P9 で測ったのは、worktree が daemon の経路に無いことまでで、質問が TUI・Slack で人に届かないことは測っていない。「親フォルダからの workspace」は issue に無い行で、再判定の P10 の別条件を実行で確かめたものである。設定の誤りの行も #247 の範囲の外だが、P8 の設定を調べているときに見つけた。

### 読みの重1 の再現（先端と本家）

上と同じ隔離した場所で、次の入力を統合ブランチの先端 c3d7a02da と本家の main 1b1e6bb7c に1回ずつ流した。

- 入力：許可範囲＝`<R>/project-a`（リポジトリの根）。W＝{`<R>/project-a`, `<O>`}。W に、`<O>` から登録した `from-O-1` と `from-O-2`（どちらも `operation.cwd`＝`<O>`、pending）。`<O>/.takt/config.yaml` は壊れた YAML。cwd＝`<R>/project-a`
- 操作：一覧 → `from-O-1` の取り下げ → 登録（本文 `from-A`）→ cwd＝`<O>` の一覧

| 操作 | 先端 c3d7a02da | 本家 1b1e6bb7c |
|---|---|---|
| 一覧 | `from-O-1,from-O-2`、totalCount＝2 | 同じ |
| `from-O-1` の取り下げ | 成功。status＝withdrawn | 同じ |
| 登録 | 成功（`questionId` を返す） | 同じ |
| cwd＝`<O>` の一覧 | `MCP cwd is outside the allowed project root: [path]` | 同じ |
| 後の W の保存先 | `from-A`（pending、`operation.cwd`＝`<R>/project-a`）、`from-O-1`（withdrawn）、`from-O-2`（pending） | 同じ |

登録が通ったので、壊した `<O>` の設定は読まれていない。登録の通知が読むのは A の設定である。

## 2. 読みの重1 を範囲の外にする

元帥の決め（11/29）で、リポジトリの根から起動したサーバーが workspace 全体の質問に届く形は、今回の直しの範囲の外にし、別の issue [#260](https://github.com/j5ik2o/takt/issues/260) にする。本家にも同じ形があり（上の表）、workspace を許可の単位として読むか、リポジトリを単位として読むかは、オーナーの使い方に関わる設計の判断だからである。

この直しの後も残る例外の条件は、次のとおりである。

- manager 以外のサーバー（`toolSet: 'all'`）で、cwd を含むリポジトリの根が workspace に属す
- 許可範囲（起動時の実パス）が、その workspace の今あるメンバーのどれかの、呼ばれたときの実パスと同じ。消えたメンバーの保存した文字列は、この判定に使わない（2回目の中2）

この条件に当たると、確認 2 と確認 3 を掛けない。3つの操作への影響は次のとおりである。

- **一覧**：workspace の保存先の pending の質問をすべて返す。許可範囲の外のメンバーや元メンバーから登録した質問、登録元の無い質問も含む
- **取り下げ**：同じ保存先の質問を、登録元を問わず ID で取り下げられる
- **登録**：質問は workspace の保存先に入り、登録元は許可範囲の根になる。通知の設定は根の設定を読み、確認 4 も掛ける。登録は許可範囲の外を読まないが、範囲の外のメンバーの側からも見える保存先に書く

確認 3（元メンバーの質問）を例外の経路に掛けないので、読みの重2 の履歴の穴もこの経路には残る。読みの重1 の issue（[#260](https://github.com/j5ik2o/takt/issues/260)）で、例外そのものと一緒に扱う。

本家ドラフト D2 の本文の「Not addressed in this PR」に入れる1文の案：

> A non-manager `takt-mcp` server started at the root of a repository that belongs to a workspace can still list, withdraw and ask standalone inquiries for the whole workspace, including inquiries registered from member repositories outside its allowed project root; this already happens on main (1b1e6bb7c) and is left for a separate issue.

## 3. 重さ

元帥の線の重い4つ（秘密が漏れる・データを失う・許可の範囲の外に届く・守りの仕組みを素通りする）と照らした。

| 穴 | 当たるもの | 重さ | 扱い |
|---|---|---|---|
| P8 | 許可の範囲の外に届く。許可範囲 `A/packages/x` のサーバーが、範囲の上にある A の担当の質問を読み、取り下げ、登録できる。登録の通知は範囲の外の `A/.takt/config.yaml` を読む | 重。#96 から | 確認 1 |
| 親フォルダからの workspace | 許可の範囲の外に届く。許可範囲 `<R>` のサーバーが、範囲の外の `<O>` から登録した質問を読み、取り下げられる | 重。#96 から | 確認 2 |
| P8 の workspace 版 | 許可の範囲の外に届く。範囲の外の `<O>` から登録した質問まで読める | 重。本家からある | 確認 1 |
| 元メンバーの質問（読みの重2） | 許可の範囲の外に届く。今のメンバーがすべて範囲の中でも、範囲の外にあった元メンバーから登録した質問が同じ保存先に残り、一覧と取り下げで届く | 重。#96 から（親フォルダからの形で起きる） | 確認 3 |
| 確かめたパスと使うパスのずれ（読みの重3） | 許可の範囲の外に届く見込み。確認と担当・保存先・通知で、根と許可範囲を別々に求め直す。表記の違いでも、確認と使う値がずれる | 重 | 4 の「値を1つにして渡す」 |
| 設定のリンク（読みの重4） | 許可の範囲の外に届く・秘密が漏れる。根の確認だけでは、`.takt/config.yaml` のリンク先が範囲の外かを見ない。リンク先の行が応答に出る | 重。本家にもある見込み（本家では測っていない） | 確認 4 |
| 根からの workspace（読みの重1） | 範囲の外の `<O>` の質問を読み、取り下げる | 重。本家からある | 範囲の外。[#260](https://github.com/j5ik2o/takt/issues/260)（2 を参照） |
| 設定の解析のエラーが設定の行を返す（2回目の重2） | 秘密が漏れる。範囲の外の全体の設定（`~/.takt/config.yaml`）の行が、MCP の応答に出る。鍵の名前に `token` などを含まない行は伏せられない。単独の質問の登録だけでなく `takt_list_workflows` でも出た（付録） | 重 | この直しで閉じる（10） |
| Windows で大文字小文字だけ違う別の場所を中と見る（2回目の重1） | 許可の範囲の外に届く見込み。NTFS で大文字小文字を区別するディレクトリだけで起きる | 重。今の使い方は macOS だけ | 範囲の外。別の issue（9） |
| 起動した場所の参照先が後から変わると、許可範囲も変わる（2回目の重3） | 許可の範囲の外に届く。起動したディレクトリの名前を変え、元の名前で範囲の外へのリンクを作れる人がいるときだけ起きる | 重。#256 の後 | 範囲の外。別の issue（9） |
| 設定の誤りで登録が重なる（読みの軽1） | 当たらない。データは失わず、重なるだけ | 中 | 確認 4 で設定を保存の前に読むので閉じる。known-gaps の行は直しと同じ変更で消す |
| P7 | 当たらない。入れ子の `A/nested` は許可範囲の中にある | 中 | known-gaps |
| P9 | 当たらない。worktree は許可範囲の中にある | 中 | known-gaps |
| 大文字小文字の違う表記の cwd を拒む | 当たらない。macOS で、許可範囲に当たる部分の表記を変えた cwd を、共通の cwd の確認を通る道具が拒むことがある | 軽 | known-gaps（4 の「パスの正規化」を参照） |
| schemas.ts:185 の文言 | 当たらない。入力の説明が実装と食い違う | 軽 | 直しと同じ変更で書き直す |

## 4. 直し方

### 確かめる範囲を1つの値にまとめる

新しいファイル `src/features/mcp/standaloneInquiryScope.ts` に、確認 1〜3 をまとめる。

```ts
export interface StandaloneInquiryScope {
  readonly assignment: ManagerAssignment;
  /** 確認 1 を通った根。登録の cwd、保存先、通知の設定にそのまま渡す。 */
  readonly repositoryDirectory: string;
  /** 根の例外でない workspace だけ。登録元が許可範囲の中の質問だけを true にする。 */
  readonly acceptsInquiry?: (question: GoalQuestion) => boolean;
}

export function isInsideDirectory(target: string, root: string, paths: PathApi = path): boolean {
  const relative = paths.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative));
}

export async function resolveStandaloneInquiryScope(
  cwd: string, allowedRoot: string, globalConfigDirectory: string,
): Promise<StandaloneInquiryScope> {
  const repositoryDirectory = await resolveGitRepositoryDirectory(cwd);
  if (!isInsideDirectory(repositoryDirectory, allowedRoot)) {
    throw new Error(`Git repository of cwd is outside the allowed project root; start takt-mcp at the repository root: ${repositoryDirectory}`);
  }
  const workspace = (await readWorkspaceRegistry(globalConfigDirectory))
    .find((candidate) => candidate.repositoryDirectories.includes(repositoryDirectory));
  if (workspace === undefined) {
    return { assignment: { kind: 'repository', repositoryDirectory, repositoryDirectories: [repositoryDirectory] }, repositoryDirectory };
  }
  const assignment = { kind: 'workspace', workspaceId: workspace.id, name: workspace.name, repositoryDirectories: workspace.repositoryDirectories } as const;
  const members = await Promise.all(workspace.repositoryDirectories.map(currentMemberDirectory));
  if (members.some((member) => member.exists && member.directory === allowedRoot)) return { assignment, repositoryDirectory };
  if (!members.every((member) => isInsideDirectory(member.directory, allowedRoot))) {
    throw new Error(`Workspace of cwd has repositories outside the allowed project root: ${workspace.name}`);
  }
  return {
    assignment, repositoryDirectory,
    acceptsInquiry: (question) => question.operation !== undefined && isInsideDirectory(question.operation.cwd, allowedRoot),
  };
}

/** 呼ばれたときの実パス。消えたメンバーは、作ったときの実パス（保存した文字列）で見る。 */
async function currentMemberDirectory(directory: string): Promise<{ directory: string; exists: boolean }> {
  try { return { directory: await realpath(directory), exists: true }; }
  catch (error) { if (hasCode(error, 'ENOENT')) return { directory, exists: false }; throw error; }
}

export async function assertProjectConfigInside(repositoryDirectory: string, allowedRoot: string): Promise<void> {
  let configPath: string;
  try { configPath = await realpath(getProjectConfigPath(repositoryDirectory)); }
  catch (error) { if (hasCode(error, 'ENOENT')) return; throw error; }
  if (!isInsideDirectory(configPath, allowedRoot)) {
    throw new Error('Project configuration of the repository is outside the allowed project root');
  }
}
```

- `PathApi` は `Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>` で、試験から `path.win32` を渡すためだけにある
- `realpath` は `node:fs/promises` のもの、`hasCode` は `src/infra/daemon/privateFile.js`、`readWorkspaceRegistry` は `workspaceRegistry.ts:49` の export、`getProjectConfigPath` は `src/infra/config/project/projectConfigPaths.ts` の export を使う
- workspace を探すのに `findWorkspaceForRepository` を呼ばない。この関数は根からもう一度 `git rev-parse` を実行するので、確かめた根と探す根が別の値になる。代わりに、確かめた根と同じ文字列をメンバーの中から探す。メンバーは作るときと足すときに `resolveGitRepositoryDirectory` を通しているので、同じ取り方の実パスである
- workspace に属すかは、登録したときの文字列で決める（今の `findWorkspaceForRepository` と同じ）。呼ばれたときの実パスは、確認 2 の包含にだけ使う。そのため、登録したメンバーの場所が後から範囲の中の別の場所を指すようになると、その別の場所の根からは workspace が見つからず、リポジトリ単独の担当になる。daemon は今の実パスで workspace を扱うので、担当と通知の行き先がずれる。これは今の担当探しにもある差で、範囲の外には届かないので known-gaps に書いた（2回目の中2）
- 消えたメンバーの保存した文字列は、確認 2 の包含にだけ使う。根の例外の判定には使わない。根の例外は、範囲の外の質問まで扱える強い例外なので、中身の無い場所の文字列では認めない（2回目の中2）
- 確認 2 を外れたときのエラー文に、範囲の外のメンバーのパスは出さない。workspace の名前は人が付けたもので、manager の道具でも返している
- 確認 1 のエラー文は、許可範囲を広げる「上で起動」を勧めず、意図したリポジトリの根で起動するよう案内する。根で起動すると、workspace に属すリポジトリでは根の例外（読みの重1）に当たる。これは本家と同じ動きである

### server.ts の3つの道具

`createTaktMcpServer` の中で、許可範囲を起動時に1回だけ実パスにして固定する。

```ts
const standaloneAllowedRoot = fs.realpathSync.native(operationDeps.allowedProjectRoot!);
```

`assignmentForStandaloneInquiry`（`server.ts:199-207`）は消し、3つの道具を次の形にする。manager の経路（`assignment !== undefined`）は今のまま通す。

- **登録**：`scope = await resolveStandaloneInquiryScope(input.cwd, standaloneAllowedRoot, globalConfigDirectory)`、続けて `await assertProjectConfigInside(scope.repositoryDirectory, standaloneAllowedRoot)`。`askTaktStandaloneQuestion({ ...input, cwd: scope.repositoryDirectory }, globalConfigDirectory, scope.assignment, signal)` を呼ぶ。`resolveAssignedProjectRoot` は manager の経路だけで使う
- **一覧**：`listTaktStandaloneInquiries(input, globalConfigDirectory, scope.assignment, scope.acceptsInquiry)`
- **取り下げ**：`withdrawTaktStandaloneInquiry(input, globalConfigDirectory, scope.assignment, scope.acceptsInquiry)`

どれも、保存先を開く前と、設定を読む前に止まる。エラー文のパスは `errorResult` の `safeExternalErrorMessage` が `[path]` に置き換える。

### 保存済みの質問を登録元で絞る（確認 3）

`StandaloneInquiryStore`（`standalone-inquiries.ts`）の2つのメソッドに、省ける引数 `accepts?: (question: GoalQuestion) => boolean` を足す。

- `listPendingPage(offset, limit, accepts?)`：pending で、かつ `accepts` が true のものだけを数え、並べる。`totalCount` も絞った後の数にする。数えてから省くと、件数で範囲の外の質問の数が分かってしまうからである
- `withdraw(id, reason, accepts?)`：読んだ記録が `accepts` で false なら、書き込まずに `not found` を投げる。登録元が範囲の外の記録も、登録元の無い記録も、状態を問わずこう扱う。外の応答は、知らない ID を渡したときの `Standalone inquiry withdrawal failed: not found` と1字も違わない。`accepts` が true の記録は今と同じで、pending なら取り下げ、answered と withdrawn は今の状態をそのまま返す（2回目の中1）
- 一覧で `accepts` を渡したときは、読めなかった記録の `skippedInquiryFiles`（パス・ID・理由）を応答に入れない。読めない記録は登録元を確かめられないからである。ログ（`log.warn`）には今のまま残す。`truncated` と `nextOffset` は、絞った後の記録だけで決める（2回目の中1）

`listTaktStandaloneInquiries` と `withdrawTaktStandaloneInquiry` は、受け取った `accepts` をそのまま渡す。manager の経路とほかの呼び手（`pending-inquiries.ts`、`notificationTarget.ts`、`conversationAnswers.ts`）は引数を渡さないので、変わらない。

`accepts` を渡す一覧では、読めない記録を無いのと同じに扱い、応答を `isError` にしない。壊れた記録は登録元を読めないので、範囲の中から登録したものでも同じに扱う。`accepts` を渡さない一覧は今のままで、読めない記録があれば `skippedInquiryFiles` を入れて `isError` にする。`accepts` が `undefined` のときは、`listPendingPage` と `withdraw` に引数を足さずに呼ぶ（e3735647f の `server.ts` と `standaloneInquiryOperations.ts`）。

一覧で範囲の外の質問をエラーにせずに省くのは、元メンバーの質問が1件でも残ると、範囲の中の質問まで扱えなくなるからである。取り下げを知らない ID と同じ `not found` にするのは、別の経路で ID を知った呼び手に、範囲の外の記録があることを教えないためである。2版では試験で見分けるために別の文にしたが、2回目の中1 を受けて変えた。試験は、文でなく保存先の中身で確認 3 を見分ける（R6）。

登録元の無い記録（`operation` が無いもの）は、範囲の外として扱う。本番で単独の質問を作るのは `askTaktStandaloneQuestion`（`standaloneInquiryOperations.ts:14`）だけで、本家で道具を足したとき（7f9272897）から必ず `operation.cwd` に根を残している。登録元の無い記録は、試験が保存先へ直に入れたものだけと見る。

確認 3 を workspace の保存先だけに掛け、リポジトリ単独の保存先に掛けないのは、リポジトリの保存先にはそのリポジトリの根からの質問しか入らず、根は確認 1 で範囲の中と分かっているからである。既存の試験（`it-goal-mcp-stdio.test.ts:1720`）も、リポジトリの保存先へ `operation` の無い記録を入れている。

### 判定の時点

workspace の構成は、`resolveStandaloneInquiryScope` が `readWorkspaceRegistry` で読んだものを、その呼び出しの判定に使う。その後にメンバーが変わっても、判定はやり直さない。それでも範囲の外に届かないのは、次の理由による。

- 一覧と取り下げは、保存先から読んだ記録ごとに、その記録の `operation.cwd` で判定する。`operation` は作るときに書き、取り下げと回答は記録を写して状態だけを変えるので、後から変わらない。メンバーの変更と並べてどの順で起きても、登録元が範囲の外の記録は返らず、書き換わらない
- 登録が書くのは、登録元が範囲の中の根の記録だけで、読む設定もその根のものである。判定の後に範囲の外のメンバーが足されると、その記録は範囲の外の側からも見えるようになるが、このサーバーが範囲の外を読むことにはならない

### 1回の呼び出しの中で、根を求め直さない（読みの重3）

- 許可範囲は、起動時に `fs.realpathSync.native` で1回だけ実パスにする
- Git の根は `resolveGitRepositoryDirectory` で1回だけ求め、`scope.repositoryDirectory` として担当探し・登録の cwd・保存先・通知の設定へ渡す。初版で速さの話として退けた「根を返す形」を、正しさのために採る
- workspace のメンバーは、呼ばれたときの実パスで判定する。作った後で、メンバーの場所が範囲の外へのシンボリックリンクに置き換わっていても、外として拒む。消えたメンバーは、保存した文字列（作ったときの実パス）で判定する。中身の無い場所なので届くものは無く、範囲の中に保存した文字列なら通す。そうしないと、メンバーを1つ消しただけで workspace の質問を扱えなくなる
- 保存先の `directory()`（`standalone-inquiries.ts:162`）は、渡された根をもう一度 `realpath` にする。根はすでに実パスなので、同じ文字列になる

守るのは、MCP の道具の呼び手が、引数だけで許可範囲の外に届くことである。操作の間はパスの参照先が変わらないことを前提にする。確かめた後に、別のプロセスがディレクトリを入れ替える競合は守らない。保存先の `directory()` と設定の読み込みは、確かめた後に元の名前から読み直すので、入れ替えがあれば別の実体を開きうる。3つの道具はファイルシステムのリンクも移動も作らず、入れ替えられる人は、すでに範囲の周りのファイルを書き換えられるからである。TAKT はローカルの道具で、ファイル記述子で場所を固定する仕組みは持たない。この隙は「確かめていないこと」に残す。

### パスの正規化（読みの中1）

- 許可範囲・Git の根・workspace のメンバー・設定ファイルは、どれも OS の実パス（`fs.realpathSync.native` と `fs/promises` の `realpath`）で取る。どちらも実際の表記を返すので、大文字小文字を一律に変えずに、文字列のまま比べられる
- 包含は `isInsideDirectory` でパスの要素ごとに見る。同じ接頭辞の兄弟（`<R>/ws` と `<R>/ws-other`）、別ドライブ、別の UNC 共有は外になる。根の例外は、包含でなく同じ文字列かで見る
- Windows の `path.win32.relative` は大文字小文字の違いを同じと見る。NTFS ではディレクトリごとに大文字小文字を区別できるので、`C:\cs\Repo` と `C:\cs\repo` が別の場所でも、`isInsideDirectory` は同じ親として扱う（2回目の重1、付録で関数を直に呼んで確かめた）。この直しでは変えず、別の issue にする（9）
- 本番の stdio と HTTP の許可範囲は `process.cwd()` から取る。表記の違うパスへ `cd` しても、`process.cwd()` は実際の表記 `MixedCase` を返した。manager も実パスを渡すので、許可範囲の表記がずれるのは、試験などで `allowedProjectRoot` を違う表記で渡したときだけである。それでも、起動時に `fs.realpathSync.native` で取れば、どの表記で渡っても同じ値になる
- 道具の共通の確認 `assertCwdAllowedByMcpRoot` は、cwd を `fs.realpathSync` で表記を残したまま取って比べる。そのため macOS で、引数の cwd のうち許可範囲に当たる部分の表記を変えると、範囲の中の場所でも、共通の確認を通る道具が拒むことがある。許可範囲より下の部分だけ表記が違うなら、`path.posix.relative` は子として返すので通る。単独の質問に限らない、許可範囲の中の穴なので、この直しでは変えず、known-gaps に1行書いた（2回目の軽2）

### 通知の設定を、保存の前に範囲の中から読む（読みの重4・軽1）

確認 4 は、根の `.takt/config.yaml` の実パスが許可範囲の中にあるかを見る。`.takt` がリンクでも、`config.yaml` がリンクでも、実パスは最後のリンク先になる。ファイルが無いとき（壊れたリンクも含む）は、設定の読み込みも読まないので通す。範囲の外なら、設定を読まずに、保存の前にエラーにする。設定を読まずに既定の設定で保存する形は採らない。通知の方針を黙って変えることになるからである。

起動した人の全体の設定（`~/.takt/config.yaml` か `TAKT_CONFIG_DIR`）は、起動した人が用意したもので、許可範囲で絞らずに読む。ただし、読むことと、その行を MCP の応答に出すことは別である。全体の設定は範囲の外のファイルなので、壊れていると、確認 4 を通った後でも行が応答に出る（2回目の重2）。そこで、設定の解析のエラーからは、根の設定も全体の設定も、行を外す（10）。

続けて、`askTaktStandaloneQuestion` の中の順序を、設定を読む → 保存する → 送る、に変える。`notifications.ts` の `sendSavedStandaloneQuestionNotification`（呼び手は `standaloneInquiryOperations.ts:17` だけ）を、次の2つに分ける。

```ts
export function resolveStandaloneQuestionNotification(cwd: string): StandaloneQuestionNotification | undefined; // 設定を読む。壊れていれば投げる。送らないなら undefined
export async function sendStandaloneQuestionNotification(notification: StandaloneQuestionNotification, question: GoalQuestion): Promise<void>;
```

`StandaloneQuestionNotification` は `{ webhookUrl: string; language; project: string }` で、今の関数が読む webhook・`resolveConfigValue(cwd, 'language')`・`basename(cwd)` を、保存の前に読んでおく。順序は今の関数と同じにする。まず `resolveManagerNotificationOptions(cwd)` で方針と webhook を読み、`policy.question` が無効か webhook が無ければ、言語を読まずに `undefined` を返す。送るときだけ言語を読む。送らない設定のときに、言語の読み込みで失敗する道を増やさないためである（2回目の中4）。`askTaktStandaloneQuestion` は、受け取った値が `undefined` でなければ、保存した後に `sendStandaloneQuestionNotification` を await してから結果を返す。`sendSlackNotification` は失敗を投げないので（`src/shared/utils/slackWebhook.ts:16-33`）、保存の後にエラーで終わる道が無くなり、「設定を読めないと登録が重なる」穴が閉じる。

`askTaktStandaloneQuestion` は manager の経路も通る。manager でも、設定が壊れていると何も保存せずにエラーになる形に変わる。確認 4 は manager の経路には掛けない。manager の許可範囲は割り当てたリポジトリの根で、ほかの manager の道具も同じ設定を確認なしで読んでいるので、この直しの範囲の外とする。

### 既存の呼び方との互換

本番で `createTaktMcpServer` を呼ぶのは、`src/app/mcp/index.ts:91`（stdio）、`:147`（HTTP の常駐）、`src/features/manager/managerMcpConnection.ts:14`（manager）の3か所だけである。`takt-mcp` のエントリポイントを子プロセスとして起動するのは `src/features/interactive/taskStateMcp.ts:23-28` だけで、`--tool-set read-only` を付けている。

- **manager の会話から**：`toolSet: 'manager'` で作るので、担当が `undefined` にならず、確認 1〜4 を通らない。設定を保存の前に読む順序だけが変わる
- **takt-mcp の stdio と HTTP の常駐サーバー**：どちらも `allowedProjectRoot` を渡さず、サーバーのプロセスの cwd が許可範囲になる（`src/app/mcp/index.ts:73-83`、`server.ts:176`）。TAKT はプロジェクトの `.mcp.json` の置き場所から範囲を決めない。範囲はプロセスの起動ディレクトリで決まり、それを決めるのは MCP クライアントか人である。リポジトリに `.mcp.json` は無い
  - リポジトリの根で起動した形は、workspace に属していても変わらない（根の例外）
  - 親フォルダで起動した形は、workspace に属さないリポジトリと、メンバーがすべて範囲の中の workspace では、元メンバーの質問が一覧から消え、取り下げが `not found` になり、`skippedInquiryFiles` が応答に出なくなることを除いて変わらない。範囲の外のメンバーを含む workspace はエラーになる。本家ではこの起動で担当を求められず、どの cwd でも git のエラーだった
  - リポジトリの下の階層で起動した形はエラーになる。workspace に属さないリポジトリでは、本家と比べて一覧が「空」から「エラー」に変わる。登録は本家でもエラーで、取り下げは本家でも `not found` だった。workspace に属するリポジトリでは、本家で読めた W の質問が読めなくなる（上げる点の2）
  - `.takt/config.yaml` が範囲の外へのリンクのリポジトリでは、登録がエラーになる。本家では通っていた（上げる点の5）
- **試験**：既存の試験は、許可範囲をリポジトリの根か、リポジトリの上の親にしている。workspace を使う試験（`it-goal-mcp-stdio.test.ts:311`）は許可範囲をメンバーの根にしているので、根の例外に当たり、`operation` の無い記録のまま通るはずである

### 文言

cwd の意味が「許可範囲の中のリポジトリ」に変わるので、同じ変更で次の説明を書き直す。

- `src/features/mcp/schemas.ts:185` の cwd の説明（古い `The current manager assignment selects the standalone inquiry owner.`）
- `server.ts:364`、`:373`、`:379` の3つの道具の説明
- `docs/cli-reference.md:374` と `docs/cli-reference.ja.md:374` の許可範囲の説明

manager のサーバーと、それ以外のサーバーでは、担当の決め方が違う。manager は会話の担当が先に決まり、cwd はその担当の中のリポジトリを選ぶだけである。そのため、説明は2つに分けて書く（2回目の中5）。登録の入力は `askStandaloneQuestionInputSchema`（`schemas.ts:140-141`）で、一覧と取り下げの入力（`:184-186`）とは別のスキーマなので、登録の cwd にも同じ説明を付ける。

manager 以外のサーバー（`toolSet: 'all'`）の説明に書く中身は、次のとおりである。

- cwd を含む Git リポジトリが担当を決めること
- そのリポジトリの根と、workspace ならメンバーが、許可範囲の中にある必要があること
- workspace では、許可範囲の中から登録した質問だけを一覧と取り下げで扱うこと（確認 3）。登録では、根の `.takt/config.yaml` が範囲の外へのリンクなら拒むこと（確認 4）
- 許可範囲がメンバーの根と同じときは、workspace の質問をすべて扱うこと（根の例外。[#260](https://github.com/j5ik2o/takt/issues/260) で見直す）
- 許可範囲は `takt-mcp` を起動したディレクトリなので、意図したリポジトリの根で起動すること。workspace に属すリポジトリの根で起動すると、上の根の例外に当たり、workspace 全体を扱うこと

manager のサーバーの説明は、「cwd は manager の担当の中のリポジトリの絶対パスで、担当は会話の割り当てで決まる」とだけ書く。

`docs/cli-reference.md` と `docs/cli-reference.ja.md` には、manager 以外のサーバーの中身を書く。

## 5. 状態遷移と Quint

質問の状態（pending・answered・withdrawn）の遷移は変えない。変える順序は、登録で設定を読むのを保存の前に移すことだけで、これは「保存した後にエラーを返す」状態を無くす向きの変更である。

メンバーの変更・判定・保存の並びは、Quint で調べない。範囲の外に届かないことは、記録ごとの判定（確認 3）が、作った後に変わらない `operation.cwd` だけで決まることから言える（4 の「判定の時点」）。メンバーの構成をどの時点で読んでも、この判定の結果は変わらないので、並びの組み合わせを調べる対象が無い。根の例外の経路は並びに関係なく範囲の外に届くが、これは [#260](https://github.com/j5ik2o/takt/issues/260) で扱う。

## 6. 前の版から変えた決め

| 前の決め | 変えた後 | 理由 |
|---|---|---|
| 確認 2 の判定は保存した文字列で、実パスを取らない | 呼ばれたときの実パスで判定し、消えたメンバーだけ保存した文字列で見る | 読みの重3。メンバーの場所が後からリンクに替わると、文字列の判定では外を通す |
| 根を返して2回目の `git rev-parse` を省く形は、速さの話なので採らない | 採る | 読みの重3。確かめた根と使う根が別の値になる |
| 通知の設定の cwd には追加の仕組みは要らない | 確認 4 を足し、設定を保存の前に読む | 読みの重4。リンクの再現で、範囲の外の設定を読み、行が応答に出た |
| 今のメンバーの確認だけで workspace を判定する | 記録ごとの登録元の確認（確認 3）を足す | 読みの重2。元メンバーの質問が同じ保存先に残る |
| 根からの workspace は「判断を上げる」 | 範囲の外。別の issue | 元帥の決め（11/29） |
| 確認 1 のエラーで「根かその上で起動」を勧める | 根で起動するよう案内する | 読みの中4。上で起動すると範囲が広がる |
| 設定の誤りで登録が重なる穴は known-gaps | 直しで閉じ、known-gaps の行は直しと同じ変更で消す | 読みの軽1。設定を保存の前に読むと閉じる |
| 確認 3 で拒んだ取り下げは別の文にする（2版） | 知らない ID と同じ `not found` にし、一覧は `skippedInquiryFiles` を出さない（3版） | 2回目の中1。範囲の外の記録があることを応答から分からなくする |
| 範囲の中の設定のエラー文は変えない（2版、上げる点10） | 全体の設定と根の設定の解析のエラーから行を外す（3版、10） | 2回目の重2。全体の設定は範囲の外で、その行が応答に出た |

## 7. red のテストと本番の直し

### red のテスト（Sonnet）

R・G のファイルは、U1・U2 を除いて `src/__tests__/it-goal-mcp-stdio.test.ts` で、describe `standalone inquiries through a shared non-manager MCP server`（`:1672`）に足す。この describe は `.tmp` の下の親フォルダ `root` を許可範囲にした共有のサーバーを作る。許可範囲の違う試験は `createTaktMcpServer` を自分の許可範囲で作り直す。「範囲の外のリポジトリ」は `root` とは別に `.tmp` の下へ `mkdtemp` で作る。`.tmp` は TAKT の Git の木の中なので、範囲の外のリポジトリも自分の `git init` を持たせ、TAKT のリポジトリを根と取り違えないようにする。workspace の保存先へ直に入れる記録は、特に断らない限り `operation: { toolName: 'takt_ask_standalone_question', args: '{}', cwd: <登録元の根> }` を付ける。

このファイルは heavy IT（`scripts/test-classification.mjs:27`、`tsconfig.tests.json:437`）なので、`npm test -- src/__tests__/it-goal-mcp-stdio.test.ts` で絞って流し、`releaseVerificationWiring.test.ts` も単独で流す。U1 は新しい単体試験のファイルで、`tsconfig.tests.json` に足す。

拒否を確かめる試験は、エラー文で確認を見分ける。確認 1 は `Git repository of cwd is outside the allowed project root`、確認 2 は `Workspace of cwd has repositories outside the allowed project root`、確認 4 は `Project configuration of the repository is outside the allowed project root` を含むかを見る。確認 3 の取り下げは、知らない ID と同じ `not found` を返すので、文では見分けない。知らない ID の応答と `toEqual` で比べ、保存先が変わらないことで見分ける。保存先は、試験の前に `list()` で取った記録の全体と、後の全体を `toEqual` で比べる。

| # | 試験の名前 | 何を確かめるか | その確認だけを外すと、なぜ落ちるか |
|---|---|---|---|
| R1 | `rejects listing, withdrawing and asking when the repository of cwd lies above the allowed root` | 許可範囲＝`projectA/packages/x`。A は workspace に属さず、A の保存先に1件。一覧・取り下げ・登録がどれも確認 1 の文でエラーになり、文に `projectA` のパスを含まない。A の保存先は前と同じ | 確認 1。A は workspace に属さず、`A/.takt/config.yaml` も無いので、ほかの確認は掛からない。一覧が A の1件を返す |
| R2 | `rejects asking when the project configuration links outside the allowed root`（3つの形で `it.each`） | 許可範囲＝projectA（根）。`projectA/.takt/config.yaml` を範囲の外への形にする。(a) ファイルのリンクで、リンク先は壊れた YAML で、目印の行を含む。(b) ファイルのリンクで、リンク先は正しい YAML。(c) `.takt` ディレクトリのリンクで、リンク先の `config.yaml` は正しい YAML。登録がどれも確認 4 の文でエラーになり、`Configuration error` も目印の行も含まない。A の保存先は空。`vi.spyOn` で `loadProjectConfig` を見張り、projectA を引数にした呼び出しが無いことも確かめる | 確認 4。(a) は `Configuration error` が返る。(b) と (c) は登録が通る。範囲の外の設定を読んでからエラーを捨てて拒む実装は、応答と保存先だけでは捕まらないので、読み込みの呼び出しが無いことで落とす（2回目の中3） |
| R3 | `saves nothing when the project configuration cannot be read`（manager と all の `it.each`） | 許可範囲＝projectA。範囲の中の `projectA/.takt/config.yaml` を、目印の付いた重複キーの2行にする。同じ登録を2回流し、2回とも `Configuration error: failed to parse` と `DUPLICATE_KEY` と `line 2, column 1` を含み、目印を含まないエラーになる。A の保存先は空。manager のサーバー（担当＝projectA）でも同じ | 設定を保存の前に読む順序。元の順序に戻すと、保存先に2件残る。manager だけを元の順序に戻す実装も、manager の形で落ちる（2回目の中3・中4）。目印と種類の確かめは、10 の M10 を外すと落ちる。設定は範囲の中なので、確認 4 は掛からない |
| R4 | `rejects the workspace of the repository above the allowed root` | `createWorkspace` で W＝{projectA, projectB}、W に A から登録した1件。許可範囲＝`projectA/packages/x` で一覧・取り下げ・登録が確認 1 の文でエラーになる。W の保存先は前と同じ | 確認 1。外しても確認 2 が W を拒むが、エラー文が確認 2 のものになるので落ちる |
| R5 | `rejects a workspace with repositories outside the allowed root from a server started above its repositories` | 共有のサーバー。W＝{projectA, 範囲の外のリポジトリ}。W に **projectA から登録した**1件。cwd＝projectA の一覧・取り下げ・登録が確認 2 の文でエラーになる。W の保存先は前と同じ | 確認 2。記録の登録元が範囲の中なので、確認 3 では止まらない。一覧が1件を返し、取り下げが通る |
| R6 | `ignores inquiries registered outside the allowed root by a former workspace member` | 共有のサーバー。W を {projectA, 範囲の外のリポジトリ} で作り、W に5件入れる。(1) 範囲の外のリポジトリから登録したもの、(2) projectA から登録したもの、(3) `operation` の無いもの、(4) projectA から登録して answered にしたもの、(5) 中身の壊れた JSON のファイル。その後 `removeWorkspaceRepository` で範囲の外のリポジトリを外す。cwd＝projectA の一覧は (2) だけで、totalCount＝1、`nextOffset` は null、`skippedInquiryFiles` は無い。limit＝1 の一覧でも (2) の1件だけで `nextOffset` は null。(1) と (3) の取り下げは、知らない ID の取り下げと同じ応答になり、どちらも pending のまま。(4) の取り下げは answered のまま今の状態を返す。(2) の取り下げは通り、withdrawn になる | 確認 3。今のメンバーはすべて範囲の中なので、確認 2 は通る。一覧が3件を返し、取り下げが通る。数えてから省く実装は totalCount と `nextOffset` で落ちる。範囲の中の終端状態まで拒む実装は (4) で、`skippedInquiryFiles` を残す実装は (5) で落ちる（2回目の中1・中3） |
| R7 | `treats a sibling directory with the same prefix as outside the allowed root` | 許可範囲＝`root/ws`（リポジトリでないフォルダ）。W＝{`root/ws/project-a`, `root/ws-other/repo`}、W に `root/ws/project-a` から登録した1件。cwd＝`root/ws/project-a` の一覧が確認 2 の文でエラーになる | 確認 2 の包含を、要素ごとでなく文字列の接頭辞で比べる実装。`root/ws-other` を中と見て、一覧が1件を返す |
| R8 | `judges workspace members by their current real path` | 共有のサーバー。`root/project-c` にリポジトリを作り、W＝{projectA, `root/project-c`} を作る。その後 `root/project-c` を消して、範囲の外のリポジトリへのシンボリックリンクに置き換える。W に projectA から登録した1件。cwd＝projectA の一覧が確認 2 の文でエラーになる | 確認 2 を、呼ばれたときの実パスでなく保存した文字列で比べる実装。文字列は範囲の中なので、一覧が1件を返す |
| G1 | 既存 `lists, creates and withdraws the inquiries of the project given by cwd, not of the server root`（`:1720`） | 親フォルダを許可範囲にしたサーバーで、A・B それぞれのリポジトリの担当で扱う。直す前も後も緑 | 確認 1 で根と許可範囲の一致を求める実装と、確認 3 をリポジトリの保存先にも掛ける実装（この試験の記録は `operation` が無い） |
| G2 | 既存 `reads and withdraws only the assigned repository with %s tools`（`:292`）と `uses workspace ownership without reading project inquiries with %s tools`（`:311`） | manager と all の両方で、担当の外は扱えず、workspace の担当では workspace の質問を扱う。直す前も後も緑 | manager の経路に確認を掛ける実装と、根の例外の経路に確認 3 を掛ける実装（`:311` の all は許可範囲がメンバーの根で、記録は `operation` が無い） |
| G3 | `hands the repository root to asking from a subdirectory cwd` | 許可範囲＝projectA、cwd＝`projectA/sub`。一覧が A の1件を返し、登録は A の保存先に入って `operation.cwd`＝projectA になる。`resolveGitRepositoryDirectory` を `vi.spyOn` で見張り、登録1回で1回だけ呼ばれることと、`resolveManagerConfig`（`managerConfig.ts`。通知の設定を読む `notifications.ts` とは別のモジュール）が projectA で呼ばれることを確かめる。直す前は、1 の「コードの経路」のとおり3回呼ぶので赤、後は緑。`vi.spyOn` が別のモジュールからの呼び出しを捕まえられない場合は、回数の確かめを外し、コードの読み合わせに回す | 登録の cwd に、根でなく入力の cwd を渡す実装。`operation.cwd` が `projectA/sub` になる。同じ根を何度も求める実装と、通知だけが別の cwd を使う実装は、呼び出しの回数と引数で落ちる（2回目の中3） |
| G4 | `keeps serving a workspace whose repositories are all inside the allowed root` | 共有のサーバー。W＝{projectA, projectB}、W に A から1件と B から1件。cwd＝projectA と projectB の一覧がどちらも2件を返し、projectB からの登録は W の保存先に入って `operation.cwd`＝projectB になる。直す前も後も緑 | 確認 2 で workspace をすべて拒む実装と、確認 3 を許可範囲でなく cwd の根で絞る実装（cwd＝projectA の一覧が B の1件を落とす） |
| G5 | `keeps listing the workspace from a server started at one of its repositories` | 許可範囲＝projectA。W＝{projectA, 範囲の外のリポジトリ}、W に範囲の外のリポジトリから登録した1件。cwd＝projectA の一覧が1件を返す。直す前も後も緑で、本家と同じ | 根の例外を落とす実装。一覧だけを固め、取り下げと登録は固めない。[#260](https://github.com/j5ik2o/takt/issues/260) で例外を変えるときに、この試験を書き換える |
| G6 | `accepts a case-variant allowed root on a case-insensitive file system` | `it.runIf` で、`projectA` を大文字小文字を変えた表記で開けるファイルシステムのときだけ流す。許可範囲と cwd を、同じく変えた表記で渡す（本番の呼び手は実際の表記を渡すので、`allowedProjectRoot` を直に渡す形だけで起きる）。一覧が A の1件を返し、登録は A の保存先に入る | 許可範囲を `fs.realpathSync`（表記を残す）で取る実装。根は実際の表記なので、確認 1 で外と見る |
| G7 | `keeps serving a workspace after a member directory is removed` | 共有のサーバー。W＝{projectA, `root/project-gone`} を作り、`root/project-gone` を消す。W に A から1件。cwd＝projectA の一覧が1件を返す | 消えたメンバーで `realpath` の例外をそのまま投げる実装と、消えたメンバーを範囲の外と見る実装 |
| G8 | `accepts a project configuration linked inside the allowed root` | 共有のサーバー。`projectA/.takt/config.yaml` を `root/shared/config.yaml` へのリンクにする。リンク先は正しい YAML で、`manager.notifications.question: false` を書く。`vi.stubEnv` で `TAKT_NOTIFY_WEBHOOK` に使わない URL を入れ、`sendSlackNotification` を `vi.spyOn` で空にする。cwd＝projectA の登録が通り、A の保存先に入り、`sendSlackNotification` は呼ばれない | 確認 4 でリンクをすべて拒む実装と、範囲を根で見る実装。設定の中身を無視する実装は、送信が呼ばれるので落ちる（2回目の中3） |
| U1 | `src/__tests__/standalone-inquiry-scope.test.ts` の `isInsideDirectory` | `path.posix` で、同じ、子、`..` で終わる親、同じ接頭辞の兄弟。`path.win32` で、別ドライブ（`D:\\x` と `C:\\root`）、別の UNC 共有（`\\\\host\\b\\x` と `\\\\host\\a`）、同じ共有の子。外と中を表で確かめる。大文字小文字だけ違う別の親は、2回目の重1 の issue で扱うので入れない | 包含の判定を、接頭辞や `startsWith` で書く実装 |

書き換える既存の試験は、W1 と、10 の W2 である。設計の後で、`standalone-inquiries.test.ts` の3本も書き換えることになった（表の下の段落）。

| # | 試験 | 何を書き換えるか |
|---|---|---|
| W1 | `src/__tests__/manager-notifications.test.ts` の `awaits standalone question delivery using the policy and language of its repository`（`:40`）と `skips standalone notification delivery when %s`（`:57`） | M5 で `sendSavedStandaloneQuestionNotification` を消すので、`resolveStandaloneQuestionNotification` と `sendStandaloneQuestionNotification` を続けて呼ぶ形に書き直す。今の試験が確かめている、指定のリポジトリの方針と言語を1回ずつ読むこと、正確な webhook の URL・言語・プロジェクト名・本文で送ること、送り終わるまで解決しないことは、すべて残す。方針が無効か webhook が無いときは、`undefined` を返し、言語を読まないことを足す。登録の側では、`it-goal-mcp-stdio.test.ts` の登録の試験に、送信を見張った時点で質問がもう保存されていることと、送信が終わるまで道具の結果が返らないことを足す（2回目の中4） |

`src/__tests__` と `e2e` を、`sendSavedStandaloneQuestionNotification`・`askTaktStandaloneQuestion`・`listPendingPage` と3つの道具の名前で探した。ほかに当たったファイルは、道具の名前の一覧、入力の検査、manager のサーバー、保存先へ直に入れる記録で、設定が壊れても保存される順序を固めるものは無かった。消す関数を使うものも無いとしたが、誤りだった。単体の `standalone-inquiries.test.ts` は `notifications.js` を丸ごと mock して `sendSavedStandaloneQuestionNotification` を使っており、M5 の後は3本が落ちる。red の担当が W1 と同じ考えで書き換えた。記録は `docs/design/247-red-log.md` の「4 コミット目」にある。manager 以外のサーバーから workspace の質問を扱う試験は、`it-goal-mcp-stdio.test.ts:311` だけである。`listPendingPage` に足す引数は省けるので、`standalone-inquiries.test.ts` の呼び方はそのまま通る。

P7 と P9 の今の動きを固める試験は足さない。今の動きを試験で固めると、known-gaps の行を直すときに試験を書き換えることになる。確かめた根を使い回すこと（読みの重3 の「値を1つにして渡す」）は、競合を作らない限り外から見える違いが無いので、試験にしない。コードの読み合わせで確かめる。

### 本番の直し（muse）

| # | ファイル | 何を変えるか | 緑になる試験 |
|---|---|---|---|
| M1 | `src/features/mcp/standaloneInquiryScope.ts`（新しいファイル） | 4 の `StandaloneInquiryScope`、`isInsideDirectory`、`resolveStandaloneInquiryScope`、`assertProjectConfigInside` を書く。エラー文は 7 の表の頭に挙げた3つの文をそのまま使う。workspace に属すかは登録したときの文字列で決め、根の例外は今あるメンバーの実パスだけで判定する | R1、R2、R4〜R8、G6〜G8、U1 |
| M2 | `src/features/mcp/server.ts` | 許可範囲を `fs.realpathSync.native` で固定する。`assignmentForStandaloneInquiry`（`:199-207`）を消し、3つの道具（`:362-382`）を 4 の形にする。manager の経路は今のまま通す | R1〜R8、G3、G4 |
| M3 | `src/infra/goals/standalone-inquiries.ts` | `listPendingPage` と `withdraw` に `accepts` を足す。一覧は数える前に絞る。`withdraw` は、`accepts` が false の記録を、状態を問わず書き込まずに `new Error('not found')` で拒む。外の応答が知らない ID のとき（ファイルが無く `safeExternalErrorMessage` が `not found` にする）と同じ文になる | R6 |
| M4 | `src/features/mcp/standaloneInquiryOperations.ts` | 一覧と取り下げに `accepts` を足して渡す。`accepts` があるときは `skippedInquiryFiles` を応答に入れない。登録は、設定を読む → 保存する → 送る、の順にし、送り終わるまで待つ | R3、R6、W1 |
| M5 | `src/features/manager/notifications.ts` | `sendSavedStandaloneQuestionNotification` を `resolveStandaloneQuestionNotification` と `sendStandaloneQuestionNotification` に分け、古い関数を消す。方針が無効か webhook が無ければ、言語を読まずに `undefined` を返す | R3、W1 |
| M6 | `src/features/mcp/server.ts:364`、`:373`、`:379` | 4 の「文言」の、manager 以外のサーバーの中身を3つの道具の説明に書く。manager のサーバーで登録する道具の説明は、manager の中身にする | なし（説明の文字列） |
| M7 | `src/features/mcp/schemas.ts:185` と、登録の `askStandaloneQuestionInputSchema`（`:140-141`）の cwd | cwd の説明を、4 の「文言」の2つの中身に書き分ける | なし |
| M8 | `docs/cli-reference.md:374`、`docs/cli-reference.ja.md:374` | 4 の「文言」の、manager 以外のサーバーの中身を足す | なし |
| M9 | `docs/known-gaps.md` | 節「単独の質問の担当（#247）」の「設定を読めないと、単独の質問の登録はエラーを返すが質問は残る」の行を消す | なし |

M1〜M5 と 10 の M10 を入れたら、R1〜R11、G1〜G8 を含むファイルと U1、U2、W1、W2 を絞って流し、`npm run lint` と `npm test` を通す。

## 8. 本家の main（1b1e6bb7c）

本家の3つの道具は、manager 以外のサーバーでも `assignment ?? await currentAssignment()` で起動時の担当を使う（本家の `src/features/mcp/server.ts:304-324`、起動時の担当は `:169-171`）。cwd は担当の決め方に使わない。

- **P8（workspace でない形）は本家に無い。** 一覧は空、取り下げは `not found`、登録は `not assigned` だった。#96 が持ち込んだ形である
- **親フォルダからの workspace と、元メンバーの質問の形も本家に無い。** 本家では親フォルダで起動すると担当を求められず、git のエラーになる
- **P8 の workspace 版は本家にもある。** 起動時の担当を求める `findWorkspaceForRepository` が `--show-toplevel` を求め直すので、`A/packages/x` で起動しても W の担当になる
- **根からの workspace（読みの重1）も本家にある。** この直しでは変えず、[#260](https://github.com/j5ik2o/takt/issues/260) で扱う
- **設定の解析のエラーが行を返す形（2回目の重2）も、同じ読み込みの関数なので本家にある見込みである。** 本家では測っていない
- **設定のリンクは、コードの経路が同じなので本家にもある見込みである。** 本家では測っていない
- P7 と P9 は本家に無い。設定の誤りで登録が重なる穴は本家にもある

#96 とこの直しを合わせると、操作の間にパスが変わらないことを前提に、#96 が持ち込んだ重いものは残らない。2回目の重1（Windows の大文字小文字）と重3（起動した場所の参照先の変化）は、#96 の前からある共通の確認にもあり、別の issue で扱う。D2 を出し直すときは、この2つを合わせたものを出す。本文には、本家にもある P8 の workspace 版・設定のリンク・設定の誤りで登録が重なる穴・設定の解析のエラーが行を返す穴を、この直しが閉じることを書く。リポジトリの下の階層で起動した workspace の利用者には、W の質問が読めなくなる変更になることも書く。「Not addressed in this PR」には、2 の読みの重1 の1文と、P7 と P9 と、9 の2件を書く。

## 9. この直しでは守らないこと

2回目の読みの重3件のうち、重2 はこの直しで閉じる（10）。重1 と重3 は、この直しでは守らない。元帥の決め（11/29）で、今の直し（リポジトリの下の階層と親フォルダからの越境を塞ぐもの）を先に入れ、残りはそれぞれ別の issue にする。3件とも、統合ブランチの先端 c3d7a02da で再現を確かめた（付録）。

### Windows で、大文字小文字だけ違う別の場所を中と見る（2回目の重1）

`isInsideDirectory` も、今の共通の確認 `isPathAllowedByMcpRoot`（`operations.ts:264-270`）も、`path.relative` で包含を見る。Windows の `path.win32.relative` は大文字小文字を区別しないので、許可範囲＝`C:\cs\Repo` に対して `C:\cs\repo\secret` を子と判定する。NTFS ではディレクトリごとに大文字小文字を区別する設定ができ、そこでは `Repo` と `repo` は別の場所である。実パスを取っても、それぞれの実際の表記が返るだけなので、比べ方は変わらない。確認 1〜4 と共通の確認のどれでも、範囲の外の場所を中として通しうる。根の例外だけは同じ文字列かで見るので、当たらない。この直しの外に置くのは、今の使い方が macOS だけで、直すには Windows の実機で実パスと比べ方を確かめる必要があり、共通の確認を通る全部の道具に関わるからである。別の issue では、許可範囲に当たる部分を大文字小文字まで含めて比べ、表記が決まらない場合は公開の経路では拒む形を検討し、U1 に大文字小文字だけ違う別の親を足し、Windows の実機で確かめる。順は最後にする。

### 起動した場所の参照先が後から変わると、許可範囲も変わる（2回目の重3）

許可範囲は `createTaktMcpServer` を作るたびに `fs.realpathSync(process.cwd())` で取る（`server.ts:176`）。常駐の HTTP は新しいセッションごとにサーバーを作り（`app/mcp/index.ts:142-151`）、共通の確認は呼ばれるたびに許可範囲の文字列をもう一度 `fs.realpathSync` にする。Node は `process.cwd()` の値をキャッシュするので、起動したディレクトリの名前を変え、元の名前で範囲の外へのリンクを作ると、その後の確認は範囲の外を許可範囲として扱う。付録の再現では、変える前に作ったセッションも、後に作ったセッションも、範囲の外の `<O>` を cwd にした一覧を通し、`<O>` の質問を返した。つまり先端では、新しいセッションに限らず、どの呼び出しも、そのときのリンク先を許可範囲として扱う。stdio も同じ関数を通るが、測っていない。この直しの後は、単独の質問の道具が `createTaktMcpServer` ごとに1回だけ固めた許可範囲で確認 1〜4 を見るので、stdio と既にあるセッションでは、単独の質問の道具は起動したときの許可範囲のままになる。それでも、HTTP の新しいセッションと、共通の確認を通るほかの道具は、そのときのリンク先を許可範囲として扱う。この直しの外に置くのは、起こせるのが起動したディレクトリの親に書ける人に限られ、直す場所が起動の境界（`app/mcp/index.ts`）と全部の道具の共通の確認で、#247 より広いからである。別の issue では、待ち受けの前に許可範囲を1回だけ確定して、各セッションと共通の確認に同じ値を渡し、共通の確認が許可範囲を取り直さない形にする。起動とセッションの生成を分けた試験で、2回目のセッションも同じ値を使うことを確かめる。順は #256 の後にする。

### 上げる点9・10 への反対を受けて

上げる点9 には、2回目の読みが「求め直しを減らすことには賛成だが、守れる範囲の言い方が広い」と反対した。保存先の `directory()` は渡された根をもう一度 `realpath` にし、設定は確認 4 の後に元の名前から読み直すので、操作の途中で入れ替えがあれば、確かめたものと別の実体を開きうる。この直しはそこまで守らないので、4 の見出しを「1回の呼び出しの中で、根を求め直さない」に変え、4 と 8 の言い方を「操作の間にパスが変わらないことを前提に」に合わせた。開いたファイルで場所を固める設計は、2回目の重3 の issue と一緒に要るかを決める。

上げる点10 には、「範囲の外の設定は確認 4 で読まないが、全体の設定は読むので、その行が応答に出る」と反対した。2回目の重2 の再現で、そのとおりになった。2版の「エラー文は変えない」を取り下げ、10 で設定の解析のエラーから行を外す。

## 10. 設定の解析のエラーから設定の行を外す（2回目の重2）

### 起きること

全体の設定（`~/.takt/config.yaml` か `TAKT_CONFIG_DIR/config.yaml`）と根の設定（`<根>/.takt/config.yaml`）は、どちらも `tracedConfigLoader.ts` の `createYamlParser`（`:52-63`）で解析する。yaml の解析のエラーは、既定でエラーの行と、場合によってはその前の行を文に含める。根の設定には `Configuration error: failed to parse <パス>` が前に付くが（`:239`）、全体の設定には何も付かず、yaml の文がそのまま出る。MCP の応答は `safeExternalErrorMessage` を通るが、伏せるのは `token` や `secret` のような名前の鍵の値とパスだけで、ほかの鍵の行は残る。

付録の再現では、範囲の外の全体の設定に、作り物の秘密を、鍵の名前に秘密らしさの無い行（`note:`）として置いた。単独の質問の登録と `takt_list_workflows` の応答の両方に、その行がそのまま出た。登録では質問も保存された。未定義のエイリアスは、yaml の説明の文そのものにエイリアスの名前を入れるので、行の抜き出しを止めてもまだ出る。

### 直す形

`createYamlParser` で、解析のエラーの文を次の形に作り直す。

```ts
// YAMLParseError（yaml 2.9.1）は code と linePos を持つ。説明の文（message）は使わない。
function describeYamlParseError(error: unknown): string {
  if (error instanceof YAMLParseError) {
    const position = error.linePos?.[0];
    return position === undefined ? error.code : `${error.code} at line ${position.line}, column ${position.col}`;
  }
  return error instanceof Error ? error.name : 'unknown error';
}
// throw new Error(`${options.parseErrorPrefix}: ${describeYamlParseError(error)}`);
```

- 残すのは、どの設定か（前に付ける文とパス）、yaml のエラーの種類（`DUPLICATE_KEY` など）、行と列までにする。行の中身は入れない
- yaml の説明の文も入れない。yaml 2.9.1 の説明の文には、元の文字を埋め込むものがある（`Invalid escape sequence ${raw}`、`Block scalar header includes extra characters: ${source}`、`Unexpected ${token.source} in …`）。未定義のエイリアスは `YAMLParseError` でなく `ReferenceError` で、エイリアスの名前を文に入れる。そのため、種類と位置だけにし、`YAMLParseError` でないものはエラーの名前だけにする
- 元のエラーを `cause` に付けない。どこかで `cause` の文が出ると、同じ穴が戻るからである
- 全体の設定にも前の文を付ける。`loadGlobalConfigTrace` に `parseErrorPrefix: 'Configuration error: failed to parse global configuration ' + configPath` を渡す。根の設定の前の文は今のまま変えない。MCP の応答ではどちらのパスも `[path]` に置き換わるので、「global configuration」の有無でどちらの設定かが分かる
- 直す場所は、MCP の応答の境界（`errorResult`）でなく、設定を読む所にする。全体の設定と根の設定の解析は、どの呼び手からも `createYamlParser` の1か所を通るので、ここで直せば、どの道具のどの経路から読んでも行が出ない。境界で直す形では、エラーを外へ出す所（`errorResult` のほか、ログや daemon の返事など）がそれぞれ行の消し方を知る必要があり、文字列の形に頼って消すと、yaml が文の形を変えたときに消し漏れる。MCP の応答以外の出口は、ログのほかは洗っていない。代わりに、CLI でもエラーの行の抜き出しが出なくなる。行と列は残るので、直す場所は分かる（上げる点11）

設定の形の検査（Zod）のエラーは、この直しの外にした。5つの形で確かめたところ、値は文に出なかった。知らない鍵は、鍵の名前を文に出す（`Unrecognized key: "…"`）。鍵の名前に秘密を書く形は考えにくいので、変えない。

### 範囲

ほかの MCP の道具で、設定の解析のエラーを応答に出す所を grep で洗った（`parseYaml` と、設定を読む関数の呼び手）。MCP の道具のエラーは、どれも `errorResult`（`operations.ts:62-64`）を通る。

| 解析する所 | 読むファイル | MCP の道具から届くか | 扱い |
|---|---|---|---|
| `tracedConfigLoader.ts` の `createYamlParser` | 全体の設定と根の設定の `config.yaml` | 届く。`all` のサーバーでは、単独の質問の登録（通知の設定）と `takt_list_workflows` で実測した。`takt_get_workflow`、ゴールの道具（`resolveConfigValue(cwd, 'language')`、`resolveManagerNotificationOptions`）、manager のサーバーの `withWorkflowConfig` も同じ関数を通る | この直しで直す。呼び手のどれから読んでも、エラーの文から行が消える |
| `ensureManagerRun`（`autoRun.ts:35-46`） | 全体の設定と根の設定 | 届かない。エラーを受け止めてログに書く。続く `notifyManagerTurnFailure` も同じ設定を読み直して失敗し、ログに書くだけなので、Slack には送らない | 上の直しで、ログの文からも行が消える |
| ワークフローの YAML（`workflowFileLoader.ts:57`、`workflowDiscovery.ts`、`workflowStepFragmentReader.ts:126`、`facetPoolResourceResolver.ts`、`workflowCategoryLoader.ts`） | `~/.takt/workflows` などとプロジェクトのワークフロー | `takt_get_workflow` などから届く見込み。測っていない | 直さない。鍵を書く場所ではないので、known-gaps に1行書いた |
| `runtime-provider/loader.ts:53` | 全体とプロジェクトの `runtime.yaml`（MCP サーバーの環境変数などの資格情報を書ける） | `takt_list_runtime_assignments` から届く見込み。壊した `runtime.yaml` を置いて測ったが、割り当てを設定していない構成では読まれず、エラーにならなかった | 直さない。上げる点12 |
| `workflowProviderOptionsResolver.ts:199`、`companionDefinitionLoader.ts:56`、`workflowDoctor.ts:266` | ワークフローから参照する `provider_options` の別ファイル、companion の定義、`takt workflow doctor` の対象のワークフロー | 前の2つはワークフローの読み込みから届く見込み。doctor は CLI だけ | 直さない。ワークフローの行と同じ known-gaps の行に含める |
| `resetConfig.ts:19` | 全体の `config.yaml`（言語だけを読む） | 届かない。`takt reset config` の CLI だけが呼ぶ | 直さない。CLI では行の抜き出しが出るが、読むのは起動した人自身である |
| `bookmarks.ts`、`task/store.ts`、`persistedFiles.ts`、`requeueHelpers.ts`、`deepseek-harness/credential-settings.ts` など | 設定でない TAKT の状態のファイル | 読み合わせていない | 確かめていないことに残す |

### red のテスト（Sonnet）

R9 と R11 は `it-goal-mcp-stdio.test.ts` の、許可範囲＝projectA の `all` のサーバーで流す。目印は、試験の中で部品をつないで作る（`['Zq24Zq', 'fake', 'fake', 'fake'].join('')`）。鍵の名前は、`safeExternalErrorMessage` が伏せない `note` にする。全体の設定を書き換えたら `invalidateGlobalConfigCache()` を呼ぶ。

| # | 試験の名前 | 何を確かめるか | 先端でなぜ赤か |
|---|---|---|---|
| R9 | `does not echo lines of a broken global configuration when asking` | `TAKT_CONFIG_DIR/config.yaml` を、目印を含む重複キーの2行（`note: <目印>-1` と `note: <目印>-2`）にする。cwd＝projectA の登録がエラーになり、文に `Configuration error: failed to parse global configuration` と `DUPLICATE_KEY` と `line 2, column 1` を別々に含み、目印を含まない。パスの後の `:` は `safeExternalErrorMessage` が `[path]` と一緒に消すので、つないだ文字列では比べない。A の保存先は空 | 目印の2行がそのまま出て、前の文も付かない。質問が1件保存される |
| R10 | 7 の R3 に足す（根の設定） | R3 の期待値に、目印を含まないことと `DUPLICATE_KEY` を含むことを足す | 目印の2行が出る |
| R11 | `does not echo configuration lines through other tools` | R9 と同じ全体の設定で、`takt_list_workflows` がエラーになり、`DUPLICATE_KEY` を含み、目印を含まない | 目印の2行が出る |
| U2 | `src/__tests__/config-parse-error-message.test.ts`（新しい単体試験。`tsconfig.tests.json` に足す） | `loadGlobalConfig` と `loadProjectConfig` に、重複キー・閉じない flow の列・未定義のエイリアスの3つの形を、目印を入れて読ませる。どれも前の文を持ち、目印を含まない。前の2つは種類と行と列を含み、エイリアスは `ReferenceError` を含む | 行の抜き出しと、エイリアスの名前が出る |

書き換える既存の試験は次のとおりである。

| # | 試験 | 何を書き換えるか |
|---|---|---|
| W2 | `project-provider-profiles.test.ts:151`、`:171`、`globalConfig.test.ts:488`、`global-provider-profiles.test.ts:152` | yaml の説明の文 `/Map keys must be unique/i` を見ているので、`/DUPLICATE_KEY/` に変える。`projectConfig.test.ts:1261` の `/failed to parse/` はそのまま通る |

### 本番の直し（muse）

| # | ファイル | 何を変えるか | 緑になる試験 |
|---|---|---|---|
| M10 | `src/infra/config/traced/tracedConfigLoader.ts` | `createYamlParser` のエラーの文を `describeYamlParseError` の形にし、`loadGlobalConfigTrace` に前の文を渡す | R9（M4 の順序と合わせて）、R10、R11、U2、W2 |

## 11. 2回目の読みの中・軽の扱い

| 番号 | 中身 | 扱い |
|---|---|---|
| 中1 | 一覧の `skippedInquiryFiles` と、取り下げの応答の違いで、範囲の外の記録があると分かる | 直しで触る所なので直した。4 の「保存済みの質問を登録元で絞る」、R6、M4 |
| 中2 | 消えたメンバーの扱いと、workspace に属すかの決め方がそろっていない | 根の例外に消えたメンバーの文字列を使わないことと、属すかを登録したときの文字列で決めることを、4 と M1 に書いた。別の場所を指すようになったメンバーの担当のずれは、今の担当探しにもあるので known-gaps に1行書いた |
| 中3 | red と G の一部が、約束した呼び出しまで見ていない | R2、R3、R6、G3、G8 を書き足した。U1 の大文字小文字は 2回目の重1 の issue に回した。共通の確認に固めた許可範囲を渡す話は、2回目の重3 の issue で扱う |
| 中4 | W1 の書き換えで、通知の中身と、登録が送信を待つことの確かめが抜ける | W1、M4、M5 に書いた |
| 中5 | 文言が、公開の側と manager の側の違いを伝えない | 4 の「文言」を2つに分け、M6〜M8 を書き直した |
| 軽1 | P7・P9 の条件と通知の種類 | known-gaps の2行を書き直した |
| 軽2 | 大文字小文字の違う cwd を拒むという説明が広い | 3 の表、4 の「パスの正規化」、known-gaps の行を絞った |
| 軽3 | 読みの重1 の行き先と、本家との差の説明 | 結論・2・3 の表・known-gaps に #260 を入れ、上げる点2 に本家との互換の差を書き足した |

## known-gaps に足した行と直した行

`docs/known-gaps.md` の節「単独の質問の担当（#247）」を次のようにした。

- 節の頭の説明に、読みの重1 を [#260](https://github.com/j5ik2o/takt/issues/260) で扱うことを書いた
- P7 と P9 の行を、読みの中2 と2回目の軽1 に合わせて書き直した。入れ子のリポジトリや worktree が許可範囲の中にあり、workspace に属さないという前提を書き、「保存したデータは残る」「daemon の経路で人に見つかるか」「登録の直後の Slack の通知」を分けた
- 「大文字小文字の違う表記の cwd を拒む」の行を足し、2回目の軽2 に合わせて、macOS で許可範囲に当たる部分の表記を変えたときに絞った
- 2回目の中2 の「登録したメンバーの場所が後から別の場所を指すと、担当がずれる」の行を足した
- 10 の範囲の外にした「ワークフローの YAML の解析のエラーが行を返す」の行を足した
- 「設定を読めないと登録が重なる」の行は、e3735647f で直したので、M9 で消した

## 上げる点

1. **確認 3 を足したのは、前提の変更に当たらないと判断した。** 質問の担当を決めるときに許可範囲の中かを確かめ、外れたらエラーにする形は保ち、保存済みの記録ごとの判定を1つ足した。一覧では範囲の外の記録をエラーにせずに省く。ここをエラーにすべきという判断なら、R6 と M3 を直す
2. **リポジトリの下の階層で起動したサーバーは、workspace の質問を読めなくなる。** 本家と比べて新しく拒む越境は、この形と設定のリンクの形で、P8 の workspace 版と読みの重4 を閉じる代わりである。ほかに、workspace に属さないリポジトリの下の階層で起動したときの一覧が、本家の「空」から「エラー」に変わる。本家の取り下げの `not found` は、確認 1 のエラーに変わる
3. **根の例外（読みの重1）は、今回の範囲の外にした。** 例外の経路では読みの重2 の履歴の穴も残る。[#260](https://github.com/j5ik2o/takt/issues/260) で、例外と一緒に扱う
4. **消えたメンバーは、保存した文字列で判定して通す。** 範囲の外に保存した文字列なら外として拒む。根の例外の判定には使わない
5. **範囲の外を指す設定のリンクは、登録をエラーにする。** プロジェクトの設定を範囲の外の dotfiles などへリンクしている利用者は、manager 以外のサーバーから単独の質問を登録できなくなる。プロジェクト設定を読むほかの MCP の道具（`withWorkflowConfig` を使う manager の道具など）も同じリンクの形で範囲の外を読むが、今回は単独の質問の経路だけを直した
6. **設定を保存の前に読む順序は、manager の経路にも入る。** manager でも、設定が壊れていると何も保存しない形に変わる
7. **schemas.ts・道具の説明・CLI の文書を、直しと同じ変更に入れた。** 直しで cwd の意味が変わるので、残すと古い文がもう1つ増える
8. **known-gaps の「設定を読めないと登録が重なる」の行は、直しで閉じるので M9 で消す。** #96 から来た穴ではなく、本家にもある
9. **読みの重3 は、1回の呼び出しの中の求め直しによるずれまでを塞ぎ、並行する入れ替えは守らない。** 確かめた根を1つの値にして使い回し、メンバーは呼ばれたときの実パスで判定する。確かめた後に別のプロセスがディレクトリや設定ファイルを入れ替える競合は、ファイル記述子で場所を固定しない限り残る。2回目の読みの反対を受けて、守れる範囲の言い方を「操作の間にパスが変わらないことを前提に」に絞った（9 の「上げる点9・10 への反対を受けて」）。入れ替えまで守るべきという判断なら、保存先と設定の読み込みを開いたファイルで固定する設計が別に要る
10. **2版の「範囲の中の設定のエラー文は変えない」を取り下げた。** 2回目の重2 の再現で、範囲の外の全体の設定の行が応答に出た。10 で、全体の設定と根の設定の解析のエラーから行を外す
11. **設定の解析のエラーから行を外すのは、MCP の応答の境界でなく、設定を読む所にした。** 全体の設定と根の設定の解析が1か所を通り、そこで直せば呼び手を問わず行が消え、文字列で消す処理も要らないからである。代わりに CLI でもエラーの行の抜き出しが出なくなり、種類と行と列だけになる。CLI では抜き出しを残すべきという判断なら、種類と位置を持つエラーの型を作り、`errorResult` と通知で抜き出しの無い文を作る形に変える
12. **`runtime.yaml` の解析のエラーは、10 の範囲に入れなかった。** MCP サーバーの資格情報を書ける場所で、読み合わせでは同じ形の行を返す見込みだが、測った構成では読まれず再現しなかった。同じ `describeYamlParseError` を使えば小さく直せる。再現を確かめてから、この直しに足すか別の issue にするかを決めてほしい
13. **確認 3 で拒んだ取り下げを、知らない ID と同じ `not found` にした。** 2版では試験で見分けるために別の文にしたが、範囲の外の記録があることを教えないほうを採った。試験は保存先の中身で見分ける

## 確かめていないこと

- サブモジュールを cwd にした P7。`--show-toplevel` が入れ子と同じ形を返す見込みで、測っていない
- P7・P9 で入った質問が TUI・daemon・Slack で人に届かないこと。worktree が `readDaemonProjectRoutes` に無いことまでを測った
- 読みの重2（元メンバーの質問）と読みの重3（求め直しによるずれ）の今の木での再現。どちらもコードを読んだだけで、実行していない。読みの重2 は R6 が、直しの後に確かめる
- 直しを入れた木での再現。本番のコードは書かない決まりなので、R1〜R8 の緑は muse の直しの後に確かめる
- 確かめた後に別のプロセスがディレクトリや設定ファイルを入れ替える競合。守る範囲の外とした
- Windows の実機での実パスと包含の判定。U1 と付録の2回目の重1 は、Node の `path.win32` の文字列の判定だけを見る
- 2回目の重3 の stdio での再現。HTTP の2つのセッションで測り、stdio は同じ関数を通ることをコードで読んだだけである
- 2回目の重2 の、ワークフローの YAML・`runtime.yaml`・設定でない状態のファイルでの再現。`runtime.yaml` は測ったが読まれなかった。設定の形の検査（Zod）のエラーは5つの形だけを見た
- 10 の直しを入れた木での再現と、R9〜R11・U2 が先端で赤になること。先端の応答は付録のとおりで、赤になる見込みである
- `vi.spyOn` が、別のモジュールから呼ばれる `resolveGitRepositoryDirectory` と `loadProjectConfig` を捕まえられるか（G3・R2）。同じファイルの既存の試験は `autoRun` の関数を同じ形で見張っている
- 本家での設定のリンクの再現
- 実際の MCP クライアントが `.mcp.json` から stdio のサーバーを起動したときの、プロセスの cwd
- 本家の利用者が、manager 以外の `takt-mcp` をリポジトリの下の階層や、範囲の外のリポジトリを含む workspace の親フォルダで起動しているか

## 付録 2回目の重1〜3 の再現

統合ブランチの先端 c3d7a02da（`src` は 8d76e36cf と同じ）で、scratchpad に使い捨てのスクリプトを置き、1回ずつ流した。2回目の重2 と重3 は `tsx` で木の `src` を直接読み込み、HOME と TAKT_CONFIG_DIR を一時の場所にし、`GIT_CONFIG_GLOBAL=/dev/null` にして、`TAKT_NOTIFY_WEBHOOK` を消した。provider と daemon は起動していない。Node は v24.22.3、OS は macOS である。

### 2回目の重1：Windows の比べ方（関数を直に呼んだ）

macOS では実パスの取得を Windows の形で通せないので、4 の `isInsideDirectory` を写したものと、今の `isPathAllowedByMcpRoot` の比べ方から `realpathSync` を外したものに、`path.win32` を渡した。Windows の実機と MCP は確かめていない。

| 入力（target、root） | `path.win32.relative` | `isInsideDirectory` | 今の比べ方 |
|---|---|---|---|
| `C:\cs\repo\secret`、`C:\cs\Repo`（大文字小文字だけ違う別の親） | `secret` | 中 | 中 |
| `C:\cs\repo`、`C:\cs\Repo`（大文字小文字だけ違う別の場所） | 空 | 中 | 中 |
| `D:\cs\Repo`、`C:\cs\Repo`（別ドライブ、参考） | `D:\cs\Repo` | 外 | 外 |
| `C:\cs\Repo-other`、`C:\cs\Repo`（同じ接頭辞の兄弟、参考） | `..\Repo-other` | 外 | 外 |

根の例外の判定（`['C:\cs\repo'].includes('C:\cs\Repo')`）は false で、当たらない。

### 2回目の重2：設定の解析のエラーの行

- 入力：許可範囲＝`<R>/project-a`（リポジトリの根）、`toolSet: 'all'` のサーバーを `InMemoryTransport` でつないだ。目印は実行時に `['Zq24Zq', 'fake', 'fake', 'fake'].join('')` で作った（以下 `<目印>`）。下の表の YAML を、全体の設定（`TAKT_CONFIG_DIR/config.yaml`）か根の設定に置き、cwd＝A で `takt_ask_standalone_question` と `takt_list_workflows` を呼んだ
- 出力：どちらの道具も同じ文を返したので、登録の応答を載せる

| 置いた所と YAML | 登録の応答 | 目印 | 保存 |
|---|---|---|---|
| 全体。`language: ja` / `hook_url: https://example.invalid/<目印>` / `manager: [<目印>-on-error-line` | `Standalone question failed: Flow sequence in block collection must be sufficiently indented and end with a ] at line 4, column 1:` に続けて `manager: [<目印>-on-error-line` | 出た（エラーの行だけ。`hook_url` の行は出なかった） | 1件残った |
| 全体。`note: <目印>-prev-line` / `note: <目印>-error-line` | `Standalone question failed: Map keys must be unique at line 2, column 1:` に続けて2行とも | 出た（前の行も） | 1件残った |
| 全体。`language: ja` / `api_token: <目印を - でつないだもの>` / `  bad: x` | `… at line 2, column 12:` に続けて `api_token: [REDACTED]` | 出なかった（鍵の名前で伏せられた） | 1件残った |
| 全体。`language: *<目印>` | `Standalone question failed: Unresolved alias (the anchor must be set before the alias): <目印>` | 出た | 1件残った |
| 根の設定。`note: <目印>-prev-line` / `note: <目印>-error-line` | `Standalone question failed: Configuration error: failed to parse [path] Map keys must be unique at line 2, column 1:` に続けて2行とも | 出た | 1件残った |

`takt_list_workflows` も、5つのどれでも `Workflow list failed: ` に続けて同じ文を返した。全体の設定には前の文が付かない。`runtime.yaml` を全体とプロジェクトに同じ形で置いて測ると、`takt_list_runtime_assignments` は空の一覧を返し、エラーにならなかった。

### 2回目の重3：起動した場所の参照先の変化

- 入力：`<R>/start`（リポジトリ）に `process.chdir` してから、`startTaktMcpHttpConnection({ createServer: () => createTaktMcpServer({}, { toolSet: 'all' }) })` で待ち受けた（本番の `app/mcp/index.ts` と同じ形）。範囲の外に `<O>`（リポジトリ）を作り、`<O>` の担当の保存先へ `<O>` から登録した質問 `secret-of-O` を直に入れた
- 操作：セッション1を作る → 一覧 → `<R>/start` を `<R>/start-moved` に名前を変え、`<R>/start` を `<O>` へのシンボリックリンクにする → セッション2を作る → 両方のセッションで一覧

| 時点 | `process.cwd()` | その文字列の `realpathSync` | cwd＝`<O>` の一覧 | cwd＝`<R>/start-moved` の一覧 |
|---|---|---|---|---|
| 変える前、セッション1 | `<R>/start` | `<R>/start` | `MCP cwd is outside the allowed project root: [path]` | （cwd＝`<R>/start` は空の一覧で通った） |
| 変えた後、セッション1 | `<R>/start`（変わらない） | `<O>` | 通り、`secret-of-O` を返した | `MCP cwd is outside the allowed project root: [path]` |
| 変えた後、セッション2 | `<R>/start` | `<O>` | 通り、`secret-of-O` を返した | `MCP cwd is outside the allowed project root: [path]` |

変える前に作ったセッション1も範囲の外を通したので、許可範囲は呼び出しのたびに取り直されている（`isPathAllowedByMcpRoot`）。読みが挙げた「セッションごとに取り直す」より広い。
