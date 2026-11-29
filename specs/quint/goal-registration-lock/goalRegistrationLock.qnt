// -*- mode: Bluespec; -*-
// Locks around one director approval of a goal for one repository R (issues #249 and #251).
//
// Source correspondence (src/ after the fix in docs/design/upstream-sync-20261129-lock-fix.md):
//   features/manager/conversationService.ts   approve_summary: the entry check, beginPreparation ..
//                                             writeRegistration, the reservation kept or released
//   infra/goals/service.ts                    prepareGoalCreation, prepareReservedGoalRegistration
//                                             (fetch and verification, no lock),
//                                             commitGoalRegistration (recheck and writes)
//   infra/goals/registrationVerification.ts   readRegistrationVerificationSetting -> `settingRequired`
//   features/director/managers.ts             resolveRepositoryOwner (the manager recheck)
//   infra/conversations/assignmentLock.ts     assignment lock A_R  -> variable `ar`
//   infra/conversations/managerLifecycleLock.ts  lifecycle lock L_R -> variable `lr`
//   infra/config/global/workspaceRegistry.ts  addToWorkspace, removeFromWorkspace (hold A_R)
//   features/director/managerLifecycle.ts     fireRepositoryManager (holds L_R),
//                                             prepareRepositoryManager (director MCP holds A_R)
//   features/mcp/goalOperations.ts            createGoalProbe (public MCP creation needs L_R)
//   config.yaml (global and project)          changeSetting: nobody locks it
//
// The approval names the repository manager of R, which was active and owned R when the
// reservation was saved. `savedGoal`, fixed at init, chooses between two reservations:
//   false  nothing written yet. Preparation fetches the start branch and verifies the
//          specifications when the setting requires it; the commit creates goal, branch, event.
//   true   goal.json, its branch and its registered event exist with a pending verification
//          (an earlier turn stopped). Preparation re-verifies when the setting requires it; the
//          commit records the verification (passed, or not_required) and confirms the approval.
// Lock waits are not timed: an operation that finds L_R held by the approval while the approval
// is still preparing records `blockedByPreparation`, because in the code that wait outlasts the
// 5 s acquisition deadline. A lock held only for the short writes is a wait that ends, so the
// operation is simply not enabled until the lock is free.
// Not modelled: crashes between the writes (goalRegistrationRecovery covers them), the workspace
// lifecycle lock L_W, a second approval or another writer of the same reservation, a reservation
// with an orphan branch or unconfirmed event delivery (rejected in preparation before any of
// this), and the conversation save after the locks are released (one step here).

module goalRegistrationLockCore {
  // false: preparation (fetch and verification) runs inside L_R (the merged code at 95feaa1ec).
  const PREPARE_OUTSIDE_LOCK: bool
  // true: under the locks, the commit reads the verification setting again from the files and
  // stops when it differs from the value that preparation used. false: it compares the value that
  // preparation used with itself (the cached read at 95feaa1ec), so the comparison always passes.
  const RECHECK_SETTING_FRESH: bool
  // true: under L_R, the commit checks that the stored manager is not fired (the fired mark is
  // written under L_R). It does not check the owner of R. This is the #249 part.
  const RECHECK_FIRED_UNDER_LIFECYCLE_LOCK: bool
  // true: under the locks, the commit checks the owner of R (see RESOLVE_OWNER_AT_COMMIT).
  // This covers the fired check too. This is the #251 part.
  const RECHECK_MANAGER_UNDER_LOCK: bool
  // true: the writes also hold A_R, the lock that workspace membership changes take.
  const COMMIT_HOLDS_ASSIGNMENT_LOCK: bool
  // false: approve_summary resolves the manager stored in the reservation before anything else
  // and fails when it is no longer active (operation_failed at 95feaa1ec, L200-202).
  // true: the entry does not resolve it. The commit requires the stored manager to own R for a new
  // goal, and records the current active owner of R for a saved goal.
  const RESOLVE_OWNER_AT_COMMIT: bool

