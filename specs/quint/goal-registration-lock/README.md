# Goal registration locks (issues #249 and #251)

This directory holds the Quint model of the locks around one director approval of one goal in one repository R. The design that it checks is `docs/design/upstream-sync-20261129-lock-fix.md`. The artifacts of a new reservation (goal, branch, `registered` event, verification record) and the crashes between their writes are modelled in `../goal-registration-recovery/`.

## Files

| File | Contents |
|---|---|
| `goalRegistrationLock.qnt` | The model. `goalRegistrationLockCore` takes six constants; `mergedCode`, `verifyOutsideOnly`, `fix249Only`, `recheckWithoutAssignmentLock`, `storedManagerAtEntry`, and `fixedCode` are its instances. |

## What is modelled

One approval of a director proposal that names the repository manager of R. The proposal was valid when the reservation was saved. `savedGoal`, chosen at init, selects one of two reservations:

- **New goal.** Nothing is written yet. Preparation fetches the start branch (when the proposal omits it) and verifies the specifications when the setting requires it. The commit creates the goal, its branch, and its `registered` event.
- **Saved goal.** `goal.json`, its branch, and its `registered` event exist with a pending verification, because an earlier turn stopped. Preparation re-verifies when the setting requires it. The commit records the verification (passed, or `not_required`) and confirms the approval. A saved goal whose verification already passed (the turn stopped after the writes, before the conversation commit) is not a separate case here: its commit writes nothing but the conversation, which is the same check of the owner.

The approval runs `beginPreparation`, `finishPreparation`, `acquireAssignment`, `acquireLifecycle`, `recheck`, `writeRegistration`, and, after a stop that keeps the reservation, `retryApproval`. Other operations on R interleave with it at any step:

| Action | Code | Lock |
|---|---|---|
| `addToWorkspace`, `removeFromWorkspace` | `addWorkspaceRepository` / `removeWorkspaceRepository` → `updateWorkspace` (`src/infra/config/global/workspaceRegistry.ts`) | L_W, then A_R |
| `fireRepositoryManager` | `fireDirectorManager` (`src/features/director/managerLifecycle.ts`) | L_R |
| `prepareRepositoryManager` | `takt_add_manager` (`src/features/director/mcp.ts`) → `addDirectorManager` | A_R for the HTTP batch |
| `createGoalProbe` | `createTaktGoal` for another goal (`src/features/mcp/goalOperations.ts`) | L_R |
| `changeSetting` | a person edits `manager.verify_on_register` or `assistant.formal_spec` in a `config.yaml` | none |
| `beginPreparation` | the entry of `approve_summary` (`src/features/manager/conversationService.ts`), then `prepareGoalCreation` / `prepareReservedGoalRegistration` (`src/infra/goals/service.ts`) | none after the fix; L_R in the merged code |
| `finishPreparation` | the fetch and the verifier return | as above |
| `acquireAssignment`, `acquireLifecycle` | `approve_summary` | A_R, then L_R |
| `recheck` | `commitGoalRegistration`: `readRegistrationVerificationSetting`; then the fired check (#249 part) or `resolveRepositoryOwner` (`src/features/director/managers.ts`, #251 part) in `approve_summary` | under L_R (#249 part), under A_R and L_R (#251 part) |
| `writeRegistration` | the writes of `commitGoalRegistration`, then the conversation commit | under A_R and L_R (the conversation commit after them) |
| `retryApproval` | the person sends `approve_summary` again for a kept reservation | none |

L_R is the lifecycle lock of the repository manager, A_R the assignment lock of R, L_W the lifecycle lock of a workspace manager. The function names after the fix are the names that the design fixes.

Lock waits are not timed. The code gives up a lock acquisition after 5 seconds. An operation that finds L_R held by the approval while the approval prepares records `blockedByPreparation`, because a fetch or a verification can take longer than that. A lock held only for the writes is a short wait, so the operation is not enabled until the lock is free.

## Instances

| `--main` | Preparation | Setting recheck | Fired check under L_R | Owner recheck | Writes hold A_R | Entry resolves the stored manager |
|---|---|---|---|---|---|---|
| `mergedCode` | inside L_R (`95feaa1ec`) | cached value | no | no | no | yes |
| `verifyOutsideOnly` | before the locks | cached value | no | no | no | yes |
| `fix249Only` | before the locks | fresh read | yes | no | no | yes |
| `recheckWithoutAssignmentLock` | before the locks | fresh read | (covered by the owner recheck) | yes | no | no |
| `storedManagerAtEntry` | before the locks | fresh read | (covered) | yes | yes | yes |
| `fixedCode` | before the locks | fresh read | (covered) | yes | yes | no |

`fix249Only` is the #249 part of the design on its own: the part that can ship first.

## Invariants

| Invariant | Part | Meaning |
|---|---|---|
| `noLockWaitOnPreparation` | #249 | No other operation on R waits for a lock that the approval holds while it fetches or verifies. |
| `noStaleNotRequired` | #249 | A `not_required` record (no verifier run) is written only when the files did not require verification at the recheck under the locks. |
| `noRegistrationForFiredManager` | #249 | The writes never happen while the written owner is fired. The merged code gets this from holding L_R through verification; moving preparation out must keep it. |
| `stoppedApprovalLeavesNothing` | #249 | A new-goal approval that stops writes nothing and releases its reservation. |
| `savedReservationKept` | #249 | A saved goal keeps its reservation and proposal until the approval is confirmed. |
| `atMostOneRegistration` | #249 | The approval writes at most one goal and one `registered` event. |
| `registeredForApprovedManager` | #251 | The writes happen only while the manager that the approval record names is active and owns R. A new goal must name the approved manager. |
| `reservationNotStuck` | #251 | While R has an active owner, the approval command passes the entry check of `approve_summary`. It checks only that guard, and it holds by the constant in `fixedCode`; that a kept reservation can later register is the witness `registeredAfterKeep`. |
| `withdrawnProposalCleared` | #251 | A proposal withdrawn by the recheck is cleared, so the next approval needs a new proposal. |

`safety249` is the conjunction of the six #249 invariants; `safety` adds the three #251 invariants.

## Runs

All runs used `quint` 0.32.0 on 2026-11-29. Random runs used `quint run goalRegistrationLock.qnt --seed=0x249 --max-samples=10000 --max-steps=20` unless the row says otherwise. "Reproduce seed" is the seed that Quint printed for the violating sample. Bounded runs used `quint verify` with Apalache 0.56.1, which Quint downloads into `~/.quint` on first use.

| `--main` | `--invariant` | Result |
|---|---|---|
| `mergedCode` | `noLockWaitOnPreparation` | Violation (`0x354`): `beginPreparation` holds L_R, then `createGoalProbe` waits |
| `mergedCode` | `noStaleNotRequired` | Violation (`0x10d1`) |
| `mergedCode` | `registeredForApprovedManager` | Violation (`0x249`) |
| `mergedCode` | `reservationNotStuck` | Violation (`0x567`): `addToWorkspace` before the approval starts |
| `mergedCode` | the other five, including `noRegistrationForFiredManager` | No violation found |
| `verifyOutsideOnly` | `noStaleNotRequired` | Violation (`0xb9a`). `quint verify --max-steps=10`: `beginPreparation`, `changeSetting`, `preparationPassed`, `acquireAssignment`, `acquireLifecycle`, `recheckPassed`, `writeRegistration` |
| `verifyOutsideOnly` | `noRegistrationForFiredManager` | Violation (`0xe7df`). `quint verify --max-steps=10`: `beginPreparation`, `fire`, `preparationPassed`, `acquireAssignment`, `acquireLifecycle`, `recheckPassed`, `writeRegistration` |
| `verifyOutsideOnly` | `registeredForApprovedManager`, `reservationNotStuck` | Violation (`0x249`, `0x568`) |
| `verifyOutsideOnly` | the other four | No violation found |
| `fix249Only` | `registeredForApprovedManager`, `reservationNotStuck` | Violation (`0x249`, `0x568`); both exist in `mergedCode` too |
| `fix249Only` | the other seven, including all of `safety249` | No violation found |
| `fix249Only` | `safety249`, `--max-samples=100000 --max-steps=30` | No violation found |
| `fix249Only` | `safety249`, `quint verify --max-steps=25` | No violation found (40 s) |
| `recheckWithoutAssignmentLock` | `registeredForApprovedManager` | Violation (`0x249`). `quint verify --max-steps=10`: `recheckPassed`, `addToWorkspace`, `writeRegistration` |
| `recheckWithoutAssignmentLock` | the other eight | No violation found |
| `storedManagerAtEntry` | `reservationNotStuck` | Violation (`0x568`). `quint verify --max-steps=10`: `addToWorkspace` before the approval starts |
| `storedManagerAtEntry` | the other eight | No violation found |
| `fixedCode` | each of the nine | No violation found |
| `fixedCode` | `safety`, `--max-samples=100000 --max-steps=30` | No violation found |
| `fixedCode` | `safety`, `quint verify --max-steps=25` | No violation found (59 s) |

The `mergedCode` violation of `noLockWaitOnPreparation` also occurs with verification off. A temporary copy that adds `noLockWaitWithoutVerifier = not(blockedByPreparation and not(preparedRequired))` gives a violation on `mergedCode` (`0x45f`: `beginPreparation` with `preparedRequired: false`, then `fireBlocked`) and none on `fixedCode`. This is the measured `git fetch origin` case in the design.

Four invariants have no instance that breaks them, so each was checked against one mutation of a temporary copy of the model, run on `fixedCode` with the same seed and bounds. Each mutation was found:

| Mutation | Invariant | Result |
|---|---|---|
| `recheck` stops a new goal but keeps `approval' = approval` | `stoppedApprovalLeavesNothing` | Violation (`0x45f`) |
| `recheck` withdraws but keeps `proposalPending' = proposalPending` | `withdrawnProposalCleared` | Violation (`0x45f`) |
| `writeRegistration` leaves `pc' = Checked`, so the writes can run again | `atMostOneRegistration` | Violation (`0x3221`) |
| `recheck` releases the reservation of a saved goal when it stops | `savedReservationKept` | Violation (`0x11d9`) |

The `fixedCode` run with 100000 samples and 30 steps also passed `--witnesses`. Every action and the interleavings that the fix allows were reached. The `fix249Only` run reached `fireDuringPreparation` (16626), `didWithdraw` (6615, the fired check), `didStopOnSetting` (7635), and `registeredAfterKeep` (807).

| Witness | Traces out of 100000 |
|---|---|
| `didBeginPreparation` | 99933 |
| `didPreparationPass` | 82938 |
| `didVerificationFail` | 27195 |
| `didAcquireAssignment` | 79723 |
| `didAcquireLifecycle` | 76050 |
| `didRecheckPass` | 23087 |
| `didWithdraw` | 29465 |
| `didStopOnSetting` | 2465 |
| `didKeep` | 19247 |
| `didWrite` | 21594 |
| `didRetry` | 27152 |
| `didAddToWorkspace` | 99537 |
| `didRemoveFromWorkspace` | 98480 |
| `didFire` | 47024 |
| `didFireRefused` | 49050 |
| `didPrepare` | 41413 |
| `didCreate` | 99945 |
| `didChangeSetting` | 99984 |
| `fireDuringPreparation` | 13580 |
| `addDuringPreparation` | 47028 |
| `settingChangeDuringPreparation` | 56320 |
| `registeredNotRequired` | 14272 |
| `savedGoalConfirmedForWorkspace` | 9538 |
| `keptAfterSettingChange` | 19247 |
| `registeredAfterKeep` | 2530 |

The probes (`createGoalProbe`, `changeSetting`) are always enabled, so every random trace reaches the step limit. That says nothing about deadlock or about the approval finishing. `reservationNotStuck` covers only the entry guard; the witness `registeredAfterKeep` shows that a kept reservation can still register. Neither is a liveness proof.

## Correspondence with the code

| Model | Code after the fix | Difference |
|---|---|---|
| `beginPreparation` guard `entryAccepts` | `approve_summary` does not call `resolveDirectorManager` for a reserved approval | — |
| `beginPreparation` .. `finishPreparation` | `prepareReservedGoalRegistration`: `readRegistrationVerificationSetting`, `prepareGoalBranch` (fetch), the verifier | The model joins the fetch and the verifier into one step. Orphan-branch and unconfirmed-delivery rejections happen in preparation and are in `../goal-registration-recovery/`. |
| `recheck` | `resolveRepositoryOwner` in `approve_summary`, then `commitGoalRegistration`: goal and branch, setting, start ref (`assertGoalStart`) | The model checks only the setting and the manager. The goal, branch, and ref checks have no state here. |
| `writeRegistration` | `registerProject`, `createGoalBranch`, `store.create`, `saveManagerEvent` (new goal) or `recordRegistrationReverification` (saved goal), then the conversation commit | One step in the model. In the code the locks are released before the conversation saves `approval: registered` (`src/features/daemon/conversationState.ts` L126–132). A crash in between leaves a reserved approval with a passed (or `not_required`) saved goal. The model's saved goal is pending; the passed case differs only in that the commit writes no verification record, and it is covered by red test 5 of the #251 part in the design, not by this model. |
| `Kept` + `retryApproval` | the turn returns `registration_recovery` or `repository_manager_missing` and keeps the reservation; the person approves again | — |

The model and the code are not linked mechanically. The code tests are listed in the design.

## Limits of the model

- One approval, one repository, one proposal that names the repository manager. A proposal that names a workspace manager is the same check with the owners swapped; it is not a separate instance.
- Lock waits have no time. A wait on a lock held for the short writes is assumed to end within the 5 second deadline.
- Lock order is not modelled as a separate property. The design checks it against every acquisition in the code.
- `changeSetting` flips one boolean: the conjunction of `manager.verify_on_register` and `assistant.formal_spec`. The model check timeout is not modelled, because the commit does not compare it.
- A saved goal always has an active owner in this model: firing either manager refuses while the goal is unfinished. The code path for "no active owner" (`repository_manager_missing`) is not reached here.
- The writes are one step. Crashes between them, event delivery, orphan branches, and a second writer of the same reservation are in `../goal-registration-recovery/` or the code tests.
- A manager-TUI approval (assignment kind `repository` or `workspace`) does not recheck the manager and keeps L_R only, by the upstream design. It is not modelled here.
