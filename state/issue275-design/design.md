# Issue #275 一次再現確認・根本原因分析・単一関所設計書（design-r3）

- **対象 Issue**: `j5ik2o/takt#275`（親 Issue: `j5ik2o/takt#285`、設計系譜: `docs/design/mcp-scope-family.md` PR-5 相当）
- **検証基準コミット**: `origin/integration/takt-mcp` HEAD `7f2b56e99daacfcb3b10e03fbfb9fe6523eba22a`（PR #320 マージ後）
- **版数**: `design-r3`（`review-r1.md` の全 9 件に加え、`review-r2.md` の採用条件 4 件＝中 2・軽微 2 を全件反映）
- **作成範囲**: 設計・一次ソース検証・固定回帰テスト（Red）契約（製品コード変更 0 件）

---

## 0. レビュー指摘対応表（design-r2 / design-r3 改訂サマリ）

### 0.1 `review-r2` 採用条件対応表（design-r3 追補）

| ID | 重大度 | review-r2 指摘概要 | design-r3 での解消内容 | 反映先 |
|---|---|---|---|---|
| **M1'** | 中 | ワークフロー読み取り時の `ConfigSnapshot` 構築に対する `'config'` 承認の配線が未規定。また `takt_requeue_goal_task` / `takt_retry_goal_task` は `approvalKindForTool` が `'project'` を返すため `readApprovedRuntimeAssignments(Approved<'config'>)` と不整合 | `server.ts` の登録アダプター（`operation`）における承認併発表を確定: `takt_get_workflow` / `takt_list_workflows` は `'workflow'` 承認に加えて `'config'`/`'get'` 承認を併発し、`readApprovedWorkflow` / `listApprovedWorkflows` が第 2 引数 `configApproval: Approved<'config'>` として受け取り、Stage 2 事前境界検証通過後にのみ `readApprovedConfigSnapshot(configApproval)` を呼ぶ。`takt_enqueue_goal_task` / `takt_requeue_goal_task` / `takt_retry_goal_task` は既定 `'project'`/`'mutate'` に加え `'config'`/`'list'`（runtime assignments 用）および `'config'`/`'get'`（config snapshot 用）を併発（`enqueue` はさらに `'workflow'`/`'get'` を併発） | §3.2 (3), §6.2, §6.3, §7 (#6, #8) |
| **M2'** | 中 | `ApprovalEntry` は `ledger?` のみ運び、`ApprovalIssuer.issue(kind, purpose, ledger?)` は `WorkflowApprovalTarget` / `ConfigApprovalTarget` を受け取れない | `approval.ts` に `WorkflowApprovalTarget`・`ConfigApprovalTarget`・`ApprovalTargetMap`（種別ごとのターゲット型写像）を定義し、`ApprovalEntry.target` を共用体化、`ApprovalIssuer.issue<K>(kind, purpose, target?: ApprovalTargetMap[K])` / `issueForTool<K>(target?: ApprovalTargetMap[K])` および型付き抽出関数 `workflowTargetOf` / `configTargetOf`（既存 `ledgerTargetOf` と並列）を確定 | §3.2 (3), §6.2 |
| **L1'** | 軽微 | §6.3 の「I/O 0 回」定義と Stage 2 手順 4 のルート深さ prefix `lstatSync` の整合が未明記 | §6.3 点 1 に「Stage 2 手順 4 のルート深さ prefix に対する `lstatSync` は候補ファイル本体・未存在サブディレクトリに触れないため I/O 0 回計測の対象外（候補ファイルおよび未存在サブディレクトリへの I/O のみを計測対象とする）」と明記 | §6.3 |
| **L2'** | 軽微 | `readApprovedConfigSnapshot` が注入する `readFile` ポートが `provider-options` 等の副次設定ファイル読み取りまで覆うか未明記 | §3.2 (3) および §3.2 (4) に、注入 `readFile` ポートは `config.yaml` 本体だけでなく `provider-options` ファイル（`PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATHS` 関連含む）や `extends` 等の副次参照ファイルすべてに一律適用し、生 `readFileSync` / `existsSync` を残さない旨を明記 | §3.2 (3), §3.2 (4) |

### 0.2 `review-r1` 指摘対応表（design-r2 改訂サマリ）

