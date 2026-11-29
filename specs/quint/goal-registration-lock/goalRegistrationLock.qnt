// -*- mode: Bluespec; -*-
// Locks around one director approval of a goal for one repository R (issues #249 and #251).
//
// Source correspondence (src/ after the fix in docs/design/upstream-sync-20261129-lock-fix.md):
//   features/manager/conversationService.ts   approve_summary: beginVerification .. writeRegistration
//   infra/goals/service.ts                    prepareReservedGoalRegistration (verification),
//                                             commitReservedGoalRegistration (writes)
//   features/director/managers.ts             isApprovedManagerAssigned (the recheck)
//   infra/conversations/assignmentLock.ts     assignment lock A_R  -> variable `ar`
//   infra/conversations/managerLifecycleLock.ts  lifecycle lock L_R -> variable `lr`
//   infra/config/global/workspaceRegistry.ts  addToWorkspace, removeFromWorkspace (hold A_R)
//   features/director/managerLifecycle.ts     fireRepositoryManager (holds L_R),
//                                             prepareRepositoryManager (director MCP holds A_R)
//   features/mcp/goalOperations.ts            createGoalProbe (public MCP creation needs L_R)
//
// The approval names the repository manager of R, which was active and owned R when the
// reservation was saved. Lock waits are not timed: an operation that finds a lock held by the
// approval while the approval is still verifying records `blockedByVerification`, because in the
// code that wait outlasts the 5 s acquisition deadline. A lock held only for the short writes is a
// wait that ends, so the operation is simply not enabled until the lock is free.
// Not modelled: crashes between the writes (goalRegistrationRecovery covers them), the workspace
// lifecycle lock L_W, other goals, and a second approval of the same reservation.

module goalRegistrationLockCore {
  // false: verification runs inside L_R (the merged code at 95feaa1ec).
  const VERIFY_OUTSIDE_LOCK: bool
  // true: after taking the locks, the approval checks again that the approved manager is active
  // and owns R, and withdraws the proposal otherwise.
  const RECHECK_UNDER_LOCK: bool
  // true: the writes also hold A_R, the lock that workspace membership changes take.
  const COMMIT_HOLDS_ASSIGNMENT_LOCK: bool

  type Owner = RepositoryManager | WorkspaceManager
  type Holder = Free | Approval
  type ApprovalRecord = NoApproval | ReservedApproval | RegisteredApproval
  type Pc =
    | Reserved            // approval=reserved is durable
    | Verifying           // the verifier runs
    | Verified            // the verifier passed; no lock taken by the commit yet
    | HoldingAssignment   // A_R taken (or skipped when the commit does not take it)
    | HoldingLifecycle    // L_R taken
    | Checked             // recheck passed (or skipped)
    | Registered          // goal, branch and registered event written; locks released
    | Released            // verification failed; reservation released
    | Withdrawn           // recheck failed; reservation released and proposal cleared

  var pc: Pc
  var owner: Owner
  var repositoryFired: bool
  var lr: Holder
  var ar: Holder
  var approval: ApprovalRecord
  var proposalPending: bool
  var goal: bool
  var branch: bool
  var goalCreates: int
  var registeredEvents: int
  var writtenOwner: Owner          // ghost: owner of R at the moment of the writes
  var writtenFired: bool           // ghost: fired state of the approved manager at the writes
  var blockedByVerification: bool  // ghost: an operation waited on a lock held for verification
  var lastAction: str              // ghost: for the action witnesses

  action init = all {
    pc' = Reserved, owner' = RepositoryManager, repositoryFired' = false, lr' = Free, ar' = Free,
    approval' = ReservedApproval, proposalPending' = true, goal' = false, branch' = false,
    goalCreates' = 0, registeredEvents' = 0, writtenOwner' = RepositoryManager, writtenFired' = false,
    blockedByVerification' = false, lastAction' = "init",
  }

  action keepWrites = all {
    goal' = goal, branch' = branch, goalCreates' = goalCreates, registeredEvents' = registeredEvents,
    writtenOwner' = writtenOwner, writtenFired' = writtenFired,
  }

  // ---- The approval ----------------------------------------------------------------------

  action beginVerification = all {
    pc == Reserved,
    VERIFY_OUTSIDE_LOCK or lr == Free,
    pc' = Verifying,
    lr' = if (VERIFY_OUTSIDE_LOCK) lr else Approval,
    ar' = ar, owner' = owner, repositoryFired' = repositoryFired, approval' = approval,
    proposalPending' = proposalPending, blockedByVerification' = blockedByVerification,
    keepWrites, lastAction' = "beginVerification",
  }

