# Issue #262 調査結果および修正設計書: Windows における takt-mcp 許可範囲判定の大文字小文字扱い

対象 Issue: `https://github.com/j5ik2o/takt/issues/262`（`severity:critical`, `origin:upstream`, Blocked by `#285`）  
基準コミット: `1c9688a1741d6cd0715aaa5bae22594199edae4d`（`origin/integration/takt-mcp` 先端）  
検証環境: macOS / Node.js `v24.22.3`（Windows 実機および実 MCP サーバーでの動作確認は未実施）  
改訂履歴: `review-r1.md` の採用条件（M-1〜M-3、m-1〜m-4）を反映し、実装ハンドオフ用の公開 API 契約・エラー種別を確定済み。

---

## 1. 一次確認の判定結果

**判定: 未修正であり、現在も再現・残存している。**

`origin/integration/takt-mcp` 先端（`1c9688a17`）では、`docs/design/mcp-scope-family.md` の PR-1 相当（`src/features/mcp/scope/approval.ts`, `readers.ts`, `registry.ts`）が導入されているが、パス包含判定の本丸である `isPathAllowedByMcpRoot` と `isInsideDirectory` はいずれも `path.relative` に依存したまま残っている。

macOS 上の Node.js `v24.22.3` で `path.win32` を直接呼び出し、`standaloneInquiryScope.ts:18-21` と同一ロジックを実行して確認した結果は以下のとおりである。

| `target` | `root` | `path.win32.relative(root, target)` | 現行判定 | 期待判定（NTFS 大文字小文字区別時） |
|---|---|---|---|---|
| `C:\cs\repo\secret` | `C:\cs\Repo` | `secret` | 範囲内 (`true`) | 範囲外 (`false`) |
| `C:\cs\repo` | `C:\cs\Repo` | `""` | 範囲内 (`true`) | 範囲外 (`false`) |
| `C:\cs\Repo\..\repo\secret` | `C:\cs\Repo` | `secret` | 範囲内 (`true`) | 範囲外 (`false`) |
| `\\host\share\Repo\sub` | `\\host\share\repo` | `sub` | 範囲内 (`true`) | 範囲外 (`false`) |
| `D:\cs\Repo` | `C:\cs\Repo` | `D:\cs\Repo` | 範囲外 (`false`) | 範囲外 (`false`) |
| `\\?\C:\cs\repo\secret` | `C:\cs\Repo` | `\\?\C:\cs\repo\secret` | 範囲外 (`false`) | 範囲外 (`false`) |

`path.win32.relative` は比較時に両パスを小文字化するため、NTFS のディレクトリ単位の大文字小文字区別（Per-Directory Case Sensitivity）により `C:\cs\Repo` と `C:\cs\repo` が別ディレクトリとして共存している場合でも、許可範囲外である `C:\cs\repo` 配下を「範囲内」と誤判定する。

---

## 2. 現行コードの該当箇所と構造的な問題点

一次確認したファイルと行番号、および確認できた問題点を整理する。

### 2.1 分散した包含判定と `path.relative` 依存

| ファイル・行番号 | シンボル | 現行実装と問題点 |
|---|---|---|
| `src/features/mcp/operations.ts:264-271` | `isPathAllowedByMcpRoot` | `path.relative(fs.realpathSync(allowedProjectRoot), fs.realpathSync(target))` で判定。Windows では `path.win32.relative` が大文字小文字を無視する。また `allowedProjectRoot === undefined` で無条件 `true` を返す（L265-267）。 |
| `src/features/mcp/operations.ts:273-277` | `assertCwdAllowedByMcpRoot` | `isPathAllowedByMcpRoot` の薄いラッパー。`server.ts:224` および各操作モジュールから呼ばれる。 |
| `src/features/mcp/standaloneInquiryScope.ts:18-21` | `isInsideDirectory` | `paths.relative(root, target)` で判定（既定値 `paths = path`）。Windows では `path.win32.relative` により大文字小文字違いの別ディレクトリを範囲内と誤判定する。L27（`repositoryDirectory`）、L38（workspace `members`）、L43（`question.operation.cwd`）、L77（`configPath`）の 4 箇所で使用。 |
| `src/features/mcp/goalProposalOperations.ts:101, 268` | `readAllowedPendingProposal` ほか | `isPathAllowedByMcpRoot` を直接呼び出して proposal の `repositoryDirectory` を検証。 |
| `src/features/mcp/goalOperations.ts:104` | `createTaktGoal` | `await realpath(input.cwd) !== root` で文字列厳密比較。後述の `realpath` 系統混在の影響を受ける。 |
| `src/features/manager/assignment.ts:40-50` | `resolveAssignedProjectRoot` | `assignment.repositoryDirectories.includes(root)` と `await realpath(directory) === root` の文字列厳密比較。 |

### 2.2 `realpath` 実装の混在（Node.js `v24.22.3` で直接確認）

Node.js `v24.22.3` の関数実体を直接確認したところ、以下の違いがある。

- `fs.realpathSync`（非 `.native`）: JavaScript 実装（`lstat` ウォーク）。Windows で Win32 API `GetFinalPathNameByHandleW`（`binding.realpath`）を呼ばないため、入力パスの大文字小文字や 8.3 短縮名を OS の正規ケースへ収束させない。
- `fs.realpathSync.native`: `binding.realpath`（libuv `uv_fs_realpath` → Windows では `GetFinalPathNameByHandleW`）を直接呼ぶ。
- `fs/promises` の `realpath`: `binding.realpath(..., kUsePromises)` を直接呼ぶ（native 実装）。

現行コードではこの 2 系統が混在している。