  type Owner = RepositoryManager | WorkspaceManager
  type Holder = Free | Approval
  type ApprovalRecord = NoApproval | ReservedApproval | RegisteredApproval
  type Pc =
    | Reserved            // approval=reserved is durable; the approval command may (re)start
    | Preparing           // fetch and verifier run
    | Prepared            // preparation passed; no lock taken by the commit yet
    | HoldingAssignment   // A_R taken (or skipped when the commit does not take it)
    | HoldingLifecycle    // L_R taken
    | Checked             // recheck passed (or skipped)
    | Registered          // writes done, approval=registered; locks released
    | Released            // new goal: verification failed or the setting changed; reservation released
    | Withdrawn           // new goal: the approved manager lost R; reservation and proposal cleared
    | Kept                // saved goal: stopped; reservation, proposal and artifacts kept

  var pc: Pc
  var savedGoal: bool
  var owner: Owner
  var repositoryFired: bool
  var settingRequired: bool        // the verification setting in the files right now
  var preparedRequired: bool       // the value preparation read and acted on
  var lr: Holder
  var ar: Holder
  var approval: ApprovalRecord
  var recordedManager: Owner       // the manager the approval record names
  var proposalPending: bool
  var goal: bool
  var branch: bool
  var goalCreates: int
  var registeredEvents: int
  var writtenOwner: Owner          // ghost: owner of R at the moment of the writes
  var writtenFired: bool           // ghost: the written owner was fired at the writes
  var writtenNotRequired: bool     // ghost: the writes recorded not_required (no verifier run)
  var settingAtRecheck: bool       // ghost: the setting in the files when the recheck ran
  var wasKept: bool                // ghost: the reservation was kept after a stop at least once
  var blockedByPreparation: bool   // ghost: an operation waited on a lock held for preparation
  var lastAction: str              // ghost: for the action witnesses

  action init = {
    nondet saved = Set(true, false).oneOf()
    nondet required = Set(true, false).oneOf()
    all {
      pc' = Reserved, savedGoal' = saved, owner' = RepositoryManager, repositoryFired' = false,
      settingRequired' = required, preparedRequired' = required, lr' = Free, ar' = Free,
      approval' = ReservedApproval, recordedManager' = RepositoryManager, proposalPending' = true,
      goal' = saved, branch' = saved, goalCreates' = 0, registeredEvents' = if (saved) 1 else 0,
      writtenOwner' = RepositoryManager, writtenFired' = false, writtenNotRequired' = false,
      settingAtRecheck' = required, wasKept' = false, blockedByPreparation' = false, lastAction' = "init",
    }
  }

  val storedManagerActive = owner == RepositoryManager and not(repositoryFired)
  // A workspace manager is not fired in this model: firing it refuses while R has an unfinished goal.
  val activeOwnerExists = owner == WorkspaceManager or not(repositoryFired)
  /// The approval command passes the entry of approve_summary.
  val entryAccepts = RESOLVE_OWNER_AT_COMMIT or storedManagerActive

  action keepWrites = all {
    goal' = goal, branch' = branch, goalCreates' = goalCreates, registeredEvents' = registeredEvents,
    writtenOwner' = writtenOwner, writtenFired' = writtenFired, writtenNotRequired' = writtenNotRequired,
  }

  action keepFixed = all {
    savedGoal' = savedGoal, recordedManager' = recordedManager, settingAtRecheck' = settingAtRecheck,
    wasKept' = wasKept,
  }

  // ---- The approval ----------------------------------------------------------------------

  action beginPreparation = all {
    pc == Reserved,
    entryAccepts,
    PREPARE_OUTSIDE_LOCK or lr == Free,
    pc' = Preparing,
    preparedRequired' = settingRequired,
    lr' = if (PREPARE_OUTSIDE_LOCK) lr else Approval,
    ar' = ar, owner' = owner, repositoryFired' = repositoryFired, settingRequired' = settingRequired,
    approval' = approval, proposalPending' = proposalPending,
    blockedByPreparation' = blockedByPreparation, keepWrites, keepFixed, lastAction' = "beginPreparation",
  }

