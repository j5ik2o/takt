# #273・#274 の設計：#268 が入れた単独の質問の後退を直す

- issue：https://github.com/j5ik2o/takt/issues/273 、https://github.com/j5ik2o/takt/issues/274
- 後退を入れた直し：フォークの PR #268（`e3735647f`）。設計は `docs/design/issue-247-standalone-question-scope.md`（以下「#247 の設計」）
- 木：統合ブランチ integration/takt-mcp の `512929bff`（512929bffb6e1f96c4327349e8f95610ab8f007a）。行番号はこの木のもの。本家の main は `1b1e6bb7c`
- 材料：#268 の重い穴を実行で確かめた記録 `~/.orca/bots/takt/memory/handoff/268-heavy-repro-run.md` の1と2、マージ後の点検 `247-postmerge-check.md`、#247 の設計への読み `247-adversarial-read.md` と `247-adversarial-read2.md`、この設計の初版（`d2e9c01b4`）への敵対的な読み `273-274-adversarial-read.md`（重1・中3・軽2と、既知の重2）
- 版：2版。初版への読みを受けて、根の例外に許可範囲からの Git の確認を足し（読みの重1）、試験を足し（中2・中3）、説明の文と拒むときのエラーの文を決め直した（軽1、上げる点1）。「読みの重1」などは、この読みの番号である
- この文書は、#247 の設計の2節（根の例外が成り立つ条件）と4節（`resolveStandaloneInquiryScope` の擬似コード、`withdraw` の読み込みと絞り込みの順）を置き換える。ほかの節は変えない
- Quint：使わない。質問の状態遷移も保存の順も変えず、判定の順と応答の文だけを変えるため

## 結論

manager 以外のサーバー（`toolSet: 'all'`）の単独の質問の道具で、次の2つを直す。どちらも `512929bff` で、stdio の takt-mcp を起動して道具を呼び、再現した。

- **#273**：登録元で絞る取り下げ（`accepts` を渡す経路）では、記録を読めないときも、登録元が範囲の外のときと同じく、知らない ID と1字も違わない `not found` を返す。読めなかった理由は、一覧と同じ報告処理（`log.warn`）にだけ渡し、記録の断片は応答に載せない。登録元で絞る一覧も、読めない記録を同じ報告処理に渡す。保存の中身は変えない
- **#274**：根の例外は、次の2つがどちらも成り立つときだけにする。1つは、cwd から求めた Git の作業ツリーの根が許可範囲と同じであること。もう1つは、許可範囲で Git を起動しても、同じ作業ツリーの根と同じ Git の管理ディレクトリが見つかることである。それ以外の呼び出しでは、全メンバーの包含と登録元の絞り込みを省かない

cwd から求めた根だけでは足りない。cwd 側の管理ディレクトリに `core.worktree` があると、Git はその場所を作業ツリーの根として返し、その場所自体が Git でなくても `--show-toplevel` は成功する（1 の「#274 の続き」と付録の4）。そこで、許可範囲からも同じリポジトリが見えることを、ほかのメンバーを調べる前に確かめる。確かめられなければ例外を使わず、通常の包含の確認に進む。正常な linked worktree と、管理ディレクトリを別に置いた普通のリポジトリは、この確認を通る。

根の例外の判定を、ほかのメンバーの実パスを求める前に置くので、CodeRabbit の中（ほかのメンバーの実パスを `EACCES` などで求められないと、根の中の呼び出しまでエラーになる）も塞がる。根でない呼び出しは、今までどおり包含を確かめられずにエラーで止まる。範囲を確かめられないときに止めるのは正しい動きなので、known-gaps には書かない。

この直しは、cwd が許可範囲の根の中にある別のメンバーのときにも、根の例外を使わない。#247 の設計より狭い。元帥の決め（11/29、(A)）で、狭めたまま直す。拒むときのエラーの文に、拒んだ理由と通す方法を書き、利用者から見た差を設計と cli-reference に書く（2 の「狭めたことの利用者から見た差」）。狭めずに直す方法は [#278](https://github.com/j5ik2o/takt/issues/278)（severity:major）で扱い、この直しでは扱わない。

直しの形は、`dist` の写しに当てた試しの修正で確かめた（付録の3）。#273 の8通りの取り下げはすべて `not found` になり、#274 の配置は3つとも拒まれ、cwd が根のときの例外は残った。許可範囲からの Git の確認は、試しの修正には入っておらず、判定の関数だけを一時の Git リポジトリで流した（付録の4）。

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

### #274 の続き：cwd から求めた根だけでは、許可範囲の Git を確かめられない

初版は、cwd から求めた根が許可範囲と同じなら例外を認めるとし、その根は `git rev-parse --show-toplevel` が返したものなので今も Git の根だ、とした。これは成り立たない。Git は cwd から管理ディレクトリを探し、その設定の `core.worktree` が示す場所を作業ツリーの根として返す。TAKT が Git の環境から外すのは環境変数による上書き（`GIT_DIR`、`GIT_WORK_TREE` など、`src/infra/task/git-environment-settings.ts:21–41`）で、管理ディレクトリのローカルの設定は残る。

付録の4で、作業ツリーの dist の `buildSafeGitEnvironment` を使い、一時の Git リポジトリで次を確かめた。

- D の `.git` を消し、D の中の `D/x` を Git にして `core.worktree` を D にする。cwd＝`D/x` の `--show-toplevel` は D を返す。D で起動した Git は、親のリポジトリを見つけるか、Git でないと失敗する
- D に自分の `.git` があり、`D/x` の `core.worktree` が D のとき。cwd＝`D/x` の根は D で、管理ディレクトリは `D/x/.git` になる。D で起動した Git の管理ディレクトリは `D/.git` で、別のリポジトリである

どちらも、D がメンバーとして台帳に残っていれば、初版の条件では根の例外が成り立ち、範囲の外のメンバーの質問が一覧に出て、取り下げで保存が変わる。MCP を通した実測はしていない（確かめていないこと）。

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

### #273：stdio の takt-mcp では診断が残らないことは、この直しの外に置く

stdio の takt-mcp はロガーを初期化しない（`initDebugLogger` と `setVerboseConsole` を呼ぶのは `src/app/cli/initialization.ts` だけ）。そのため、takt-mcp の中では `log.warn` はどこにも書かれない。全体の設定に `logging.debug: true` を書き、`TAKT_VERBOSE=true` を渡して起動しても、警告は標準エラーにもファイルにも出なかった（付録の3）。#273 の受け入れ条件にあるサーバー側の記録は、stdio の takt-mcp では満たさない。

見送る理由は、ロガーを takt-mcp につなぐと takt-mcp のほかのログの出方もすべて変わり、しかも出し先を選ばないと新しい漏れになるからである。stdio の MCP クライアントは takt-mcp の標準エラーを受け取るので、警告をそこに出すと、応答をそろえても、警告の有無とパスから、その UUID の記録があるかが分かる。直すときは、本文や元のエラー文を含まない理由だけを、MCP クライアントに渡らないサーバー側の保存先に残し、診断に失敗しても拒否の応答を変えない。そのうえで、stdio の takt-mcp で、応答の外に出るものと保存先の中身を確かめる。known-gaps の行（「known-gaps の行」の節）を、この範囲に合わせて直した。R2 と R3 は、in-process のサーバーで `log.warn` に届くことを見る試験で、stdio の takt-mcp で診断が残ることは確かめない。

