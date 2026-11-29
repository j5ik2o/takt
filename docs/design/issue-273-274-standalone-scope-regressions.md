# #273・#274 の設計：#268 が入れた単独の質問の後退を直す

- issue：https://github.com/j5ik2o/takt/issues/273 、https://github.com/j5ik2o/takt/issues/274
- 後退を入れた直し：フォークの PR #268（`e3735647f`）。設計は `docs/design/issue-247-standalone-question-scope.md`（以下「#247 の設計」）
- 木：統合ブランチ integration/takt-mcp の `512929bff`（512929bffb6e1f96c4327349e8f95610ab8f007a）。行番号はこの木のもの。本家の main は `1b1e6bb7c`
- 材料：#268 の重い穴を実行で確かめた記録 `~/.orca/bots/takt/memory/handoff/268-heavy-repro-run.md` の1と2、マージ後の点検 `247-postmerge-check.md`、#247 の設計への読み `247-adversarial-read.md` と `247-adversarial-read2.md`
- この文書は、#247 の設計の2節（根の例外が成り立つ条件）と4節（`resolveStandaloneInquiryScope` の擬似コード、`withdraw` の読み込みと絞り込みの順）を置き換える。ほかの節は変えない
- Quint：使わない。質問の状態遷移も保存の順も変えず、判定の順と応答の文だけを変えるため

## 結論

manager 以外のサーバー（`toolSet: 'all'`）の単独の質問の道具で、次の2つを直す。どちらも `512929bff` で、stdio の takt-mcp を起動して道具を呼び、再現した。

- **#273**：登録元で絞る取り下げ（`accepts` を渡す経路）では、記録を読めないときも、登録元が範囲の外のときと同じく、知らない ID と1字も違わない `not found` を返す。読めなかった理由は、一覧と同じ報告処理（`log.warn`）にだけ渡し、記録の断片は応答に載せない。登録元で絞る一覧も、読めない記録を同じ報告処理に渡す。保存の中身は変えない
- **#274**：根の例外は、cwd から求めた Git の根が許可範囲と同じときだけにする。この根は、同じ呼び出しで `git rev-parse --show-toplevel` が返したものなので今も Git の根であり、workspace をこの根の文字列で探しているので登録済みのメンバーである。それ以外の呼び出しでは、全メンバーの包含と登録元の絞り込みを省かない

#274 の直しで、根の例外の判定を、ほかのメンバーの実パスを求める前に移す。これで CodeRabbit の中（ほかのメンバーの実パスを `EACCES` などで求められないと、根の中の呼び出しまでエラーになる）も塞がる。根でない呼び出しは、今までどおり包含を確かめられずにエラーで止まる。範囲を確かめられないときに止めるのは正しい動きなので、known-gaps には書かない。

直しの形は、`dist` の写しに当てた試しの修正で確かめた（付録の3）。#273 の8通りの取り下げはすべて `not found` になり、#274 の配置は3つとも拒まれ、cwd が根のときの例外は残った。

## 1. 今の動き

### #273：読めない記録の取り下げ

workspace W のメンバーは、Git でないディレクトリ D の中の repoA と repoC である。takt-mcp を D で起動し、cwd＝repoA で呼ぶ。D はメンバーではないので、登録元で絞る経路を通る。範囲の外の記録は、W に repoB（D の外）を一時的に加え、repoB で起動した takt-mcp から登録したあと、`removeWorkspaceRepository` で repoB を外して作った。

知らない ID と、範囲の外で登録した正しい記録は、どちらも `not found` になる。読めない記録だけが別のエラーになり、記録があることが分かる。JSON の解析エラーには前後10文字ほど（短いファイルなら全部）が入り、スキーマのエラーには Zod の issue の配列がそのまま入って、記録のキー名も返る。保存の中身は変わらなかった。入力と出力の対は付録の1にある。

原因は `src/infra/goals/standalone-inquiries.ts:153–159` の順序である。`withdraw` は `this.read` で JSON を解析しスキーマを確かめてから `accepts` を呼ぶので、読み込みが投げた例外は絞り込みの前に外へ出る。`errorResult` の `safeExternalErrorMessage` は秘密の形をした値と `ENOENT`・`EACCES` を書き換えるだけで、ほかの文はそのまま返す（`src/shared/utils/safeExternalErrorMessage.ts:5–14`）。記録のファイルに読む権限が無いときは `permission denied` になり、これも知らない ID と区別がつく（付録の1の最後の行）。

