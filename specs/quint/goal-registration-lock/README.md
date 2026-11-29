# Goal registration locks (issues #249 and #251)

This directory holds the Quint model of the locks around one director approval of one goal in one repository R. The design that it checks is `docs/design/upstream-sync-20261129-lock-fix.md`. The artifacts of the reservation itself (goal, branch, `registered` event, verification record) and the crashes between their writes are modelled in `../goal-registration-recovery/`.

## Files

| File | Contents |
|---|---|
| `goalRegistrationLock.qnt` | The model. `goalRegistrationLockCore` takes three constants; `mergedCode`, `verifyOutsideOnly`, `recheckWithoutAssignmentLock`, and `fixedCode` are its instances. |

## What is modelled

One approval of a director proposal that names the repository manager of R. The proposal was valid when the reservation was saved. The approval runs `beginVerification`, `finishVerification`, `acquireAssignment`, `acquireLifecycle`, `recheck`, and `writeRegistration`. Other operations on R interleave with it at any step:

| Action | Code | Lock |
|---|---|---|
| `addToWorkspace`, `removeFromWorkspace` | `addWorkspaceRepository` / `removeWorkspaceRepository` → `updateWorkspace` (`src/infra/config/global/workspaceRegistry.ts`) | L_W, then A_R |
| `fireRepositoryManager` | `fireDirectorManager` (`src/features/director/managerLifecycle.ts`) | L_R |
| `prepareRepositoryManager` | `takt_add_manager` (`src/features/director/mcp.ts`) → `addDirectorManager` | A_R for the HTTP batch |
| `createGoalProbe` | `createTaktGoal` for another goal (`src/features/mcp/goalOperations.ts`) | L_R |
| `beginVerification` .. `finishVerification` | `prepareReservedGoalRegistration` (`src/infra/goals/service.ts`) | none after the fix; L_R in the merged code |
| `acquireAssignment`, `acquireLifecycle` | `approve_summary` in `src/features/manager/conversationService.ts` | A_R, then L_R |
| `recheck` | `isApprovedManagerAssigned` (`src/features/director/managers.ts`) | under A_R and L_R |
| `writeRegistration` | `commitReservedGoalRegistration` (`src/infra/goals/service.ts`) and the conversation commit | under A_R and L_R |

L_R is the lifecycle lock of the repository manager, A_R the assignment lock of R, L_W the lifecycle lock of a workspace manager. The function names after the fix are the names that the design fixes.

Lock waits are not timed. The code gives up a lock acquisition after 5 seconds. An operation that finds L_R held by the approval while the approval verifies records `blockedByVerification`, because a verification can take longer than that. A lock held only for the writes is a short wait, so the operation is not enabled until the lock is free.

## Instances

| `--main` | Verification | Recheck under the locks | Writes hold A_R |
|---|---|---|---|
| `mergedCode` | inside L_R (`95feaa1ec`) | no | no |
| `verifyOutsideOnly` | before the locks | no | no |
| `recheckWithoutAssignmentLock` | before the locks | yes | no |
| `fixedCode` | before the locks | yes | yes |

## Invariants

| Invariant | Meaning |
|---|---|
| `noLockWaitOnVerification` | No other operation on R waits for a lock that the approval holds while it verifies (#249). |
| `registeredForApprovedManager` | The goal is written only while the approved manager is active and owns R (#251). |
| `stoppedApprovalLeavesNothing` | An approval that stops after a failed verification or a failed recheck writes nothing and releases its reservation. |
| `withdrawnProposalCleared` | A proposal withdrawn by the recheck is cleared, so the next approval needs a new proposal. |
| `atMostOneRegistration` | The approval writes at most one goal and one `registered` event. |

## Runs

All runs used `quint` 0.32.0. Random runs used `quint run goalRegistrationLock.qnt --seed=0x249 --max-samples=10000 --max-steps=20` unless the row says otherwise. Bounded runs used `quint verify` (Apalache, bundled with Quint).

| `--main` | `--invariant` | Result |
|---|---|---|
| `mergedCode` | `noLockWaitOnVerification` | Violation. `quint verify --max-steps=12`: `beginVerification`, then `createGoalProbe` while L_R is held for verification. |
| `mergedCode` | `registeredForApprovedManager` | Violation. `quint verify --max-steps=12`: `addToWorkspace` while the approval holds L_R, then `writeRegistration`. |
| `mergedCode` | the other three | No violation found |
| `verifyOutsideOnly` | `registeredForApprovedManager` | Violation. `quint verify --max-steps=12`: `addToWorkspace` after the verification, before the locks. |
| `verifyOutsideOnly` | the other four | No violation found |
| `recheckWithoutAssignmentLock` | `registeredForApprovedManager` | Violation. `quint verify --max-steps=12`: `recheck` passes, `addToWorkspace` runs, then `writeRegistration`. |
| `recheckWithoutAssignmentLock` | the other four | No violation found |
| `fixedCode` | each of the five | No violation found |
| `fixedCode` | `safety`, `--max-samples=100000 --max-steps=30` | No violation found |
| `fixedCode` | `safety`, `quint verify --max-steps=25` | No violation found |

The first two `mergedCode` violations are the two measurements in https://github.com/j5ik2o/takt/issues/249 and https://github.com/j5ik2o/takt/issues/251.

Three of the invariants have no instance that breaks them, so each was checked against one mutation of a temporary copy of the model, run on `fixedCode` with the same seed and bounds. Each mutation was found:

| Mutation | Invariant | Result |
|---|---|---|
| `recheck` withdraws but keeps `approval' = approval` | `stoppedApprovalLeavesNothing` | Violation |
| `recheck` withdraws but keeps `proposalPending' = proposalPending` | `withdrawnProposalCleared` | Violation |
| `writeRegistration` leaves `pc' = Checked`, so the writes can run again | `atMostOneRegistration` | Violation |

The `fixedCode` run with 100000 samples also passed `--witnesses`. Every action and both interleavings that the fix allows were reached:

| Witness | Traces out of 100000 |
|---|---|
| `didBeginVerification` | 99993 |
| `didVerificationPass` | 50122 |
| `didVerificationFail` | 49815 |
| `didAcquireAssignment` | 49940 |
| `didAcquireLifecycle` | 49735 |
| `didRecheckPass` | 7058 |
| `didWithdraw` | 42560 |
| `didWrite` | 7049 |
| `didAddToWorkspace` | 99990 |
| `didRemoveFromWorkspace` | 99978 |
| `didFire` | 96349 |
| `didFireRefused` | 6597 |
| `didPrepare` | 93428 |
| `didCreate` | 100000 |
| `fireDuringVerification` | 27629 |
| `addDuringVerification` | 41568 |

Every random trace reached the step limit (31 states), so no run stopped in a deadlock.

## Limits of the model

- One approval, one repository, one proposal that names the repository manager. A proposal that names a workspace manager is the same check with the owners swapped; it is not a separate instance.
- Lock waits have no time. A wait on a lock held for the short writes is assumed to end within the 5 second deadline.
- Lock order is not modelled as a separate property. The design checks it against every acquisition in the code.
- The writes are one step. Crashes between them, event delivery, and re-verification of a saved goal are in `../goal-registration-recovery/`.
- A manager-TUI approval (assignment kind `repository` or `workspace`) does not recheck the manager, by the upstream design. It is not modelled here.
- The model and the code are not linked mechanically. The code tests are listed in the design.