### #274：根の例外を、許可範囲自身から同じリポジトリが見えるときに限る

`src/infra/task/gitRepositoryDirectory.ts` に、作業ツリーの根と管理ディレクトリを一度に求める関数を足す。既存の `resolveGitRepositoryDirectory` は呼び出し元が多い（`src/infra/task/repositoryDirectory.ts` を通るものを含めて十数か所）ので、形を変えない。`execFile` と環境を作る部分は、2つの関数で共有してよい。

```ts
export interface GitWorkTree { readonly root: string; readonly gitDirectory: string }

/** 作業ツリーの根と Git の管理ディレクトリを、どちらも実パスで返す。 */
export async function resolveGitWorkTree(directory: string): Promise<GitWorkTree> {
  const cwd = await realpath(directory);
  const { stdout } = await promisify(execFile)('git', ['rev-parse', '--show-toplevel', '--absolute-git-dir'], {
    cwd, encoding: 'utf8',
    env: await buildSafeGitEnvironment(cwd, { allowGitHooks: false, allowGitFilters: false }),
  });
  const [root, gitDirectory] = stdout.split(/\r?\n/u);
  return { root: await realpath(root!), gitDirectory: await realpath(gitDirectory!) };
}
```

`resolveStandaloneInquiryScope` を次の形にする。

```ts
export async function resolveStandaloneInquiryScope(cwd: string, allowedRoot: string, globalConfigDirectory: string): Promise<StandaloneInquiryScope> {
  const workTree = await resolveGitWorkTree(cwd);
  const repositoryDirectory = workTree.root;
  if (!isInsideDirectory(repositoryDirectory, allowedRoot)) throw new Error(/* 今の文のまま */);
  const workspace = (await readWorkspaceRegistry(globalConfigDirectory))
    .find((candidate) => candidate.repositoryDirectories.includes(repositoryDirectory));
  if (workspace === undefined) return { assignment: { kind: 'repository', repositoryDirectory, repositoryDirectories: [repositoryDirectory] }, repositoryDirectory };
  const assignment: ManagerAssignment = { kind: 'workspace', workspaceId: workspace.id, name: workspace.name, repositoryDirectories: workspace.repositoryDirectories };
  if (repositoryDirectory === allowedRoot && await isSameWorkTree(allowedRoot, workTree)) return { assignment, repositoryDirectory };
  const members = await Promise.all(workspace.repositoryDirectories.map(currentMemberDirectory));
  if (!members.every((member) => isInsideDirectory(member, allowedRoot))) throw new Error(outsideMemberMessage(workspace.name, repositoryDirectory));
  return {
    assignment, repositoryDirectory,
    acceptsInquiry: (question) => question.operation !== undefined && isInsideDirectory(question.operation.cwd, allowedRoot),
  };
}

/** 許可範囲で起動した Git も、cwd と同じ作業ツリーと管理ディレクトリを見つけるか。確かめられないときは根の例外を使わない。 */
async function isSameWorkTree(directory: string, expected: GitWorkTree): Promise<boolean> {
  try {
    const actual = await resolveGitWorkTree(directory);
    return actual.root === expected.root && actual.gitDirectory === expected.gitDirectory;
  } catch { return false; }
}

/** 呼ばれたときの実パス。消えたメンバーは、保存した文字列で包含だけを見る。 */
async function currentMemberDirectory(directory: string): Promise<string> {
  try { return await realpath(directory); }
  catch (error) { if (hasCode(error, 'ENOENT')) return directory; throw error; }
}
```

`isSameWorkTree` は、許可範囲の Git が失敗したときに `false` を返す。D が Git でないときの `not a git repository` もこれに当たる。`false` のときは包含の確認に進み、そちらのほうが厳しいので、失敗を隠しても範囲が広がることはない。判定は失敗したかどうかでなく、2つの値が同じかで決める。試験の D は TAKT の Git の木（`.tmp`）の中にあるので、`.git` を消した D で起動した Git は失敗せずに TAKT の根を返す。この形も、根が違うので `false` になる。

例外が成り立つ条件は、次の4つが同時に満たされることである。

- `workTree.root` は、cwd から求めた作業ツリーの根の実パスで、許可範囲と同じ文字列である。許可範囲は起動時に `fs.realpathSync.native` で求めた実パス（`server.ts:196`）で、根も `realpath` なので、同じ取り方の文字列を比べている
- workspace は `repositoryDirectories.includes(repositoryDirectory)` で探しているので、この根は登録済みのメンバーである
- 許可範囲で起動した Git が返す作業ツリーの根が、同じ文字列である。これで、許可範囲自身が今も Git の作業ツリーの根であることが言える
- 許可範囲で起動した Git が返す管理ディレクトリが、cwd から見つけた管理ディレクトリと同じである。これで、cwd 側の別の管理ディレクトリが `core.worktree` で許可範囲を指しているだけの形を外せる

`exists` は根の例外にしか使っていなかったので消す。消えたメンバーの保存した文字列は、今までどおり包含だけに使う（#247 の設計の2回目の中2）。

付録の4で、判定の関数を次の配置で流した。

| 配置 | cwd | 根の例外 |
|---|---|---|
| D は Git でなく、親のリポジトリの下にある。`D/x` の `core.worktree` が D | `D/x` | 使わない（D の Git は親のリポジトリを返す） |
| 同じ形で、親のリポジトリが無い | `D/x` | 使わない（D の Git は失敗する） |
| D は自分の `.git` を持つ。`D/x` の `core.worktree` が D | `D/x` | 使わない（管理ディレクトリが違う） |
| D は別のリポジトリの linked worktree | `D/sub`、`D` | 使う |
| D は `git init --separate-git-dir` で管理ディレクトリを外に置いた | `D/sub` | 使う |
| D は普通のリポジトリ | `D/sub` | 使う |
| D の `.git` を消し、`git init` で作り直した（別のリポジトリ） | `D` | 使う（下の「同じ場所に別のリポジトリが来たとき」） |
| `D/.git` を、`D/x/.git` を指す gitfile にした。`D/x` の `core.worktree` が D | `D/x` | 使う（D 自身からも同じリポジトリが見える） |
| D は Git でなく、親 Q の管理ディレクトリ `Q/.git` の `core.worktree` が D | `D/sub`、`D` | 使う（D で起動した Git も `Q/.git` を見つけ、D を作業ツリーの根とする） |

### 同じ場所に別のリポジトリが来たとき

台帳がメンバーを決めるのはパスである。D の `.git` を作り直した、別のリポジトリに置き換えた、`.git` を別の管理ディレクトリを指す gitfile にした、D の `.git` を消して親のリポジトリの `core.worktree` を D にした、のどれでも、D 自身から同じ作業ツリーと管理ディレクトリが見えれば、この直しは D をメンバーとして引き継ぎ、根の例外を使う。