一覧は、読めない記録を応答から外している。ただし `src/features/mcp/standaloneInquiryOperations.ts:28` が常に `collectSkippedInquiryFiles` の報告処理を使うので、絞り込む一覧では集めた理由を捨て、どこにも残らない（マージ後の点検の中1件目）。

### #274：Git でない許可ルートへの根の例外

D をいったん本物の Git の根にして、実際の `createWorkspace` で W＝{D、D/repoA、外の repoB} を登録する。repoB で起動した takt-mcp から質問を登録したあと、`D/.git` を消す。takt-mcp を D で起動し、cwd＝repoA で呼ぶと、repoB の質問が本文ごと一覧に出て、取り下げると pending から withdrawn に変わった。D がメンバーでない配置では、同じ呼び出しが `Workspace of cwd has repositories outside the allowed project root` で拒まれる。付録の2に対がある。

原因は `src/features/mcp/standaloneInquiryScope.ts:36–37, 47–50` である。`currentMemberDirectory` は `realpath` が通れば `exists: true` を返し、そのパスが Git の根かを確かめない。そのため、メンバーとして登録したパスが許可範囲と同じであれば、それが今は Git でなくても例外が成り立つ。#247 の設計の2節は「実在するメンバーの Git の根で起動した場合」と書いていたが、擬似コードは実パスが同じかだけを比べていた。

D が本物の Git の根のままでも、cwd＝repoA の呼び出しは例外に当たり、範囲の外の repoB の質問を扱えた（付録の2の3行目）。cwd の根は repoA で、許可範囲の D とは違う。今回の直しは、この形も例外から外す（2 を参照）。

## 2. 直し方

### #273：登録元で絞る取り下げは、読めない記録も `not found` にする

`StandaloneInquiryStore.withdraw` を次の形にする。

```ts
async withdraw(id: string, reason?: string, accepts?: (question: GoalQuestion) => boolean): Promise<GoalQuestion> {
  const path = join(await this.directory(), `${IdSchema.parse(id)}.json`);
  const question = accepts === undefined ? await this.read(path, id) : await this.readAccepted(path, id, accepts);
  const withdrawn = withdrawInquiry(question, reason);
  return withdrawn === question ? question : this.write(path, withdrawn);
}

/** 登録元を確かめられない記録と登録元が範囲の外の記録を、知らない ID と同じ not found にする。理由は報告処理にだけ渡す。 */
private async readAccepted(path: string, id: string, accepts: (question: GoalQuestion) => boolean): Promise<GoalQuestion> {
  let question: GoalQuestion;
  try { question = await this.read(path, id); }
  catch (error) {
    await this.invalidFiles.invalid(path, error);
    throw new Error('not found');
  }
  if (!accepts(question)) throw new Error('not found');
  return question;
}
```

- `this.read` が投げるものは、種類を問わずすべて `not found` にする。JSON の解析エラー、スキーマのエラー、ファイル名と中の ID の食い違い、`EACCES` がこれに当たる。ファイルが無いとき（`ENOENT`）も `not found` で、知らない ID と同じである
- 理由は `this.invalidFiles.invalid(path, error)` に渡す。取り下げの store は既定の `loggedInvalidFiles`（`standalone-inquiries.ts:25`）を使うので、一覧と同じ `log.warn` に、同じファイルにつき1回だけ残る。`InvalidInquiryFileReports.invalid` は `ENOENT` を自分で無視する（`src/infra/goals/inquiry-files.ts:44`）ので、知らない ID でログは増えない。残す理由は `inquiryFileFailureReason` が作るもので、JSON の解析エラーは `invalid JSON`、Zod のエラーは path と code だけになり、記録の断片を含まない（`inquiry-files.ts:14–20`）
- `accepts` を渡さない経路（manager、リポジトリ単独の保存先、根の例外）は今のままで、読めない記録には今のエラー文を返す。リポジトリ単独の保存先には範囲の中の根からの質問しか入らない。根の例外の経路は記録を丸ごと読めるので、断片が出ても新しく届くものは無い。根の例外そのものは #260 で扱う
- 保存の中身と、`accepts` が true の記録の扱いは変えない。pending なら取り下げ、answered と withdrawn は今の状態を返す

登録元で絞る一覧は、`collectSkippedInquiryFiles` を使わず、既定の報告処理の store で読む。

```ts
const offset = input.offset ?? 0;
if (accepts !== undefined) {
  const page = await new StandaloneInquiryStore(configDirectory, owner).listPendingPage(offset, input.limit ?? 50, accepts);
  return pagedResult('inquiries', page.inquiries.map((inquiry) => ({
    ...inquiry, kind: inquiry.kind ?? 'question', createdAt: inquiry.createdAt ?? null,
  })), page.totalCount, offset, false, {});
}
const { reports, skipped } = collectSkippedInquiryFiles();
// 以下、accepts の無い一覧は今のまま
```