| ファイル・行番号 | 使用 API | 実装系統 |
|---|---|---|
| `src/features/mcp/server.ts:182` | `fs.realpathSync(options.allowedProjectRoot ?? process.cwd())` | JS 実装 |
| `src/features/mcp/server.ts:202` | `fs.realpathSync.native(operationDeps.allowedProjectRoot!)` | native 実装 |
| `src/features/mcp/operations.ts:269` | `fs.realpathSync(allowedProjectRoot)` / `fs.realpathSync(target)` | JS 実装 |
| `src/features/mcp/standaloneInquiryScope.ts:48, 75` | `await realpath(...)`（`node:fs/promises`） | native 実装 |
| `src/infra/task/gitRepositoryDirectory.ts:8, 13, 23, 28` | `await realpath(...)`（`node:fs/promises`） | native 実装 |
| `src/shared/utils/pathBoundary.ts:32, 38, 39` | `realpathSync(...)`（非 `.native`） | JS 実装 |

同一の `createTaktMcpServer` 内で `operationDeps.allowedProjectRoot`（JS 実装）と `standaloneAllowedRoot`（native 実装）が別々に作られている。Windows では `GetFinalPathNameByHandleW` の返すドライブレター・ケース・`\\?\` 接頭辞の有無が JS 実装と食い違い、比較の不整合や意図しない拒否・誤許可を招く。

### 2.3 共有ユーティリティ `src/shared/utils/pathBoundary.ts` の問題

`src/shared/utils/pathBoundary.ts` をそのまま MCP の単一関所に流用することはできない。

1. **ルートディレクトリ境界の不具合（L4-10）**: `isNormalizedPathInside` は `candidatePath.startsWith(basePath + path.sep)` を使うため、`basePath` が `'/'` や `'C:\'` のとき `'//'` や `'C:\\'` となり、直下の子パス（`'/foo'` や `'C:\foo'`）を誤って `false` と判定する。
2. **Windows 通常パスの誤拒否（L12-17, L35-42）**: `isPathInside` と `isRealPathInside` は `path.resolve` / 非 `.native` の `realpathSync` の後に文字列厳密一致を行うため、通常の Windows 大文字小文字非区別環境で `c:\work\repo` と `C:\Work\Repo` を別物扱いして誤拒否する。
3. **ENOENT 時の生パスフォールバック（L30-33, L38-39）**: 存在しないパスで `realpathSync` をスキップし、`path.resolve` の結果をそのまま比較する。シンボリックリンク・ジャンクション配下の未作成パスや、親ディレクトリのケース違いを正規化できない。
4. **`inspectSafePathSegments` の `path.relative` 使用（L67）**: 事前チェック後に `path.relative(resolvedRoot, resolvedTarget)` でセグメント分解している。

### 2.4 既存テストの不足

`src/__tests__/standalone-inquiry-scope.test.ts:29-37` の Windows テストは別ドライブ（`D:\x` vs `C:\root`）と UNC 共有（`\\host\b\x` vs `\\host\a`、`\\host\a\x` vs `\\host\a`）の 3 件のみで、大文字小文字の違いを含むケースが存在しない。

---

## 3. 単一関所での修正設計

### 3.1 設計原則と配置

`docs/design/mcp-scope-family.md`（#285 の設計書、表「#262: cwd、台帳のメンバー、保存元、workflow の包含と同一性を一実装へ寄せる」）と整合させ、パス包含・同一性判定を**単一関所**へ集約する。

1. **純粋比較コア + OS 正規化層の 2 層構成**
   - **層 1（純粋関数・OS 非依存）**: 正規化済み絶対パス同士の包含・同一性を判定する純粋関数群（例: `src/shared/utils/canonicalPathBoundary.ts` または `src/shared/utils/pathBoundary.ts` の刷新）。`platform: 'win32' | 'posix'` を明示引数で受け取れるようにし、macOS / Linux の CI 上でも Windows の全エッジケースを決定的にテスト可能にする。
   - **層 2（MCP 単一関所）**: `src/features/mcp/scope/pathScope.ts`（新規、または `src/features/mcp/scope/` 配下）に MCP 用の単一入口を置く。`fs.realpathSync.native` / `fs/promises.realpath` による実パス解決と層 1 の判定を組み合わせ、検証を通過したパスだけを `CheckedCwd`（`src/features/mcp/scope/approval.ts:22`）として発行する。