引き継ぐと決めた理由は3つある。台帳はリポジトリが同じかを示す値（最初のコミットや管理ディレクトリ）を持っておらず、`createWorkspace` も daemon もパスで担当を決めている。置き換えには、D そのものか、D を作業ツリーとする管理ディレクトリ（D の親のリポジトリのものを含む）に書ける必要がある。置き換えたあとに届く範囲は、D で起動したときに根の例外がもともと渡す workspace 全体と同じで、それより広がらない。元と同じリポジトリであることまで求めるなら、登録のときに識別の値を台帳に残す変更が要る。これは根の例外を残すかどうかと一緒に [#260](https://github.com/j5ik2o/takt/issues/260) で決める（上げる点）。試験では、引き継ぐ動きを固めない。

### 直した後に動きが変わる呼び出し

直した後に動きが変わるのは、今は例外に当たっている呼び出しのうち、次の3つである。

- D が Git でなくなったメンバー（#274 の形）：例外に当たらなくなり、包含の確認で範囲の外の repoB を見つけて止まる。メンバーがすべて D の中なら、登録元で絞って通る
- cwd 側の管理ディレクトリの `core.worktree` が D を指すが、D で起動した Git は別のリポジトリを見つけるか失敗する（読みの重1）：同じく例外に当たらなくなる
- D が本物の Git の根で、cwd が D の中の別のメンバー（repoA）：同じく例外に当たらなくなる。今までは workspace 全体を扱えた。#247 の設計の2節の「許可範囲が、今あるメンバーのどれかの実パスと同じなら通す」より狭くなる。マージ後の点検が推した直し（cwd の根が許可範囲と一致するときに限る）を採り、元帥の決めで狭めたまま直す。狭めずに直す方法は #278 で扱う

次の呼び出しは、今までどおり例外に当たる。

- cwd が D そのもの、または D の中の Git でないサブディレクトリで、D が普通のリポジトリ：既存の試験 `keeps listing the workspace from a server started at one of its repositories`（`it-goal-mcp-stdio.test.ts:2014`）は、この形で緑のままである
- D が linked worktree か、管理ディレクトリを別に置いたリポジトリ：D 自身から同じ管理ディレクトリが見えるので通る（G6）

### CodeRabbit の中：ほかのメンバーの実パスを求められないとき

塞げる。根の例外の判定を `Promise.all(workspace.repositoryDirectories.map(currentMemberDirectory))` の前に置くので、根の例外に当たる呼び出しは、ほかのメンバーの `realpath` を呼ばずに返る。許可範囲で起動する2回目の Git も、ほかのメンバーには触れない。付録の3で、ほかのメンバーの親を `chmod 000` にした配置を試した。今は cwd＝D の一覧が `permission denied` で止まり、試しの修正では一覧を返した。

根の例外に当たらない呼び出しは、今までどおり `permission denied` で止まる。全メンバーが範囲の中かを確かめられないまま通すと、範囲の外のメンバーを見落とすからである。台帳の上では D の中にあるメンバーでも同じで、実パスを求められなければ止まる。保存した文字列で包含を見てよいのは `ENOENT` のときだけで、`EACCES` のときにそうすると、D の中を指していたパスが今は範囲の外へのリンクになっていても見落とす（R7c）。

### 狭めたことの利用者から見た差（上げる点1、元帥の決め (A)）

利用者から見ると、#247 の設計と比べて次が変わる。takt-mcp を workspace のメンバー D のルートで起動し、クライアントが D の中の別のメンバー repoA を cwd に渡す運用である。manager の内蔵の MCP（`toolSet: 'manager'`）と `--tool-set manager` は、manager の担当で決めるのでこの判定に進まず、変わらない。

- workspace に D の外のメンバーがあるとき：#247 の設計では3つの道具が workspace 全体を扱えた。この直しの後は、一覧・取り下げ・登録がエラーで拒まれる
- workspace のメンバーがすべて D の中のとき：#247 の設計では workspace 全体を扱えた。この直しの後は、一覧と取り下げが D の中から登録した質問だけを扱う。D の外から登録したあとで外れた元メンバーの質問と、登録元が無い記録は、一覧に出ず、取り下げは `not found` になる
- どちらでも、保存した質問は消えず、別の担当へ移ることもない。cwd を D そのもの（または D の中の Git でないサブディレクトリ）にするか、repoA のルートで takt-mcp を起動すれば、今までどおり workspace 全体を扱える

拒むときのエラーの文は、`src/features/mcp/standaloneInquiryScope.ts` の `outsideMemberMessage(name, repositoryDirectory)` で作る。今の文を先頭に残すので、既存の試験の `OUTSIDE_MEMBER_ERROR`（`it-goal-mcp-stdio.test.ts:63`、`stringContaining` で比べる）は書き換えない。範囲の外のメンバーのパスは入れない。`repositoryDirectory` は許可範囲の中にあることを先に確かめているので、入れてよい。

英語（エラーの文そのもの。テンプレートリテラルで書く。`${…}` の前後にバッククォートは入れない）：

```ts
`Workspace of cwd has repositories outside the allowed project root: ${name}. The workspace registry lists a member outside the directory where takt-mcp was started, so this server handles the workspace only when that directory is the root of the Git repository that contains cwd, and Git run in that directory finds the same repository. To handle this workspace, start takt-mcp at ${repositoryDirectory}.`
```

日本語（cli-reference.ja.md でこのエラーを説明するときの文）：

> cwd の workspace に、許可 project root の外のリポジトリがあります: ${name}。workspace の台帳に、takt-mcp を起動したディレクトリの外のメンバーがあります。このサーバーが workspace を扱えるのは、起動したディレクトリが cwd を含む Git リポジトリのルートで、そのディレクトリで Git を実行しても同じリポジトリが見つかるときだけです。この workspace を扱うには、${repositoryDirectory} で takt-mcp を起動してください。

`${repositoryDirectory}` で起動すると、許可範囲が repoA のルートになり、cwd＝repoA の根と同じで、repoA で起動した Git も同じリポジトリを見つけるので、根の例外に当たって通る。読みの重1の形（cwd の根が D と同じなのに、D から同じリポジトリが見えない）では、案内のパスが今起動している D と同じになる。このときは2文目の条件のうち「同じリポジトリが見つかる」が満たされていないので、D を Git として直すか、cwd を含むリポジトリの管理ディレクトリを見直すことになる。この形のために文を分けることはしない（上げる点）。

cli-reference（英日）の文は、この直しの PR で Opus が書く。文案は次の「説明の文」の節に置く。

### 説明の文

道具の説明、cwd の入力スキーマの説明、cli-reference の、根の例外の条件を書き直す。全メンバーの確認は「例外に当たらないとき」の条件として書き、例外は「cwd の Git の根が、起動したディレクトリと同じメンバーのとき」に限ることを、起動の案内にも書く。

**`src/features/mcp/server.ts:361`、`:364`、`:367`（manager 以外の3つの説明）**。3つの文字列を、それぞれ次のとおりにする。manager の説明は変えない。

`askDescription`（`:361`）：

```text
Save a pending inquiry without a goal. The Git repository that contains cwd selects the standalone inquiry owner, and that repository root must be inside the allowed project root. When that repository root is the allowed project root itself and Git run in the allowed project root finds the same repository, all inquiries of its workspace are handled. Otherwise, when the repository belongs to a workspace, every workspace member must be inside the allowed project root and only inquiries registered from inside the allowed project root are listed or withdrawn. Asking is refused when the repository .takt/config.yaml is a link outside the allowed project root. The allowed project root is the directory where takt-mcp was started, so start takt-mcp at the root of the repository that contains cwd; a cwd in another member nested below that root does not handle the whole workspace. Supports kind question (default) or operation_request, with the same options and recommendation as goal questions. People answer through TUI or Slack. Returns questionId within 64 KiB.
```

`listDescription`（`:364`）：

```text
Read only pending standalone inquiries. The Git repository that contains cwd selects the standalone inquiry owner, and that repository root must be inside the allowed project root. When that repository root is the allowed project root itself and Git run in the allowed project root finds the same repository, all inquiries of its workspace are handled. Otherwise, when the repository belongs to a workspace, every workspace member must be inside the allowed project root and only inquiries registered from inside the allowed project root are handled. The allowed project root is the directory where takt-mcp was started, so start takt-mcp at the root of the repository that contains cwd; a cwd in another member nested below that root does not handle the whole workspace. Includes id, kind, body and creation time without changing saved state. Use offset/limit (1-50) and nextOffset for continuation. Responses fit 64 KiB, with explicit truncation.
```

`withdrawDescription`（`:367`）：

```text
Withdraw an obsolete pending standalone inquiry by id and required reason. The Git repository that contains cwd selects the standalone inquiry owner, and that repository root must be inside the allowed project root. When that repository root is the allowed project root itself and Git run in the allowed project root finds the same repository, all inquiries of its workspace are handled. Otherwise, when the repository belongs to a workspace, every workspace member must be inside the allowed project root and only inquiries registered from inside the allowed project root are handled. The allowed project root is the directory where takt-mcp was started, so start takt-mcp at the root of the repository that contains cwd; a cwd in another member nested below that root does not handle the whole workspace. Saves the reason and withdrawal time. Other states and saved answers remain unchanged and the current state is returned. Unknown IDs are errors. Responses fit 64 KiB.
```

**`src/features/mcp/schemas.ts:140` の `standaloneCwdDescription`**。入力の条件だけを書き、どの質問を扱うかは道具の説明に任せる。

> Absolute path to a repository in the MCP scope. On a non-manager server, the Git repository that contains cwd selects the standalone inquiry owner, and that repository root must be inside the allowed project root, which is the directory where takt-mcp was started; the tool description states which workspace inquiries are handled. On a manager server, cwd is the absolute path to a repository in the manager assignment, and the assignment is selected by the manager conversation.

**`docs/cli-reference.md:378–384`**。箇条書きと、その後の段落を次にする。

> - The Git repository that contains `cwd` selects the standalone inquiry owner, and its root must be inside the allowed project root.
> - When that repository root is the allowed project root itself, and Git run in the allowed project root finds the same work tree and Git directory, all inquiries of the workspace that the repository belongs to are handled. A linked worktree or a repository whose Git directory is stored elsewhere passes this check.
> - Otherwise, when the repository belongs to a workspace, every workspace member must be inside the allowed project root, and listing and withdrawal handle only inquiries registered from inside the allowed project root. When a member is outside, all three tools are refused with an error that names the repository root where `takt-mcp` should be started.
> - Asking is refused when the repository's `.takt/config.yaml` points outside the allowed project root through a link on the file or on the `.takt` directory.
>
> Because the allowed project root is the directory where `takt-mcp` was started, start `takt-mcp` at the root of the repository you pass as `cwd`. A server started at the root of one workspace member handles the whole workspace only for a `cwd` in that same repository.
>
> This is narrower than before this change. Before it, a server started at the root of a workspace member handled the whole workspace for every `cwd` below it, including another member repository nested under it. With such a nested `cwd`, the tools are now refused when the workspace has a member outside the allowed project root, and otherwise list and withdraw only inquiries registered from inside the allowed project root. Saved inquiries are kept and stay with the same owner; start `takt-mcp` at the root of the repository that contains `cwd` to handle the whole workspace again.

**`docs/cli-reference.ja.md:378–384`**。

> - `cwd` を含む Git リポジトリが単独の質問の担当を決め、そのルートは許可 project root の中にある必要があります。
> - そのリポジトリのルートが許可 project root そのもので、許可 project root で Git を実行しても同じ作業ツリーと Git の管理ディレクトリが見つかる場合は、そのリポジトリが属す workspace の質問をすべて扱います。linked worktree と、Git の管理ディレクトリを別の場所に置いたリポジトリも、この確認を通ります。
> - それ以外で、リポジトリが workspace に属す場合は、workspace のメンバーすべてが許可 project root の中にある必要があり、一覧と取り下げは許可 project root の中から登録した質問だけを扱います。外にメンバーがあると、3つのツールはエラーで拒まれ、エラーには `takt-mcp` を起動すべきリポジトリのルートが入ります。
> - リポジトリの `.takt/config.yaml` が、ファイルか `.takt` ディレクトリのリンクで許可 project root の外を指す場合は、質問の登録を拒みます。
>
> 許可 project root は `takt-mcp` を起動したディレクトリなので、`cwd` に渡すリポジトリのルートで `takt-mcp` を起動してください。workspace のメンバーのルートで起動したサーバーが workspace 全体を扱うのは、同じリポジトリの中の `cwd` を渡したときだけです。
>
> これは、この変更の前より狭くなっています。この変更の前は、workspace のメンバーのルートで起動したサーバーは、その下のどの `cwd` でも、下に入れ子になった別のメンバーのリポジトリでも、workspace 全体を扱いました。今は、そのような入れ子の `cwd` では、workspace に許可 project root の外のメンバーがあればツールが拒まれ、そうでなければ一覧と取り下げは許可 project root の中から登録した質問だけを扱います。保存した質問は消えず、担当も変わりません。workspace 全体を扱うには、`cwd` を含むリポジトリのルートで `takt-mcp` を起動し直してください。

### この直しの外に置くもの

読みが既知の重とした2件と、狭めずに直す方法は、それぞれ別の issue で扱う。

- Windows で大文字小文字だけ違う別の場所を、共通の cwd の確認と通常の包含が中と見る（#247 の設計の2回目の重1）は、[#262](https://github.com/j5ik2o/takt/issues/262) で扱う。この直しの完全一致は、根の例外だけを狭める
- 起動した場所の参照先が後から変わると、HTTP の新しいセッションが別の許可範囲を取る（#247 の設計の2回目の重3）は、[#263](https://github.com/j5ik2o/takt/issues/263) で扱う。1回の呼び出しの途中でディレクトリや台帳の実体が変わる場合も、この直しでは前提の外に置く
- cwd が許可範囲の中の別のメンバーのときに、狭めずに workspace 全体を扱う方法は、[#278](https://github.com/j5ik2o/takt/issues/278)（severity:major）で扱う

## 3. なぜ #268 の設計とその読みで見落としたか

#247 の設計は2回の敵対的な読みを通ったが、2回とも同じ2か所を見ていなかった。2回目の読みの中1 は、一覧の `skippedInquiryFiles` と、正しく読める範囲の外の記録の取り下げを挙げた。設計の3版はこれを受けて、`accepts` が false の記録を `not found` にした。しかし「読む → `accepts` で判定する」の順は残り、読み込みが投げたときに取り下げが何を返すかは、設計にも読みにも出てこない。R6 は壊れた JSON のファイルを置いたが、確かめたのは一覧だけで、そのファイルの ID の取り下げは確かめていない。根の例外は、2回目の読みの中2 が「欠損時の保存文字列は根の例外の証明に流用しない」と指摘し、設計はこれに `exists`（`realpath` が通った）で応えた。ここで「パスがある」と「今も Git の根である」の違いは問われていない。根の例外そのものは #260 に回して範囲の外としていたので、例外が成り立つ条件が2節の文章と4節の擬似コードで同じかも照らし合わせなかった。1回目と2回目の読みは、どちらも MCP を起動していないと記録している。2件は、マージの後の点検がコードを読んで見つけ、別の担当が stdio の takt-mcp から呼んで確かめた。

この設計の初版も、同じ形の見落としを1つ残した。`git rev-parse --show-toplevel` が成功したことを「その場所は今も Git の根である」と読み、その値が cwd 側の管理ディレクトリの設定から来ることを見ていなかった。値が何を言えるかを、出どころごとに分けていなかったためである。

| 判定に使う値 | 出どころ | 言えること | 値だけが残り、実体が変わった対照 |
|---|---|---|---|
| cwd から見た作業ツリーの根 | cwd で起動した `git rev-parse --show-toplevel`。cwd 側の管理ディレクトリの `core.worktree` に従う | cwd 側の管理ディレクトリが、その場所を作業ツリーとしていること。その場所に Git があることは言えない | `D/.git` を消し、`D/x` の `core.worktree` を D にした（R8a） |
| 許可範囲から見た作業ツリーの根と管理ディレクトリ | 許可範囲で起動した `git rev-parse --show-toplevel --absolute-git-dir` | 呼ばれたときに、許可範囲自身が cwd と同じリポジトリの根であること | D が別の `.git` を持つ（R8b） |
| 台帳のメンバーの文字列 | `createWorkspace` のときの根の実パス | 登録したときに、その場所が Git の根だったこと。今も同じリポジトリかは言えない | D の `.git` を作り直した、親のリポジトリの `core.worktree` を D にした。どちらも引き継ぐと決めた（2 の「同じ場所に別のリポジトリが来たとき」） |
| メンバーの今の実パス | 呼ばれたときの `realpath` | 呼ばれたときの場所。Git かは言えない | `D/.git` を消した（R4）、メンバーを範囲の外へのリンクにした（既存の `judges workspace members by their current real path`） |
| 消えたメンバーの保存した文字列 | 台帳 | 包含の判定にだけ使う。`ENOENT` のときに限る | メンバーを消した（G2）、親を `chmod 000` にした（R7c） |
| 登録元（`operation.cwd`） | 登録したときの cwd の根 | 登録したときに、範囲の中から登録したこと | 範囲の外から登録したメンバーを台帳から外した（R6） |
| 許可範囲 | 起動時の `fs.realpathSync.native` | 起動したときの実体 | 起動後に参照先が変わる（#263） |

次に許可の範囲を狭める直しを設計するとき、読みでは次を必ず見る。

- 許可ルートが Git の根でない配置を表に入れる。親フォルダで起動した場合に加えて、登録済みのメンバーのパスが今は Git でない場合（`.git` を消した、別のものに置き換わった）も入れる
- 例外の条件ごとに、上の表の形で、値の出どころと、値だけが残って実体が変わった対照を書く。Git が返す値は、どこで起動した Git の、どの設定から来るかまで書く
- 範囲を確かめる前に実行される処理（ファイルの読み込み、JSON とスキーマの解析、`realpath`、`git rev-parse`）が投げたとき、外に返る文を書き出す。その文を、知らない ID や範囲の外の記録への応答と1字ずつ比べる。試験では、応答の最初のテキストだけでなく、結果の全体を比べる
- 読めない記録への操作を、一覧だけでなく、ID を指定する取り下げと、同じ保存先へ書く登録でも確かめる。失敗した操作では、保存の前後も比べる
- 例外の条件は、文章の説明と擬似コードの条件式を並べて、同じ条件かを確かめる。「存在する」「実パスが同じ」「Git の根である」「登録済みのメンバーである」「同じリポジトリである」を別々の条件として扱う
- 別の issue に回した例外も、その条件が設計の説明より広くないかは読む。範囲の外に置いた理由は例外を残すかどうかであって、条件を確かめなくてよい理由ではない。別の issue に回したものも、表に1行で入れる
- ログに残すと約束した診断が、実際の起動のしかた（stdio の takt-mcp、daemon）でどこに書かれるかを確かめる。通常の stdio と、ログを有効にした試験の結果を両方残す
- 範囲の外に届く穴を閉じる直しでは、少なくとも1回は stdio の takt-mcp を起動して道具を呼び、範囲の外に置いた記録が応答にも保存先にも現れないことを見る

## 4. red のテストと本番の直し

### red のテスト（Sonnet）

試験は `src/__tests__/it-goal-mcp-stdio.test.ts` の describe `standalone inquiries through a shared non-manager MCP server`（`:1685`）に足す。この describe のサーバーは `InMemoryTransport` でつなぐ in-process のもので、stdio の takt-mcp ではない。ヘルパー関数（`createWorkspaceStore`、`registeredFrom`、`createOutsideDirectory`、`createRepository`、`connectAllowing`、`callStandaloneTool`、`expectEveryStandaloneToolRefused`、`OUTSIDE_MEMBER_ERROR`）をそのまま使う。`callStandaloneTool` は `isError` と最初のテキストしか返さないので、応答全体を比べる試験では `client.callTool` の結果をそのまま使う。このファイルは heavy IT なので、`npm test -- src/__tests__/it-goal-mcp-stdio.test.ts` で絞って流し、`releaseVerificationWiring.test.ts` も単独で流す。新しいファイルは作らないので、`tsconfig.tests.json` は変えない。

「D」は `root` の下に作るディレクトリで、`createRepository` で Git の根にしてから `createWorkspace` に渡し、配置によって `D/.git` を `rmSync` で消す。`root` は TAKT の Git の木の中（`.tmp`）にあるので、`.git` を消した D を cwd にすると TAKT のリポジトリが根になる。そのため、`.git` を消した D は cwd に使わず、許可範囲にだけ使う。R8a の `D/x` は、`git init` のあと `git config core.worktree <D>` で作る。

取り下げの拒否は、知らない ID の取り下げの結果と `client.callTool` の結果全体を `toEqual` で比べ、知らない ID の結果が `isError: true` であることも確かめる。保存先は前後の `store.list()` を `toEqual` で比べる。記録を読めない形では `store.list()` が飛ばすので、そのファイルのバイト列も前後で比べる。`chmod` を使う試験は `it.skipIf(process.getuid?.() === 0)` で root のときに飛ばし、権限は `finally` で戻す。R2 と R3 の見張りは、`../shared/utils/debug.js` の `setVerboseConsole(true)` と `vi.spyOn(process.stderr, 'write')` を使い、見張っている間の標準エラーへの書き込みをすべて集めて調べる。`it-goal-mcp-stdio.test.ts` と `test-setup.ts` は `debug.js` も `createLogger` も mock していない。作り物の印は、JSON の解析エラーに入る前後10文字より短い6文字にし、実行時に部品をつないで作る（`['Zq', '24', 'Qx'].join('')` の形）。

| # | 試験の名前 | 何を確かめるか | 本番のどの行を外すと落ちるか |
|---|---|---|---|
| R1a | `withdraws unreadable inquiries with the same response as an unknown ID when filtering by origin`（`it.each` の1つ目：区切りを誤った JSON） | Git でない D を許可範囲にし、W＝{D/repoA、D/repoC}、cwd＝repoA。区切りを誤った JSON の記録の取り下げの結果全体が、知らない ID の結果全体と同じ。ファイルのバイト列は前後で同じ | M1 の `readAccepted` の `catch`。外すと JSON の解析エラーの文が返る |
| R1b | 同じ（2つ目：値の位置に印を置いた JSON） | 同じ配置で、同じことを確かめる | M1 の `catch`。外すと印の先頭を含む解析エラーの文が返る |
| R1c | 同じ（3つ目：印を含む短い JSON でない中身） | 同じ | M1 の `catch`。外すと中身をそのまま含む解析エラーの文が返る |
| R1d | 同じ（4つ目：印をキー名にしたスキーマに合わない JSON） | 同じ | M1 の `catch`。外すと Zod の issue の配列が返る |
| R1e | 同じ（5つ目：ファイル名と中の ID が違う正しい記録） | 同じ | M1 の `catch`。外すと `Saved question ID differs from its filename` が返る |
| R1f | 同じ（6つ目：`chmod 000` の正しい記録） | 同じ。root のときは飛ばす | M1 の `catch`。外すと `permission denied` が返る |
| R2 | `reports why an unreadable inquiry was refused without echoing it` | R1b の配置で見張る。その記録を取り下げた直後に、見張りの間の標準エラーに `Skipped invalid inquiry file` と `invalid JSON` を含む行がちょうど1行ある。もう1回取り下げた後も、続けて一覧を呼んだ後も1行のままである。どの書き込みにも印が無い。知らない ID の取り下げでは、その行は増えない | M1 の `this.invalidFiles.invalid(path, error)`。外すと1回目の取り下げの直後に行が無い（後の一覧が M2 で1行出しても、段階ごとに見るので見逃さない）。`log.warn(error.message)` を直に呼ぶ実装は印で落ち、`InvalidInquiryFileReports` を通さない実装は2回目の取り下げの後に2行になって落ちる |
| R3 | `reports unreadable inquiries skipped by an origin-filtered list` | R2 と同じ見張りで、Git でない D を許可範囲にし、cwd＝repoA。repoA から登録した正しい記録を1件置いて一覧を呼び、結果全体を残す。壊れた記録を足してもう一度呼ぶ。2回の結果全体（質問、`totalCount`、続きの位置）が同じで、`skippedInquiryFiles` も `isError` も無い。標準エラーに、壊れたファイルの `Skipped invalid inquiry file` の行が1行ある | M2。`collectSkippedInquiryFiles` の報告処理を使ったままだと、行が出ない |
| R4 | `does not grant the root exception to a member path that is no longer a Git repository` | W＝{D、D/repoA、範囲の外のリポジトリ} を作り、範囲の外のリポジトリから登録した1件を置いてから `D/.git` を消す。許可範囲＝D、cwd＝repoA の一覧・取り下げ・登録が、どれも `OUTSIDE_MEMBER_ERROR` で止まる。W の保存先は前と同じ | M4 の `repositoryDirectory === allowedRoot`。今の `members.some((member) => member.exists && member.directory === allowedRoot)` に戻すと、一覧が1件を返し、取り下げが通る |
| R5 | `does not grant the root exception to another member nested under the allowed root` | R4 と同じ配置で `D/.git` を消さない。許可範囲＝D、cwd＝repoA の3つの道具が `OUTSIDE_MEMBER_ERROR` で止まる。W の保存先は前と同じ | M4 の条件を cwd の根でなくメンバーの一覧で見る実装。今の `members.some(...)` に「そのメンバーが Git の根か」を足しただけの実装は、R4 は通るがここで落ちる |
| R6 | `filters by origin when the allowed root is a former Git member path` | W＝{D、D/repoA、範囲の外のリポジトリ} を作り、範囲の外のリポジトリから登録した1件と repoA から登録した1件を置く。範囲の外のリポジトリを `removeWorkspaceRepository` で外し、`D/.git` を消す。許可範囲＝D、cwd＝repoA の一覧は repoA の1件だけで totalCount＝1。範囲の外の1件の取り下げの結果全体は知らない ID と同じで、pending のまま | M4 で例外を外したあとも、包含が通ったときに `acceptsInquiry` を付けない実装。一覧が2件を返す。今の本番でも例外に当たって2件を返すので落ちる |
| R7a | `keeps the root exception when a member outside the allowed root cannot be resolved` | W＝{D、D/repoA、`.tmp` の下の別の親 L の中のリポジトリ} を作り、L のリポジトリから登録した1件を置いて、L を `chmod 000` にする。許可範囲＝D、cwd＝D の一覧は1件を返す | M4 の順序。根の判定をメンバーの `realpath` の後に置くと、`permission denied` になる |
| R7b | `refuses a nested cwd when a member outside the allowed root cannot be resolved` | R7a と同じ配置で、cwd＝repoA の一覧と取り下げが `permission denied` で止まる。W の保存先は前と同じ | `EACCES` のメンバーを飛ばして通す実装 |
| R7c | `refuses a nested cwd when a member registered inside the allowed root cannot be resolved` | W＝{D、D/repoA、D/locked/repoL} を作り、repoL から登録した1件を置いて、`D/locked` を `chmod 000` にする。対照として、repoL の `realpath` が `EACCES` で失敗することを確かめる。許可範囲＝D、cwd＝D の一覧は成功する。cwd＝repoA の一覧と取り下げは `permission denied` で止まり、W の保存先は前と同じ | 保存したパスが範囲の中なら `realpath` を飛ばす実装と、`EACCES` でも保存した文字列で包含を見る実装。どちらも cwd＝repoA が通って落ちる |
| R8a | `does not grant the root exception when the allowed root is only the work tree of another Git directory` | W＝{D、範囲の外のリポジトリ} を作り、範囲の外から登録した1件を置く。`D/.git` を消し、`D/x` を Git にして `core.worktree` を D にする。許可範囲＝D、cwd＝`D/x` の3つの道具が `OUTSIDE_MEMBER_ERROR` で止まる。W の保存先は前と同じ | M4 の `isSameWorkTree`。外すと cwd の根が D なので例外に当たり、一覧が1件を返し、取り下げが通る。今の本番でも落ちる |
| R8b | `does not grant the root exception when the allowed root holds a different Git directory` | R8a と同じ形で `D/.git` を消さない。D の Git の管理ディレクトリは `D/.git`、cwd＝`D/x` の管理ディレクトリは `D/x/.git`。3つの道具が `OUTSIDE_MEMBER_ERROR` で止まり、W の保存先は前と同じ | M4 の `isSameWorkTree` で、管理ディレクトリを比べず作業ツリーの根だけを比べる実装 |
| R9 | `tells how to handle a workspace refused for an outside member` | R5 の配置で、一覧のエラーの文が `To handle this workspace, start takt-mcp at ${repoA}.` と `The workspace registry lists a member outside the directory where takt-mcp was started` を含み（`${repoA}` は repoA の実パス）、範囲の外のメンバーのパスを含まない | M5。今の文のままだと案内が無い |
| G1 | 既存 `keeps listing the workspace from a server started at one of its repositories`（`:2014`） | 許可範囲＝projectA、cwd＝projectA で例外が残る。直す前も後も緑 | 根の例外を消す実装 |
| G2 | 既存 `keeps serving a workspace after a member directory is removed`（`:2034`） | 消えたメンバーを保存した文字列で包含に使う。直す前も後も緑 | M4 の `currentMemberDirectory` で `ENOENT` を投げる実装 |
| G3 | 既存 `ignores inquiries registered outside the allowed root by a former workspace member`（`:1916`） | 壊れた JSON がある一覧で `skippedInquiryFiles` を持たない。登録元の無い記録も見る。直す前も後も緑 | M2 で `accepts` のある一覧に `skippedInquiryFiles` を足す実装 |
| G4 | 既存 `uses workspace ownership without reading project inquiries with %s tools`（`:324`） | manager と all で、`accepts` の無い経路の取り下げと一覧が今のまま。直す前も後も緑 | `accepts` の無い経路の一覧と取り下げの担当を変える実装。manager の経路の、読めない記録のエラー文は固めない（上げる点） |
| G5 | `keeps the root exception for a cwd below the root that is not a repository` | 許可範囲＝D（Git の根）、W＝{D、範囲の外のリポジトリ}、範囲の外から登録した1件。cwd＝`D/sub`（Git でないサブディレクトリ）の一覧が1件を返す。直す前も後も緑 | M4 で、cwd の根でなく入力の cwd を許可範囲と比べる実装 |
| G6 | `keeps the root exception for a linked worktree` | 範囲の外に置いた本体のリポジトリ M から、`git worktree add` で D を作る。W＝{D、範囲の外のリポジトリ}、範囲の外から登録した1件。許可範囲＝D、cwd＝`D/sub` の一覧が1件を返す。直す前も後も緑 | M4 の `isSameWorkTree` で、`D/.git` がディレクトリであることを求める実装や、管理ディレクトリを `<D>/.git` の文字列と比べる実装 |

red は R1a〜R9 の17件、緑のまま守る試験は G1〜G6 の6件（既存4件、新しく足す2件）。R1a〜R1f は1つの `it.each` で書いてよい。R7a〜R7c と R8a・R8b は、配置が近くても別の `it` にする。

`src/__tests__` を `resolveStandaloneInquiryScope`、`takt_withdraw_standalone_inquiry`、`takt_list_standalone_inquiries` で探した。workspace を使うのは `it-goal-mcp-stdio.test.ts` だけで、許可範囲をメンバーの根にして別のメンバーを cwd にする試験は無かった。拒むときのエラーの文は、今の文を先頭に残すので、既存の試験（`:1911`、`:1967`、`:1981` など `OUTSIDE_MEMBER_ERROR` を `stringContaining` で比べるもの）は書き換えない。

### 本番の直し（muse）

| # | ファイル | 何を変えるか | 緑になる試験 |
|---|---|---|---|
| M1 | `src/infra/goals/standalone-inquiries.ts:153–159` | 2 の `withdraw` と `readAccepted` の形にする。`accepts` を渡さないときは `this.read` をそのまま呼ぶ | R1a〜R1f、R2 |
| M2 | `src/features/mcp/standaloneInquiryOperations.ts:27–37` | `accepts` を渡す一覧を関数の先頭で分け、既定の報告処理の store で `listPendingPage` を呼ぶ。応答の形は今のまま | R3 |
| M3 | `src/infra/task/gitRepositoryDirectory.ts` | `GitWorkTree` と `resolveGitWorkTree` を足す。`resolveGitRepositoryDirectory` の形と動きは変えない | M4 の試験で緑になる |
| M4 | `src/features/mcp/standaloneInquiryScope.ts:26–50` | cwd の根を `resolveGitWorkTree` で求め、`repositoryDirectory === allowedRoot && await isSameWorkTree(allowedRoot, workTree)` を、メンバーの実パスを求める前に置く。`currentMemberDirectory` は文字列を返し、`exists` を消す | R4〜R8b、G5、G6 |
| M5 | `src/features/mcp/standaloneInquiryScope.ts:39` | 範囲の外のメンバーで拒むときの文を、2 の「狭めたことの利用者から見た差」の英文にする（`outsideMemberMessage`） | R9 |
| M6 | `src/features/mcp/server.ts:361`、`:364`、`:367` | 2 の「説明の文」の英文にする | なし（説明の文字列） |
| M7 | `src/features/mcp/schemas.ts:140` | `standaloneCwdDescription` を 2 の「説明の文」の英文にする | なし（説明の文字列） |
| M8 | `docs/cli-reference.md:378–384`、`docs/cli-reference.ja.md:378–384` | 2 の「説明の文」の英日の文案をもとに、Opus が書く。狭めたことの段落を含む | なし |

M1〜M5 を入れたら、`it-goal-mcp-stdio.test.ts` と `standalone-inquiries.test.ts` を絞って流し、`releaseVerificationWiring.test.ts` を単独で流してから、`npm run lint` と `npm test` を通す。

## 5. 本家の main（1b1e6bb7c）

2件とも本家の main には無い。どちらもフォークの #268 が足した絞り込みと例外から起きる。

`git show` で確かめたのは次のことである。

- `src/features/mcp/standaloneInquiryScope.ts` は `1b1e6bb7c` に無い
- 本家の `withdraw`（`src/infra/goals/standalone-inquiries.ts:147–152`）は `accepts` を持たず、読んでそのまま取り下げる
- `e3735647f`（#268）は `1b1e6bb7c` の祖先に無い

前の担当の実行（`268-heavy-repro-run.md` の1と2）によると、本家は Git でないディレクトリで起動すると、単独の質問の道具がすべて `git rev-parse` のエラーになる。本家でも、自分の保存先の読めない記録を ID で取り下げると同じ断片が返るが、本家には登録元による絞り込みが無いので、範囲の外への漏れにはならない。この直しを本家へのドラフト D2 に入れるときは、#268 の直しと合わせて1つにする。

## known-gaps の行

`docs/known-gaps.md` の節「単独の質問の担当（#247）」の、初版で足した行を直した。

- 見出しを「登録元で絞る stdio の単独の質問では、読めない記録の理由がどこにも残らない」に狭めた
- #273 の受け入れ条件にあるサーバー側の記録を満たさないこと、直すときに MCP クライアントが受け取る標準エラーへ出さないことを書いた

## 上げる点

1. **根の例外を、cwd の根が許可範囲と同じで、許可範囲からも同じリポジトリが見えるときに限った。** cwd が許可範囲の中の別のメンバーのとき、範囲の外のメンバーがあると3つの道具が拒まれ、すべて中なら登録元で絞られる（R5、2 の「狭めたことの利用者から見た差」）。#247 の設計の2節より狭い。元帥の決め（11/29、(A)）で狭めたまま直し、拒むときの文に理由と通す方法を書く。狭めずに直す方法は #278 で扱う。オーナーの実際の外部クライアントが入れ子の cwd を使っているかは、確かめていない
2. **同じ場所に別のリポジトリが来ても、パスで引き継ぐ。** 台帳はリポジトリが同じかを示す値を持たない。元と同じリポジトリであることまで求めるかは #260 で決める。試験では固めない
3. **stdio の takt-mcp では、#273 の受け入れ条件にあるサーバー側の記録を満たさない。** 約束どおり `log.warn` に渡すが、stdio の takt-mcp はロガーを初期化しないので、今は出ない。直すには、MCP クライアントに渡らない保存先が要るので、この直しでは見送ると決め、known-gaps に書いた。サーバー側の保存先を作る別の issue を立てることを推す
4. **`accepts` の無い経路の読めない記録のエラー文は変えず、試験でも固めない。** manager とリポジトリ単独の保存先と根の例外は、範囲の中か、もう全体を読める経路である。固めると、#260 や、本家の解析エラーの扱いを直すときに試験を書き換えることになる
5. **取り下げの診断の文は `Skipped invalid inquiry file` のままにした。** 一覧と同じ報告処理と、同じファイルにつき1回だけの記録を使うためで、取り下げでは「飛ばした」と少しずれる
6. **読みの重1の形で拒むときも、エラーの文は1つにした。** 案内する起動の場所が、今起動している D と同じになる。条件の文で、D から同じリポジトリが見えないことは読み取れる。形ごとに文を分けるかは、使い方を見てから決める

## 確かめていないこと

- red と muse の試験は書いておらず、TypeScript の試験は1本も流していない。付録の3の試しの修正は、`dist` の写しの JS に当てたもので、作業ツリーの本番のコードは変えていない
- 許可範囲からの Git の確認（M3・M4 の `isSameWorkTree`）は、付録の3の試しの修正に入っていない。判定の関数だけを、作業ツリーの dist の `buildSafeGitEnvironment` を使って一時の Git リポジトリで流した（付録の4）。MCP を通した重1の成立と直しは、確かめていない
- `chmod 000` の配置は macOS の一般ユーザーでだけ試した。CI の Linux で `it.skipIf(process.getuid?.() === 0)` が働くかは流していない。R7c の `D/locked` の下の `realpath` が `EACCES` になることも、試していない
- 本家の main での2件の動きは、前の担当の実行の記録によるもので、この担当では `git show` でコードがあるかだけを確かめた
- daemon と manager の内蔵の MCP で、`log.warn` がどこに書かれるかは試していない
- Windows の実機、操作の途中でのディレクトリや台帳の差し替え、オーナーのクライアントの使い方は確かめていない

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

### 3. 試しの修正（初版の M1〜M3 を `dist` の写しの JS に当てたもの）

作業ツリーの `dist` を一時の場所へ写し、`standaloneInquiryScope.js`、`standalone-inquiries.js`、`standaloneInquiryOperations.js` に初版の 2 の形を当てた。今の M1・M2 と、M4 から `isSameWorkTree` を除いた形に当たる。`node_modules`、`vendor`、`builtins` は作業ツリーへのリンクにした。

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

### 4. 許可範囲からの Git の確認（2版で足した。MCP は通していない）

2 の `resolveGitWorkTree` と `isSameWorkTree` を、そのまま JS の関数にしたスクリプトで流した。Git の環境は、作業ツリーの dist（`512929bff` を組んだもの）の `buildSafeGitEnvironment` で作った。`env -i` で PATH と TMPDIR だけを渡し、HOME と TAKT_CONFIG_DIR はスクラッチの下の新しい場所、`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_ALLOW_PROTOCOL=file` にした。試験の D が TAKT の木の中にある形に合わせて、`GIT_CEILING_DIRECTORIES` は付けず、ほとんどの配置を一時の親リポジトリの下に作った。git は 2.56.0。一時の場所のパスは `<B>` に置き換えた。

| 配置 | cwd | cwd から見た根と管理ディレクトリ | 許可範囲 D から見た根と管理ディレクトリ | 根の例外 |
|---|---|---|---|---|
| D は Git でなく、親のリポジトリ `<B>/parent` の下。`D/x` の `core.worktree` が D | `D/x` | D、`D/x/.git` | `<B>/parent`、`<B>/parent/.git` | 使わない |
| 同じ形で、親のリポジトリが無い | `D/x` | D、`D/x/.git` | `fatal: not a git repository` で失敗 | 使わない |
| D は自分の `.git` を持つ。`D/x` の `core.worktree` が D | `D/x` | D、`D/x/.git` | D、`D/.git` | 使わない |
| D は本体 M の linked worktree | `D/sub` | D、`M/.git/worktrees/D` | 同じ | 使う |
| 同じ | `D` | 同じ | 同じ | 使う |
| D は `git init --separate-git-dir` で管理ディレクトリを外に置いた | `D/sub` | D、外の `store.git` | 同じ | 使う |
| D は普通のリポジトリ | `D/sub` | D、`D/.git` | 同じ | 使う |
| D の `.git` を消して `git init` で作り直した | `D` | D、`D/.git` | 同じ | 使う |
| `D/.git` を `D/x/.git` を指す gitfile にした。`D/x` の `core.worktree` が D | `D/x` | D、`D/x/.git` | 同じ | 使う |
| D は Git でなく、親 Q の `Q/.git` の `core.worktree` が D（親のリポジトリの下には置かない） | `D/sub`、`D` | D、`Q/.git` | 同じ | 使う |

その前に、`GIT_CEILING_DIRECTORIES` を付けて、素の `git rev-parse --show-toplevel --absolute-git-dir` で同じ形の4つ（表の2・3・4・6行目）を流し、同じ値になることを確かめた。