応答は今と同じで、`skippedInquiryFiles` を入れず `isError` にしない。変わるのは、読めない記録の理由が `log.warn` に届くことだけである。#247 の設計の4節は「ログ（`log.warn`）には今のまま残す」と約束していたが、#268 の実装はこれを満たしていなかった。

stdio の takt-mcp はロガーを初期化しない（`initDebugLogger` と `setVerboseConsole` を呼ぶのは `src/app/cli/initialization.ts` だけ）。そのため、takt-mcp の中では `log.warn` はどこにも書かれない。全体の設定に `logging.debug: true` を書き、`TAKT_VERBOSE=true` を渡して起動しても、警告は標準エラーにもファイルにも出なかった（付録の3）。ロガーを takt-mcp につなぐと takt-mcp のほかのログの出方もすべて変わるので、この直しには含めず、known-gaps に1行足す。

### #274：根の例外を、cwd の根が許可範囲と同じときに限る

`resolveStandaloneInquiryScope` の workspace の部分を次の形にする。

```ts
const assignment: ManagerAssignment = { kind: 'workspace', workspaceId: workspace.id, name: workspace.name, repositoryDirectories: workspace.repositoryDirectories };
if (repositoryDirectory === allowedRoot) return { assignment, repositoryDirectory };
const members = await Promise.all(workspace.repositoryDirectories.map(currentMemberDirectory));
if (!members.every((member) => isInsideDirectory(member, allowedRoot))) {
  throw new Error(`Workspace of cwd has repositories outside the allowed project root: ${workspace.name}`);
}
return {
  assignment, repositoryDirectory,
  acceptsInquiry: (question) => question.operation !== undefined && isInsideDirectory(question.operation.cwd, allowedRoot),
};

/** 呼ばれたときの実パス。消えたメンバーは、保存した文字列で包含だけを見る。 */
async function currentMemberDirectory(directory: string): Promise<string> {
  try { return await realpath(directory); }
  catch (error) { if (hasCode(error, 'ENOENT')) return directory; throw error; }
}
```

例外が成り立つ条件は、次の3つが同時に満たされることである。新しく確かめる処理は無く、どれもこの呼び出しで求めた値から言える。

- `repositoryDirectory` は、cwd から `resolveGitRepositoryDirectory` が `git rev-parse --show-toplevel` で求めた根を `realpath` にしたもの（`src/infra/task/gitRepositoryDirectory.ts:6–13`）で、呼ばれたときに Git の根である
- workspace は `repositoryDirectories.includes(repositoryDirectory)` で探しているので、この根は登録済みのメンバーである
- 許可範囲は起動時に `fs.realpathSync.native` で求めた実パス（`server.ts:196`）で、根も `realpath` なので、同じ取り方の文字列を比べている

`exists` は根の例外にしか使っていなかったので消す。消えたメンバーの保存した文字列は、今までどおり包含だけに使う（#247 の設計の2回目の中2）。

直した後に動きが変わるのは、例外に当たっていた呼び出しのうち、cwd の根が許可範囲と違うものである。

- D が Git でなくなったメンバー（#274 の形）：例外に当たらなくなり、包含の確認で範囲の外の repoB を見つけて止まる。メンバーがすべて D の中なら、登録元で絞って通る
- D が本物の Git の根で、cwd が D の中の別のメンバー（repoA）：同じく例外に当たらなくなる。今までは workspace 全体を扱えた。#247 の設計の2節の「許可範囲が、今あるメンバーのどれかの実パスと同じなら通す」より狭くなる。マージ後の点検が推した直し（cwd の根が許可範囲と一致するときに限る）を採り、別のメンバーも例外に入れるかは #260 で根の例外を見直すときに決める
- cwd が D そのもの、または D の中の Git でないサブディレクトリ：cwd の根が D なので、今までどおり例外に当たる。既存の試験 `keeps listing the workspace from a server started at one of its repositories`（`it-goal-mcp-stdio.test.ts:2014`）は、この形で緑のままである

### CodeRabbit の中：ほかのメンバーの実パスを求められないとき

塞げる。根の例外の判定を `Promise.all(workspace.repositoryDirectories.map(currentMemberDirectory))` の前に移すので、cwd の根が許可範囲と同じ呼び出しは、ほかのメンバーの `realpath` を呼ばずに返る。付録の3で、ほかのメンバーの親を `chmod 000` にした配置を試した。今は cwd＝D の一覧が `permission denied` で止まり、試しの修正では一覧を返した。