  /// The verifier runs only when the setting read in preparation requires it; otherwise it passes.
  action finishPreparationWith(verdictPassed: bool): bool = {
    val passed = verdictPassed or not(preparedRequired)
    all {
      pc == Preparing,
      pc' = if (passed) Prepared else if (savedGoal) Kept else Released,
      lr' = if (passed) lr else Free,
      approval' = if (passed or savedGoal) approval else NoApproval,
      ar' = ar, owner' = owner, repositoryFired' = repositoryFired, settingRequired' = settingRequired,
      preparedRequired' = preparedRequired, proposalPending' = proposalPending,
      blockedByPreparation' = blockedByPreparation, keepWrites,
      savedGoal' = savedGoal, recordedManager' = recordedManager, settingAtRecheck' = settingAtRecheck,
      wasKept' = (wasKept or (not(passed) and savedGoal)),
      lastAction' = if (passed) "preparationPassed" else "verificationFailed",
    }
  }

  action finishPreparation = {
    nondet verdictPassed = Set(true, false).oneOf()
    finishPreparationWith(verdictPassed)
  }

  /// Global order: A_R before L_R, the order the director MCP batch already uses.
  action acquireAssignment = all {
    pc == Prepared,
    not(COMMIT_HOLDS_ASSIGNMENT_LOCK) or ar == Free,
    pc' = HoldingAssignment,
    ar' = if (COMMIT_HOLDS_ASSIGNMENT_LOCK) Approval else ar,
    lr' = lr, owner' = owner, repositoryFired' = repositoryFired, settingRequired' = settingRequired,
    preparedRequired' = preparedRequired, approval' = approval, proposalPending' = proposalPending,
    blockedByPreparation' = blockedByPreparation, keepWrites, keepFixed, lastAction' = "acquireAssignment",
  }

  action acquireLifecycle = all {
    pc == HoldingAssignment,
    lr == Free or lr == Approval,
    pc' = HoldingLifecycle, lr' = Approval,
    ar' = ar, owner' = owner, repositoryFired' = repositoryFired, settingRequired' = settingRequired,
    preparedRequired' = preparedRequired, approval' = approval, proposalPending' = proposalPending,
    blockedByPreparation' = blockedByPreparation, keepWrites, keepFixed, lastAction' = "acquireLifecycle",
  }

  action recheck = {
    val settingSeen = if (RECHECK_SETTING_FRESH) settingRequired else preparedRequired
    val settingChanged = settingSeen != preparedRequired
    val managerOk = if (RECHECK_MANAGER_UNDER_LOCK) {
        if (savedGoal and RESOLVE_OWNER_AT_COMMIT) activeOwnerExists else storedManagerActive
      } else if (RECHECK_FIRED_UNDER_LIFECYCLE_LOCK) not(repositoryFired)
      else true
    val stop = settingChanged or not(managerOk)
    all {
      pc == HoldingLifecycle,
      pc' = if (not(stop)) Checked else if (savedGoal) Kept else if (not(managerOk)) Withdrawn else Released,
      lr' = if (stop) Free else lr,
      ar' = if (stop) Free else ar,
      approval' = if (stop and not(savedGoal)) NoApproval else approval,
      proposalPending' = if (stop and not(savedGoal) and not(managerOk)) false else proposalPending,
      recordedManager' = if (not(stop) and savedGoal and RESOLVE_OWNER_AT_COMMIT) owner else recordedManager,
      settingAtRecheck' = settingRequired,
      wasKept' = (wasKept or (stop and savedGoal)),
      savedGoal' = savedGoal, owner' = owner, repositoryFired' = repositoryFired,
      settingRequired' = settingRequired, preparedRequired' = preparedRequired,
      blockedByPreparation' = blockedByPreparation, keepWrites,
      lastAction' = if (not(stop)) "recheckPassed" else if (savedGoal) "keep"
        else if (not(managerOk)) "withdraw" else "settingChanged",
    }
  }