  action finishVerificationWith(passed: bool): bool = all {
    pc == Verifying,
    pc' = if (passed) Verified else Released,
    lr' = if (passed) lr else Free,
    approval' = if (passed) approval else NoApproval,
    ar' = ar, owner' = owner, repositoryFired' = repositoryFired,
    proposalPending' = proposalPending, blockedByVerification' = blockedByVerification,
    keepWrites, lastAction' = if (passed) "verificationPassed" else "verificationFailed",
  }

  action finishVerification = {
    nondet passed = Set(true, false).oneOf()
    finishVerificationWith(passed)
  }

  /// Global order: A_R before L_R, the order the director MCP batch already uses.
  action acquireAssignment = all {
    pc == Verified,
    not(COMMIT_HOLDS_ASSIGNMENT_LOCK) or ar == Free,
    pc' = HoldingAssignment,
    ar' = if (COMMIT_HOLDS_ASSIGNMENT_LOCK) Approval else ar,
    lr' = lr, owner' = owner, repositoryFired' = repositoryFired, approval' = approval,
    proposalPending' = proposalPending, blockedByVerification' = blockedByVerification,
    keepWrites, lastAction' = "acquireAssignment",
  }

  action acquireLifecycle = all {
    pc == HoldingAssignment,
    lr == Free or lr == Approval,
    pc' = HoldingLifecycle, lr' = Approval,
    ar' = ar, owner' = owner, repositoryFired' = repositoryFired, approval' = approval,
    proposalPending' = proposalPending, blockedByVerification' = blockedByVerification,
    keepWrites, lastAction' = "acquireLifecycle",
  }

  action recheck = all {
    pc == HoldingLifecycle,
    val changed = owner != RepositoryManager or repositoryFired
    val withdraw = RECHECK_UNDER_LOCK and changed
    all {
      pc' = if (withdraw) Withdrawn else Checked,
      lr' = if (withdraw) Free else lr,
      ar' = if (withdraw) Free else ar,
      approval' = if (withdraw) NoApproval else approval,
      proposalPending' = if (withdraw) false else proposalPending,
      owner' = owner, repositoryFired' = repositoryFired, blockedByVerification' = blockedByVerification,
      keepWrites, lastAction' = if (withdraw) "withdraw" else "recheckPassed",
    },
  }

  /// prepareGoalBranch, createGoalBranch, store.create, saveManagerEvent, then the conversation
  /// commits approval=registered. Crashes between them are the other model's concern.
  action writeRegistration = all {
    pc == Checked,
    pc' = Registered, goal' = true, branch' = true, goalCreates' = goalCreates + 1,
    registeredEvents' = registeredEvents + 1, approval' = RegisteredApproval, proposalPending' = false,
    writtenOwner' = owner, writtenFired' = repositoryFired,
    lr' = Free, ar' = Free, owner' = owner, repositoryFired' = repositoryFired,
    blockedByVerification' = blockedByVerification, lastAction' = "writeRegistration",
  }

  // ---- Other operations on R -------------------------------------------------------------

  action keepApproval = all {
    pc' = pc, lr' = lr, ar' = ar, approval' = approval, proposalPending' = proposalPending, keepWrites,
  }

  /// addWorkspaceRepository: updateWorkspace holds L_W, then A_R.
  action addToWorkspace = all {
    owner == RepositoryManager, ar == Free,
    owner' = WorkspaceManager, repositoryFired' = repositoryFired,
    blockedByVerification' = blockedByVerification, keepApproval, lastAction' = "addToWorkspace",
  }

  action removeFromWorkspace = all {
    owner == WorkspaceManager, ar == Free,
    owner' = RepositoryManager, repositoryFired' = repositoryFired,
    blockedByVerification' = blockedByVerification, keepApproval, lastAction' = "removeFromWorkspace",
  }

  /// fireDirectorManager for the repository manager: holds L_R, refuses while a goal is unfinished.
  /// While the approval holds L_R for verification, the wait passes the 5 s deadline.
  action fireRepositoryManager = all {
    owner == RepositoryManager, not(repositoryFired),
    lr == Free or pc == Verifying,
    val blocked = lr == Approval
    all {
      repositoryFired' = if (blocked or goal) repositoryFired else true,
      blockedByVerification' = (blockedByVerification or blocked),
      owner' = owner, keepApproval,
      lastAction' = if (blocked) "fireBlocked" else if (goal) "fireRefused" else "fire",
    },
  }