cwd の根が許可範囲と違う呼び出しは、今までどおり `permission denied` で止まる。全メンバーが範囲の中かを確かめられないまま通すと、範囲の外のメンバーを見落とすからである。

### 説明の文

道具の説明と文書の、根の例外の条件を書き直す。

- `src/features/mcp/server.ts:361`、`:364`、`:367`：`When the allowed project root equals a workspace member root, all workspace inquiries are handled.` を `When the Git repository that contains cwd is a workspace member whose root is the allowed project root, all workspace inquiries are handled.` にする。3つの説明の `starting at the root of a workspace member handles the whole workspace` は `starting at the root of a workspace member and passing a cwd inside that repository handles the whole workspace` にする
- `docs/cli-reference.md:382` と `:384`、`docs/cli-reference.ja.md:382` と `:384`：同じ中身にする。日本語は「`cwd` を含む Git リポジトリが workspace のメンバーで、そのルートが許可 project root と同じ場合は、その workspace の質問をすべて扱います。」と「workspace のメンバーのルートで起動し、そのリポジトリの中の `cwd` を渡すと、workspace 全体の質問を扱います。」にする
- `src/features/mcp/schemas.ts:140` の cwd の説明は根の例外に触れていないので、変えない

## 3. なぜ #268 の設計とその読みで見落としたか

#247 の設計は2回の敵対的な読みを通ったが、2回とも同じ2か所を見ていなかった。2回目の読みの中1 は、一覧の `skippedInquiryFiles` と、正しく読める範囲の外の記録の取り下げを挙げた。設計の3版はこれを受けて、`accepts` が false の記録を `not found` にした。しかし「読む → `accepts` で判定する」の順は残り、読み込みが投げたときに取り下げが何を返すかは、設計にも読みにも出てこない。R6 は壊れた JSON のファイルを置いたが、確かめたのは一覧だけで、そのファイルの ID の取り下げは確かめていない。根の例外は、2回目の読みの中2 が「欠損時の保存文字列は根の例外の証明に流用しない」と指摘し、設計はこれに `exists`（`realpath` が通った）で応えた。ここで「パスがある」と「今も Git の根である」の違いは問われていない。根の例外そのものは #260 に回して範囲の外としていたので、例外が成り立つ条件が2節の文章と4節の擬似コードで同じかも照らし合わせなかった。1回目と2回目の読みは、どちらも MCP を起動していないと記録している。2件は、マージの後の点検がコードを読んで見つけ、別の担当が stdio の takt-mcp から呼んで確かめた。

次に許可の範囲を狭める直しを設計するとき、読みでは次を必ず見る。

- 許可ルートが Git の根でない配置を表に入れる。親フォルダで起動した場合に加えて、登録済みのメンバーのパスが今は Git でない場合（`.git` を消した、別のものに置き換わった）も入れる
- 範囲を確かめる前に実行される処理（ファイルの読み込み、JSON とスキーマの解析、`realpath`、`git rev-parse`）が投げたとき、外に返る文を書き出す。その文を、知らない ID や範囲の外の記録への応答と1字ずつ比べる
- 読めない記録への操作を、一覧だけでなく、ID を指定する取り下げと、同じ保存先へ書く登録でも確かめる
- 例外の条件は、文章の説明と擬似コードの条件式を並べて、同じ条件かを確かめる。「存在する」「実パスが同じ」「Git の根である」「登録済みのメンバーである」を別々の条件として扱う
- 別の issue に回した例外も、その条件が設計の説明より広くないかは読む。範囲の外に置いた理由は例外を残すかどうかであって、条件を確かめなくてよい理由ではない
- ログに残すと約束した診断が、実際の起動のしかた（stdio の takt-mcp、daemon）でどこに書かれるかを確かめる
- 範囲の外に届く穴を閉じる直しでは、少なくとも1回は stdio の takt-mcp を起動して道具を呼び、範囲の外に置いた記録が応答にも保存先にも現れないことを見る

## 4. red のテストと本番の直し

### red のテスト（Sonnet）

試験は `src/__tests__/it-goal-mcp-stdio.test.ts` の describe `standalone inquiries through a shared non-manager MCP server`（`:1685`）に足す。この describe のヘルパー関数（`createWorkspaceStore`、`registeredFrom`、`createOutsideDirectory`、`createRepository`、`connectAllowing`、`callStandaloneTool`、`expectEveryStandaloneToolRefused`、`OUTSIDE_MEMBER_ERROR`）をそのまま使う。このファイルは heavy IT なので、`npm test -- src/__tests__/it-goal-mcp-stdio.test.ts` で絞って流し、`releaseVerificationWiring.test.ts` も単独で流す。新しいファイルは作らないので、`tsconfig.tests.json` は変えない。

