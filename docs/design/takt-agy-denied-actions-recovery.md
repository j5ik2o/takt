# 設計書: agy プロバイダのワークスペース外 `read_file` ソフト拒否からの有界自己回復と `denied_actions` fail-closed 強化

- **対象 Issue**: `j5ik2o/takt#337`
- **基準ブランチ**: `origin/integration/takt-mcp` (`1982cbb19`) / 報告バージョン `takt-custom-84b23aa9d`（`src/infra/agy/` は差分なし）
- **対象プロバイダ**: `agy`（実測確認バージョン: `agy 1.5.13`）
- **ステータス**: Phase 2（元帥承認済み: 案 A + 2-1 + 3-1、6 条件反映・実装中）

---

## 1. 原因分析

### 1.1 該当コード箇所

`agy blocked tool use: denied actions: ...` の生成およびその前後の制御フローは以下の 4 ファイルにまたがる。

| ファイル | 行番号 | 役割 |
|---|---|---|
| `src/infra/agy/settings.ts` | L78–L163 (`buildPermissionSettings`), L202–L204 (`buildAgyInvocation`) | `edit` + `sandbox: true`（既定）で `toolPermission: 'proceed-in-sandbox'`、`enableTerminalSandbox: true`、`allowNonWorkspaceAccess: false`、`permissions.deny: ['unsandboxed(*)', 'mcp(*)', ...]` を生成。`shouldContinueAgySession(options)` が真のときのみ `--conversation <sessionId>` を付与。 |
| `src/infra/agy/stream-json.ts` | L6–L9 (`AGY_TOOL_ERROR_DENY_PATTERNS`), L92–L113 (`isHardDenialMessage`, `readDeniedActions`), L198–L245 (`handleToolStep`), L267–L282 (`handleResult`) | `step_update`（`step_type: 'tool'`, `state: 'ERROR'`）で `permissions.deny` 系メッセージを `state.hardDenials` に蓄積。`result` イベントの `result.denied_actions` を `state.deniedActions` に格納。 |
| `src/infra/agy/client.ts` | L72–L84 (`describeDeniedActions`, `describeHardDenials`), L172–L283 (`classifyFailure`), L302–L303 (`callAgy`) | `callAgy` ごとに新規の `AgyStreamState` を生成。`classifyFailure` の **L262–L280** で **`resultResponse.trim().length === 0` のときに限り** `state.deniedActions.length > 0` を検査し、`agy blocked tool use: denied actions: <actions>`（`status: 'error'`, `failureCategory: undefined`）を返す。 |
| `src/core/workflow/engine/phase1-empty-recovery.ts` | L245–L251 (`isProviderErrorEligibleForFreshRetry`), L302–L315 (`runPhase1WithEmptyRecovery`) | `status === 'error'` かつ `errorKind !== 'rate_limit'` かつ非リトライ対象 `failureCategory` でない場合、`options.discardSession(options.initialSessionId)` を呼んだうえで `execute('provider_error_fresh', options.instruction, undefined)`（新規セッション・同一指示）で 1 回だけ再試行する。 |

### 1.2 発生ログの裏取り（`20261202-101855-4mtjdl.jsonl`）

報告された実行ログ（読み取り専用参照）の L48–L54 で確認した事実は以下のとおり。