2. **既存判定関数の廃止・委譲**
   - `operations.ts` の `isPathAllowedByMcpRoot` / `assertCwdAllowedByMcpRoot` は単一関所への薄い委譲のみ（移行完了後は削除、特に `allowedProjectRoot === undefined` の全許可を廃止し起動根を必須化）。
   - `standaloneInquiryScope.ts` の `isInsideDirectory` は削除し、単一関所の包含判定を呼び出す。
   - `server.ts:182` と `server.ts:202` に分裂している起動根の正規化を 1 箇所（起動時の `realpathSync.native` + ルート部正規化）に一本化する。
   - `standaloneInquiryScope.ts:31, 36, 61`・`goalOperations.ts:104`・`manager/assignment.ts:42, 47` のパス同一性比較（`===` / `includes`）も、単一関所の `isSameCanonicalPath` に統一する。
   - **M-3（`assignment.ts:42` の `includes` 置換と既存正規化ループの整合）**:
     `src/features/manager/assignment.ts:40-50`（`resolveAssignedProjectRoot`）では、配列の `includes` を直接 `isSameCanonicalPath` へ置換できないため、以下のとおり `.some(...)` へ置換し、既存の `realpath` フォールバックループとも整合させる。
     ```ts
     export async function resolveAssignedProjectRoot(cwd: string, assignment: ManagerAssignment): Promise<string> {
       const root = await resolveGitRepositoryDirectory(cwd);
       if (assignment.repositoryDirectories.some((directory) => isSameCanonicalPath(directory, root))) {
         return root;
       }
       for (const directory of assignment.repositoryDirectories) {
         let assignedRoot: string;
         try {
           assignedRoot = await realpath(directory);
         } catch (error) {
           if (hasCode(error, 'ENOENT')) continue;
           throw error;
         }
         if (isSameCanonicalPath(assignedRoot, root)) return root;
       }
       throw new Error(`Git repository is not assigned to this manager: ${root} (cwd: ${cwd})`);
     }
     ```
     - レジストリに未正規化・相対・シンボリックリンク経由のパスが格納されている場合、1 段目の `isSameCanonicalPath(directory, root)` は `parseCanonicalPath` が `null` を返す（またはセグメント不一致となる）ため `false` となり、2 段目の `await realpath(directory)` ループへフォールバックする。
     - `ENOENT` の登録エントリは従来どおりスキップし、実在するエントリは `realpath`（native 実装）で解決した上で `isSameCanonicalPath(assignedRoot, root)` で比較する。これにより、ドライブレター大小や `\\?\` 接頭辞の違いは同一と判定しつつ、NTFS 大文字小文字区別ディレクトリの別実体（`C:\cs\Repo` と `C:\cs\repo`）は確実に不一致となる。
     - 同様に `standaloneInquiryScope.ts:31` の `candidate.repositoryDirectories.includes(repositoryDirectory)` も `.some((directory) => isSameCanonicalPath(directory, repositoryDirectory))` へ揃える。

### 3.2 Windows NTFS 大文字小文字区別ディレクトリと通常パスの両立設計

Windows では以下の 2 つの要件を同時に満たす必要がある。

- **要件 A（セキュリティ・Issue #262）**: NTFS の大文字小文字区別ディレクトリで `C:\cs\Repo`（許可根）と `C:\cs\repo`（別ディレクトリ）が共存するとき、`C:\cs\repo` および `C:\cs\repo\secret` を確実に**拒否**すること。
- **要件 B（実用性・互換性）**: 通常の NTFS 大文字小文字非区別ディレクトリで、利用者が `c:\work\repo\sub` や `C:/WORK/REPO/sub` のように表記ゆれのあるパスを渡しても、実体が `C:\Work\Repo` の配下であれば**許可**すること。

この 2 つは、**「OS の実体解決（`realpathSync.native`）にケース収束を任せ、アプリ側の包含比較はルート部以外の全セグメントを厳密（case-sensitive）比較する」**ことで矛盾なく両立できる。

#### なぜ両立できるのか

| ディレクトリ属性 | 入力 `(root, target)` | `realpathSync.native` の返却値（Windows `GetFinalPathNameByHandleW`） | 単一関所の判定 |
|---|---|---|---|
| 通常（大文字小文字非区別） | `("C:\Work\Repo", "c:\work\repo\sub")` | `("C:\Work\Repo", "C:\Work\Repo\sub")`（実ケースへ収束） | ルート `C:` 一致、セグメント `["Work","Repo"]` が先頭一致 → **許可 (`true`)** |
| NTFS 大文字小文字区別 | `("C:\cs\Repo", "C:\cs\repo\secret")` | `("C:\cs\Repo", "C:\cs\repo\secret")`（別実体のため別ケースのまま） | ルート `C:` 一致、セグメント 1 が `"Repo" !== "repo"` → **拒否 (`false`)** |
| NTFS 大文字小文字区別 | `("C:\cs\Repo", "C:\cs\repo")` | `("C:\cs\Repo", "C:\cs\repo")` | セグメント 1 が `"Repo" !== "repo"` → **拒否 (`false`)** |
| 混在（親は非区別、子だけ区別） | `("C:\CS\Repo", "c:\cs\repo\secret")` | `("C:\cs\Repo", "C:\cs\repo\secret")`（親 `cs` は収束、子 `Repo`/`repo` は分離） | セグメント 0 `"cs"` 一致、セグメント 1 `"Repo" !== "repo"` → **拒否 (`false`)** |

#### ステップ 1: OS 実パス解決（`canonicalizeExistingRealPath`）

- 同期 API は `fs.realpathSync.native(target)`、非同期 API は `fs/promises` の `realpath(target)`（Node.js で `binding.realpath` を呼ぶことを確認済み）に統一し、JS 実装の `fs.realpathSync` を MCP 境界から排除する。
- `realpathSync.native` により、Windows では以下が OS レベルで単一の最終パスへ解決される。
  - 通常ディレクトリの大文字小文字表記ゆれ
  - 8.3 短縮名（例: `PROGRA~1` → `Program Files`）
  - シンボリックリンク、NTFS ジャンクション（Directory Junction）、マウントポイント
  - `.` / `..`、`/` と `\` の混在、末尾ドット・末尾スペース

#### ステップ 2: Windows ルート部正規化と構造化パース（`parseCanonicalPath`）

`realpathSync.native` の返却値（および単体テストから直接渡される正規化済みパス）を、以下の規則で構造化する。**`path.win32.relative` は一切使用しない。**

```ts
export type PathPlatform = 'win32' | 'posix';

export interface ParsedCanonicalPath {
  readonly platform: PathPlatform;
  /** 正規化済みのルート識別子（POSIX: '/', Windows Drive: 'C:', Windows UNC: '\\\\host\\share'） */
  readonly rootKey: string;
  /** ルート配下のパスセグメント（ケース変換しない） */
  readonly segments: readonly string[];
}

/**
 * OS の実体解決（realpathSync.native / fs/promises.realpath）を経た正規化済み絶対パスを構造化する。
 * 不正形式・非絶対・未正規化（'.' / '..' 残存）・デバイス名前空間は null を返す（m-1: 拒否 = null）。
 */