  /// takt_add_manager on the director MCP: holds A_R for the batch, clears the fired mark.
  action prepareRepositoryManager = all {
    owner == RepositoryManager, repositoryFired, ar == Free,
    repositoryFired' = false, owner' = owner,
    blockedByVerification' = blockedByVerification, keepApproval, lastAction' = "prepare",
  }

  /// createTaktGoal for another goal of R: it needs L_R and writes nothing this model tracks.
  action createGoalProbe = all {
    lr == Free or pc == Verifying,
    blockedByVerification' = (blockedByVerification or lr == Approval),
    owner' = owner, repositoryFired' = repositoryFired, keepApproval,
    lastAction' = if (lr == Approval) "createBlocked" else "create",
  }

  action step = any {
    beginVerification, finishVerification, acquireAssignment, acquireLifecycle, recheck,
    writeRegistration, addToWorkspace, removeFromWorkspace, fireRepositoryManager,
    prepareRepositoryManager, createGoalProbe,
  }

  // ---- Invariants -------------------------------------------------------------------------

  /// #249: no other operation on R waits for a lock that the approval holds while verifying.
  val noLockWaitOnVerification = not(blockedByVerification)

  /// #251: the goal is written only while the approved manager is active and owns R.
  val registeredForApprovedManager =
    approval == RegisteredApproval implies (writtenOwner == RepositoryManager and not(writtenFired))

  /// An approval that stops writes nothing and leaves no reservation behind.
  val stoppedApprovalLeavesNothing =
    (pc == Released or pc == Withdrawn) implies (not(goal) and not(branch) and approval == NoApproval)

  /// A withdrawn proposal is cleared, so a new approval needs a new proposal.
  val withdrawnProposalCleared = pc == Withdrawn implies not(proposalPending)

  val atMostOneRegistration = goalCreates <= 1 and registeredEvents <= 1

  val safety = and {
    noLockWaitOnVerification,
    registeredForApprovedManager,
    stoppedApprovalLeavesNothing,
    withdrawnProposalCleared,
    atMostOneRegistration,
  }

  // ---- Witnesses (a count above 0 means the action or outcome was reached) ----------------

  val didBeginVerification = lastAction == "beginVerification"
  val didVerificationPass = lastAction == "verificationPassed"
  val didVerificationFail = lastAction == "verificationFailed"
  val didAcquireAssignment = lastAction == "acquireAssignment"
  val didAcquireLifecycle = lastAction == "acquireLifecycle"
  val didRecheckPass = lastAction == "recheckPassed"
  val didWithdraw = lastAction == "withdraw"
  val didWrite = lastAction == "writeRegistration"
  val didAddToWorkspace = lastAction == "addToWorkspace"
  val didRemoveFromWorkspace = lastAction == "removeFromWorkspace"
  val didFire = lastAction == "fire"
  val didFireRefused = lastAction == "fireRefused"
  val didPrepare = lastAction == "prepare"
  val didCreate = lastAction == "create"
  val fireDuringVerification = lastAction == "fire" and pc == Verifying
  val addDuringVerification = lastAction == "addToWorkspace" and pc == Verifying
}

/// The merged code at 95feaa1ec: verification inside L_R, no recheck, no A_R.
module mergedCode {
  import goalRegistrationLockCore(VERIFY_OUTSIDE_LOCK = false, RECHECK_UNDER_LOCK = false,
    COMMIT_HOLDS_ASSIGNMENT_LOCK = false).*
}

/// Verification moved out of the lock, nothing else changed.
module verifyOutsideOnly {
  import goalRegistrationLockCore(VERIFY_OUTSIDE_LOCK = true, RECHECK_UNDER_LOCK = false,
    COMMIT_HOLDS_ASSIGNMENT_LOCK = false).*
}

/// The recheck runs under L_R only; a membership change can slip between the recheck and the writes.
module recheckWithoutAssignmentLock {
  import goalRegistrationLockCore(VERIFY_OUTSIDE_LOCK = true, RECHECK_UNDER_LOCK = true,
    COMMIT_HOLDS_ASSIGNMENT_LOCK = false).*
}

/// The fix.
module fixedCode {
  import goalRegistrationLockCore(VERIFY_OUTSIDE_LOCK = true, RECHECK_UNDER_LOCK = true,
    COMMIT_HOLDS_ASSIGNMENT_LOCK = true).*
}