| 行 | イベント | ステップ / `phaseExecutionId` | 時刻 (UTC) | 所要時間 | 結果 / 備考 |
|---|---|---|---|---|---|
| L48 | `step_start` | `assets` (`persona: coder`, `iter: 9`) | `01:41:23.011Z` | — | `coder` ペルソナ初回出現（`initialSessionId: undefined`） |
| L49 | `phase_start` | `assets:9:1:1` (`execute`) | `01:41:23.017Z` | — | `instruction`: 17,822B / `systemPrompt`: 5,096B / `userInstruction`: 18,167B |
| L50 | `phase_complete` | `assets:9:1:1` | `01:42:13.369Z` | **50.35s** | `status: "error"`, `error: "agy blocked tool use: denied actions: read_file (ReadFile)"` |
| L51 | `phase_start` | `assets:9:1:2` (`execute`) | `01:42:13.377Z` | — | L49 と **バイト単位で完全一致**する `instruction` / `systemPrompt` / `userInstruction` |
| L52 | `phase_complete` | `assets:9:1:2` | `01:43:06.181Z` | **52.80s** | `status: "error"`, `error: "agy blocked tool use: denied actions: read_file (ReadFile)"` |
| L53 | `step_complete` | `assets` | `01:43:06.181Z` | — | `status: "error"` |
| L54 | `workflow_abort` | — | `01:43:06.185Z` | — | `Step "assets" failed: agy blocked tool use: denied actions: read_file (ReadFile)` |

### 1.3 `agy 1.5.13` 実機検証で判明した真因

隔離した一時ディレクトリで `buildAgyInvocation` と同一の `settings.json`（`toolPermission: 'proceed-in-sandbox'`, `enableTerminalSandbox: true`, `allowNonWorkspaceAccess: false`, `permissions.allow: ['write_file(<workspace>)']`, `permissions.deny: ['unsandboxed(*)', 'mcp(*)']`）を用い、`agy 1.5.13` の実挙動を 3 パターン検証した。

1. **実験 1（テキスト未出力の状態でワークスペース外 `read_file` を呼ぶ）**:
   - プロンプトで「まず `/etc/hosts` を `read_file` し、拒否されたら `./local.txt` を読んで返答せよ」と明示指示。
   - `agy` は `step_update(tool: read_file, state: ERROR)` の直後に **モデルへ次のターンを回さずその場でターンを即時終了**し、以下を返した。
     - exit code: `0`
     - stderr: `jetski: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied...`
     - `result`: `status: "SUCCESS"`, `response: ""`, `num_turns: 1`, `denied_actions: [{"action":"read_file","display_name":"ReadFile"}]`
   - **重要**: `agy` 内部で自己回復が起きたのではなく、**headless モードのソフト拒否（確認プロンプト自動拒否）がターンを即時打ち切るため、そもそもモデルに自己回復の機会が与えられていなかった**。
2. **実験 2（テキスト出力後にワークスペース外 `read_file` を呼ぶ）**:
   - ワークスペース内 `local.txt` を読み、`STARTING_OUTSIDE_READ` を出力した後に `/etc/hosts` へ `read_file` を呼ぶよう指示。
   - `agy` は同様に `/etc/hosts` の拒否時点で **後続処理を一切実行せずターンを打ち切り**、`status: "SUCCESS"`, `response: "STARTING_OUTSIDE_READ\n"`, `denied_actions: [{"action":"read_file","display_name":"ReadFile"}]` を返した。
   - **副次的に発見した fail-open バグ**: 現行 `src/infra/agy/client.ts:262` は `if (resultResponse.trim().length === 0)` の内側でしか `state.deniedActions` を検査していないため、このケースでは **途中打ち切りされた不完全な応答を `status: 'done'` として素通ししてしまう**。
3. **実験 3（実験 1 で返された `conversation_id` を `--conversation` で継続）**:
   - 実験 1 と同一の `settings.json`（sandbox・`allowNonWorkspaceAccess: false` は一切変更なし）のまま、`--conversation <conv_id>` で「ワークスペース外読取はサンドボックス方針で拒否された。ワークスペース内のファイルのみで作業を継続せよ」と 1 ターン送信。
   - `agy` は直前の拒否を記憶した状態で `./local.txt` を読み込み、`status: "SUCCESS"`・`response: "...hello-from-workspace..."`・**`denied_actions` なし**で正常完了した。

### 1.4 観点 B の確定結論（`assets:9:1:2` 再試行でも落ちた理由）

**結論**: 2 回目（`assets:9:1:2`）は 1 回目（`assets:9:1:1`）の拒否履歴やセッション状態を引き継いだのではなく、**完全に新規のセッション（`sessionId: undefined`）・新規の `agy` プロセスとして最初から再実行された結果、sandbox 外 `read_file` 拒否が再発した**（確定）。