  /// New goal: registerProject, createGoalBranch, store.create, saveManagerEvent.
  /// Saved goal: the verification record in goal.json. Then the conversation commits
  /// approval=registered. Crashes between them are the other model's concern.
  action writeRegistration = all {
    pc == Checked,
    pc' = Registered, goal' = true, branch' = true,
    goalCreates' = if (savedGoal) goalCreates else goalCreates + 1,
    registeredEvents' = if (savedGoal) registeredEvents else registeredEvents + 1,
    approval' = RegisteredApproval, proposalPending' = false,
    writtenOwner' = owner, writtenFired' = (owner == RepositoryManager and repositoryFired),
    writtenNotRequired' = not(preparedRequired),
    lr' = Free, ar' = Free, owner' = owner, repositoryFired' = repositoryFired,
    settingRequired' = settingRequired, preparedRequired' = preparedRequired, keepFixed,
    blockedByPreparation' = blockedByPreparation, lastAction' = "writeRegistration",
  }

  /// The person approves the kept reservation again (with reverifyRegistration for a saved goal).
  action retryApproval = all {
    pc == Kept,
    pc' = Reserved,
    lr' = lr, ar' = ar, owner' = owner, repositoryFired' = repositoryFired,
    settingRequired' = settingRequired, preparedRequired' = preparedRequired, approval' = approval,
    proposalPending' = proposalPending, blockedByPreparation' = blockedByPreparation,
    keepWrites, keepFixed, lastAction' = "retryApproval",
  }

  // ---- Other operations on R -------------------------------------------------------------

  action keepApproval = all {
    pc' = pc, lr' = lr, ar' = ar, approval' = approval, proposalPending' = proposalPending,
    preparedRequired' = preparedRequired, keepWrites, keepFixed,
  }

  /// addWorkspaceRepository: updateWorkspace holds L_W, then A_R.
  action addToWorkspace = all {
    owner == RepositoryManager, ar == Free,
    owner' = WorkspaceManager, repositoryFired' = repositoryFired, settingRequired' = settingRequired,
    blockedByPreparation' = blockedByPreparation, keepApproval, lastAction' = "addToWorkspace",
  }

  action removeFromWorkspace = all {
    owner == WorkspaceManager, ar == Free,
    owner' = RepositoryManager, repositoryFired' = repositoryFired, settingRequired' = settingRequired,
    blockedByPreparation' = blockedByPreparation, keepApproval, lastAction' = "removeFromWorkspace",
  }

  /// fireDirectorManager for the repository manager: holds L_R, refuses while a goal is unfinished.
  /// While the approval holds L_R for preparation, the wait passes the 5 s deadline.
  action fireRepositoryManager = all {
    owner == RepositoryManager, not(repositoryFired),
    lr == Free or pc == Preparing,
    val blocked = lr == Approval
    all {
      repositoryFired' = if (blocked or goal) repositoryFired else true,
      blockedByPreparation' = (blockedByPreparation or blocked),
      owner' = owner, settingRequired' = settingRequired, keepApproval,
      lastAction' = if (blocked) "fireBlocked" else if (goal) "fireRefused" else "fire",
    },
  }

  /// takt_add_manager on the director MCP: holds A_R for the batch, clears the fired mark.
  action prepareRepositoryManager = all {
    owner == RepositoryManager, repositoryFired, ar == Free,
    repositoryFired' = false, owner' = owner, settingRequired' = settingRequired,
    blockedByPreparation' = blockedByPreparation, keepApproval, lastAction' = "prepare",
  }

  /// createTaktGoal for another goal of R: it needs L_R and writes nothing this model tracks.
  action createGoalProbe = all {
    lr == Free or pc == Preparing,
    blockedByPreparation' = (blockedByPreparation or lr == Approval),
    owner' = owner, repositoryFired' = repositoryFired, settingRequired' = settingRequired, keepApproval,
    lastAction' = if (lr == Approval) "createBlocked" else "create",
  }

