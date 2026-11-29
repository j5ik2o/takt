# Claude SDK preflight

A Quint model of one call of `assertClaudeSdkRuntime` and the managed SDK integrity check it awaits
(issue [#245](https://github.com/j5ik2o/takt/issues/245)). Design:
`docs/design/issue-245-claude-sdk-preflight-integrity.md`.

| File | Content |
|---|---|
| `claudeSdkPreflight.qnt` | The model. `DESIGN` picks one of five implementations; the instances are at the end of the file. |
| `claudeSdkPreflight_test.qnt` | Scenario tests: the three holes on `current`, and every abort point and faulty input on `fixed`. |

## What is modelled

- One preflight call. An abort (`abort`) can land at any point before the call ends: before it
  starts, while it awaits the integrity check (`Hashing`, `Comparing`), or after the help probe was
  spawned (`Probing`).
- Three inputs chosen at init: `explicitPath` (`claude_cli_path` is configured), `tampered` (a
  hashed file differs from `.ready.json`), `redirected` (package resolution leads to a CLI other
  than the hashed one: a native `package.json` `exports` entry, a nested native package, or the
  other libc candidate).
- `spawnProbe` is `execFile`: it creates the child even when the signal is already aborted (Node
  v24.22.3), so `spawnedAfterAbort` records the signal state at the spawn.

| `DESIGN` | Code |
|---|---|
| `Current` | `integration/takt-mcp` at `274dbf02a` (the files modelled are unchanged at `8d76e36cf`). Imports the SDK entry while hashing, re-resolves the CLI by package resolution, and does not check the abort after the await. |
| `NoSecondAbortCheck` | `Fixed` without 3-3 (no `throwIfAborted()` right before `execFile`). |
| `NoVerifiedPath` | `Fixed` without 3-1 (launches the resolved CLI instead of `cliPath`). |
| `EvalBeforeCompare` | `Fixed` without 3-2 (imports the SDK entry before comparing hashes). |
| `Fixed` | The design. |

## Correspondence to the code

| Model | Code (`274dbf02a`) | After the fix |
|---|---|---|
| `start` | `sdk-runtime.ts:39-40`: the first `throwIfAborted()`, then `options.pathToClaudeCodeExecutable` or `await resolveBundledCli()` | Same |
| `hash` | `package.ts:90-130` `installationFiles`; the `import()` at `:106` sets `evaluatedRejectedSdk` when `tampered` | `installationFiles` hashes only; it returns `cliPath` |
| `compare` | `package.ts:136` (`verify`), the await returning in `sdk-runtime.ts:40`, and `execFile` at `:43` in the same task | `verify` returns `cliPath`; `throwIfAborted()` right before `execFile`; the launched path is `cliPath` |
| `spawnProbe(unhashed, …)` | `execFile` with `signal: abortSignal`; `unhashed` when the re-resolution at `sdk-runtime.ts:16-33` differs from the hashed path | `unhashed` is always false: the path is the hashed file's real path |
| `probe` | The `execFile` callback; an abort after the spawn kills the child | Same |
| `abort` | `AbortSignal` of the turn | Same |
| `finished` | None. Model-only: the call has ended and the state repeats, so every trace can run to the step bound | Same |
| `pc`, `lastAction` | None. Model-only state: where the call is and which action ran last | Same |
| `spawned`, `spawnedAfterAbort`, `launchedUnhashed`, `evaluatedRejectedSdk` | None. Model-only observations of the call, read by the invariants and witnesses | Same |

`compare` folds the await of the check, the return from it, and the abort check right before
`execFile` into one step. This holds only while there is no `await` between that abort check and
`execFile` (design 3-3). `probe` models only whether the call was aborted; a failed help run and a
missing required flag (`sdk-runtime.ts:49-61`) are not modelled.

## Invariants

- `noSpawnAfterAbort`: a cancelled call does not create a CLI process.
- `launchesHashedCli`: without `claude_cli_path`, the process launched is the file the check hashed.
- `noEvalOfRejectedSdk`: SDK code in a recorded file that the check rejects is never evaluated.
  The check covers only the files recorded in `.ready.json`; dependency modules outside them are
  not modelled and not guaranteed (design 2-2).
- `safety`: all three.

## Results

Run from this directory. quint 0.32.0. Re-run on the merge `a2371ed62` after adding `wFinished`.

| Command | Result |
|---|---|
| `quint typecheck claudeSdkPreflight.qnt` and `quint typecheck claudeSdkPreflight_test.qnt` | Both pass |
| `quint test claudeSdkPreflight_test.qnt --main currentTest` | 3 passing |
| `quint test claudeSdkPreflight_test.qnt --main fixedTest` | 6 passing |
| `quint run claudeSdkPreflight.qnt --main <m> --invariant <inv> --max-samples 3000 --max-steps 8 --seed 0x2a` (3 invariants × 5 instances) | `current`: all three violated. `noSecondAbortCheck`: only `noSpawnAfterAbort`. `noVerifiedPath`: only `launchesHashedCli`. `evalBeforeCompare`: only `noEvalOfRejectedSdk`. `fixed`: no violation. `safety` on `fixed`: no violation. |
| `quint run claudeSdkPreflight.qnt --main fixed --invariant <w> --max-samples 3000 --max-steps 8 --seed 0x2a` (8 witnesses) | Every witness reached: `wDone`, `wDoneExplicit`, `wStartAborted`, `wCompareMismatch`, `wAbortedBeforeSpawn`, `wProbeKilled`, `wRedirectedButHashedLaunched`, `wFinished`. Together they cover every action, including `finished`, and every branch of `start`, `compare` and `probe`. |
| `quint verify claudeSdkPreflight.qnt --main fixed --invariant safety --max-steps 8` | No violation. The longest path without stuttering is 6 steps (`abort`, `start`, `hash`, `compare`, `probe`, `finished`). |
| `quint verify claudeSdkPreflight.qnt --main noSecondAbortCheck --invariant noSpawnAfterAbort --max-steps 8` | Counterexample, so `verify` is not vacuous. |

## Scope

- One call. The query (`QueryExecutor`) and its own abort handling (`executor.ts:336,362-364`) are
  not modelled; the query passes `cliPath` to the SDK (3-1) and is covered by tests R11 to R14, not
  by this model. The query spawning the CLI with an already aborted signal (design 1-5) is outside
  this design.
- A generation switch between the preflight and a later query (design 3-4) is not modelled.
- The window between hashing a file and launching or importing it (a file swapped in between) is
  not modelled; the design leaves it out of scope.
- Export checks at install and load time, and the load check before skipping a reinstall (3-2), are
  not modelled; they do not involve an abort or a launch.
- Dependency modules outside the recorded files are not modelled.
- The CLI's own behaviour between the spawn and the SIGTERM is not modelled.