export function parseCanonicalPath(
  canonicalPath: string,
  platform: PathPlatform = process.platform === 'win32' ? 'win32' : 'posix',
): ParsedCanonicalPath | null;
```

> **m-1 / m-4（返却型と入力前提の明確化）**:
> - `parseCanonicalPath` の返却型は `ParsedCanonicalPath | null` とし、以下の「拒否」条件はいずれも `null` 返却を意味する。
> - 純粋関数層（`parseCanonicalPath`, `isCanonicalPathInside`, `isSameCanonicalPath`）は OS 非依存テストから直接呼べるよう引数を `string` として受け取るが、関数名 `*CanonicalPath*` および引数名 `canonicalPath` / `canonicalTarget` / `canonicalRoot` / `canonicalLeft` / `canonicalRight` により「`realpathSync.native` 等で正規化済みの絶対パスを渡す」前提を明示する。MCP 境界におけるブランド型 `CheckedCwd` の発行は層 2（`src/features/mcp/scope/pathScope.ts`）が担う。

Windows（`platform === 'win32'`）のパース・正規化規則:

1. **拒否すべき不正・特殊形式（Fail-Closed）**
   - 空文字列、NUL 文字（`\0`）を含むパス → 拒否。
   - 制御文字・改行（`\r`, `\n`）を含むパス → 拒否（`gitRepositoryDirectory.ts` の契約とも整合）。
   - 相対パス、ドライブ相対パス（`C:foo\bar`）、ルート相対パス（`\foo\bar`）→ 絶対パスでないため拒否。
   - Win32 デバイス名前空間（`\\.\...`）およびボリューム GUID パス（`\\?\Volume{...}\...`）→ 通常ドライブ・UNC との同一性比較が破綻するため拒否。
2. **拡張長パス接頭辞（`\\?\`）の剥がし**
   - `\\?\UNC\<server>\<share>(\...)?` → `\\<server>\<share>(\...)?` へ正規化（`GetFinalPathNameByHandleW` が 260 文字超等で返す形式を通常 UNC と統一）。
   - `\\?\<Drive>:\...`（`<Drive>` は ASCII 英字 `[A-Za-z]`）→ `<Drive>:\...` へ正規化。
   - 上記以外の `\\?\...` は拒否。
3. **区切り文字の統一と残存トラバーサルの禁止**
   - `/` を `\` に統一し、連続する `\`（UNC 先頭の `\\` を除く）を単一 `\` に圧縮し、ルート以外の末尾 `\` を除去する。
   - セグメント配列に `'.'` または `'..'` が残っている場合は「未正規化」として拒否する（`realpathSync.native` を経由した正常パスには残らない。純粋関数を直接呼ぶ場合の防御）。
4. **ルート部のみの大文字小文字正規化**
   - **ドライブパス** (`^[A-Za-z]:\\`): `rootKey = driveLetter.toUpperCase() + ':'`（例: `c:\Work` → `rootKey = 'C:'`, `segments = ['Work']`）。ドライブレターは Windows 仕様上つねに大文字小文字非区別である。
   - **UNC パス** (`^\\\\([^\\]+)\\([^\\]+)(?:\\(.*))?$`): `rootKey = '\\\\' + server.toLowerCase() + '\\' + share.toLowerCase()`。ホスト名と SMB 共有名は仕様上大文字小文字非区別だが、**共有配下の `segments` は一切小文字化しない**（Linux/Samba 共有や NTFS 区別共有では共有配下が大文字小文字区別になるため）。
   - ホスト名のみ（`\\server`）や共有名が空の UNC パスは拒否。

POSIX（`platform === 'posix'`）のパース規則:
- 先頭が `/` でない場合は拒否。
- `rootKey = '/'`、`/` で分割して空セグメントを除去。`'.'` や `'..'` が残っていれば拒否。

#### ステップ 3: セグメント単位の厳密（case-sensitive）包含・同一性判定

```ts
export function isCanonicalPathInside(
  canonicalTarget: string,
  canonicalRoot: string,
  platform: PathPlatform = process.platform === 'win32' ? 'win32' : 'posix',
): boolean {
  const parsedRoot = parseCanonicalPath(canonicalRoot, platform);
  const parsedTarget = parseCanonicalPath(canonicalTarget, platform);
  if (parsedRoot === null || parsedTarget === null) return false;
  if (parsedRoot.rootKey !== parsedTarget.rootKey) return false;
  if (parsedTarget.segments.length < parsedRoot.segments.length) return false;
  for (let i = 0; i < parsedRoot.segments.length; i += 1) {
    if (parsedTarget.segments[i] !== parsedRoot.segments[i]) {
      return false;
    }
  }
  return true;
}