| ID | 重大度 | review-r1 指摘概要 | design-r2 での解消内容 | 反映先 |
|---|---|---|---|---|
| **M1** | 重大 | ワークフローローダー内部（`workflowFileLoader.ts:58-59,77`, `workflowResolver.ts:114,241,321`, `workflowLookupDirectories.ts:67,94,167`）の `loadProjectConfig` / `loadGlobalConfig` / `resolveWorkflowConfigValue(s)` が関所を通らず symlink `.takt/config.yaml` 等を読む | `readApprovedConfigSnapshot` を `scope/readers.ts` に新設し、`confinedReader` 経由で構築した検証済み `ConfigSnapshot` を全ワークフロー/runtime reader の実行前に `withConfigSnapshot` でバインドする（既存 `projectConfig.ts:83-84` / `globalConfigCore.ts:298-299` / `resolveConfigValue.ts:132` はスナップショット存在時に FS I/O 0 回）。さらに `WorkflowReadPort` 必須化と事前境界検証（範囲外は config snapshot 前で即拒否）を規定し、§7 に symlink config I/O-0 Red テストを追加 | §3.2, §4.1, §4.2, §7 (#6d) |
| **M2** | 重大 | `confinedReader` の「存在オラクル禁止」と「`dev/ino` 包含判定」が未存在の範囲外パスで両立しない。また「I/O 0 回」の定義が未確定 | 2 段階検証アルゴリズムを明文化: (Stage 2) `path.relative` 論理包含（`startsWith` 不使用、`..foo` 誤拒否なし）＋ケース非区別 FS 向けのルート長プレフィックス `dev/ino` 照合のみ（候補ファイル・未存在サブディレクトリへの FS I/O 0 回）で範囲外を即 `WORKFLOW_PATH_NOT_ALLOWED`。(Stage 3) 論理包含を満たす候補のみ下向きセグメント `lstat` で実在祖先 `dev/ino` 連鎖を検証し、未存在は範囲内確定後のみ `WORKFLOW_NOT_FOUND`。あわせて「I/O 0 回」を 2 層（範囲外＝全 FS 0 回、範囲内 symlink/TOCTOU＝リンク先参照・本文 `read`/`parse` 0 回）で厳密定義 | §3.2 (1), §4.2, §6.3 |
| **ME1** | 中 | `observeApproval` は発行側のみ通知するため、`takt_get_workflow` が承認を破棄して生ローダーを読む迂回を単独では検知できない | `docs/design/mcp-scope-family.md:252`（専用 reader イベントを追加しない契約）に整合させた 3 点検証を確定: (1) ESLint による生ローダー遮断、(2) 承認済み reader 単体での偽造/失効/異種/異用途 `requireApproval` 拒否＋I/O 0 回テスト、(3) `fsProbe` による正例での `confinedReader`（`openSync(O_NOFOLLOW)`+`fstatSync`）通過・生 `readFileSync` 0 回の観測 | §6.3, §7 (#8, #9) |
| **ME2** | 中 | `workflow_call` の相対/絶対/`~` 制限の blast radius 未定量化、および `WorkflowReadPort` 注入に伴う CLI 正系回帰の受け入れ基準が未記載 | `7f2b56e99` 一次ソース全量走査で定量化（`builtins/` は全件名前参照で影響 0 件、`src/__tests__/` のパス指定 37 件中 35 件は同一配下相対で継続成功、残り 2 件は CLI 単体・doctor 脱出テストで無影響）。CLI 向けデフォルトポート維持と既存テスト群の無回帰受け入れ基準を明記 | §3.2 (4), §5.1 |
| **ME3** | 中 | `readApprovedWorkflow` / `listApprovedWorkflows` の戻り型が未定義、`path` フィールドのホーム実パス露出方針が未確定 | `ApprovedWorkflowReadResult` / `ApprovedWorkflowSummary` / `ApprovedWorkflowStepSummary` / `ApprovedWorkflowCallSummary` / `ApprovedConfigSnapshot` の完全な TypeScript 型定義を確定。`path` 契約は `project` 由来のみ許可内 `canonicalFilePath`（既存 `mcp-entrypoint.test.ts:2257` 互換）、`user`/`repertoire`/`builtin` は論理プレフィックス相対表現（ホストホーム・インストール実パス非露出）、拒否時は非返却と確定 | §3.2 (3), §4.1, §6.2 |
| **ME4** | 中 | ESLint 拡張（§6.1）の既存文字列ベース手法と TypeChecker 手法の併存・allowlist 遷移・負例 fixture の具体化不足 | `PROTECTED_READER_TARGETS` テーブル化、TypeChecker 優先＋`export *` 対応 4 段フォールバックのアルゴリズム、`mcp-approved-readers-allowlist.mjs` の追加辺・削除辺一覧、`src/__tests__/fixtures/mcp-scope-lint/` へ追加する負例 5 件・正例 1 件のファイル名と検証対象を具体化 | §6.1, §7 (#8) |
| **L1** | 軽微 | §4.2「元の行」と §4.3「数値の行・列」の語法の揺れ | §4.2 不変条件 4 を「元の行のテキスト（ソース抜粋）」へ統一し、数値の行・列番号との区別を明確化 | §4.2, §4.3 |
| **L2** | 軽微 | §2.2 行 2（`takt_enqueue_goal_task`）の経路記述が不正確（`goalOperations.ts:53` は無条件実行） | `goalOperations.ts:53` の無条件実行と、行 50 の `managerWorkflows` allowlist による実効的な迂回条件（`undefined` 時および `manager.workflows` に範囲外パス設定時）を正確に記述 | §2.2 |
| **L3** | 軽微 | §1.2 行「facet 参照」の述語引用が実コード（`resource-resolver.ts:197`）と不一致 | 実コードの述語 `spec.endsWith('.md') && (!selectorInstruction || !/\s/.test(spec))` と、行 200-209 の各安全性検査がスキップされる条件を正確に修正 | §1.2 |

---

## 1. 一次再現確認結果（`7f2b56e99` 先端）

### 1.1 判定

**未修正・再現する**（一次ソースコード上の実行経路で確認済み。クリーンな作業ツリーを維持するため `node_modules` 未導入環境で実行せず、Issue #275 報告時 `15aa25e36` からの差分と全呼び出し経路を一次ソースで直接照合した）。

### 1.2 `15aa25e36`（報告時）から `7f2b56e99`（先端）までの変化点

PR #316（`6cae6a3ae` / Issue #286）で YAML 単一関所 `src/shared/utils/yaml.ts` が入り、`workflowFileLoader.ts:57` が `parseYaml` を経由するようになった。これにより **「壊れた YAML の元行テキストが `YAMLError.message` にそのまま露出する」副症状のみ解消**された。

しかし、**許可範囲外ファイルを開く・読む・解析する根本欠陥は一切未修正**であり、先端 `7f2b56e99` でも以下がそのまま成立する。

| 攻撃 / 入力パターン（`repoA` で起動した `takt-mcp`、`toolSet: all` / `manager` 共通） | `7f2b56e99` での実挙動（一次ソース根拠） | 漏洩・侵害内容 |
|---|---|---|
| `workflow: "/outside/valid.yaml"`（有効なワークフロー） | `server.ts:391` → `workflowOperations.ts:31-32`（`cwd` のみ検査） → `workflowResolver.ts:331-341` → `resolvePath` (`:69-77`) → `workflowFileLoader.ts:51-57` で無検査に読み込み、`workflowOperations.ts:40-55` で全ステップ・ルール・説明・実パスを返却 | 許可範囲外の有効ワークフロー全文および正規化実パス（`path`）の完全露出 |
| `workflow: "/outside/config.yaml"`（非ワークフローの妥当な YAML） | `workflowFileLoader.ts:57` で解析成功後、`workflowRawParser.ts:43-69` が `ZodError` を送出。`workflowOperations.ts:56` → `errorResult` (`operations.ts:62-64`) → `safeExternalErrorMessage` (`safeExternalErrorMessage.ts:5-14`) は秘密パターンとパス文字列のみ伏せるため、`ZodError` のキー名・型・フィールドパスが応答に残る | 許可範囲外ファイルの構造・キー名露出 |
| `workflow: "/outside/broken.yaml"`（壊れた YAML） | `workflowFileLoader.ts:55-57` が範囲外ファイルを `realpathSync` + `readFileSync` + `parseYaml` した上で、`YamlDiagnosticError` のコード・行番号・列番号を返却 | 元行テキストは PR #316 で伏せられたが、範囲外ファイルへの I/O・存在確認・構文種別/行番号オラクルが成立 |
| `workflow: "~/outside.yaml"` / `"../../../outside.yaml"` | `workflowResolver.ts:255-264` の `isWorkflowPath` に合致し、`resolvePath` (`:70-76`) が `homedir()` 展開・`resolve(basePath, pathInput)` を無検査実行 | 絶対パスと同等の任意ファイル読み取り |
| 許可内ワークフロー内の `workflow_call.call: "/outside/child.yaml"` または `"../../../outside/child.yaml"` | 親のロード終盤 `finalizeLoadedWorkflow` (`workflowResolver.ts:169-184`) → `validateWorkflowCallContracts` (`workflowCallContractValidator.ts:92-122`) が子ワークフローを先行ロード。さらに `workflowOperations.ts:35-39`（`callPath`）および `:47-49`（`workflowCallSummary`）が `resolveWorkflowCallTarget` (`workflowCallResolver.ts:32-79`) 経由で無検査ロード | 親が許可内でも、`workflow_call` 経由で範囲外 YAML の全文・パス・Zod エラーを読み取り可能 |
| 許可内ワークフロー内の facet 参照（例: `instruction: "/outside/secret.md"` / `"../../../../outside/secret.md"`） | `resource-resolver.ts:197-220` は `spec.endsWith('.md') && (!selectorInstruction || !/\s/.test(spec))` に合致したとき `resolveResourcePath(spec, workflowDir)` を解決する。通常の facet 参照（`selectorInstruction === false` かつ `trustedRoot === undefined`）では行 200-202 の `assertSelectorInstructionFileIsSafe` も行 203-209 の `assertPathSegmentsAreSafe` も実行されず、行 211 の `readResourceFile` が境界検査なしで実行される | 許可内ワークフロー経由で範囲外の `.md` ファイルを開いて読み取る |

### 1.3 `server.ts` の PR-1 承認トークンが `takt_get_workflow` に効いていない根拠

- `src/features/mcp/server.ts:224-226`: `operation()` は `assertCwdAllowedByMcpRoot(cwd, currentDeps.allowedProjectRoot)` の後に `approvalIssuerStorage.getStore()?.issueForTool()` で `Approved<'workflow'>` を発行するが、
- `src/features/mcp/server.ts:391`: `(deps) => getTaktWorkflow(projectInput(input, deps), deps)` が第 3 引数 `approval` を受け取らず破棄している。
- `src/features/mcp/workflowOperations.ts:29-32`: `getTaktWorkflow` は `Approved<'workflow'>` を要求せず、`loadWorkflowByIdentifier(input.workflow, input.cwd)` を直接呼んでいる。

---

## 2. 根本原因と水平展開調査（関所の分断と同族の漏れ）

### 2.1 根本原因（なぜ `takt_get_workflow` だけのパッチでは不十分か）

1. **認可単位の誤り（`cwd` 認可 ≠ 読み取り対象ファイル認可）**
   MCP 入口は `input.cwd` が `allowedProjectRoot` 内であることしか確認せず、実際の読み取り対象（`input.workflow`、子 `workflow_call`、facet、step fragment、companion、structured output schema、provider-options、`runtime.yaml`、`.takt/config.yaml`、グローバル `config.yaml`）のパス解決とファイル I/O を、境界制約を持たない CLI 向けローダー（`workflowResolver.ts` / `workflowFileLoader.ts` / `projectConfig.ts` / `globalConfigCore.ts` 等）に丸投げしている。
2. **許可範囲判定の 5 重分断**
   現コードベースには互換性のない境界判定が 5 系統並存している。

| 実装箇所 | 判定方法 | 欠陥・限界 |
|---|---|---|
| `src/features/mcp/operations.ts:264-277` (`isPathAllowedByMcpRoot`) | 呼び出しごとに `fs.realpathSync(root)` と `fs.realpathSync(target)` を取り `path.relative` | 起動後に root の参照先が変わると範囲が移動（#263）。文字列比較のみで Windows 大小文字差を誤認（#262）。`O_NOFOLLOW` / `dev+ino` 検証なし。 |
| `src/infra/config/paths.ts:260-269` (`isPathSafe`) | `existsSync ? realpathSync : resolve` + `!rel.startsWith('..')` | `basePath` 自体が symlink の場合、symlink 先へ追従してしまい脱出を許容。`..foo` のような正当なファイル名を誤拒否。未存在パスで親の symlink を解決しない。 |
| `src/shared/utils/pathBoundary.ts:4-102` (`inspectSafePathSegments` / `assertPathSegmentsAreSafe`) | `lstatSync` で各セグメントの symlink を拒否 + `startsWith(base + path.sep)` | 文字列比較のみで `dev/ino` 照合・fd 固定読み取りなし。`isRealPathInside` は未存在パスを `resolve` のみにフォールバック。 |
| `src/features/mcp/standaloneInquiryScope.ts` | 単独質問専用の包含判定 + `assertProjectConfigInside` | ワークフローや設定スナップショットには未適用。 |
| `src/features/mcp/scope/{approval,readers,registry}.ts`（PR-1） | `Approved<K>` + `WeakMap` + `AsyncLocalStorage` + `requireApproval` | `'workflow'` / `'config'` の `Kind` は定義済み（`approval.ts:12,43-44`）だが、**承認済み reader が `'ledger'` の `readLedger` しか存在しない**。 |

### 2.2 同族の MCP 読み取りツール・経路における漏れ一覧

`src/features/mcp/` および `src/features/manager/`、さらにローダー内部の副作用読み取りを全走査した結果、以下 5 経路に同族の漏れが存在する。

| ツール / 経路 | 一次ソース箇所 | 同族の漏れ（具体的な問題） |
|---|---|---|
| **`takt_list_workflows`** | `server.ts:239-241,381-383`, `goalOperations.ts:77-88`, `workflowDiscovery.ts:97-190`, `workflowSelection.ts:21-43` | (1) `toolSet: 'all'` では `listWorkflows(input.cwd)` → `iterateWorkflowDir` / `iterateRepertoireWorkflows` が `statSync`（symlink 追従）で探索し、`.takt/workflows/` や `~/.takt/repertoire/` 内の外向き symlink を列挙・読み込みする。さらに `loadWorkflowByIdentifier` が `validateWorkflowCallContracts` を走らせ、範囲外 `workflow_call` を開く。(2) `toolSet: 'manager'` では `resolveManagerWorkflowSelection` が `.takt/config.yaml` の `manager.workflows` に書かれた任意のパス（絶対パス・`~`・`..`）を `loadWorkflowByIdentifier` に直接渡して読む。 |
| **`takt_enqueue_goal_task`** | `server.ts:464-467`, `goalOperations.ts:50-53` | `goalOperations.ts:53` の `loadWorkflowByIdentifier(input.workflow, input.cwd)` は `deps.managerWorkflows` の有無に関わらず**無条件**で実行される。`deps.managerWorkflows` 定義時は直前の行 50 で名前 allowlist 検査が入るため、実効的な範囲外パス迂回は `deps.managerWorkflows === undefined`（`toolSet: 'all'` または `manager.workflows: all`）の経路で顕在化する（加えて `manager.workflows` に範囲外パスが設定されている場合は allowlist 通過後に同じ行 53 で開かれる）。存在オラクル・Zod キー名漏洩・範囲外 YAML 解析がそのまま発生する。 |
| **`takt_list_runtime_assignments`** / **`takt_requeue_goal_task`** / **`takt_retry_goal_task`** | `server.ts:242-244,384-386,468-475`, `goalOperations.ts:90-97`, `runtimeAssignmentSelection.ts:15-49`, `runtime-provider/loader.ts:28-67` | (1) `.takt/runtime.yaml` およびグローバル `runtime.yaml` の外向き symlink を検査せず `readFileSync` する。(2) `loader.ts:61` が `z.prettifyError(result.error)` をそのまま例外メッセージに含めるため、範囲内であっても設定キー・スキーマ詳細が応答に露出する。 |
| **MCP 設定スナップショット（`withWorkflowConfig`）** | `server.ts:193-200,228-230,258` | `loadProjectConfig(cwd)` / `loadGlobalConfig()` を呼ぶ前に、`.takt/config.yaml` や `.takt/` ディレクトリ・グローバル `config.yaml` の外向き symlink を検査していない（`takt_ask_standalone_question` だけが `server.ts:412` で `assertProjectConfigInside` を個別呼び出ししている状態）。 |
| **ワークフローローダー内部の副作用 config 読み取り** | `workflowFileLoader.ts:58-59,77`, `workflowResolver.ts:114,241,321`, `workflowLookupDirectories.ts:67,94,167` | `takt_get_workflow` や `toolSet: 'all'` の `takt_list_workflows` / `takt_enqueue_goal_task` は `server.ts` の `withConfigSnapshot` を張らずに呼ばれるため、ローダー内部から生の `loadProjectConfig` / `loadGlobalConfig` / `resolveWorkflowConfigValue(s)` が直接 FS を読み、`.takt/config.yaml` やグローバル `config.yaml` の外向き symlink を無検査で開く。 |

---

## 3. 単一関所アーキテクチャ設計

本設計は `docs/design/mcp-scope-family.md`（PR-1 導入済みの `scope/approval.ts`・`scope/readers.ts`・PR-2 の起動根固定と POSIX fd 読み取り）に完全整合させ、PR-5（#275 と runtime/config 設定）として最小かつ漏れのない単一関所を定義する。

### 3.1 設計原則

- **境界規律（Boundary Discipline）**: 外部入力（`workflow` 識別子、`callPath`、設定ファイル由来の参照）のパス解決・包含判定・実体同一性検証を単一の関所（`src/features/mcp/scope/`）に集約し、内側のパーサー・正規化処理には検証済みコンテンツ・検証済み `ConfigSnapshot`・承認済み `WorkflowReadPort` だけを渡す。
- **根本原因修正（Fix Root Causes）**: `getTaktWorkflow` の入口だけでなく、`workflow_call` の再帰解決・契約検証（`validateWorkflowCallContracts`）・一覧列挙（`takt_list_workflows`）・タスク投入検証（`takt_enqueue_goal_task`）・依存リソース（facet / fragment / companion / schema / provider-options / facet-pool）・`runtime.yaml`・**ローダー内部で走る `config.yaml` 読み取り**のすべてを同一の読み取り関所（`confinedReader`）に通す。
- **型規律（Type System Discipline）**: `Approved<K>`・`CheckedCwd`・確定済みの公開戻り型（`ApprovedWorkflowReadResult` 等）により、未承認パスや生文字列の流入、およびホーム実パスの漏洩を型レベルで防ぐ。
- **構造への埋め込み（Encode Lessons in Structure）**: 関所を迂回する生ローダー呼び出しを型（`Approved<K>` / `CheckedCwd`）・ESLint 規則（`takt/mcp-approved-readers-only`）・契約テスト（I/O 0 回検証）の 3 層で機械阻止する。

### 3.2 単一関所の構成（モジュール責務）

```mermaid
flowchart TD
  MCP["MCP Handlers (server.ts / workflowOperations.ts / goalOperations.ts)"]
  REG["Registration Adapter (server.ts: registerTool -> runApprovalRequest)"]
  APP["Single Gate: scope/approval.ts (Approved<K>, CheckedCwd, WeakMap + ALS)"]
  FS["Single File Gate: scope/confinedReader.ts (Logical Pre-filter + Ancestor dev/ino + O_NOFOLLOW + fstat)"]
  WREAD["Approved Readers: scope/readers.ts (readApprovedWorkflow, listApprovedWorkflows, readApprovedRuntimeAssignments, readApprovedConfigSnapshot)"]
  SNAP["Verified Config Snapshot (withConfigSnapshot bound before loader execution)"]
  LOAD["Infra Loaders (workflowResolver / workflowFileLoader / workflowCallResolver / resource-resolver / runtime-provider/loader)"]
  DIAG["Public Diagnostic Mapper: scope/publicDiagnostics.ts"]

  REG -->|"1. requestId + ApprovalIssuer"| MCP
  MCP -->|"2. Approved<'workflow'> / Approved<'config'> + CheckedCwd"| WREAD
  WREAD -->|"3. requireApproval(target, kind, purpose)"| APP
  WREAD -->|"4a. pre-validate candidate scope (I/O 0 if outside)"| FS
  WREAD -->|"4b. build & bind ConfigSnapshot via confinedReader"| SNAP
  SNAP -->|"5. loadProjectConfig/loadGlobalConfig hit snapshot (FS I/O 0)"| LOAD
  WREAD -->|"6. inject ConfinedWorkflowReadPort"| LOAD
  LOAD -->|"7. every workflow/call/facet/runtime open & readdir"| FS
  WREAD -->|"8. translate YAML/Zod/FS/Boundary errors"| DIAG
```

#### 各モジュールの役割

1. **`src/features/mcp/scope/confinedReader.ts`（単一ファイル読み取り関所）**
   - 許可ルート集合 `AllowedRoot[]`（各ルートは起動時または関所確定時に固定した `canonicalRoot: string`, `dev: bigint`, `ino: bigint`, `kind: AllowedRootKind` を保持）に対して、候補パスの包含判定・実体照合・安全な読み取りを 1 実装に集約する。
   - **エラー分類契約（存在オラクル禁止と `dev/ino` 包含判定の両立）**:
     `confinedReader.ts` は以下 4 段階を厳密な順序で実行し、**未存在の範囲外パスに対して FS メタデータ確認（`existsSync`/`stat`/`lstat`）を一切行わずに拒否**しつつ、許可ルート内では `dev/ino` 実体包含を保証する。
     - **Stage 0（入力サニタイズ — FS I/O 0 回）**:
       NUL バイト (`\0`)・制御文字（`\r`, `\n` 等）・空文字・空白のみを即拒否 → `ConfinedReadError('PATH_NOT_ALLOWED')`。
     - **Stage 1（許可ルート集合の検証）**:
       各許可ルート（例: `<projectRoot>`, `<projectRoot>/.takt`, `<projectRoot>/.takt/workflows`, `<globalConfigDir>`, `<globalConfigDir>/workflows`, `<repertoireDir>/@owner/repo/workflows`, `builtins/<lang>/workflows`）について、ルート自体および管理ディレクトリに外向き symlink が含まれないことを `lstatSync(..., { bigint: true })` + `realpathSync` + `dev/ino` で確認する（ルート自体が外部を指す symlink は即 `ConfinedReadError('PATH_NOT_ALLOWED')`）。
     - **Stage 2（論理包含プレフィルタ — 候補ファイル・未存在サブディレクトリへの FS I/O 0 回）**:
       1. 候補パスを `resolved = path.resolve(baseDir, candidate)` で正規化する。
       2. 各許可ルート `root` に対し、`rel = path.relative(root.canonicalRoot, resolved)` を計算する（**`startsWith` によるプレフィックス判定は使用禁止**）。
       3. `isLogicalSubpath(rel)` を `rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))` と定義する。
          - これにより `/tmp/repoA-other/wf.yaml` は `rel === '../repoA-other/wf.yaml'` となり確実に除外される一方、`/tmp/repoA/..foo.yaml` は `rel === '..foo.yaml'` となり正当なファイル名として誤拒否されない。
       4. POSIX の大文字小文字非区別 FS（macOS APFS 等）の表記ゆれ（例: `/tmp/RepoA/.takt/workflows/a.yaml` 対 `root = /tmp/repoA`）への対応:
          - `isLogicalSubpath(rel)` が偽のとき、かつ `resolved` のセグメント数が `root.canonicalRoot` のセグメント数以上かつ大文字小文字無視で先頭プレフィックスが一致する場合に限り、**ルートと同じ深さのプレフィックス部分のみ**を `lstatSync(prefix, { bigint: true })` で確認し、`stat.dev === root.dev && stat.ino === root.ino`（同一実体）であるときのみ残余セグメントを `root.canonicalRoot` 配下の `rel` として採用する。この処理は候補ファイル本体や未存在サブディレクトリには一切触れない。
       5. いずれの許可ルートにも一致しない候補（例: `/outside/does-not-exist.yaml`, `/outside/valid.yaml`, `/tmp/repoA-other/wf.yaml`）は、**対象パスに対する FS I/O 0 回で即座に `ConfinedReadError('PATH_NOT_ALLOWED')`** を返す。これにより「範囲外の実在／未存在／ディレクトリ／権限なし」のすべてが同一コード・同一メッセージ・同一 I/O 0 回となり、存在オラクルを構造的に排除する。
     - **Stage 3（許可ルート配下の逐次セグメント検証 — 実在祖先 `dev/ino` 包含＋未存在残余処理）**:
       1. Stage 2 で確定した `root` と相対セグメント列 `segments` を、`current = root.canonicalRoot` から下向きに 1 セグメントずつ `lstatSync(next, { bigint: true })` する。
       2. いずれかのセグメント（中間ディレクトリまたは最終成分）で `stat.isSymbolicLink()` が真なら、リンク先を解決せず即座に `ConfinedReadError('PATH_NOT_ALLOWED')`（ファイル symlink・中間ディレクトリ symlink・dangling symlink のすべてをリンク先 I/O 0 回で拒否）。
       3. 中間セグメントが通常ディレクトリでない（`!stat.isDirectory()`）場合: `ConfinedReadError('NOT_FOUND')`（または非ファイル種別として拒否）。
       4. セグメント走査中に `ENOENT`（未存在）または `ENOTDIR` が発生した場合: 直前の祖先までが `root.dev`/`root.ino` から連なる実在ディレクトリ（symlink なし）と確定済みであり、残余セグメントは許可ルート内に閉じているため、安全に `ConfinedReadError('NOT_FOUND')` を返す。
       5. 各実在祖先の `(dev, ino)` 鎖と最終成分の `(targetDev, targetIno)` を記録する。
     - **Stage 4（最終成分の `O_NOFOLLOW` open ＋ `fstat` `dev/ino` 照合 ＋ open 後再照合）**:
       1. 最終成分を `fs.openSync(targetPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` で開く（`ELOOP` → `PATH_NOT_ALLOWED`、`ENOENT` → `NOT_FOUND`）。
       2. `fstatSync(fd, { bigint: true })` で `!stat.isFile()`（ディレクトリ・FIFO・デバイス等）なら即 `closeSync(fd)` して `ConfinedReadError('NOT_REGULAR_FILE')`。
       3. `stat.dev !== targetDev || stat.ino !== targetIno` なら 1 バイトも読まずに `closeSync(fd)` して `ConfinedReadError('PATH_NOT_ALLOWED')`。
       4. open 後にも `targetPath` と祖先の実パス・`dev/ino` を再照合し、不一致なら 1 バイトも読まずに `closeSync(fd)` して `ConfinedReadError('PATH_NOT_ALLOWED')`。
       5. 検証済み `fd` からのみ本文を読み取り、`finally` で必ず `closeSync(fd)` する。
       6. 試験用に、Stage 3（事前照合）・`openSync`・`fstatSync`・open 後再照合の各境界に割り込める I/O 依存フック `ConfinedReaderHooks` を受け取れる構造にする。
   - **ディレクトリ列挙（`listConfinedDirectory`）**:
     `readdirSync(dir, { withFileTypes: true })` 前に Stage 1〜3 でディレクトリ自体を検証し、各エントリは `dirent.isSymbolicLink()` が真なら無条件スキップ（`statSync` による symlink 追従を禁止）。
   - **Windows 扱い**（`mcp-scope-family.md:126,191,228` 準拠）:
     同等のハンドルベース実体照合（`GetFinalPathNameByHandleW` + volume serial / file index 照合、junction・大文字小文字区別ディレクトリ・UNC・別ドライブ対応）が実機検証されるまでは、MCP 経由のワークフロー/設定読み取りを固定診断 `PATH_NOT_ALLOWED` で fail-closed 拒否する。

2. **`src/features/mcp/scope/workflowPolicy.ts`（ワークフロー・設定読み取り許可範囲ポリシー）**
   MCP から読み取りを許可する場所を、識別子種別・参照種別ごとに閉じた表として定義する。

| 識別子 / 参照種別 | 許可される実体ルート（すべて symlink 脱出不可） | 明示的に禁止するもの |
|---|---|---|
| **直接パス指定**（`/`, `./`, `../`, `~`, `.yaml`, `.yml`） | 選択・承認された `CheckedCwd`（`projectRoot`）の配下のみ（かつ `allowedProjectRoot` 内） | `projectRoot` 外の絶対パス、`..` による脱出、`~` 展開（ホーム配下全般）、`~/.takt/` 全体への直接パスアクセス |
| **名前指定**（裸の識別子・`category/name`、`..` や `/` 先頭を含まない） | 既存の優先順で解決される 3 層のみ: (1) `<projectRoot>/.takt/workflows/`、(2) `<globalConfigDir>/workflows/`、(3) 有効な `builtins/<lang>/workflows/`（`enable_builtin_workflows: false` や `disabled_builtins` 該当は除外） | 配布元ディレクトリ自体が外向き symlink の場合、`<globalConfigDir>` 直下の `config.yaml` 等 |
| **Scope Ref**（`@owner/repo/name`） | `<repertoireDir>/@<owner>/<repo>/workflows/` 配下のみ（`@<owner>`, `<repo>`, `workflows` のいずれも外向き symlink 不可） | `owner`/`repo`/`name` のトラバーサル、他パッケージや repertoire 外への symlink |
| **`workflow_call` の相対パス参照** | **呼び出し元ワークフローと同一の配布元ルート内**に限定（例: project 内ワークフロー → `projectRoot` 内、repertoire `@a/b` 内 → `@a/b/workflows` 内、builtin 内 → `builtins/<lang>/workflows` 内、user 内 → `<globalConfigDir>/workflows` 内） | 親ワークフローの配布元を跨ぐ相対パス（`../../...`）、絶対パス、`~` パスによる外部参照 |
| **`workflow_call` の名前 / Scope Ref 参照** | 上記「名前指定」「Scope Ref」の許可表を再適用（親が許可されていても、子・孫・並列 step・`callPath`・契約検証で開く子のすべてを個別に再承認） | 親の承認・キャッシュの流用 |
| **依存リソース（facet `.md`, step fragment, companion, provider-options, structured_output schema, facet-pool）** | 各リソース種別ごとの許可ルート集合（project の `.takt/...` / `projectRoot`、global の該当サブディレクトリ、builtin の該当サブディレクトリ、所属 repertoire パッケージの該当サブディレクトリ）内に厳格制限。特に `resource-resolver.ts:197-220` の `.md` パス解決にも同一の `ConfinedWorkflowReadPort` を強制し、`workflowDir` を起点とする `../` や絶対 `.md` パスによる脱出を封鎖する | 許可ルート外の `.md` / `.yaml` / `.json`、外向き symlink、`<globalConfigDir>` 全体への無制限アクセス |
| **`runtime.yaml` / `config.yaml`（ローダー内部読み取り含む）** | `<projectRoot>/.takt/{config,runtime}.yaml` および `<globalConfigDir>/{config,runtime}.yaml` の固定ファイル名のみ（`.takt/`・`<globalConfigDir>`・ファイル本体のいずれも外向き symlink 不可） | 任意パス指定の runtime/config ファイル（MCP 経由）、symlink による外部ファイル差し替え |

3. **`src/features/mcp/scope/readers.ts`（承認済み reader 群と確定公開型契約）**
   既存の `readLedger(target: Approved<'ledger'>)` に加え、以下の承認済み reader と戻り型を追加する。全 reader は I/O 開始前に `requireApproval(target, kind, purpose)` を呼び、**事前境界判定 → 検証済み `ConfigSnapshot` のバインド（`withConfigSnapshot`）→ `ConfinedWorkflowReadPort` 付きローダー実行 → 公開診断変換**の順で実行する。

   - **M1 / L2'（ローダー内部の config 読み取りと副次参照ファイルの封鎖）の具体的仕組み**:
     一次ソース確認により、`projectConfig.ts:83-84` (`loadProjectConfig`)・`globalConfigCore.ts:298-299,308-309` (`loadGlobalConfig`, `loadGlobalConfigTraceState`)・`resolveConfigValue.ts:132,406,417` (`resolveWorkflowConfigValue(s)`) は、いずれも `configSnapshot.ts` の `AsyncLocalStorage`（`getConfigSnapshot()` / `getProjectConfigSnapshot(projectDir)`）が存在するときは **FS に一切触れずスナップショットを返す**構造になっている。
     したがって以下 2 点を同時に実施することで、ローダー内部の config 読み取りと副次参照ファイルを漏れなく単一関所に収める:
     1. **`readApprovedConfigSnapshot` の新設と `readFile` ポート適用範囲（L2'）**: `confinedReader` で `<projectRoot>/.takt/config.yaml` と `<globalConfigDir>/config.yaml` のみ（固定ファイル名、symlink 拒否）を読み取り、検証済み本文から `ConfigSnapshot`（`project`, `global`, `projectTrace`, `globalTrace`）を構築する。`tracedConfigLoader.ts` / `projectConfig.ts` / `globalConfigCore.ts` に注入する `readFile` ポート（`confinedReader` ベース）は、`config.yaml` 本体だけでなく、設定ロード中に副次参照され得るファイル（`PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATHS` 関連を含む `provider-options` ファイルや `extends` / 外部参照ファイルすべて）に一律適用し、生 `readFileSync` / `existsSync` を残さない。範囲外・symlink の副次設定ファイルもリンク先 `read` 0 回で `CONFIG_PATH_NOT_ALLOWED` 拒否する。
     2. **事前境界判定の後に `readApprovedConfigSnapshot(configApproval)` 経由で `withConfigSnapshot` を必ずバインド（M1'）**:
        - `server.ts` の旧 `withWorkflowConfig`（生の `loadProjectConfig`/`loadGlobalConfig` 呼び出し）を廃止し、`readApprovedConfigSnapshot(configApproval)` に置換する。
        - `readApprovedWorkflow(workflowApproval, configApproval, input)` / `listApprovedWorkflows(workflowApproval, configApproval, input)` は、最初に `requireApproval(workflowApproval, 'workflow', purpose)` および `requireApproval(configApproval, 'config', APPROVAL_PURPOSE_GET)` を検証し、続いて直接パスの事前境界判定（Stage 0 + Stage 2: 範囲外なら **`readApprovedConfigSnapshot` を呼ばず config 読み取りを含め FS I/O 0 回で即拒否**）を済ませた上で、既存スナップショットが未バインドの場合に限り `readApprovedConfigSnapshot(configApproval)` を呼んで `withConfigSnapshot(snapshot, ...)` 内でローダーを実行する。
        - これにより、(a) 範囲外 `cwd` / 範囲外 `workflow` の拒否時は config 読み取り 0 回（`mcp-scope-family.md:254` red 14 と完全整合）、(b) 許可内ワークフローのロード時に発生する config スナップショット構築は 100% `'config'` 承認＋`readApprovedConfigSnapshot` を経由し、ローダー内部（`workflowFileLoader.ts:58-59,77`, `workflowResolver.ts:114,241,321`, `workflowLookupDirectories.ts:67,94,167`）の config 読み取りは 100% 検証済みスナップショットにヒットして symlink `.takt/config.yaml` / symlink グローバル `config.yaml` / 範囲外 `provider-options` ファイルが 1 バイトも読まれないことを保証する。

   - **M2'（承認ターゲットの運搬手段 — `src/features/mcp/scope/approval.ts` の一般化契約）**:
     既存の `ApprovalEntry`（`ledger?` のみ）および `ApprovalIssuer.issue(kind, purpose, ledger?)` を、既存 `ledger` 呼び出しと後方互換を保ったままワークフロー・config ターゲットへ一般化する。
     - `WorkflowApprovalTarget` / `ConfigApprovalTarget` を `approval.ts` で定義し、種別ごとのターゲット型写像 `ApprovalTargetMap` を導入する。
     - `ApprovalEntry` の `target?: LedgerApprovalTarget | WorkflowApprovalTarget | ConfigApprovalTarget` へ統一し、`ApprovalIssuer` の署名を `issue<K extends Kind>(kind: K, purpose: string, target?: ApprovalTargetMap[K]): Approved<K> | undefined` および `issueForTool<K extends Kind = Kind>(target?: ApprovalTargetMap[K]): Approved<K> | undefined` へ拡張する。
     - 既存の `ledgerTargetOf(entry)` に並列して、`workflowTargetOf(entry): WorkflowApprovalTarget`・`configTargetOf(entry): ConfigApprovalTarget` を `approval.ts` に追加する。
     - `CheckedCwd` は `assertCwdAllowedByMcpRoot` 等の単一境界チェック通過後にのみ `approval.ts` 経由でブランド付与し、生文字列からの型アサーションを禁止する（既存の `takt/mcp-approved-readers-only` で保護）。

```ts
// src/features/mcp/scope/approval.ts（M2' 追加・一般化署名）
export interface WorkflowApprovalTarget {
  readonly cwd: CheckedCwd;
  readonly allowedProjectRoot: CheckedCwd;
  readonly globalConfigDirectory: string;
}

export interface ConfigApprovalTarget {
  readonly cwd: CheckedCwd;
  readonly allowedProjectRoot: CheckedCwd;
  readonly globalConfigDirectory: string;
}

export interface ApprovalTargetMap {
  readonly ledger: LedgerApprovalTarget;
  readonly workflow: WorkflowApprovalTarget;
  readonly config: ConfigApprovalTarget;
  readonly question: undefined;
  readonly questionStore: undefined;
  readonly project: undefined;
  readonly proposal: undefined;
}

export interface ApprovalIssuer {
  issue<K extends Kind>(kind: K, purpose: string, target?: ApprovalTargetMap[K]): Approved<K> | undefined;
  issueForTool<K extends Kind = Kind>(target?: ApprovalTargetMap[K]): Approved<K> | undefined;
}

export function ledgerTargetOf(entry: ApprovalEntry): LedgerApprovalTarget;
export function workflowTargetOf(entry: ApprovalEntry): WorkflowApprovalTarget;
export function configTargetOf(entry: ApprovalEntry): ConfigApprovalTarget;
```

```ts
// src/features/mcp/scope/readers.ts（公開型・関数署名）
import type { WorkflowRule, WorkflowStep, SystemStepWait, SystemStepInput, SystemStepEffect } from '../../../core/models/workflow-types.js';
import type { ManagerRuntimeAssignment } from '../../manager/runtimeAssignmentSelection.js';
import type { Approved, ConfigApprovalTarget, WorkflowApprovalTarget } from './approval.js';
import type { ConfigSnapshot } from '../../../infra/config/configSnapshot.js';

export type ApprovedWorkflowSource = 'project' | 'user' | 'repertoire' | 'builtin';

export type ApprovedWorkflowCallSummary =
  | {
      readonly name: string;
      /**
       * project 由来: 許可済み projectRoot 内の正規化実パス（canonicalFilePath）。
       * user / repertoire / builtin 由来: 論理プレフィックス相対表現
       * (`user:<rel>` / `repertoire:@<owner>/<repo>/<rel>` / `builtin:<lang>/<rel>`)。
       * ホストのホームディレクトリ・インストール先絶対パスは返さない。
       */
      readonly path: string;
      readonly getInput: {
        readonly cwd: string;
        readonly workflow: string;
        readonly callPath: readonly number[];
      };
    }
  | {
      readonly call: string;
      /** scope/publicDiagnostics.ts で変換済みの固定公開エラー文言（抜粋ゼロ） */
      readonly error: string;
    };

export interface ApprovedWorkflowStepSummary {
  readonly name: string;
  readonly description?: string;
  readonly kind: NonNullable<WorkflowStep['kind']>;
  readonly wait?: SystemStepWait;
  readonly system_inputs?: readonly SystemStepInput[];
  readonly effects?: readonly SystemStepEffect[];
  readonly rules?: readonly WorkflowRule[];
  readonly workflow_call?: ApprovedWorkflowCallSummary;
}

export interface ApprovedWorkflowReadResult {
  readonly name: string;
  readonly source: ApprovedWorkflowSource;
  /** ApprovedWorkflowCallSummary['path'] と同一の公開パス契約 */
  readonly path: string;
  readonly description?: string;
  readonly initialStep: string;
  readonly steps: readonly ApprovedWorkflowStepSummary[];
}

export interface ApprovedWorkflowSummary {
  readonly name: string;
  readonly description?: string;
  readonly usageDescription?: string;
}

export type { ConfigApprovalTarget, WorkflowApprovalTarget };

// 1. 単一ワークフロー取得（takt_get_workflow / takt_enqueue_goal_task: workflow='get' + config='get'）
export function readApprovedWorkflow(
  target: Approved<'workflow'>,
  configApproval: Approved<'config'>,
  input: {
    readonly identifier: string;
    readonly callPath?: readonly number[];
  },
): ApprovedWorkflowReadResult;

// 2. ワークフロー一覧取得（takt_list_workflows: workflow='list' + config='get'）
export function listApprovedWorkflows(
  target: Approved<'workflow'>,
  configApproval: Approved<'config'>,
  input: {
    readonly configuredNames?: readonly { readonly name: string; readonly usageDescription?: string }[];
  },
): readonly ApprovedWorkflowSummary[];

// 3. runtime.yaml 割り当て一覧取得（takt_list_runtime_assignments / requeue / retry / enqueue: config='list'）
export function readApprovedRuntimeAssignments(
  target: Approved<'config'>,
  input: {
    readonly configuredNames: readonly { readonly name: string; readonly usageDescription?: string }[];
  },
): readonly ManagerRuntimeAssignment[];

// 4. 検証済み設定スナップショット構築（withConfigSnapshot 用: config='get'）
export function readApprovedConfigSnapshot(
  target: Approved<'config'>,
): ConfigSnapshot;
```

   - **M1'（登録アダプター `server.ts:operation` の承認併発マトリクス）**:
     `docs/design/mcp-scope-family.md:242`（「同じ呼出しで別用途の承認を併せて発行できる」）および `:252`（reader は承認を発行しない）に従い、`server.ts` の登録アダプターが `assertCwdAllowedByMcpRoot` 通過後に必要な承認をすべて同一 `requestId` で併発する。

| MCP ツール | ツール既定承認（`issueForTool`） | 併発する追加承認（`issuer.issue`） | 消費する承認済み reader と要求 `(kind, purpose)` |
|---|---|---|---|
| `takt_get_workflow` | `('workflow', 'get', workflowTarget)` | `('config', 'get', configTarget)` | `readApprovedWorkflow` (`workflow`/`get` + `config`/`get`) → 内部で `readApprovedConfigSnapshot` (`config`/`get`) |
| `takt_list_workflows` | `('workflow', 'list', workflowTarget)` | `('config', 'get', configTarget)` | `listApprovedWorkflows` (`workflow`/`list` + `config`/`get`) → 内部で `readApprovedConfigSnapshot` (`config`/`get`) |
| `takt_list_runtime_assignments` | `('config', 'list', configTarget)` | `('config', 'get', configTarget)` | `readApprovedConfigSnapshot` (`config`/`get`)、`readApprovedRuntimeAssignments` (`config`/`list`) |
| `takt_enqueue_goal_task` | `('project', 'mutate')` | `('workflow', 'get', workflowTarget)`, `('config', 'get', configTarget)`, `('config', 'list', configTarget)` | `readApprovedConfigSnapshot` (`config`/`get`)、`readApprovedWorkflow` (`workflow`/`get` + `config`/`get`)、`readApprovedRuntimeAssignments` (`config`/`list`) |
| `takt_requeue_goal_task` | `('project', 'mutate')` | `('config', 'get', configTarget)`, `('config', 'list', configTarget)` | `readApprovedConfigSnapshot` (`config`/`get`)、`readApprovedRuntimeAssignments` (`config`/`list`) |
| `takt_retry_goal_task` | `('project', 'mutate')` | `('config', 'get', configTarget)`, `('config', 'list', configTarget)` | `readApprovedConfigSnapshot` (`config`/`get`)、`readApprovedRuntimeAssignments` (`config`/`list`) |

4. **ローダー層への `WorkflowReadPort` 注入（`src/infra/config/loaders/`）**
   - 対象 11+ モジュール（`workflowResolver.ts`, `workflowFileLoader.ts`, `workflowCallResolver.ts`, `workflowCallContractValidator.ts`, `workflowDiscovery.ts`, `workflowLookupDirectories.ts`, `resource-resolver.ts`, `workflowStepFragmentResolver.ts`, `companionDefinitionLoader.ts`, `workflowProviderOptionsResolver.ts`, `workflowStructuredOutputResolver.ts`, `facetPoolResourceResolver.ts`）および `runtime-provider/loader.ts`・`traced/tracedConfigLoader.ts`・`project/projectConfig.ts`・`global/globalConfigCore.ts` が、省略可能な読み取りポート `WorkflowReadPort`（`readFile`, `listDir`, `resolveCandidate`, `assertPathAllowed`）を受け取れるようにする。
   - **config / provider-options 副次読み取りの完全被覆（L2'）**: `tracedConfigLoader.ts` 等へ注入された `readFile` ポートは、`config.yaml` 本体だけでなく `provider-options` ファイルや `extends` 等の副次参照ファイルすべてに適用する。
   - **CLI 後方互換**: `WorkflowReadPort` 引数はすべて省略可能とし、未指定時は従来のデフォルト実装（CLI 挙動）を使用する。MCP の `scope/readers.ts` からは **`confinedReader.ts` + `workflowPolicy.ts` で構築した制約付きポートを必ず注入**する。
   - ロード済みキャッシュが存在しても、承認と境界検証をスキップしない。

---

## 4. 公開 API 契約・不変条件・エラー契約

### 4.1 公開 API 契約（`takt_get_workflow` / `takt_list_workflows` / `takt_enqueue_goal_task`）

- **入力スキーマ**: 既存の `getWorkflowInputSchema`（`cwd`, `workflow`, `callPath`, `limit`, `offset`）および `takt_list_workflows` / `takt_enqueue_goal_task` の入力形は破壊しない。
- **応答の `path` フィールド確定契約（`workflowOperations.ts:23,53`）**:
  - `source === 'project'`（`projectRoot` 内）: 許可ルート内と検証済みの正規化実パス（`canonicalFilePath`）を返す（既存テスト `src/__tests__/mcp-entrypoint.test.ts:2257` の `path: join(nested, 'child.yaml')` と完全互換）。
  - `source === 'user'`: `user:<posix-relative-path>`（`<globalConfigDir>/workflows/` 基準）。ホストのホームディレクトリ実パス（`/Users/...` 等）は返さない。
  - `source === 'repertoire'`: `repertoire:@<owner>/<repo>/<posix-relative-path>`（`<repertoireDir>/@<owner>/<repo>/workflows/` 基準）。ホーム実パスは返さない。
  - `source === 'builtin'`: `builtin:<lang>/<posix-relative-path>`（`builtins/<lang>/workflows/` 基準）。インストール先実パスは返さない。
  - **拒否時**: `path` フィールドは一切返さない。
- **拒否時の副作用ゼロ**:
  - 許可範囲外の `cwd` または `workflow` で拒否された場合、`readApprovedConfigSnapshot`（`withConfigSnapshot`）、`ensureManagerRun`（`autoRun`）、範囲外ファイルへの `existsSync`/`stat`/`lstat`/`open`/`read`/`parse` はすべて **0 回**。

### 4.2 不変条件（Invariants）

1. **Pre-Open Gate**: いかなる MCP ツールも、`requireApproval` および許可ルート集合との照合を通過する前に、候補ファイルの `open` / `readFile` / `parseYaml` / `Zod.parse` を 1 回も実行しない。
2. **Transitive Containment**: 親ワークフローが許可内であっても、`validateWorkflowCallContracts`・`callPath`・`workflowCallSummary`・並列 sub-step・facet・step fragment・companion・provider-options・structured_output schema・facet-pool・**ローダー内部の project/global config 読み取り**の**すべて**が同一の関所を通過し、1 つでも範囲外なら読み取りを拒否する。
3. **No Existence Oracle**: 許可範囲外のパスに対しては、対象ファイルが存在する／存在しない／ディレクトリである／権限がない、のいずれであっても **対象パスに対する FS I/O 0 回**で **同一の拒否エラーコード・メッセージ**（`WORKFLOW_PATH_NOT_ALLOWED`）を返す（境界判定より先に `existsSync` / `stat` / `lstat` を呼ばない）。
4. **No Source/Schema Excerpt Leakage**: 許可範囲内のファイルであっても、YAML 構文エラー・Zod スキーマエラー・JSON パースエラー・`workflowCallSummary` の部分エラー・`runtime.yaml` エラー・`config.yaml` エラーのいずれにも、**元の行のテキスト（ソース抜粋）**・キー名・値抜粋・ホスト絶対パスを含めない（YAML 構文エラーに含めてよいのは診断コード、**数値の行番号・列番号**、固定英語サマリのみ）。
5. **Single-Use Request-Scoped Capability**: 偽造・失効・別要求・別種別（`Kind`）・別用途（`ApprovalPurpose`）の `Approved<K>` は FS I/O 開始前に拒否される。

### 4.3 エラー契約（閉じた公開診断コード）

`scope/publicDiagnostics.ts` で内部例外を閉じた公開エラー形式へ変換し、`errorResult`・`workflowCallSummary.error`・`listTaktRuntimeAssignments` のすべてに適用する。

| 内部原因 | 公開エラーコード / 形式（固定文言・抜粋ゼロ） | 補足 |
|---|---|---|
| 許可範囲外のパス / symlink 脱出 / `~`・`..` 脱出 / Windows 未対応拒否 | `WORKFLOW_PATH_NOT_ALLOWED`: `Workflow path is outside the allowed read scope` | 存在有無・絶対パス・リンク先パスを一切含めない |
| 許可範囲内での未存在 | `WORKFLOW_NOT_FOUND`: `Workflow not found` | Stage 2〜3 で範囲内と確定した後にのみ返す |
| 通常ファイル以外（ディレクトリ・FIFO・デバイス等） | `WORKFLOW_NOT_REGULAR_FILE`: `Workflow target is not a regular file` | `fstat` 判定後、本文を読まずに返す |
| YAML 構文エラー（許可範囲内） | `WORKFLOW_YAML_INVALID`: `Invalid workflow YAML (<CODE> at line <L>, column <C>: <static summary>)` | `YamlDiagnosticError` の `code`・**数値の行番号 `<L>`・列番号 `<C>`**・固定英語 summary のみ使用（元の行のテキストは含めない、`src/shared/utils/yaml.ts` の契約を継承） |
| Zod スキーマ検証失敗（許可範囲内） | `WORKFLOW_SCHEMA_INVALID`: `Workflow definition failed schema validation` | `ZodError.message`・`z.prettifyError`・キー名・値抜粋を一切露出させない |
| `workflow_call` 子の解決・境界・契約失敗（`workflowCallSummary` 内） | `{ call: step.call, error: <上記いずれかの固定公開メッセージ> }` | 子の部分エラーにも親と同一の公開診断変換を適用 |
| `runtime.yaml` / `config.yaml` 構文 / スキーマ / 境界失敗 | `RUNTIME_CONFIG_INVALID` / `CONFIG_PATH_NOT_ALLOWED`（固定文言、YAML はコード・数値の行番号・列番号のみ） | `runtime-provider/loader.ts:61` の `z.prettifyError` や config の Zod 詳細をそのまま返さない |
| 承認トークン不正（偽造・失効・別要求・別種別・別用途） | `APPROVAL_INVALID`: `Approval verification failed` | FS I/O 開始前に拒否 |

---

## 5. 境界・敵対的入力マトリクスおよび影響範囲（Blast Radius）

### 5.1 影響範囲定量評価と CLI 正系回帰の受け入れ基準

`origin/integration/takt-mcp`（`7f2b56e99`）全量を一次ソース走査した結果、新ポリシー（特に `workflow_call` の相対/絶対/`~` 制限）および `WorkflowReadPort` 注入の影響範囲は以下のとおり確定した。

| 対象 | 一次ソース走査結果（`7f2b56e99`） | PR-5 での影響と扱い |
|---|---|---|
| **`builtins/` 全ワークフロー・ステップ** | `call:` 指定 90 箇所以上の全件が名前参照（`development-core`, `peer-review`, `final-gate` 等）またはパラメータ補間（`call:` 空値）。絶対パス・`~`・`../` は **0 件** | 影響 0 件（全件そのまま動作） |
| **`src/__tests__/` のパス指定 `workflow_call`** | 合計 37 箇所。うち **35 箇所**は同一ディレクトリまたは配下への相対パス（`./child.yaml`, `./nested/child.yaml`, `./.takt/workflows/tell-child.yaml` 等）。残り **2 箇所**は (1) `engine-workflow-call-resolution.test.ts:811`（`call: '~/.takt/workflows/...'`、CLI/エンジン単体テスト）と (2) `workflow-doctor.test.ts:2373`（`call: ../../secret.txt`、脱出拒否テスト） | 35 箇所は新ポリシー下でもそのまま継続成功。`engine-workflow-call-resolution.test.ts:811` は CLI デフォルトポート維持により無影響。`workflow-doctor.test.ts:2373` も無影響 |
| **外部ユーザー独自ワークフロー（MCP 経由）** | `.takt/workflows/` 内で `workflow_call.call` に絶対パス・`~`・`projectRoot` 外への `../` を使う構成 | セキュリティ上の意図した変更として MCP 経由のみ `WORKFLOW_PATH_NOT_ALLOWED` で拒否（代替: 名前参照または `@owner/repo/name` Scope Ref）。`projectRoot` 内に留まる相対パス（例: `../shared/child.yaml`）は同一配布元ルート内として継続許可 |
| **CLI 正系回帰ゲート（`WorkflowReadPort` 注入）** | ローダー層 11+ ファイルへ省略可能な `WorkflowReadPort` を追加 | 既存テスト群（`workflowLoader.test.ts`, `workflowCallResolver.test.ts`, `engine-workflow-call-resolution.test.ts`, `workflow-inspect.test.ts`, `workflow-doctor.test.ts`, `mcp-workflow.test.ts`, `mcp-entrypoint.test.ts`）がすべて緑を維持することを DS41F 実装の必須受け入れ基準とする |

### 5.2 境界・敵対的入力マトリクス

| カテゴリ | 具体的な入力例 | 期待挙動（固定契約） |
|---|---|---|
| **絶対パス（範囲外）** | `/outside/valid.yaml`, `/outside/broken.yaml`, `/outside/config.yaml`, `/etc/passwd` | 対象パスへの FS I/O（`existsSync`/`lstat`/`open`/`read`/`parse`）0 回で `WORKFLOW_PATH_NOT_ALLOWED` |
| **相対パス `..` 脱出** | `../outside.yaml`, `.takt/workflows/../../../outside.yaml`, `sub/../../outside.yaml` | 対象パスへの FS I/O 0 回で `WORKFLOW_PATH_NOT_ALLOWED` |
| **ホーム展開 `~`** | `~/outside.yaml`, `~/.takt/config.yaml`, `~/.ssh/id_rsa`, `~otheruser/x.yaml` | 直接パスとしては FS I/O 0 回で `WORKFLOW_PATH_NOT_ALLOWED`（`~/.takt/workflows/` 配下は名前指定でのみ許可） |
| **シンボリックリンク（ファイル）** | `<project>/.takt/workflows/evil.yaml -> /outside/secret.yaml` | Stage 3 `lstat` / Stage 4 `O_NOFOLLOW` で拒否。リンク先参照・本文 `read` 0 回で `WORKFLOW_PATH_NOT_ALLOWED` |
| **シンボリックリンク（中間ディレクトリ）** | `<project>/.takt/workflows/cat -> /outside/dir` 配下の `cat/wf.yaml` | Stage 3 セグメント走査で拒否。リンク先 `readdir`/`open`/`read` 0 回 |
| **シンボリックリンク（配布元ルート自体）** | `<project>/.takt/workflows -> /outside/workflows`、`~/.takt/workflows -> /outside`、`~/.takt/repertoire/@o/r/workflows -> /outside` | Stage 1 ルート検証で拒否。`isPathSafe` のような symlink 先追従を禁止 |
| **シンボリックリンク（config / runtime）** | `<project>/.takt/config.yaml -> /outside/secret.yaml`、`~/.takt/config.yaml -> /outside/secret.yaml`、`<project>/.takt/runtime.yaml -> /outside/secret.yaml` | ワークフロー読取時（ローダー内部 config 参照含む）および runtime 読取時のすべてでリンク先本文 `read` 0 回、`CONFIG_PATH_NOT_ALLOWED` |
| **壊れた symlink（dangling）** | `<project>/.takt/workflows/dangling.yaml -> /outside/missing.yaml` | 存在オラクルを許さず `WORKFLOW_PATH_NOT_ALLOWED`（`WORKFLOW_NOT_FOUND` にしない） |
| **プレフィックス衝突** | 許可ルート `/tmp/repoA` に対して `/tmp/repoA-other/wf.yaml` | Stage 2 `path.relative` 判定により対象への FS I/O 0 回で `WORKFLOW_PATH_NOT_ALLOWED`（`..foo.yaml` のような正当なファイル名は誤拒否しない） |
| **未存在パス（範囲外 vs 範囲内）** | `/outside/does-not-exist.yaml` vs `<project>/.takt/workflows/missing.yaml` | 範囲外は Stage 2 で FS I/O 0 回のまま `WORKFLOW_PATH_NOT_ALLOWED`、範囲内は Stage 3 で実在祖先検証後に `WORKFLOW_NOT_FOUND` |
| **大文字・小文字（ケース差）** | macOS APFS（非区別）上の `/tmp/RepoA/...`、Linux（区別）上の大文字小文字違い、Windows の大文字小文字区別ディレクトリ・別ドライブ・UNC・junction（#262） | POSIX は Stage 2 ルート長プレフィックス `dev/ino` 照合＋Stage 3/4 `dev/ino` 同一性で判定し、未存在ファイルに触れない。Windows は専用実体照合の実機検証まで fail-closed 拒否 |
| **特殊ファイル** | 許可内にあるディレクトリ（`foo.yaml/`）、名前付きパイプ（FIFO）、デバイスファイル | `O_NONBLOCK` + `fstat().isFile()` でブロックせず拒否（`WORKFLOW_NOT_REGULAR_FILE`） |
| **制御文字・NUL・改行** | `valid.yaml\0.txt`, `wf\r`, `""`, `"   "` | Stage 0 で FS I/O 0 回のまま即拒否 |
| **`workflow_call` 経由脱出** | 許可内親ワークフローに `call: /outside/child.yaml`, `call: ../../../outside.yaml`, `call: ~/outside.yaml`, 並列 step 内の `workflow_call`, `callPath: [0, 1]` | 親の契約検証・`callPath` 展開・`workflowCallSummary` のすべてで範囲外子を FS I/O 0 回で拒否 |
| **依存リソース経由脱出** | 許可内ワークフロー内の `instruction: /outside/x.md`, `policy: ../../../x.md`, `persona: /outside/p.md`, `provider_options.extends: ../../x.yaml`, `structured_output.schema_ref` symlink | すべての依存リソース読み取りが `ConfinedWorkflowReadPort` を通り、範囲外を FS I/O 0 回で拒否 |
| **`takt_list_workflows` / `manager.workflows`** | `.takt/workflows/link.yaml -> /outside/wf.yaml`、`.takt/config.yaml` に `manager.workflows: ["/outside/wf.yaml"]` | `listConfinedDirectory` が symlink エントリをスキップしてリンク先を読まない。`manager.workflows` の範囲外指定を拒否 |
| **TOCTOU（stat〜open 間の差し替え）** | 検証直後に最終ファイルを外部への symlink へ差し替え | `O_NOFOLLOW` + `fstat` `dev/ino` 照合 + open 後再照合により、差し替え後の fd から本文 `read` 0 回で `close` して拒否（※任意の親ディレクトリを同時改名する攻撃は `mcp-scope-family.md:126` と同じく対象外） |

---

## 6. 関所迂回の機械検知（ESLint・型・契約テスト）

### 6.1 ESLint 規則の拡張（`scripts/mcp-approved-readers-lint-rules.mjs`）

現状の `takt/mcp-approved-readers-only` は `LEDGER_MODULE`（`workspaceRegistry.ts`）と `FS_MODULES` のみ監視している。PR-5 ではこれを**保護対象テーブル `PROTECTED_READER_TARGETS`** へ一般化し、文字列フォールバックと TypeChecker 追跡の両経路を整理する。

1. **保護対象テーブル `PROTECTED_READER_TARGETS` の定義**:

| グループ ID | 定義元モジュール集合（リポジトリ相対 `.ts`） | 禁止シンボル集合 | 診断メッセージ ID |
|---|---|---|---|
| `ledger`（既存） | `src/infra/config/global/workspaceRegistry.ts` | `readWorkspaceRegistry`, `readWorkspace`, `findWorkspaceForRepository` | `ledgerImport`, `ledgerCall`, `ledgerDynamicImport` |
| `workflow`（新規） | `src/infra/config/loaders/workflowResolver.ts`, `workflowFileLoader.ts`, `workflowResolvedLoader.ts`, `workflowCallResolver.ts`, `workflowLoader.ts`, `workflowDiscovery.ts` | `loadWorkflowByIdentifier`, `loadWorkflowByIdentifierForWorkflowCall`, `loadWorkflow`, `listWorkflows`, `listWorkflowEntries`, `loadAllWorkflows`, `loadAllWorkflowsWithSources`, `loadWorkflowFromFile`, `loadWorkflowFromFileForDiscovery`, `loadWorkflowFileWithResolutionOptions`, `resolveWorkflowCallTarget`, `getBuiltinWorkflow` | `workflowImport`, `workflowCall`, `workflowDynamicImport` |
| `runtimeConfig`（新規） | `src/infra/config/runtime-provider/loader.ts`, `src/infra/config/runtime-provider/invocation.ts` | `loadRuntimeProviderFileAt`, `resolveRuntimeProviderFile`, `resolveRuntimeProviderFileWithOrigins`, `resolveInvocationRuntimeProviderFileWithOrigins` | `runtimeConfigImport`, `runtimeConfigCall`, `runtimeConfigDynamicImport` |
| `configSnapshot`（新規） | `src/infra/config/project/projectConfig.ts`, `src/infra/config/global/globalConfig.ts`, `src/infra/config/global/globalConfigCore.ts` | `loadProjectConfig`, `loadProjectConfigTraceState`, `loadGlobalConfig`, `loadGlobalConfigTraceState` | `configImport`, `configCall`, `configDynamicImport` |

2. **barrel・再 export・別名追跡アルゴリズム（TypeChecker 優先＋静的チェーンフォールバック）**:
   - **直接 import / 名前空間・既定 `MemberExpression` / 動的 `import()`**: `resolveCallee(context, source)` が対象グループのモジュール集合に含まれるかで即判定。
   - **barrel（`src/infra/config/index.ts`, `src/infra/config/loaders/workflowLoader.ts`）および任意中継ファイル経由の別名・多段再 export**:
     1. **TypeChecker 経路（主経路）**: `context.sourceCode.parserServices?.program?.getTypeChecker()` が利用可能な場合、`checker.getAliasedSymbol(symbol)` で最終宣言元のファイルパスとシンボル名を取得し、`PROTECTED_READER_TARGETS` と照合する（`export * from '...'`・名前変更・多段中継を確実に解決）。
     2. **静的チェーンフォールバック（TypeChecker なし環境用）**: 既存の `reexportedLedgerName` を一般化し、`export { A as B } from '...'`・`export { A } from '...'`・`export * from '...'` を最大 4 段まで追跡して `PROTECTED_READER_TARGETS` と照合する。
3. **allowlist（`scripts/mcp-approved-readers-allowlist.mjs`）の具体的遷移**:
   - **新規追加する正規辺（関所内部のみ）**:
     - `src/features/mcp/scope/confinedReader.ts` → `node:fs`（`openSync`, `fstatSync`, `lstatSync`, `readSync`, `closeSync`, `realpathSync`, `readdirSync`）
     - `src/features/mcp/scope/readers.ts` → ポート注入対応済みの `workflowResolver.ts` / `workflowCallResolver.ts` / `runtime-provider/loader.ts` / `runtime-provider/invocation.ts` / `project/projectConfig.ts` / `global/globalConfig.ts` / `global/globalConfigCore.ts`
   - **PR-5 で allowlist へ入れず即座に移行・禁止（0 件化）する MCP 辺**:
     - `src/features/mcp/workflowOperations.ts` の `loadWorkflowByIdentifier`, `resolveWorkflowCallTarget`
     - `src/features/mcp/goalOperations.ts` の `listWorkflows`, `loadWorkflowByIdentifier`
     - `src/features/mcp/server.ts` の `loadProjectConfig`, `loadProjectConfigTraceState`, `loadGlobalConfig`, `loadGlobalConfigTraceState`（`server.ts` 既存の `node:fs` `realpathSync` 辺は PR-2 起動根固定の範囲として維持・明示区別）
   - **非 MCP 既存辺の扱い**:
     - `src/features/manager/workflowSelection.ts`・`runtimeAssignmentSelection.ts`・`conversationPlan.ts` や CLI コマンド群に既存呼び出しが残る場合は、`mcp-approved-readers-allowlist.mjs` に `{ caller, callee, symbol }` の完全一致で列挙し（ディレクトリ例外は作らない）、MCP（`src/features/mcp/**`）からは `scope/readers.ts` のみを呼ぶ。
4. **負例・正例 fixture（`src/__tests__/fixtures/mcp-scope-lint/`）の追加一覧**:
   - `direct-workflow-import.ts`（`workflowResolver.ts` から `loadWorkflowByIdentifier` 直接 import → 診断）
   - `barrel-workflow-import.ts`（`src/infra/config/index.ts` barrel から `loadWorkflowByIdentifier` / `listWorkflows` import → 診断）
   - `reexport-workflow-alias-call.ts` + `reexport-workflow-alias-source.ts`（別名再 export 経由呼び出し → 診断）
   - `dynamic-import-workflow.ts`（動的 `import()` で `workflowResolver.ts` → 診断）
   - `direct-runtime-config-import.ts`（`runtime-provider/loader.ts` / `projectConfig.ts` 直接 import → 診断）
   - `approved-workflow-reader.ts`（正例: `scope/readers.ts` の `readApprovedWorkflow` / `listApprovedWorkflows` / `readApprovedRuntimeAssignments` / `readApprovedConfigSnapshot` のみ → 診断 0 件）

### 6.2 TypeScript 型レベル契約（`ts.createProgram` 負例テスト）

`src/__tests__/mcp-scope-types.integration.test.ts` と同じ手法（仮想ソース + `ts.createProgram`）で、引数型・戻り型契約・承認ターゲット運搬型（M2'）を light IT でコンパイル検証する。

| ケース | 検証コード（最終行） | 期待診断 |
|---|---|---|
| 正例 1（workflow 取得） | `export const r1: ApprovedWorkflowReadResult = readApprovedWorkflow(workflowApproval, configApproval, { identifier: 'default' });` | 診断 0 件 |
| 正例 2（workflow 一覧） | `export const r2: readonly ApprovedWorkflowSummary[] = listApprovedWorkflows(workflowApproval, configApproval, {});` | 診断 0 件 |
| 正例 3（runtime 割り当て） | `export const r3: readonly ManagerRuntimeAssignment[] = readApprovedRuntimeAssignments(configApproval, { configuredNames: [] });` | 診断 0 件 |
| 正例 4（config スナップショット） | `export const r4: ConfigSnapshot = readApprovedConfigSnapshot(configApproval);` | 診断 0 件 |
| 正例 5（ターゲット運搬型 M2'） | `export const r5: Approved<'workflow'> \| undefined = issuer.issue('workflow', 'get', workflowTarget);` / `issuer.issue('config', 'get', configTarget)` | 診断 0 件 |
| 負例 1（`CheckedCwd` 誤用） | `export const e1 = readApprovedWorkflow(checkedCwd, configApproval, { identifier: 'default' });` | 呼び出し行で `TS2345` |
| 負例 2（異種 `Kind` — 第 1 引数） | `export const e2 = readApprovedWorkflow(ledgerApproval, configApproval, { identifier: 'default' });` | 呼び出し行で `TS2345` |
| 負例 3（異種 `Kind` — 第 2 引数 config 承認） | `export const e3 = readApprovedWorkflow(workflowApproval, ledgerApproval, { identifier: 'default' });` | 呼び出し行で `TS2345` |
| 負例 4（承認省略） | `export const e4 = readApprovedWorkflow(workflowApproval, { identifier: 'default' });` | 呼び出し行で `TS2554` |

### 6.3 実行時契約テスト（「I/O 0 回」の厳密定義と承認消費の検証）

- **「I/O 0 回」の厳密定義（`src/__tests__/helpers/mcp-scope-fs-probe.ts` 基準、`docs/design/mcp-scope-family.md:148` 準拠、L1' 整合）**:
  1. **範囲外パス（`/outside/*`, `../`, `~/`, `/tmp/repoA-other/*`）および偽造/失効/異種/異用途承認**:
     対象パス（候補ファイル本体・未存在サブディレクトリ）に対する `existsSync` / `stat` / `statSync` / `lstat` / `lstatSync` / `realpath` / `realpathSync` / `open` / `openSync` / `read` / `readSync` / `readFile` / `readFileSync` / `readdir` / `readdirSync` / `parseYaml` / `Zod.parse` の**すべてが 0 回**。
     ただし、Stage 2 手順 4（POSIX 大文字小文字非区別 FS におけるルート表記ゆれ照合）で許可ルートと同じ深さの先頭プレフィックスに対してのみ実行する `lstatSync(rootDepthPrefix, { bigint: true })` は候補ファイル本体や未存在サブディレクトリに触れないため、本計測の対象外（候補ファイルおよび未存在サブディレクトリへの I/O のみを計測対象とする）と明記する。
  2. **許可ルート内に置かれた外向き symlink・dangling symlink・FIFO・TOCTOU 差し替え**:
     許可ルート内のセグメント検証としての `lstatSync` および最終成分の `openSync(O_NOFOLLOW | O_NONBLOCK)` までは到達し得るが、**symlink 参照先パスへの `stat`/`lstat`/`realpath`/`open`、本文 `read`/`readSync`/`readFile`/`readFileSync`、`parseYaml`、`Zod.parse` は厳密に 0 回**。
- **承認発行と消費の 3 点検証（`docs/design/mcp-scope-family.md:252` 準拠: 専用 reader イベントは追加しない）**:
  `observeApproval` は発行側のみを同期通知する設計であり、発行観測だけでは「handler が承認を破棄して生ローダーを読む」退行を単独で検知できない。そのため以下 3 点を組み合わせて迂回を完全に塞ぐ:
  1. **発行観測（`options.observeApproval`）**: `takt_get_workflow`・`takt_list_workflows`・`takt_enqueue_goal_task`・`takt_list_runtime_assignments`・`takt_requeue_goal_task`・`takt_retry_goal_task` で §3.2 (3) の併発マトリクスと一致する `kind`・`purpose`・同一 `requestId` の発行を観測（特に `takt_get_workflow` 正例での `workflow`/`get` + `config`/`get` 併発、および `takt_requeue_goal_task` / `takt_retry_goal_task` での `config`/`list` + `config`/`get` 併発を検証）。
  2. **reader 側の承認消費負例テスト**: `readApprovedWorkflow` / `listApprovedWorkflows` / `readApprovedRuntimeAssignments` / `readApprovedConfigSnapshot` に対し、偽造（空オブジェクト・スプレッドコピー・JSON コピー）・失効済み・別要求・異種 `Kind`・異用途 `purpose`（例: `list` 承認を `readApprovedWorkflow` へ渡す、`list` 承認を `readApprovedConfigSnapshot` へ渡す、`get` 承認を `readApprovedRuntimeAssignments` へ渡す）を直接渡し、FS I/O 0 回で `APPROVAL_INVALID` が送出されることを検証。
  3. **正例での `confinedReader` 通過観測（`fsProbe`）**: `takt_get_workflow` 実行時の `fsProbe` 記録に、対象ワークフローに対する `openSync`（`O_NOFOLLOW`）+ `fstatSync` が含まれ、かつ生 `readFileSync` が 0 回であることを確認（もし handler が `readApprovedWorkflow` を迂回して生ローダーを呼べば、`fsProbe` 上の生 `readFileSync` および ESLint 違反の両方で即検知される）。

---

## 7. 固定回帰テスト観点（PR-5 実装時の受け入れゲート）

すべてのテストは一時 `HOME`・一時 `TAKT_CONFIG_DIR`・一時 Git repo・`GIT_ALLOW_PROTOCOL=file` で完全隔離し、実共有 TAKT・daemon・外部 provider に接続しない。診断確認用の印は実行時に文字列連結で生成する。

| # | テスト種別 | 検証観点 | 感度確認（外すと赤くなる本番箇所） |
|---|---|---|---|
| 1 | Light IT (`takt_get_workflow` 範囲外 & 存在オラクル) | `toolSet: 'all'` / `'manager'` の両方で、範囲外の有効 YAML・壊れた YAML・`config.yaml` 形式 YAML・**未存在ファイル**・プレフィックス衝突（`/tmp/repoA-other/wf.yaml`）を絶対パス / `../` / `~/` で渡した場合、全件同一の `WORKFLOW_PATH_NOT_ALLOWED` かつ対象パスへの全 FS I/O（`existsSync`/`lstat`/`open`/`read`）・config snapshot・`parse` が 0 回 | `confinedReader.ts` Stage 2 の `path.relative` 論理包含プレフィルタ、`workflowPolicy.ts` |
| 2 | Light IT (`takt_get_workflow` 正例 & `path` 契約) | プロジェクト内ワークフロー（相対/絶対、`path` は正規化実パス）・名前解決（project → user → builtin）・`@owner/repo/name` repertoire の正例が `ApprovedWorkflowReadResult` 契約どおりステップ一覧を返し、`user`/`repertoire`/`builtin` の `path` にホストのホーム/インストール絶対パスが含まれない | `workflowPolicy.ts` の許可ルート表、`readers.ts` の `path` 正規化マッパー |
| 3 | Light IT (`workflow_call` 連鎖) | 許可内親ワークフローから、範囲外絶対パス / `../` / `~/` / symlink の子を `workflow_call` で参照した場合、親ロード時の契約検証・`callPath`・`workflowCallSummary`・並列 sub-step のすべてで子への FS I/O（symlink は本文 `read`）0 回、部分エラーに Zod/YAML 抜粋なし。同一 `projectRoot` 内相対参照（`./child.yaml`, `../shared/child.yaml`）は継続成功 | `workflowCallContractValidator.ts`・`workflowCallResolver.ts` への `WorkflowReadPort` 伝播 |
| 4 | Light IT（依存リソース脱出） | 許可内ワークフローから `instruction: /outside/secret.md`、`policy: ../../../../outside/secret.md`、symlink 付き fragment / companion / schema / provider-options を参照した場合、すべて範囲外 FS I/O（symlink は本文 `read`）0 回で拒否 | `resource-resolver.ts` 等の `WorkflowReadPort` 強制 |
| 5 | Light IT（symlink & TOCTOU） | 末端ファイル symlink・中間ディレクトリ symlink・配布元ルート自体 symlink・dangling symlink・FIFO・`open`/`fstat` 間差し替えフックのすべてでリンク先参照および本文 `read` 0 回かつ fd が確実にクローズされる。許可内未存在ファイルは `WORKFLOW_NOT_FOUND` | `confinedReader.ts` Stage 1〜4 の `lstat`・`O_NOFOLLOW`・`fstat` `dev/ino` 再照合・`finally close` |
| 6 | Light IT（同族ツール・ローダー内部 config 水平展開） | (a) `takt_list_workflows` が symlink 脱出ワークフローおよび `manager.workflows` の範囲外パスを読まない。(b) `takt_enqueue_goal_task`（`all` および `manager.workflows: all`）が範囲外 `workflow` を開かない。(c) `takt_list_runtime_assignments`・`takt_requeue_goal_task`・`takt_retry_goal_task` が symlink `runtime.yaml` を拒否し、範囲内不正 `runtime.yaml` の Zod 詳細を漏らさない（`requeue`/`retry` で `'config'` 承認が併発される）。(d) **ワークフロー読み取り時に `.takt/config.yaml` またはグローバル `config.yaml` が外向き symlink の場合、リンク先本文 `read` 0 回で `CONFIG_PATH_NOT_ALLOWED`** | `listApprovedWorkflows`・`readApprovedWorkflow`・`readApprovedRuntimeAssignments`・`readApprovedConfigSnapshot` + `withConfigSnapshot` |
| 7 | Light IT（範囲内診断の非漏洩） | 許可内の壊れた YAML・非ワークフロー YAML（Zod 失敗）・不正 `runtime.yaml`・不正 `config.yaml`・不正子ワークフローで、元の行のテキスト・キー名・値抜粋・ホスト絶対パスが応答に出ない（YAML は診断コード・数値の行番号・列番号・固定 summary のみ） | `publicDiagnostics.ts` の変換器 |
| 8 | Light IT（型 + Lint + 承認消費契約） | (a) `ts.createProgram` で正例 5 件（`ApprovedWorkflowReadResult` 等および `ApprovalIssuer.issue` ターゲット運搬型）が診断 0 件、`CheckedCwd`/異種 `Approved`（第 1・第 2 引数）/引数欠落の 4 負例が `TS2345`/`TS2554`。(b) `takt/mcp-approved-readers-only` が `fixtures/mcp-scope-lint/` の新規負例 5 件を全件診断し正例 1 件を通す。(c) 偽造/失効/別要求/異種/異用途承認を各承認済み reader に渡したとき FS I/O 0 回で `APPROVAL_INVALID`。(d) `takt_get_workflow` 正例で `workflow`/`get` + `config`/`get` 承認が同一 `requestId` で併発され、`requeue`/`retry` で `config`/`get` + `config`/`list` が併発され、`takt_get_workflow` 正例の `fsProbe` に `openSync`+`fstatSync` が記録され生 `readFileSync` が 0 回 | `scope/approval.ts` の非公開 brand・`ApprovalTargetMap`・`requireApproval`・`mcp-approved-readers-lint-rules.mjs`・`workflowOperations.ts` の reader 接続 |
| 9 | Heavy / stdio IT + CLI 回帰 | (a) 実際の stdio `takt-mcp`（`--tool-set all` および `--tool-set manager`）で、Issue #275 の再現手順（範囲外有効 YAML・壊れた YAML・`config.yaml` 形式）を流し、全件拒否・印の非露出・拒否時の config snapshot / autoRun 0 回を確認。(b) 既存 CLI / ローダーテスト群（§5.1 記載の 7 テストファイル）が無回帰で緑 | `server.ts` の登録アダプター接続・デフォルトポート後方互換 |

---

## 8. 一次ソース参照一覧（`7f2b56e99` 時点）

- `src/features/mcp/server.ts:193-200,217-273,381-391,464-475`
- `src/features/mcp/workflowOperations.ts:14-57`
- `src/features/mcp/operations.ts:62-64,264-277`
- `src/features/mcp/goalOperations.ts:50-54,77-97`
- `src/features/mcp/scope/approval.ts:12-47,101-157`
- `src/features/mcp/scope/readers.ts:1-16`
- `src/features/mcp/scope/registry.ts:18-110`
- `src/features/manager/workflowSelection.ts:21-43`
- `src/features/manager/runtimeAssignmentSelection.ts:15-49`
- `src/infra/config/configSnapshot.ts:1-30`
- `src/infra/config/project/projectConfig.ts:81-90`
- `src/infra/config/global/globalConfigCore.ts:297-311`
- `src/infra/config/resolveConfigValue.ts:132,406,417`
- `src/infra/config/loaders/workflowResolver.ts:24-25,69-77,114,124-184,241,255-378`
- `src/infra/config/loaders/workflowFileLoader.ts:45-154`
- `src/infra/config/loaders/workflowLookupDirectories.ts:66-170`
- `src/infra/config/loaders/workflowCallResolver.ts:32-79`
- `src/infra/config/loaders/workflowCallContractValidator.ts:65-133`
- `src/infra/config/loaders/workflowDiscovery.ts:97-190`
- `src/infra/config/loaders/workflowRawParser.ts:40-70`
- `src/infra/config/loaders/workflowSourceMetadata.ts:39-41`
- `src/infra/config/loaders/resource-resolver.ts:181-222`
- `src/infra/config/runtime-provider/loader.ts:28-67`
- `src/infra/config/paths.ts:260-269`
- `src/shared/utils/pathBoundary.ts:4-102`
- `src/shared/utils/yaml.ts:1-327`
- `src/shared/utils/safeExternalErrorMessage.ts:5-14`
- `scripts/mcp-approved-readers-lint-rules.mjs:1-273`
- `scripts/mcp-approved-readers-allowlist.mjs:1-260`
- `src/__tests__/helpers/mcp-scope-fs-probe.ts:1-64`
- `src/__tests__/mcp-scope-lint.integration.test.ts:1-69`
- `src/__tests__/mcp-scope-types.integration.test.ts:1-86`
- `src/__tests__/mcp-entrypoint.test.ts:2225-2287`
- `docs/design/mcp-scope-family.md:104-258`