「D」は `root` の下に作るディレクトリで、`createRepository` で Git の根にしてから `createWorkspace` に渡し、配置によって `D/.git` を `rmSync` で消す。`root` は TAKT の Git の木の中（`.tmp`）にあるので、`.git` を消した D を cwd にすると TAKT のリポジトリが根になる。そのため、`.git` を消した D は cwd に使わず、許可範囲にだけ使う。

取り下げの拒否は、知らない ID の取り下げの応答と `toEqual` で比べ、保存先は前後の `store.list()` を `toEqual` で比べる。記録を読めない形では `store.list()` が飛ばすので、そのファイルのバイト列も前後で比べる。`chmod` を使う試験は `it.skipIf(process.getuid?.() === 0)` で root のときに飛ばし、権限は `finally` で戻す。R2 と R3 の見張りは、`../shared/utils/debug.js` の `setVerboseConsole(true)` と `vi.spyOn(process.stderr, 'write')` を使う。`it-goal-mcp-stdio.test.ts` と `test-setup.ts` は `debug.js` も `createLogger` も mock していない。作り物の印は、実行時に部品をつないで作る（`['Zq24', 'Zq24', 'fake', 'fake'].join('')` の形）。

| # | 試験の名前 | 何を確かめるか | 本番のどの行を外すと落ちるか |
|---|---|---|---|
| R1 | `withdraws unreadable inquiries with the same response as an unknown ID when filtering by origin`（`it.each` で6つの形） | Git でない D を許可範囲にし、W＝{D/repoA、D/repoC}。cwd＝repoA。W の保存先に、(a) 区切りを誤った JSON、(b) 値の位置に印を置いた JSON、(c) 印を含む短い JSON でない中身、(d) 印をキー名にしたスキーマに合わない JSON、(e) ファイル名と中の ID が違う正しい記録、(f) `chmod 000` の正しい記録を置く。どの取り下げも知らない ID の応答と同じで、印を含まない。ファイルのバイト列は前後で同じ | M1 の `readAccepted` の `catch`。外すと (a)〜(e) は解析やスキーマのエラー文、(f) は `permission denied` が返る |
| R2 | `reports why an unreadable inquiry was refused without echoing it` | R1 の (b) の配置で、`setVerboseConsole(true)` にし、`process.stderr.write` を `vi.spyOn` で見張る（`finally` で `setVerboseConsole(false)`）。取り下げの後、`Skipped invalid inquiry file` と `invalid JSON` を含む行が1行あり、印を含まない。知らない ID の取り下げでは、その行は増えない | M1 の `this.invalidFiles.invalid(path, error)`。外すと行が出ない。`log.warn(error.message)` を直に呼ぶ実装は印を含む行で落ちる |
| R3 | `reports unreadable inquiries skipped by an origin-filtered list` | R2 と同じ見張りで、Git でない D を許可範囲にした一覧（cwd＝repoA）を呼ぶ。応答は `skippedInquiryFiles` を持たず `isError` でない。標準エラーに、壊れたファイルの `Skipped invalid inquiry file` の行が1行ある | M2。`collectSkippedInquiryFiles` の報告処理を使ったままだと、行が出ない |
| R4 | `does not grant the root exception to a member path that is no longer a Git repository` | W＝{D、D/repoA、範囲の外のリポジトリ} を作り、範囲の外のリポジトリから登録した1件を置いてから `D/.git` を消す。許可範囲＝D、cwd＝repoA の一覧・取り下げ・登録が、どれも `OUTSIDE_MEMBER_ERROR` で止まる。W の保存先は前と同じ | M3 の `repositoryDirectory === allowedRoot`。今の `members.some((member) => member.exists && member.directory === allowedRoot)` に戻すと、一覧が1件を返し、取り下げが通る |
| R5 | `does not grant the root exception to another member nested under the allowed root` | R4 と同じ配置で `D/.git` を消さない。許可範囲＝D、cwd＝repoA の3つの道具が `OUTSIDE_MEMBER_ERROR` で止まる。W の保存先は前と同じ | M3 の条件を `repositoryDirectory` でなくメンバーの一覧で見る実装。今の `members.some(...)` に「そのメンバーが Git の根か」を足しただけの実装は、R4 は通るがここで落ちる |
| R6 | `filters by origin when the allowed root is a former Git member path` | W＝{D、D/repoA、範囲の外のリポジトリ} を作り、範囲の外のリポジトリから登録した1件と repoA から登録した1件を置く。範囲の外のリポジトリを `removeWorkspaceRepository` で外し、`D/.git` を消す。許可範囲＝D、cwd＝repoA の一覧は repoA の1件だけで totalCount＝1。範囲の外の1件の取り下げは知らない ID の応答と同じで、pending のまま | M3 で例外を外したあとも、包含が通ったときに `acceptsInquiry` を付けない実装。一覧が2件を返す。今の本番でも例外に当たって2件を返すので落ちる |
| R7 | `keeps the root exception when another member cannot be resolved` | W＝{D、D/repoA、`.tmp` の下の別の親 L の中のリポジトリ} を作り、範囲の外の L のリポジトリから登録した1件を置いて、L を `chmod 000` にする。許可範囲＝D で、cwd＝D の一覧は1件を返す。cwd＝repoA の一覧は `permission denied` で止まる | M3 の順序。根の判定をメンバーの `realpath` の後に置くと、cwd＝D の一覧が `permission denied` になる。cwd＝repoA の確かめは、`EACCES` のメンバーを飛ばして通す実装で落ちる |
| G1 | 既存 `keeps listing the workspace from a server started at one of its repositories`（`:2014`） | 許可範囲＝projectA、cwd＝projectA で例外が残る。直す前も後も緑 | 根の例外を消す実装 |
| G2 | 既存 `keeps serving a workspace after a member directory is removed`（`:2034`） | 消えたメンバーを保存した文字列で包含に使う。直す前も後も緑 | M3 の `currentMemberDirectory` で `ENOENT` を投げる実装 |
| G3 | 既存 `ignores inquiries registered outside the allowed root by a former workspace member`（`:1916`） | 壊れた JSON がある一覧で `skippedInquiryFiles` を持たない。直す前も後も緑 | M2 で `accepts` のある一覧に `skippedInquiryFiles` を足す実装 |
| G4 | 既存 `uses workspace ownership without reading project inquiries with %s tools`（`:324`） | manager と all で、`accepts` の無い経路の取り下げと一覧が今のまま。直す前も後も緑 | `accepts` の無い経路の一覧と取り下げの担当を変える実装。manager の経路の、読めない記録のエラー文は固めない（上げる点の3） |
| G5 | `keeps the root exception for a cwd below the root that is not a repository` | 許可範囲＝D（Git の根）、W＝{D、範囲の外のリポジトリ}、範囲の外から登録した1件。cwd＝`D/sub`（Git でないサブディレクトリ）の一覧が1件を返す。直す前も後も緑 | M3 で、cwd の根でなく入力の cwd を許可範囲と比べる実装 |