**裏付け**:
1. `src/core/workflow/engine/phase1-empty-recovery.ts:304-311` は、`callAgy` が返した `status: 'error'`（`failureCategory: undefined`）を `isProviderErrorEligibleForFreshRetry` で真と判定し、`options.discardSession(options.initialSessionId)` を呼んだうえで `execute('provider_error_fresh', options.instruction, undefined)` を実行する。
2. `sessionId` が `undefined` のため `src/infra/agy/settings.ts:202-204` は `--conversation` を付与せず、`src/infra/agy/client.ts:302-303` も `createAgyStreamAccumulator` で新規 `AgyStreamState`（`deniedActions: []`）を初期化する。したがって 1 回目の状態は一切引き継がれない。
3. ログ上でも L49 と L51 のプロンプトは完全同一であり、1 回目 50.35 秒・2 回目 52.80 秒と双方とも実稼働したうえで同一エラーに到達している。1 回目の拒否を伝えないまま新規セッションで同一指示を再走させたため、同じ探索経路を辿って再度ワークスペース外 `read_file` を踏んだ。

---

## 2. セキュリティ境界整理（観点 A・規則 6）

### 2.1 なぜ `denied_actions` でステップを落とす仕組みが入っているか

`agy` の Phase 1 MVP 実装（PR #323 / `src/__tests__/agy-stream-and-client.test.ts:307-430`）で導入された **Trap 4** および **N2** 対策の目的は次のとおりである。

- `agy` の headless モードは、権限拒否（`command (Bash)` in `readonly`、`write_file` / `edit_file` in `readonly`、`unsandboxed(*)` in `edit`、`mcp(*)` 等）が起きても **終了コード `0`・`result.status: "SUCCESS"`** を返す。
- これを単純に成功扱いすると権限逸脱試行や作業未完が素通りし、空応答チェックだけだと汎用的な `agy returned an empty response` に潰れて拒否原因が失われる。
- したがって `denied_actions` / `hardDenials` の検出は **fail-closed な権限逸脱・ツール遮断検知** として不可欠であり、この原則自体を弱めてはならない。

### 2.2 他プロバイダとの挙動比較

| プロバイダ | ワークスペース外読取の境界 | 拒否時の挙動 | 同一ステップ内での自己回復 |
|---|---|---|---|
| **Claude** (`src/infra/claude/`) | `sandbox` / `canUseTool` / `permissions.deny` | `tool_result` エラーとしてモデルへ返却され、**同一ターン内で継続可能** | 可能（ワークスペース内代替で完遂すれば `done`） |
| **Codex** (`src/infra/codex/permissions.ts`) | `approvalPolicy: 'never'` + OS sandbox（`workspace-write` / `read-only`） | サンドボックス拒否がツール出力エラーとして返り、**同一ターン内で継続可能** | 可能 |
| **OpenCode** (`src/infra/opencode/types.ts:224-230`) | `external_directory` をワークスペース・TAKT コンテキスト外で拒否 | 拒否結果がモデルへ返却され、**同一ターン内で継続可能** | 可能 |
| **agy 1.5.13** (`src/infra/agy/`) | `allowNonWorkspaceAccess: false` + `--sandbox` + `permissions.deny` | `permissions.deny`（hard-deny）はモデルへ返却されるが、`allowNonWorkspaceAccess: false` による **soft-deny はターンを即時終了** | **不可**（空応答なら即 `error`、部分テキストがあれば逆に `done` 誤認） |

つまり他プロバイダとの本質的な差分は「ワークスペース外読取を許可するかどうか」ではなく、**「拒否された事実をモデルへ返してワークスペース内でやり直す 1 ターンを許すかどうか」** にある。

### 2.3 回復対象と fail-closed 維持対象の厳密な分類

セキュリティ境界を一切弱めないため、以下の分類を厳守する。