export function isSameCanonicalPath(
  canonicalLeft: string,
  canonicalRight: string,
  platform: PathPlatform = process.platform === 'win32' ? 'win32' : 'posix',
): boolean {
  const parsedLeft = parseCanonicalPath(canonicalLeft, platform);
  const parsedRight = parseCanonicalPath(canonicalRight, platform);
  if (parsedLeft === null || parsedRight === null) return false;
  if (parsedLeft.rootKey !== parsedRight.rootKey) return false;
  if (parsedLeft.segments.length !== parsedRight.segments.length) return false;
  return parsedLeft.segments.every((segment, index) => segment === parsedRight.segments[index]);
}
```

このアルゴリズムの性質:
- `C:\cs\Repo` と `C:\cs\repo\secret`: `rootKey` は共に `'C:'` だが、`segments[1]` が `'Repo' !== 'repo'` のため `false`。
- `C:\`（ルートディレクトリ）と `C:\foo`: `parsedRoot.segments` は `[]`、`parsedTarget.segments` は `['foo']` のため `true`（`pathBoundary.ts:9` のバグを解消）。
- `C:\Repo` と `C:\Repo-other`: `segments[0]` が `'Repo' !== 'Repo-other'` のため `false`（プレフィックス一致バグなし）。
- `C:\Repo` と `C:\Repo\..hidden`: `segments[1]` は `'..hidden'`（`'..'` ではない）ため `true`。

#### ステップ 4: 未作成パス（ENOENT）の扱い

- **MCP の `cwd`・既存リポジトリ・既存設定ファイルの検証**: 対象が存在しない（`ENOENT`）場合はエラーで**拒否**する（Fail-Closed）。
- **`standaloneInquiryScope.ts:47-50` (`currentMemberDirectory`) のように未存在メンバーが登録されている場合**:
  - 現行は `ENOENT` で生の `directory` をそのまま返して `isInsideDirectory` に渡している。
  - 修正後は、未存在パスの正規化ヘルパー `canonicalizePathWithExistingAncestor(targetPath, options?)`（戻り値 `string | null`）を用意し、**存在する最長の祖先ディレクトリまで親を辿って `realpathSync.native`（または DI された `realpathNative`）で正規化し、残余の未存在セグメントを検証付きで結合**した上で `isCanonicalPathInside` に渡す。祖先が一切存在しない（存在しないドライブ等）場合や残余セグメントが不正な場合は `null`（範囲外）とする。
  - **m-2（未存在残余セグメントの Fail-Closed 拒否規則）**:
    - 共通（POSIX / Windows）: 空セグメント、`'.'`、`'..'`、制御文字（`\x00`-`\x1f`）。
    - Windows（`platform === 'win32'`）追加拒否規則:
      - `:`（代替データストリーム ADS）
      - 末尾のドット（`.`）または末尾の空白（` `）
      - Windows 不正ファイル名文字: `<`, `>`, `"`, `|`, `?`, `*`
      - Windows 予約デバイス名（大文字小文字非区別、単体または拡張子付き）: `CON`, `PRN`, `AUX`, `NUL`, `COM1`〜`COM9`, `LPT1`〜`LPT9`（例: `CON`, `nul.txt`, `COM1.log`, `LPT9`）
- **M-1（`src/shared/utils/pathBoundary.ts` の責務分離と既存セキュリティ特性の保持）**:
  - `pathBoundary.ts` は MCP 以外にも 30 箇所以上（`projectLocalFiles.ts`, `commandGateRunner.ts`, `completion-retry-evidence.ts`, `workflowMaker/artifact.ts` 等）から参照されており、**「包含・同一性判定」と「安全セグメント走査（中間 symlink / 非ディレクトリ拒否）」は別の責務として厳格に分離する**。
  - **`isPathInside(basePath, candidatePath)` / `isRealPathInside(basePath, candidatePath)`**:
    - 既存引数順 `(basePath, candidatePath)` を維持したまま、内部実装を `isCanonicalPathInside(resolvedCandidate, resolvedBase)` および `canonicalizePathWithExistingAncestor`（`realpathSync.native` 使用）へ移行する（ルート境界 `/`・`C:\` バグと非 `.native` `realpathSync` 依存を解消）。
  - **`inspectSafePathSegments` / `assertPathSegmentsAreSafe`（中間 symlink・非ディレクトリ拒否セマンティクスの保持）**:
    - `realpathSync.native` + `isCanonicalPathInside` への単純置換は**禁止**（シンボリックリンクが実体解決されて内側扱いになると、中間 symlink 経由の脱出・差し替え防御が失われるため）。
    - `inspectSafePathSegments` では **初期包含判定（`isPathInside` / `rejectSamePath` 時の `isSameCanonicalPath`）とセグメント抽出（`path.relative` の代わりに `parseCanonicalPath` の `segments` 差分を使用）のみを新コアへ移行**する。
    - セグメントごとの `lstatIfExists` ウォーク、および `stats.isSymbolicLink()` による `'symlink'` 拒否・`index < segments.length - 1 && !stats.isDirectory()` による `'not_directory'` 拒否セマンティクスは**一切変更せずそのまま保持**する。

#### ステップ 5: 実体識別子（`dev`/`ino`・ハンドル固定）との役割分担

`docs/design/mcp-scope-family.md` との整合を明確にする。

- **本設計（#262 単一関所）が保証する範囲**:
  - パス正規化と包含・同一性判定の単一化。
  - Windows NTFS 大文字小文字区別ディレクトリでの誤許可の防止と、通常ディレクトリ・ドライブレター差異での正当な許可の両立。
  - `path.win32.relative` 依存と `realpathSync` / `realpathSync.native` 混在の根絶。
- **別責務（`mcp-scope-family.md` PR-2 / PR-6）に委ねる範囲**:
  - 起動根の改名・差し替えに対する TOCTOU 防御（#263: 起動時ハンドル保持と `fstat` による `dev`/`ino` 照合）。
  - Windows での実体識別子照合（`statSync(..., { bigint: true })` の `dev`/`ino` は NTFS ローカルボリュームでは `dwVolumeSerialNumber` + `nFileIndex` に対応するが、FAT32・ReFS・一部ネットワークドライブ・`subst` での挙動差があるため、PR-6 の Windows 実機受け入れ検証で動作を確認してから有効化する）。

### 3.3 公開 API 契約・診断エラー種別（m-3・実装ハンドオフ仕様）

固定回帰テストおよび実装フェーズ（DS41F）が完全一致で準拠すべきモジュール配置・エクスポート名・エラー契約を以下に確定する。

#### A. `src/shared/utils/pathBoundary.ts`（`src/shared/utils/index.ts` から再エクスポート）

```ts
export type PathPlatform = 'win32' | 'posix';

export interface ParsedCanonicalPath {
  readonly platform: PathPlatform;
  readonly rootKey: string;
  readonly segments: readonly string[];
}

export interface CanonicalizePathOptions {
  readonly platform?: PathPlatform;
  readonly realpathNative?: (targetPath: string) => string;
}

export function parseCanonicalPath(
  canonicalPath: string,
  platform?: PathPlatform,
): ParsedCanonicalPath | null;