`src/__tests__` を `resolveStandaloneInquiryScope`、`takt_withdraw_standalone_inquiry`、`takt_list_standalone_inquiries` で探した。workspace を使うのは `it-goal-mcp-stdio.test.ts` だけで、許可範囲をメンバーの根にして別のメンバーを cwd にする試験は無かった。M3 で書き換える既存の試験は無い。

### 本番の直し（muse）

| # | ファイル | 何を変えるか | 緑になる試験 |
|---|---|---|---|
| M1 | `src/infra/goals/standalone-inquiries.ts:153–159` | 2 の `withdraw` と `readAccepted` の形にする。`accepts` を渡さないときは `this.read` をそのまま呼ぶ | R1、R2 |
| M2 | `src/features/mcp/standaloneInquiryOperations.ts:27–37` | `accepts` を渡す一覧を関数の先頭で分け、既定の報告処理の store で `listPendingPage` を呼ぶ。応答の形は今のまま | R3 |
| M3 | `src/features/mcp/standaloneInquiryScope.ts:35–50` | `repositoryDirectory === allowedRoot` を、メンバーの実パスを求める前に置く。`currentMemberDirectory` は文字列を返し、`exists` を消す | R4〜R7、G5 |
| M4 | `src/features/mcp/server.ts:361`、`:364`、`:367` | 2 の「説明の文」の英文にする | なし（説明の文字列） |
| M5 | `docs/cli-reference.md:382`、`:384`、`docs/cli-reference.ja.md:382`、`:384` | 2 の「説明の文」の中身にする | なし |

M1〜M3 を入れたら、`it-goal-mcp-stdio.test.ts` と `standalone-inquiries.test.ts` を絞って流し、`releaseVerificationWiring.test.ts` を単独で流してから、`npm run lint` と `npm test` を通す。