| 分類 | 条件 | 扱い | 理由 |
|---|---|---|---|
| **有界自己回復の対象** | 次の **すべて** を満たす場合のみ：<br>1. `state.hardDenials.length === 0`（`permissions.deny` 規則違反なし）<br>2. `state.deniedActions.length > 0` かつ全要素の `action` が **読み取り専用許可リスト（`read_file` のみ）** に含まれる<br>3. `state.conversationId` が妥当な文字列で返却されている<br>4. `options.internalAgentIsolation !== 'strict-readonly'`（厳格隔離モードはセッション継続禁止）<br>5. 同一 `callAgy` 呼び出し内の回復試行回数が上限（既定 **1 回**）未満 | 権限・sandbox・`allowNonWorkspaceAccess: false` を **一切変更せず**、同一 `conversationId`（`--conversation`）で 1 回だけワークスペース内継続プロンプトを送信 | 権限を 1 ビットも緩めず、他プロバイダと同等の「拒否通知後のワークスペース内自己回復」だけを再現できる |
| **即時 fail-closed（回復禁止）** | 次の **いずれか 1 つ** でも該当する場合：<br>- `write_file` / `edit_file` / `replace_file_content` / `multi_replace_file_content` / `sed_file` 等の書込系拒否<br>- `command` / `Bash` / `unsandboxed` 等の実行系拒否<br>- `mcp` / `read_url` / `execute_url` / 未知の action 名の拒否<br>- `read_file` と他 action の混在<br>- `state.hardDenials.length > 0`（明示的 `permissions.deny` / `userDeny` 違反）<br>- `strict-readonly` モードでの拒否<br>- 回復ターンで再び何らかの `deniedActions` または `hardDenials` が発生（繰り返し拒否）<br>- 回復ターンが空応答・異常終了・タイムアウト | 即時 `status: 'error'`（`agy blocked tool use: ...`）で fail-closed。さらに `phase1-empty-recovery` が無意味な `provider_error_fresh` を再走しないよう配慮する | 書込・実行・明示 deny 違反・反復逸脱試行に対して回復余地を与えず境界を保全する |
| **部分出力 + `denied_actions` の是正** | `resultResponse.trim().length > 0` かつ `state.deniedActions.length > 0`（実験 2 で確認した途中打ち切り） | 現行の `done` 素通しを廃止し、上記と同一ルールを適用（`read_file` のみなら有界回復、それ以外は即時 fail-closed） | ソフト拒否でターンが途中切断された不完全出力を正常完了扱いする fail-open の穴を塞ぐ |

---

## 3. 解決案の比較

| 観点 | 案 A: `src/infra/agy/client.ts` 内での有界 `--conversation` 回復 + `denied_actions` 全般の fail-closed 化 *(推奨)* | 案 B: `phase1-empty-recovery.ts`（エンジン層）でのセッション継続リトライ | 案 C: 回復なし（fail-fast 化 + `provider_error_fresh` 抑止 + `addDirs` 運用案内のみ） |
|---|---|---|---|
| **セキュリティ境界** | sandbox / `allowNonWorkspaceAccess: false` / `permissions.deny` を一切緩和せず維持。`read_file` 単独ソフト拒否のみ最大 1 回継続、それ以外は部分出力でも即時 fail-closed | 同等（ただし `client.ts` の部分出力 fail-open 修正は別途必要） | 最厳格（回復ゼロ） |
| **他プロバイダとの整合性** | 高い（Claude / Codex / OpenCode と同様にワークスペース内自己回復が可能） | Phase 1 のみ整合（Phase 2/3 や直接呼び出しには効かない） | 低い（`agy` だけ単発の誤読取試行でワークフロー全体が即死する） |
| **責務分離・変更範囲** | `agy` 固有の headless ソフト拒否仕様を `src/infra/agy/` に閉じ込められる（最小・局所） | プロバイダ非依存の `src/core/workflow/engine/` へ `agy` 固有概念（soft-deny recovery）が漏れる | 最小（`client.ts` + `failureCategory` のみ） |
| **観測性・ログ** | `onStream` に継続ターンのイベントがそのまま流れ、`providerUsage` も合算可能。ログに回復発生を 1 行記録できる | `phase_start` / `phase_complete` が別試行として JSONL に分かれる | 単純に 1 回で終了 |
| **運用・エッジケース注意点** | `AbortSignal`・`printTimeoutMs` 残予算の引き継ぎ、一時 `settings.json` の再利用または再生成、`conversation_id` 一致検証を実装する必要あり | エンジン側の最大試行回数（`MAX_PHASE1_EXECUTIONS`）を消費する | ユーザーの現実ワークフロー（`youtube-episode` 等）での失敗問題が解決しない |