export function isCanonicalPathInside(
  canonicalTarget: string,
  canonicalRoot: string,
  platform?: PathPlatform,
): boolean;

export function isSameCanonicalPath(
  canonicalLeft: string,
  canonicalRight: string,
  platform?: PathPlatform,
): boolean;

export function canonicalizePathWithExistingAncestor(
  targetPath: string,
  options?: CanonicalizePathOptions,
): string | null;
```

#### B. `src/features/mcp/scope/pathScope.ts`（新規・MCP 単一関所）

```ts
import type { CheckedCwd } from './approval.js';
import type { PathPlatform } from '../../../shared/utils/pathBoundary.js';

export type McpPathScopeViolationReason = 'invalid_path' | 'outside_root' | 'not_found';

export class McpPathScopeError extends Error {
  readonly reason: McpPathScopeViolationReason;
  readonly targetPath: string;
  constructor(reason: McpPathScopeViolationReason, targetPath: string, message: string);
}

export interface McpPathScopeOptions {
  readonly platform?: PathPlatform;
  readonly realpathNative?: (targetPath: string) => string;
}

export interface McpPathScope {
  readonly allowedRoot: string;
  readonly platform: PathPlatform;
  isPathInside(targetPath: string): boolean;
  isSamePath(leftPath: string, rightPath: string): boolean;
  assertCwdAllowed(cwd: string): CheckedCwd;
  isPathWithExistingAncestorInside(targetPath: string): boolean;
}