## 5. 本家の main（1b1e6bb7c）

2件とも本家の main には無い。どちらもフォークの #268 が足した絞り込みと例外から起きる。

`git show` で確かめたのは次のことである。

- `src/features/mcp/standaloneInquiryScope.ts` は `1b1e6bb7c` に無い
- 本家の `withdraw`（`src/infra/goals/standalone-inquiries.ts:147–152`）は `accepts` を持たず、読んでそのまま取り下げる
- `e3735647f`（#268）は `1b1e6bb7c` の祖先に無い

前の担当の実行（`268-heavy-repro-run.md` の1と2）によると、本家は Git でないディレクトリで起動すると、単独の質問の道具がすべて `git rev-parse` のエラーになる。本家でも、自分の保存先の読めない記録を ID で取り下げると同じ断片が返るが、本家には登録元による絞り込みが無いので、範囲の外への漏れにはならない。この直しを本家へのドラフト D2 に入れるときは、#268 の直しと合わせて1つにする。

## known-gaps に足した行

`docs/known-gaps.md` の節「単独の質問の担当（#247）」に1行足した。

- takt-mcp では、読めない質問の記録の理由がどこにも残らない（2 の #273 の最後の段落）

## 上げる点

1. **根の例外を、cwd の根が許可範囲と同じときに限った。** 許可範囲が Git の根であるメンバーで、cwd がその中の別のメンバーのとき、今まで扱えた workspace 全体の質問が、範囲の外のメンバーがあると扱えなくなる（R5）。#247 の設計の2節より狭い。別のメンバーも例外に入れるかは #260 で決める
2. **takt-mcp の診断は、ロガーにつなぐまで見えない。** 約束どおり `log.warn` に渡すが、stdio の takt-mcp はロガーを初期化しないので、今は出ない。takt-mcp でロガーを有効にするかは、ほかのログの出方も変わるので、別に決める（known-gaps）
3. **`accepts` の無い経路の読めない記録のエラー文は変えず、試験でも固めない。** manager とリポジトリ単独の保存先と根の例外は、範囲の中か、もう全体を読める経路である。固めると、#260 や、本家の解析エラーの扱いを直すときに試験を書き換えることになる
4. **取り下げの診断の文は `Skipped invalid inquiry file` のままにした。** 一覧と同じ報告処理と、同じファイルにつき1回だけの記録を使うためで、取り下げでは「飛ばした」と少しずれる

## 確かめていないこと

- red と muse の試験は書いておらず、TypeScript の試験は1本も流していない。付録の3の試しの修正は、`dist` の写しの JS に当てたもので、作業ツリーの本番のコードは変えていない
- `chmod 000` の配置は macOS の一般ユーザーでだけ試した。CI の Linux で `it.skipIf(process.getuid?.() === 0)` が働くかは流していない
- 本家の main での2件の動きは、前の担当の実行の記録によるもので、この担当では `git show` でコードがあるかだけを確かめた
- daemon と manager の内蔵の MCP で、`log.warn` がどこに書かれるかは試していない

## 付録

どれも `512929bff` を `npm ci --offline && npm run build` で組んだ作業ツリーで流した。毎回スクラッチの下に `mkdtemp` で新しく作った HOME と TAKT_CONFIG_DIR、`GIT_ALLOW_PROTOCOL=file` と `GIT_CONFIG_GLOBAL=/dev/null` の一時の Git リポジトリを使い、`env -i` で PATH と TMPDIR だけを渡して起動した。provider は呼んでいない。全部の実行の後、一時の場所に `daemon-start-*.log` は0件で、作業ツリーと写しの `dist/app` から起きたプロセスも残っていなかった（`pgrep`）。takt-mcp には MCP SDK の `StdioClientTransport` でつなぎ、`node dist/app/mcp/index.js` を起動した。1と2のスクリプトは前の担当の `item1.mjs` と `item2.mjs` を写したもので、3のスクリプトはこの担当が書いた。一時の場所のパスは `<base>` に、作り物の印は `<印>` に置き換えた。

### 1. #273（cwd＝repoA、takt-mcp は Git でない D で起動）