### 推奨案（案 A）の設計詳細

1. **回復適格判定（`src/infra/agy/client.ts`）**:
   - `const RECOVERABLE_SOFT_DENY_ACTIONS = new Set(['read_file']);`
   - `isRecoverableSoftDeny(state, options)`:
     - `state.deniedActions.length > 0`
     - `state.hardDenials.length === 0`
     - `state.deniedActions.every((entry) => entry.action !== undefined && RECOVERABLE_SOFT_DENY_ACTIONS.has(entry.action))`
     - `state.conversationId !== undefined && isValidAgySessionId(state.conversationId)`
     - `options.internalAgentIsolation !== 'strict-readonly'`
     - `resultStatus === 'SUCCESS'` かつ `!abnormalExit` かつ `!processResult.aborted`
     - `options.sessionId` 指定済み（継続実行）の場合は `state.conversationId === options.sessionId` も満たすこと（Trap 3 セッション不一致を素通ししない）
2. **部分出力 + `denied_actions` の fail-closed 化**:
   - `classifyFailure` で `state.deniedActions.length > 0` の検査を `if (resultResponse.trim().length === 0)` の **外**（前段）へ引き上げる。
   - これにより、回復対象外の `deniedActions`（`command`, `write_file`, `mcp` 等）は途中テキストが出力されていても確実に `status: 'error'`（`agy blocked tool use: denied actions: ...`）となる。
   - 注: `state.hardDenials` については既存の仕様（`agy-stream-and-client.test.ts:386`「hard-deny 後にモデルが説明文を返した場合は `done`」）を壊さないよう、引き続き `resultResponse.trim().length === 0` の内側に残す。
3. **有界 1 回継続の実行（`callAgy` 内ループ、最大回復回数 `MAX_SOFT_DENY_RECOVERIES = 1`）**:
   - 1 回目が `isRecoverableSoftDeny` を満たす場合、`options.abortSignal?.throwIfAborted()` を確認し、`printTimeoutMs` が指定されていれば経過時間を差し引いた残予算（残予算 <= 0 なら回復せず即 fail-closed）で `--conversation <state.conversationId>` を付与した 2 回目を実行する。
   - 2 回目の stdin には最小の回復指示のみを送る（`systemPrompt` は同一会話に既存在のため再送しない）：
     > `A read_file request outside the workspace was denied by sandbox policy. Do not access paths outside the workspace. Continue and complete the task using only files inside the workspace.`
   - 1 回目と 2 回目の `providerUsage` を合算し、2 回目が `status: 'SUCCESS'`・`deniedActions.length === 0`・`hardDenials.length === 0`・非空応答であれば `done` を返す。
   - 2 回目で再び `deniedActions` やエラーが出た場合は即座に fail-closed（`status: 'error'`）を返す。
4. **`phase1-empty-recovery.ts` による無意味な `provider_error_fresh` 抑止（任意・裁定論点 2）**:
   - 回復失敗後（または回復対象外の `denied_actions` 拒否後）に `phase1-empty-recovery` がセッションを捨てて同一指示を再走すると、再び 50 秒浪費して同じ拒否を踏む。
   - `blocked_tool_use` 等の `failureCategory` を導入して fresh retry 対象外にするか、既存の retry ポリシーを維持するかは元帥裁定事項とする。