  /// A person edits manager.verify_on_register or assistant.formal_spec. No lock covers config.yaml.
  action changeSetting = all {
    settingRequired' = not(settingRequired),
    owner' = owner, repositoryFired' = repositoryFired,
    blockedByPreparation' = blockedByPreparation, keepApproval, lastAction' = "changeSetting",
  }

  action step = any {
    beginPreparation, finishPreparation, acquireAssignment, acquireLifecycle, recheck,
    writeRegistration, retryApproval, addToWorkspace, removeFromWorkspace, fireRepositoryManager,
    prepareRepositoryManager, createGoalProbe, changeSetting,
  }

  // ---- Invariants -------------------------------------------------------------------------

  /// #249: no other operation on R waits for a lock that the approval holds while it fetches or
  /// verifies.
  val noLockWaitOnPreparation = not(blockedByPreparation)

  /// #249: a record of not_required (no verifier run) is written only when the files did not
  /// require verification at the recheck under the locks.
  val noStaleNotRequired =
    (approval == RegisteredApproval and writtenNotRequired) implies not(settingAtRecheck)

  /// #249: the writes never happen for a manager that is fired at the writes. The merged code
  /// gets this from holding L_R through verification, so moving preparation out must keep it.
  val noRegistrationForFiredManager =
    approval == RegisteredApproval implies not(writtenFired)

  /// #251: the writes happen only while the manager that the approval record names is active and
  /// owns R. A new goal must name the approved (stored) manager.
  val registeredForApprovedManager =
    approval == RegisteredApproval implies and {
      writtenOwner == recordedManager,
      not(writtenFired),
      not(savedGoal) implies recordedManager == RepositoryManager,
    }

  /// #251: while R has an active owner, the approval command passes the entry check of
  /// approve_summary. This checks only the entry guard; that a kept reservation can later be
  /// registered is shown by the witness `registeredAfterKeep`, not by an invariant.
  val reservationNotStuck =
    (pc == Reserved and approval == ReservedApproval and activeOwnerExists) implies entryAccepts

  /// A new-goal approval that stops writes nothing and leaves no reservation behind.
  val stoppedApprovalLeavesNothing =
    (pc == Released or pc == Withdrawn) implies (not(goal) and not(branch) and approval == NoApproval)

  /// A saved goal is never orphaned: its reservation and proposal stay until it is confirmed.
  val savedReservationKept =
    savedGoal implies (goal and branch and approval != NoApproval
      and (approval == ReservedApproval implies proposalPending))

  /// A withdrawn proposal is cleared, so a new approval needs a new proposal.
  val withdrawnProposalCleared = pc == Withdrawn implies not(proposalPending)

  val atMostOneRegistration = goalCreates <= 1 and registeredEvents <= 1

  /// The #249 part of the fix.
  val safety249 = and {
    noLockWaitOnPreparation,
    noStaleNotRequired,
    noRegistrationForFiredManager,
    stoppedApprovalLeavesNothing,
    savedReservationKept,
    atMostOneRegistration,
  }

  val safety = and {
    safety249,
    registeredForApprovedManager,
    reservationNotStuck,
    withdrawnProposalCleared,
  }

  // ---- Witnesses (a count above 0 means the action or outcome was reached) ----------------

  val didBeginPreparation = lastAction == "beginPreparation"
  val didPreparationPass = lastAction == "preparationPassed"
  val didVerificationFail = lastAction == "verificationFailed"
  val didAcquireAssignment = lastAction == "acquireAssignment"
  val didAcquireLifecycle = lastAction == "acquireLifecycle"
  val didRecheckPass = lastAction == "recheckPassed"
  val didWithdraw = lastAction == "withdraw"
  val didStopOnSetting = lastAction == "settingChanged"
  val didKeep = lastAction == "keep"
  val didWrite = lastAction == "writeRegistration"
  val didRetry = lastAction == "retryApproval"
  val didAddToWorkspace = lastAction == "addToWorkspace"
  val didRemoveFromWorkspace = lastAction == "removeFromWorkspace"
  val didFire = lastAction == "fire"
  val didFireRefused = lastAction == "fireRefused"
  val didPrepare = lastAction == "prepare"
  val didCreate = lastAction == "create"
  val didChangeSetting = lastAction == "changeSetting"
  val fireDuringPreparation = lastAction == "fire" and pc == Preparing
  val addDuringPreparation = lastAction == "addToWorkspace" and pc == Preparing
  val settingChangeDuringPreparation = lastAction == "changeSetting" and pc == Preparing
  val registeredNotRequired = approval == RegisteredApproval and writtenNotRequired
  val savedGoalConfirmedForWorkspace =
    approval == RegisteredApproval and savedGoal and recordedManager == WorkspaceManager
  val keptAfterSettingChange = lastAction == "keep" and settingRequired != preparedRequired
  val registeredAfterKeep = approval == RegisteredApproval and wasKept
}