export function createMcpPathScope(
  allowedRoot: string,
  options?: McpPathScopeOptions,
): McpPathScope;
```

- **m-3（エラー種別の診断性）**:
  - `reason: 'invalid_path'`: 空文字、NUL・改行・制御文字、相対・ドライブ相対パス、デバイス名前空間（`\\.\` / `\\?\Volume{...}\`）など不正形式の入力。
  - `reason: 'not_found'`: 起動根または必須対象パスが存在しない（`ENOENT`）。
  - `reason: 'outside_root'`: 実体解決後の正規化パスが `allowedRoot` の範囲外（エラーメッセージは既存契約に合わせ `outside the allowed project root` を含む）。
  - `createMcpPathScope` は起動根 `allowedRoot` を必須引数（`string`）とし、`undefined` による全許可を構造上排除する。

---

## 4. バイパス防止策一覧

| 攻撃・逸脱パターン | 例 | 防御機構 |
|---|---|---|
| NTFS 大文字小文字区別ディレクトリでの別ケース指定 | root `C:\cs\Repo` に対し `C:\cs\repo\secret` / `C:\cs\repo` | `realpathSync.native` が別ケースを保持し、`isCanonicalPathInside` がセグメントを厳密比較して拒否 |
| `..` による別ケースディレクトリへの脱出 | `C:\cs\Repo\..\repo\secret` | `realpathSync.native` で解決後に厳密比較。純粋関数単体でも `.` / `..` セグメント残存を拒否 |
| `/` と `\` の混在・連続区切り | `C:/cs/repo//secret` | パース時に区切り文字を正規化し、実パス解決後にセグメント比較 |
| 8.3 短縮名（SFN）による名称偽装 | `C:\cs\REPO~1\secret` | `realpathSync.native`（`GetFinalPathNameByHandleW`）が長い実名へ展開してから比較 |
| シンボリックリンク・NTFS ジャンクション・マウントポイント脱出 | `C:\cs\Repo\link` → `C:\cs\repo` | `realpathSync.native` がリンク先の実パスへ解決するため、`C:\cs\repo` として拒否 |
| 拡張長パス・デバイス名前空間によるプレフィックス不一致 | `\\?\C:\cs\repo\secret`, `\\.\C:\cs\Repo`, `\\?\Volume{...}\` | `\\?\C:\` と `\\?\UNC\` は標準形へ正規化して同一ルールで判定。`\\.\` と `\\?\Volume{...}\` は拒否 |
| ドライブ相対パス・ルート相対パス | `C:repo\secret`, `\cs\repo\secret` | 厳密な絶対パス判定で拒否 |
| UNC 共有配下の大文字小文字区別 | root `\\host\share\Repo` に対し `\\HOST\Share\repo\secret` | `\\host\share` 部のみ小文字正規化し、共有配下セグメントは厳密比較で拒否 |
| 代替データストリーム（ADS）・末尾ドット／スペース（未作成パス） | `C:\cs\Repo\file.txt:stream`, `C:\cs\Repo.` | 既存パスは `realpathSync.native` で解決。未作成残余セグメントは `:`（ドライブ部以外）や末尾 `.` / 空白を含むものを拒否 |
| `allowedProjectRoot === undefined` による全許可 | `isPathAllowedByMcpRoot(target, undefined)` | 単一関所では `allowedRoot` を必須引数とし、`undefined` 全許可を廃止 |
| `path.relative` による境界判定の再導入 | 新規 PR で `path.relative` ベースの判定を追加 | `mcp-scope-family.md` の ESLint 規則（または専用 lint ルール）で `src/features/mcp/` 内の `path.relative` / 非 `.native` `realpathSync` の直接利用を禁止 |

---

## 5. 固定回帰テスト観点一覧

### 5.1 Tier 1: OS 非依存の単体テスト（macOS / Linux / Windows 全 CI で常時実行）

対象: `parseCanonicalPath`, `isCanonicalPathInside`, `isSameCanonicalPath`（`platform: 'win32'` および `'posix'` を明示指定）

| No. | カテゴリ | 入力 `(target, root)` | 期待結果 | 検証意図 |
|---|---|---|---|---|
| W-01 | NTFS 区別・子孫 | `("C:\cs\repo\secret", "C:\cs\Repo")` | `false` | Issue #262 主再現ケースの拒否 |
| W-02 | NTFS 区別・同名異ケース | `("C:\cs\repo", "C:\cs\Repo")` | `false` | 同一階層でケースのみ異なる別ディレクトリの拒否 |
| W-03 | NTFS 区別・親のみ異ケース | `("C:\CS\Repo\sub", "C:\cs\Repo")` | `false` | 正規化済み前提で親セグメントのケース不一致を拒否 |
| W-04 | ドライブレター正規化 | `("c:\cs\Repo\sub", "C:\cs\Repo")` | `true` | ドライブレターのみ小文字/大文字違いを許可 |
| W-05 | ドライブレター正規化・同一 | `("c:\cs\Repo", "C:\cs\Repo")` | `true` | `isSameCanonicalPath` も `true` |
| W-06 | 別ドライブ | `("D:\cs\Repo", "C:\cs\Repo")` | `false` | 別ドライブの拒否 |
| W-07 | ドライブルート直下 | `("C:\foo", "C:\")` | `true` | ルート境界バグ（`C:\\` 問題）の再発防止 |
| W-08 | 兄弟プレフィックス | `("C:\cs\Repo-other", "C:\cs\Repo")` | `false` | 単純文字列プレフィックス一致の拒否 |
| W-09 | `..hidden` 子ディレクトリ | `("C:\cs\Repo\..hidden", "C:\cs\Repo")` | `true` | `..` で始まる正当なファイル名の許可 |
| W-10 | 未正規化 `..` 残存 | `("C:\cs\Repo\..\repo\secret", "C:\cs\Repo")` | `false` | 純粋関数への未正規化パス直渡しを拒否 |
| W-11 | 拡張長パス接頭辞（ドライブ） | `("\\?\C:\cs\Repo\sub", "C:\cs\Repo")` | `true` | `GetFinalPathNameByHandleW` の `\\?\` 出力との整合 |
| W-12 | 拡張長パス接頭辞＋別ケース | `("\\?\C:\cs\repo\secret", "C:\cs\Repo")` | `false` | `\\?\` 経由のケース違いバイパス拒否 |
| W-13 | デバイス名前空間 | `("\\.\C:\cs\Repo", "C:\cs\Repo")` | `false` | デバイスパス拒否 |
| W-14 | ボリューム GUID パス | `("\\?\Volume{12345678-1234-1234-1234-1234567890ab}\cs\Repo", "C:\cs\Repo")` | `false` | ボリューム GUID バイパス拒否 |
| W-15 | ドライブ相対・ルート相対 | `("C:cs\Repo", "C:\cs\Repo")`, `("\cs\Repo", "C:\cs\Repo")` | `false` | 非絶対パス拒否 |
| W-16 | UNC ホスト・共有名ケース差 | `("\\HOST\Share\Repo\sub", "\\host\share\Repo")` | `true` | ホスト名・共有名の非区別正規化 |
| W-17 | UNC 共有配下のケース差 | `("\\host\share\repo\secret", "\\host\share\Repo")` | `false` | 共有配下の厳密比較（Samba/NTFS 区別対応） |
| W-18 | UNC 拡張長パス | `("\\?\UNC\HOST\Share\Repo\sub", "\\host\share\Repo")` | `true` | `\\?\UNC\` 接頭辞の正規化 |
| W-19 | UNC 別共有 | `("\\host\b\x", "\\host\a")` | `false` | 既存テストの維持 |
| W-20 | 改行・NUL 混入 | `("C:\cs\Repo\sub\n", "C:\cs\Repo")`, `("C:\cs\Repo\0", "C:\cs\Repo")` | `false` | 制御文字インジェクション拒否 |
| P-01 | POSIX 正常・境界 | `("/work/root", "/work/root")`, `("/foo", "/")`, `("/work/root/..hidden", "/work/root")` | `true` | POSIX 基本動作と `/` ルート直下 |
| P-02 | POSIX 範囲外・ケース差 | `("/work/Root", "/work/root")`, `("/work/root-other", "/work/root")`, `("/work", "/work/root")` | `false` | POSIX 厳密比較と兄弟拒否 |

### 5.2 Tier 2: `realpathSync.native` DI による結合テスト（macOS / Linux CI で常時実行）

対象: MCP 単一関所（`pathScope.ts`）、`assertCwdAllowedByMcpRoot`、`resolveStandaloneInquiryScope`、`assertProjectConfigInside`

1. **通常 Windows（大文字小文字非区別）のシミュレート**: 注入した `realpathNative` が `"c:\work\repo\sub"` を `"C:\Work\Repo\sub"` へ解決する場合、`"C:\Work\Repo"` に対して許可されること。
2. **NTFS 大文字小文字区別ディレクトリのシミュレート**: 注入した `realpathNative` が `"C:\cs\Repo"` と `"C:\cs\repo\secret"` を別ケースのまま返す場合、拒否されること。
3. **非 `.native` `realpathSync` を使わないことの検証**: `server.ts` の起動根捕捉・`operations.ts`・`standaloneInquiryScope.ts` がすべて単一関所（`realpathSync.native` / `fs/promises.realpath`）のみを経由し、起動根の正規化が 1 系統であることを確認。
4. **ENOENT メンバーの最長祖先正規化**: 存在しない workspace メンバーが `C:\cs\repo\missing` のとき、存在する祖先 `C:\cs\repo` が `realpathNative` で解決され、`C:\cs\Repo` の外として拒否されること。また未存在セグメントに `:` や `..` を含む場合は拒否されること。
5. **MCP 全操作の拒否時副作用ゼロ**: 範囲外と判定された場合、設定読み込み・質問ストア読み込み・proposal 読み込みが 0 回で終了すること。

### 5.3 Tier 3: Windows 実機検証テスト・受け入れゲート（M-2）

`GetFinalPathNameByHandleW`（`fs.realpathSync.native`）が NTFS 大文字小文字区別ディレクトリで別ケースを保持し、通常ディレクトリでは実ケースへ収束するという核心前提は、PR-6 へ先送りせず **#262 のマージゲート** として Windows 実機（または Windows CI ランナー）上で検証する。

1. **自動テスト組み込み（`src/__tests__/pathBoundary.test.ts`）**:
   - `process.platform === 'win32'` のとき、`mkdtempSync` 配下に `<tmp>\cs` を作成し、`fsutil.exe file setCaseSensitiveInfo <tmp>\cs enable` を実行して実ケース区別ディレクトリを生成する。
   - `<tmp>\cs\Repo` と `<tmp>\cs\repo\secret.txt` を共存させ、`realpathSync.native` が両者を別ケースのまま返すこと、および `isCanonicalPathInside` / `isRealPathInside` が `false`（拒否）を返すことを検証する。
   - 同じテスト内で通常の大文字小文字非区別ディレクトリ `<tmp>\normal\Repo` に対し別ケース（`<tmp>\normal\repo`）でアクセスしたとき、`realpathSync.native` が実ケースへ収束し `isRealPathInside` が `true`（許可）を返すことを検証する。
   - **`fsutil` が権限不足・WSL オプション無効・非 NTFS 等で使えない環境での扱い**:
     - `process.env.CI === 'true'` または `process.env.TAKT_REQUIRE_WINDOWS_CS_TEST === '1'` の環境では、ゲートが暗黙に素通りするのを防ぐため **テストを明示的に失敗（fail）** させる。
     - それ以外のローカル開発環境（非管理者権限の Windows 端末等）では、理由を明記して **スキップ（skip）** する。
2. **MCP サーバー結合受け入れ確認（Windows 実機 / PR-6）**:
   - `allowedProjectRoot = <tmp>\cs\Repo` で `takt-mcp` を起動し、`cwd = <tmp>\cs\repo` および `<tmp>\cs\repo\sub` に対するツール呼び出し（`takt_list_goals`, `takt_list_standalone_inquiries`, `takt_ask_standalone_question` 等）がすべて拒否されることを確認する。
   - 通常の大文字小文字非区別ディレクトリ `<tmp>\normal\Repo` に対し、`cwd` をドライブレター小文字・ディレクトリ名ケース違い（例: `c:\...\NORMAL\repo`）で渡した呼び出しが正常に許可されることを確認する。
   - `<tmp>\cs\Repo\junc` から `<tmp>\cs\repo` への NTFS ジャンクション（`mklink /J`）およびシンボリックリンク（`mklink /D`）を作成し、ジャンクション経由のアクセスが拒否されることを確認する。
   - 8.3 短縮名が有効なボリュームで、短縮名パス経由のアクセスが正しく正規化・判定されることを確認する。
   - 別ドライブ（可能なら `subst` または別ボリューム）と UNC ループバック（`\\localhost\C$\...` 等）で境界が保たれることを確認する。

---

## 6. 実装フェーズの変更対象ファイル一覧

本タスクは調査・設計フェーズのため製品コードは未変更。実装フェーズでは以下を対象とする。

1. `src/shared/utils/pathBoundary.ts`: `parseCanonicalPath`・`isCanonicalPathInside`・`isSameCanonicalPath`・`canonicalizePathWithExistingAncestor` を実装し、`isPathInside` / `isRealPathInside` の `basePath + path.sep` バグ・非 `.native` `realpathSync` 依存・ENOENT 生パスフォールバックを解消する。`inspectSafePathSegments` / `assertPathSegmentsAreSafe` は包含判定とセグメント抽出のみ新コアへ移行し、中間 symlink・非ディレクトリ拒否セマンティクスを保持する（M-1）。
2. `src/features/mcp/scope/pathScope.ts`（新規）: MCP 単一関所（`createMcpPathScope` / `McpPathScopeError`、起動根の 1 回限りの `realpathSync.native` 捕捉、包含判定、同一性判定、`CheckedCwd` 発行、診断エラー種別 `invalid_path` / `outside_root` / `not_found`）を実装する（m-3）。
3. `src/features/mcp/server.ts`: L182（`fs.realpathSync`）と L202（`fs.realpathSync.native`）の二重の起動根正規化を単一関所へ統合する。
4. `src/features/mcp/operations.ts`: L264-277（`isPathAllowedByMcpRoot` / `assertCwdAllowedByMcpRoot`）を単一関所へ委譲・統合し、`allowedProjectRoot === undefined` の全許可を廃止する。
5. `src/features/mcp/standaloneInquiryScope.ts`: L18-21（`isInsideDirectory`）を削除して単一関所へ置換し、L31・L36・L61 の同一性比較および L47-50 の `ENOENT` 処理を単一関所の API に揃える。
6. `src/features/mcp/goalProposalOperations.ts`・`src/features/mcp/goalOperations.ts`・`src/features/manager/assignment.ts`: パス包含・同一性比較を単一関所へ揃える（`assignment.ts:42` は `.some((directory) => isSameCanonicalPath(directory, root))` + 既存 `realpath` フォールバック、M-3）。
7. 固定回帰テスト（設計追補フェーズで先行作成済み・Red 状態から次段実装で全 PASS させる）:
   - `src/__tests__/canonical-path-boundary.test.ts`（純粋ユニット: Tier 1 W-01〜W-20 / P-01〜P-02、m-1、m-2）
   - `src/__tests__/mcp-path-scope.test.ts`（純粋ユニット・DI: Tier 2 MCP 単一関所、m-3 診断エラー種別）
   - `src/__tests__/manager-assignment-path-scope.test.ts`（純粋ユニット・`vi.mock`: M-3 `resolveAssignedProjectRoot`）
   - `src/__tests__/pathBoundary.test.ts`（実 FS 統合: M-1 中間 symlink 拒否回帰防止・ルート境界・未存在パス symlink 脱出拒否・M-2 Windows `fsutil` 実機検証）