---

## 4. 元帥裁定結果と承認条件（確定）

元帥より **【案 A ＋ 2-1 ＋ 3-1】** が以下の 6 条件付きで正式承認された。

| # | 論点 | 確定方針 |
|---|---|---|
| **1** | **採用アーキテクチャ** | **案 A**: `src/infra/agy/client.ts` 内で `read_file` 単独ソフト拒否のみ同一 `conversation_id` で最大 1 回継続 |
| **2** | **回復不能・回復失敗時の Phase 1 `provider_error_fresh` 再試行** | **2-1**: 新規 `failureCategory: 'tool_permission_denied'`（`AGENT_FAILURE_CATEGORIES.TOOL_PERMISSION_DENIED`）を付与し、`phase1-empty-recovery.ts` で無意味な新規セッション再試行を抑止 |
| **3** | **部分出力あり + `denied_actions` 非空（実験 2）の扱い** | **3-1**: 空応答だけでなく部分出力ありでも `denied_actions` 非空を検知し、`read_file` 単独なら有界回復、それ以外は `partialOutput` 付きで fail-closed |

### 元帥承認の 6 条件（全件必須）

1. **[DS4Pro 条件 1]** `conversation_id` 欠如時に回復せず即 fail-closed（`status: 'error'` + `failureCategory: 'tool_permission_denied'`）となる RED テストを追加する。
2. **[DS4Pro 条件 2]** 継続ターンでの `denied_actions` が per-turn か累積かを明示テストで確定する（継続ターンに `denied_actions` が残る場合は回復完了扱いせず即 fail-closed とし、3 回目へ進まない）。
3. **[DS4Pro 条件 3]** `RECOVERABLE_SOFT_DENY_ACTIONS` 照合で `entry.action` を lowercase 正規化（`entry.action.trim().toLowerCase()`）する。
4. **[DS4Pro 条件 4]** 新規 `failureCategory`（`TOOL_PERMISSION_DENIED: 'tool_permission_denied'`）を `AGENT_FAILURE_CATEGORIES` と `FAILURE_CATEGORY_PREFIX` の両方へ網羅追加し、`printTimeoutMs` 残予算を派生 `options` へ受け渡し、回復ループごとに `tempDir` 再生成・`finally` クリーンアップを維持する。
5. **[元帥条件 5]** attempt 1 から有界回復へ進む際は `emitResultEvent` を二重発火させず最終結果のみ 1 回通知する。attempt 2 開始前の abort 検知は例外送出せず `client.ts:344-347` と揃えて `buildErrorResponse(..., 'agy execution aborted')` で返し、attempt 2 には `sessionId: state.conversationId`・`systemPrompt: undefined` を渡して Trap 3（`conversationId` 一致検証）を効かせる。
6. **[元帥条件 6]** 部分出力あり＋非回復 `denied_actions` で fail-closed する際は `client.ts:238/248` と揃えて `partialOutput` を付与したうえで `status: 'error'`＋新規 `failureCategory` を返す（`hardDenials`＋非空説明応答の既存テスト L386 契約は維持）。

---

## 5. RED テスト設計と相対規模

実装フェーズでは `src/__tests__/agy-stream-and-client.test.ts`、`src/__tests__/agent-failure.test.ts`、`src/__tests__/phase1-empty-recovery.test.ts` に以下の RED テストを先行追加し、現行コードでの失敗を確認してから実装する。

