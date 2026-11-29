# 見つけた穴の台帳

点検で見つけた穴のうち、中と軽のものを1件1行で並べる。重いもの（秘密が漏れる・データを失う・許可の範囲の外に届く・守りを素通りする）はここに入れず、issue にして直す。ここにある穴は、その箇所を次に触る PR の中で直し、直したら行を消す。

各行には、日付（JST）、重さ、起きること、本番の行、元の記録を書く。行番号は統合ブランチの `274dbf02a` のもの。

- 2026-11-29 中：goal タスクを setup の失敗として保存した直後に `goal-execution.lock` の解放で失敗すると、`failGoalTaskSetup` が例外を返し、その場の通知と終了フックが出ない。印は残るので通知は daemon が出し直すはずだが（コードを読んだだけで、試験では確かめていない）、フックは出し直しの対象に無い。`src/infra/task/taskLifecycleService.ts:344–366`、`src/features/workerPool/builtinProjectRuntime.ts:175,196–200,249–251`。[#244](https://github.com/j5ik2o/takt/issues/244) 中1、`docs/design/issue-244-claim-setup-failure-followup.md`
- 2026-11-29 中：ロックの中の確かめ直しで runtime.yaml の読み込みや構文解析に失敗しても、名前が戻ったときと同じ応答（builtin は `declined`、remote は割り当て無し）になる。`src/features/tasks/execute/runtimeAssignmentGuard.ts:29–33`。[#244](https://github.com/j5ik2o/takt/issues/244) 中2
- 2026-11-29 中：setup の失敗の保存はタスクの名前だけで記録を照らし合わせるので、最初に確かめた記録が同じ名前の別の記録（別のゴールのもの、別の worker の再試行の予約付きのもの）に替わっていると、そちらを failed にしうる。今の記録の条件は確かめ直すので、データは失わない。`src/infra/task/taskLifecycleService.ts:344–357`、`src/infra/task/remoteTaskLifecycle.ts:252–267`、`src/features/workerPool/builtinProjectRuntime.ts:231–251`。[#244](https://github.com/j5ik2o/takt/issues/244) 中3
- 2026-11-29 軽：理由の文を伏せる処理（`sanitizeSensitiveText`）を #235 の R1〜R11 が直に確かめておらず、伏せる1行を外しても試験が落ちない。`src/infra/task/taskLifecycleService.ts:358`。[#244](https://github.com/j5ik2o/takt/issues/244) 軽1
- 2026-11-29 軽：同じ割り当てを失った goal タスクを1件ずつ failed にするので、キューが N 件でそのうち F 件が当たると、`tasks.yaml` の読み書きが O(F×N) になる。`src/infra/task/taskLifecycleService.ts:344–366`、`src/infra/task/store.ts:40–53`。[#244](https://github.com/j5ik2o/takt/issues/244) 軽2
