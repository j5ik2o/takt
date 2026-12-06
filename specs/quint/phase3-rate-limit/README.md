# Phase 3 rate limit (issue j5ik2o/takt#378)

A Quint model of what a run does when a provider rate limit stops a judgment: the Phase 3
judgment of a step, or the Phase 1 turn of a loop monitor judge.

| File | Content |
|---|---|
| `phase3RateLimit.qnt` | The model. Each provider reply is one named action. |

## What is modelled

- `judgeStatus` (`src/agents/judge-status-usecase.ts`): methods 1 to 3 (structured output, tag,
  AI judge) in order. A limit stops the judgment at that method. A reply without a valid
  candidate or an ordinary provider error moves on to the next method, and after the third one
  the run stops with `rule_no_match`.
- Where the limit goes, by the step that ran the judgment:
  - A normal agent step retries on the next untried fallback provider, from Phase 1, or stops
    with `rate_limited` when none is left.
  - A parallel child and a `team_leader` representative step stop with `rate_limited`. A
    sibling's limit, rule mismatch or Phase 1 limit does not change that, and no fallback
    provider is used.
  - A loop monitor judge takes the natural transition when an untried fallback provider exists
    (the next step then falls back on its own limit) and stops with `rate_limited` otherwise.
    The judge itself never runs again.
- The resume point on a stop: the step itself, the parallel parent, the representative step, or
  the step that triggered the monitor. `requeue` and `parentRecovery` follow a stop.

Not modelled: how a provider recognises a limit, the provider and model comparison of fallback
candidates, notifications, the NDJSON and span records, report contents, and the order in
which fallback providers are tried.

## Invariants

| Name | Meaning |
|---|---|
| `rateIsNotMismatch` | A limit never ends as `rule_no_match`. |
| `mismatchIsNotRate` | A reply without a valid candidate never ends as `rate_limited`. |
| `parallelNeverRetries` | A parallel child's limit never retries the parallel step. |
| `checkpointsCorrect` | The resume point is the step that owns the stop. |
| `monitorDoesNotRetry` | A loop monitor judge continues only with an untried candidate and never reruns. |
| `limitShortCircuits` | No method after the one that hit the limit is called. |
| `retryRestartsAtFirstMethod` | Only a normal step retries. |

`correct` is the conjunction. `stepWrongReason` (a limit reported as `rule_no_match`) breaks
`rateIsNotMismatch`, and `stepParallelRetry` (a parallel retry after a limit) breaks
`parallelNeverRetries`.

## Running

Quint 0.32.0, from this directory.

```sh
quint typecheck phase3RateLimit.qnt
quint run phase3RateLimit.qnt --backend=typescript --seed=0x378 --max-samples=3000 --max-steps=12 --invariant=correct
quint run phase3RateLimit.qnt --backend=typescript --seed=0x378 --max-samples=3000 --max-steps=12 --step=stepWrongReason --invariant=rateIsNotMismatch
quint run phase3RateLimit.qnt --backend=typescript --seed=0x378 --max-samples=3000 --max-steps=12 --step=stepParallelRetry --invariant=parallelNeverRetries
```

The first run reports no violation; the last two report one. `quint-verify.json` checks
`correct` with `quint verify` in CI.

## Tests that use the model

- `src/__tests__/phase3-rate-limit-mbt.integration.test.ts` generates 40 traces from seed `0x37e`
  with `src/__tests__/helpers/quint-mbt.ts`, turns each action into a provider reply, runs the
  real engine, and checks that the run ends where the model's run ends: abort kind, resume point,
  fallback providers used, and the number of judgment calls per provider.
- `src/__tests__/engine-phase3-rate-limit.integration.test.ts` covers the cases of the design one
  by one, and `src/__tests__/judge-status-rate-limit.test.ts` covers `judgeStatus` alone.