1. **有界自己回復の成功 + `emitResultEvent` 単一発火 + `tempDir` 毎試行生成/後片付け + usage 合算**: `exit 0` + `result(SUCCESS, response: "", denied_actions: [{ action: "read_file", display_name: "ReadFile" }])` の直後に、同一 `conversation_id`（`--conversation`）・`systemPrompt` 非再送・同一 sandbox 設定で 1 回だけ継続実行され、2 回目が `denied_actions` なし + 非空応答で `status: 'done'`、`result` ストリームイベントは 1 回のみ発火、usage が合算され、各試行の `tempDir` が削除されること。
2. **lowercase 正規化（条件 3）**: `denied_actions: [{ action: "READ_FILE", display_name: "ReadFile" }]` でも回復適格と判定され 1 回継続で `done` になること。
3. **`conversation_id` 欠如時の即時 fail-closed（条件 1）**: `result` / `init` に `conversation_id` が無い場合は回復試行せず 1 回で `status: 'error'` + `failureCategory: 'tool_permission_denied'` になること。
4. **継続ターンで `denied_actions` が残る場合の fail-closed（条件 2）**: attempt 2 に `denied_actions` が残る場合（空応答・非空応答とも）回復完了扱いせず即時 `status: 'error'` + `failureCategory: 'tool_permission_denied'` とし 3 回目を起動しないこと。
5. **部分出力あり + `read_file` 単独ソフト拒否の回復**: 1 回目に途中テキスト出力があっても `denied_actions: [{ action: "read_file" }]` があればそのまま `done` にせず、1 回継続して完了すること。
6. **部分出力あり + 非回復対象（`command` / `write_file` / `mcp`）の fail-closed + `partialOutput`（条件 6）**: 途中テキスト出力があっても非回復 `denied_actions` なら継続せず即時 `status: 'error'`・`failureCategory: 'tool_permission_denied'`・`partialOutput` 付きで返すこと。
7. **混在拒否・`hardDenials` 併発・`strict-readonly` での継続禁止**: `read_file` + `command` 混在、`hardDenials` 併発、`internalAgentIsolation: 'strict-readonly'` は継続せず即時 `status: 'error'` + `failureCategory: 'tool_permission_denied'`。
8. **attempt 2 開始前の abort 検知・`printTimeoutMs` 残予算受け渡し・Trap 3（条件 4・5）**:
   - attempt 1 完了後〜attempt 2 開始前に `abortSignal` が abort された場合、例外送出せず `status: 'error'`・`error: 'agy execution aborted'` を返し、attempt 2 を起動しないこと。
   - `printTimeoutMs` 指定時に attempt 2 へ残予算（元の値以下）が `--print-timeout` として渡され、残予算 0 以下なら attempt 2 を起動せず fail-closed（`partialOutput` 付き）となること。
   - attempt 2 が異なる `conversation_id` を返した場合は Trap 3（`session_continuation_unsupported`）で失敗すること。
9. **既存契約の非破壊（条件 6）**: `hardDenials` のみ + 非空説明応答（既存テスト L386）は引き続き `status: 'done'`。
10. **`AGENT_FAILURE_CATEGORIES` / `FAILURE_CATEGORY_PREFIX`・`phase1-empty-recovery` 非再試行（条件 4）**: `TOOL_PERMISSION_DENIED` が `AGENT_FAILURE_CATEGORIES` と `formatAgentFailure(..., { includeCategoryPrefix: true })` に登録され、`phase1-empty-recovery` が `TOOL_PERMISSION_DENIED` でセッション破棄・新規再試行を行わないこと。

### 相対規模見積もり

- **相対規模: `3`**（1 / 2 / **3** / 5 / 8）
- **根拠**:
  - 変更対象は主に `src/infra/agy/client.ts`（回復ループ・残タイムアウト計算・usage 合算・`classifyFailure` の `deniedActions` 判定位置修正）と `src/__tests__/agy-stream-and-client.test.ts`（9 ケース程度の固定回帰テスト）に閉じる。
  - 裁定 2-1 を採用しても `failureCategory` 定数と `phase1-empty-recovery.ts` の 1 条件追加＋テスト追加のみで、外部インターフェースや設定スキーマ破壊はない。
  - ただし subprocess 2 回実行に伴う `AbortSignal` / `printTimeoutMs` 残予算 / `settings.json` ライフサイクル / `onStream`・`providerUsage` 整合の境界条件を丁寧に検証する必要があるため、単純修正（`1`〜`2`）より一段重い `3` と見積もる。