| 取り下げた ID | 先端 `512929bff` の応答 | 印 |
|---|---|---|
| 存在しない UUID | `Standalone inquiry withdrawal failed: not found` | なし |
| 範囲の外の repoB で登録した正しい記録 | `Standalone inquiry withdrawal failed: not found` | なし |
| 区切りを誤った JSON（中立の印と秘密の形の印を含む） | `Standalone inquiry withdrawal failed: Expected ',' or '}' after property value in JSON at position 82 (line 1 column 83)` | なし |
| 同じく、別の位置 | `… at position 92 (line 1 column 93)` | なし |
| 値の位置に印を置いた JSON | `Standalone inquiry withdrawal failed: Unexpected token 'Z', ..."","body": <中立の印の先頭10文字>"... is not valid JSON` | 中立の印の先頭が出た |
| 短い JSON でない中身（`pw: <印>`） | `Standalone inquiry withdrawal failed: Unexpected token 'p', "pw: <印>" is not valid JSON` | 中身がそのまま出た |
| 印をキー名にしたスキーマに合わない JSON | `Standalone inquiry withdrawal failed: [` に続けて Zod の issue の配列。`unrecognized_keys` の `keys` に印のキー名 | キー名の印が出た |
| ファイル名と中の ID が違う記録 | `Standalone inquiry withdrawal failed: Saved question ID differs from its filename` | なし |
| repoA で登録した正しい記録を `chmod 000` にしたもの（別の実行） | `Standalone inquiry withdrawal failed: permission denied` | なし |

- 同じ呼び出しの一覧（cwd＝repoA）は、repoA の1件だけを返し、`skippedInquiryFiles` は無かった
- 取り下げの前後で、inquiries の中のファイルのハッシュは1つも変わらなかった。標準エラーに印は出なかった

### 2. #274（takt-mcp は D で起動、cwd＝repoA）

| 配置 | 一覧 | repoB の質問の取り下げ | 状態 |
|---|---|---|---|
| W＝{D、D/repoA、repoB}、`D/.git` を消した（不具合） | 成功。repoB の質問が本文ごと出る | 成功 | pending → withdrawn |
| W＝{D/repoA、repoB}、D は Git でない（対照） | `Standalone inquiry list failed: Workspace of cwd has repositories outside the allowed project root: ws` | `Standalone inquiry withdrawal failed: Workspace of cwd has repositories outside the allowed project root: ws` | pending のまま |
| W＝{D、D/repoA、repoB}、D は Git の根のまま | 成功。repoB の質問が出る | 成功 | pending → withdrawn |

### 3. 試しの修正（2 の M1〜M3 を `dist` の写しの JS に当てたもの）

作業ツリーの `dist` を一時の場所へ写し、`standaloneInquiryScope.js`、`standalone-inquiries.js`、`standaloneInquiryOperations.js` に 2 の形を当てた。`node_modules`、`vendor`、`builtins` は作業ツリーへのリンクにした。

| 配置 | 先端 `512929bff` | 試しの修正 |
|---|---|---|
| 1 の8通りの取り下げ | 上の表のとおり | 8通りとも `Standalone inquiry withdrawal failed: not found`。印は応答にも標準エラーにも出ない。ファイルのハッシュは変わらない |
| 1 の `chmod 000` の記録の取り下げ | `permission denied` | `not found`。知らない ID と同じで、pending のまま |
| 2 の不具合の配置 | 一覧と取り下げが通り、withdrawn になる | 一覧と取り下げが `Workspace of cwd has repositories outside the allowed project root: ws` で止まり、pending のまま |
| 2 の対照（D がメンバーでない） | 拒む | 拒む（同じ文） |
| 2 の D が Git の根のまま、cwd＝repoA | 一覧と取り下げが通る | 拒む（同じ文）。2 で決めた狭め方 |
| D が Git の根のメンバー、cwd＝D | 一覧が repoB の質問を返し、取り下げで withdrawn になる | 同じ |
| 同じ配置で、W のもう1つのメンバーの親を `chmod 000`、cwd＝D | `Standalone inquiry list failed: permission denied` | 一覧が repoB の質問を返す |
| 同じ配置で、cwd＝repoA | `Standalone inquiry list failed: permission denied` | 同じ |
| `StandaloneInquiryStore` を直に呼び、`setVerboseConsole(true)` で、値の位置に印を置いた記録を `accepts` 付きで2回取り下げる | 2回とも JSON の解析エラーを投げ、文に印の先頭を含む。標準エラーは0行 | 2回とも `not found` を投げる。標準エラーに `[WARN] [standalone-inquiries] Skipped invalid inquiry file <base>/…/<uuid>.json: invalid JSON` が1行だけ出て、印を含まない |
| stdio の takt-mcp を、全体の設定に `logging.debug: true`、環境に `TAKT_VERBOSE=true` を置いて起動し、同じ記録を一覧と取り下げ | 測っていない | 一覧は空、取り下げは `not found`。標準エラーは0バイトで、一時の場所の下に警告を含むファイルは無い |
