# 上流 main の取り込み（2026-12-01）の競合の解き方

作業ブランチ: `sync/upstream-main-20261201`
基点: `841e9173b`（`integration/takt-mcp` の先端。`git ls-remote origin integration/takt-mcp` で確認）
取り込む対象: `upstream/main`（`88419470c`）のうち、フォークに無い 10 件の非マージコミット（マージを含めると 12 件）。
merge-base: `b36c7748e`。フォークはこの基点から 728 コミット進んでいる。

## 全体の方針

- 上流の変更は除外しない。フォークの変更も、上流が同じ不具合を同じかそれ以上に直したと確かめられたとき以外は残す。
- 両側が別々のフィールド・項目を足した形なら、両方を足す（union）。
- 上流が同種のものを新しく書き直した形なら、上流を採り、フォークが守っていた不変条件のうち上流の形でも成り立つものを残す。

## 競合（18 ファイル）と解き方

| ファイル | 何が競合したか | 採ったもの | 理由 |
|---|---|---|---|
| `src/features/workerPool/workerToken.ts` | 両側が新規追加（add/add） | 上流 | 上流は `openSync`→`fstatSync`→`readFileSync(fd)` で、権限確認したのと同じファイルを読む。フォークは `statSync` の後でパスを開き直すため、差し替えの隙がある。上流の試験がその隙を確かめている |
| `src/__tests__/worker-token-source.test.ts` | 同上（add/add） | 上流 | 上流はフォークの試験（タスク処理の環境変数と引数にトークンが残らない）を含み、差し替えと FIFO の試験を足している |
| `src/__tests__/it-worker-token-source.test.ts` | 同上（add/add） | 上流 | 同上。フォークの `scaledMs` は他のテストで使っており、ここだけ戻しても失うものはない |
| `src/infra/managed-providers/loader.ts` | 両側が `cliPath` 返却を追加 | 上流の構造＋フォークの E3/E5 文言 | 構造は同じ。文言は `managed-provider-integrity.integration.test.ts` が E3 を、`managed-provider-loader-exports.test.ts` が E5 を確かめているため保持 |
| `src/infra/claude/sdk-runtime.ts` | 両側が整合性確認つきの CLI 解決を追加 | 上流のコード＋フォークの説明コメント | コードは同一の意味。コメントだけ残した |
| `src/__tests__/managed-provider-loader-exports.test.ts` | 同上（add/add） | 上流＋定数名 `E5` | 上流の試験本文を採り、E5 のメッセージ定数はフォークの名前で残した |
| `src/__tests__/claude-sdk-runtime.test.ts` ほか2本 | 同上（add/add） | 上流 | 上流の試験が当時のフォークより広い |
| `docs/worker-pool{,.ja,.zh-CN}.md` | トークンの渡し方の説明 | 上流の文＋フォークの2文 | フォークの「シンボリックリンクはリンク先の権限を見る」「タスク処理へトークンを渡さない」は、取り込み後のコードと試験で成り立つことを確かめたうえで残した |
| `CHANGELOG.md` / `docs/CHANGELOG.ja.md` | 未リリース項目と 0.78.0 の並び | 両方 | フォークの未リリース項目を上に、上流の 0.78.0 をその下に置いた |
| `.takt/config.yaml` | workflow の説明文と末尾の設定 | 上流の説明文＋フォークの `rate_limit_fallback` と `task_finish_hook` | フォーク固有の設定は上流に無いため残した |
| `flake.nix` | `npmDepsHash` | 上流 | 上流の `package-lock.json` に合わせる。ロックは `npm install` で作り直す |
| `tsconfig.tests.json` | 型検査の対象一覧 | 両方（union） | 並び順は保った |
| `vitest.config.e2e.opencode-parallel.ts` | 上流が削除・フォークが変更（modify/delete） | 削除 | 上流 #2130 が、この config が指す `opencode-parallel-sessions.e2e.ts` ごと削除している（この config だけ残すと存在しないファイルを指す）。フォークの変更は `scaledMs` のタイムアウトだけ |

## 消した・書き換えたテスト

- `vitest.config.e2e.opencode-parallel.ts` を削除した。理由は上の表のとおり、上流がこの config と、それが実行していた spec を同じコミットで削除しているため。フォーク側の試験は削除されていない。

## 状態遷移に触れる競合

無し。`updateGoalBranches` など状態遷移に関わるコードは、この基点では fork と上流で同一のため競合していない。