/// The merged code at 95feaa1ec: preparation inside L_R, no recheck, no A_R, the entry resolves
/// the stored manager.
module mergedCode {
  import goalRegistrationLockCore(PREPARE_OUTSIDE_LOCK = false, RECHECK_SETTING_FRESH = false,
    RECHECK_FIRED_UNDER_LIFECYCLE_LOCK = false, RECHECK_MANAGER_UNDER_LOCK = false, COMMIT_HOLDS_ASSIGNMENT_LOCK = false,
    RESOLVE_OWNER_AT_COMMIT = false).*
}

/// Preparation moved out of the lock, nothing else changed (the setting is compared with the
/// cached value, and no fired check).
module verifyOutsideOnly {
  import goalRegistrationLockCore(PREPARE_OUTSIDE_LOCK = true, RECHECK_SETTING_FRESH = false,
    RECHECK_FIRED_UNDER_LIFECYCLE_LOCK = false, RECHECK_MANAGER_UNDER_LOCK = false, COMMIT_HOLDS_ASSIGNMENT_LOCK = false,
    RESOLVE_OWNER_AT_COMMIT = false).*
}

/// The #249 part of the fix alone: preparation outside the lock, a fresh setting recheck, and the
/// fired check under L_R.
module fix249Only {
  import goalRegistrationLockCore(PREPARE_OUTSIDE_LOCK = true, RECHECK_SETTING_FRESH = true,
    RECHECK_FIRED_UNDER_LIFECYCLE_LOCK = true, RECHECK_MANAGER_UNDER_LOCK = false, COMMIT_HOLDS_ASSIGNMENT_LOCK = false,
    RESOLVE_OWNER_AT_COMMIT = false).*
}

/// The manager recheck under L_R only; a membership change can slip between the recheck and the writes.
module recheckWithoutAssignmentLock {
  import goalRegistrationLockCore(PREPARE_OUTSIDE_LOCK = true, RECHECK_SETTING_FRESH = true,
    RECHECK_FIRED_UNDER_LIFECYCLE_LOCK = true, RECHECK_MANAGER_UNDER_LOCK = true, COMMIT_HOLDS_ASSIGNMENT_LOCK = false,
    RESOLVE_OWNER_AT_COMMIT = true).*
}

/// Everything except the entry change: the entry still resolves the stored manager.
module storedManagerAtEntry {
  import goalRegistrationLockCore(PREPARE_OUTSIDE_LOCK = true, RECHECK_SETTING_FRESH = true,
    RECHECK_FIRED_UNDER_LIFECYCLE_LOCK = true, RECHECK_MANAGER_UNDER_LOCK = true, COMMIT_HOLDS_ASSIGNMENT_LOCK = true,
    RESOLVE_OWNER_AT_COMMIT = false).*
}

/// The fix.
module fixedCode {
  import goalRegistrationLockCore(PREPARE_OUTSIDE_LOCK = true, RECHECK_SETTING_FRESH = true,
    RECHECK_FIRED_UNDER_LIFECYCLE_LOCK = true, RECHECK_MANAGER_UNDER_LOCK = true, COMMIT_HOLDS_ASSIGNMENT_LOCK = true,
    RESOLVE_OWNER_AT_COMMIT = true).*
}
