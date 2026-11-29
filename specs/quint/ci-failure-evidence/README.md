# CI failure evidence (issues j5ik2o/takt#116 and #256)

This Quint model covers evidence completeness and routing for a completed CI failure in the
merge workflows. `fixedCode` models #256 at `c3ad7a13d`. `currentCode` retains the historical
baseline before #116 for comparison.

## Model and implementation

The model represents failures as a set of evidence kinds. `Diagnosable` means a failed Actions
job has a log. `NotStarted` represents a job cancelled before starting that has no log.
`Missing` represents other unavailable Actions evidence, including a fail-fast cancellation with
no log. Both `NotStarted` and `Missing` make the evidence incomplete. An `External` check has
no Actions log and does not affect the completeness of the other checks.

| Quint state or action | Production at `c3ad7a13d` |
|---|---|
| `init`, `initWith`, `failed` | The failed CI status is given to `collectPrCiFailure` in `src/infra/github/pr-ci.ts`. |
| `collect`, `complete`, `hasLog(failed)` | `collectPrCiFailure` and its `processJobs` helper collect logs and record gaps. `saveCiFailureEvidence` and `saveIndex` in `src/infra/workflow/system/ci-failure-evidence.ts` index the evidence. `resolvePrCiFailure` in `src/infra/workflow/system/system-pr-ci.ts` returns `complete` and `logCount`. |
| `investigate`, `investigateAs`, `verdict` | `investigate_ci` in `builtins/ja/workflows/merge-prepare.yaml` produces `structured.investigate_ci.verdict`. The model allows any of the three verdicts for any evidence. |
| `refresh`, `phase`, `stopReason` | The `refresh_ci` rules in the same workflow check `complete` and the rerun budget before routing by verdict. The defect rule requires `logCount > 0`. `ci_stopped` comments and aborts. |
| `fix`, `fixRounds` | The same workflow runs `fix_ci`, `review_ci_fix`, and `push_ci_fix`. `resolvePrCiFailure` reads the `push_ci_fix` iteration counter. The model takes this path as one transition to a new CI result. |
| `rerun`, `rerunCount` | `rerunCiEffect` in `src/infra/workflow/system/system-pr-ci.ts` guards the rerun. `rerunPrCi` in `src/infra/github/pr-ci.ts` reruns failed jobs. `resolvePrCiFailure` counts saved rerun effect results. |
| `nextCi`, `Merged` | `wait_ci` in the same workflow reads CI after a fix or rerun. `Merged` represents the recovery routing reaching the merge path after CI passes. |

## Invariants

| Name | Meaning |
|---|---|
| `mergeOnlyWhenNothingFailed` | Recovery reaches the merge path only when the modeled CI result has no failures. |
| `missingEvidenceBlocksRecovery` | Incomplete Actions evidence, including cancellation before start with no log, blocks both fix and rerun. |
| `fixNeedsDiagnosis` | A fix needs a failed job with a log. |
| `rerunNeedsActionsJob` | A rerun needs a failed Actions job with a log. |
| `incompleteStopIsJustified` | A stop for incomplete evidence requires missing Actions evidence or no failed Actions job with a log. |
| `bounded` | At most two fix rounds and one rerun. |

`safety` checks all six together.

## Verification record

Commands run from this directory with Quint 0.32.0.

```sh
quint test ciFailureEvidence_test.qnt --main fixedCodeTest
quint test ciFailureEvidence_test.qnt --main currentCodeTest

quint run ciFailureEvidence.qnt --main fixedCode --invariant safety \
  --witnesses collected investigated fixReachedWithExternalBeside stoppedForMissing fixedOnce reranOnce merged \
  --max-samples 20000 --max-steps 30 --seed 0x116
```

All 8 scenario tests passed (6 for `fixedCodeTest` and 2 for `currentCodeTest`). The
`fixedCode` run found 0 violations in 20,000 samples with a 30-step limit. The model caps
recovery at 2 fix rounds (`MAX_FIX_ROUNDS`) and 1 rerun. The longest trace had 16 states
(15 transitions), and the shortest had 4 states. `Stopped` and `Merged` are terminal.

| Witness | Action or outcome confirmed | Traces out of 20,000 |
|---|---|---:|
| `collected` | `collect` | 20,000 |
| `investigated` | `investigate` | 20,000 |
| `fixReachedWithExternalBeside` | `refresh` routes to fix with an external failure beside the Actions failure | 406 |
| `stoppedForMissing` | `refresh` stops for missing evidence | 11,548 |
| `fixedOnce` | `fix` | 855 |
| `reranOnce` | `rerun` | 913 |
| `merged` | A later CI result reaches the merge path | 71 |

All five actions in `step` ran. The initial `Collect` state is produced by `init`.
The run's example trace showed both `fix` and `rerun` advancing through `nextCi`.

### Counterexamples from deliberately changed models

In temporary copies, change only the `FIXED` branch of `isComplete`. Use the same
sample limit, step limit, and seed as above. The three runs below each reported a violation.

| Temporary condition | Invariant checked | Counterexample |
|---|---|---|
| `not(checks.contains(Missing)) and (checks.contains(Diagnosable) or checks.contains(NotStarted))` | `--invariants missingEvidenceBlocksRecovery rerunNeedsActionsJob incompleteStopIsJustified` | `Diagnosable` and `NotStarted` reach `RerunCi`, violating `missingEvidenceBlocksRecovery`. |
| Same condition | `--invariants rerunNeedsActionsJob` | `External` and `NotStarted` reach `RerunCi` without a log, violating `rerunNeedsActionsJob`. |
| Add `and not(checks.contains(External))` to the #256 condition | `--invariants missingEvidenceBlocksRecovery rerunNeedsActionsJob incompleteStopIsJustified` | `Diagnosable` and `External` reach `Stopped` with `IncompleteEvidence`, violating `incompleteStopIsJustified`. |

### TypeScript regression tests

The scenario results and sampled traces complement the Vitest regressions in
`src/__tests__/pr-status.test.ts`, `src/__tests__/system-pr-status.test.ts`,
`src/__tests__/workflow-resume-results.integration.test.ts`, and
`src/__tests__/it-merge-workflow-execution.test.ts`.
The repository's classified Vitest runners passed all 716 tests in these files
(99 unit, 78 light integration, and 539 heavy integration). The standalone
`releaseVerificationWiring.test.ts` run passed all 98 tests.

## Limits

The model takes a completed failure on a matching HEAD as input. It abstracts away check-to-job
mapping and run job enumeration, log storage failures, HEAD changes, timeouts, review and push
failures, and how GitHub status determines `ci.passed`. A rerun models external failures as
persisting. `Merged` describes the CI routing only. Production evaluates the other merge
conditions separately.

The model starts with fresh CI results. On resume, `WorkflowResultsStore.initialize`
(`src/core/workflow/run/workflow-results.ts`) uses `invalidateRestoredCiFailure`
(`src/core/workflow/system/pr-ci.ts`) to replace restored evidence. The model has no resume
transition, so it cannot check that behavior.
