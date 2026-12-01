module ciRecoveryLineage {
  type Target = QueueWorker | DirectCli
  type Tip = Source | Successor(Target)
  type SourceProof = Confirmed | LegacyConfirmed | Unconfirmed | MissingLedger | WrongGeneration | ForeignRecovery | SourceActive
  type Publication = Uncreated | Staging | Published
  type NextEffect = NoNext | NextPending | NextKnown | NextUnknown
  type Push = NotDispatched | Pending | Applied | Unknown
  type Outcome = NotRequested | Refused | Sent | Reconciled
  type Mode = Candidate | SlugOnly | AcceptUnproved | SplitOwnership | ResetCounts | RetryUnknownPush | IgnoreEpoch
    | SendBeforePublication | IgnoreUnknownNext
  type Scenario = { proof: SourceProof, push: Push, fixes: int, reruns: int, writable: bool }
  type State = {
    scenario: Scenario, mode: Mode,
    observed: Set[Target], refused: Set[Target], adopted: Set[Target],
    tip: Tip, revision: int, epoch: int, held: bool, interrupted: bool,
    publication: Publication, publicationAtInterruption: Publication, nextEffect: NextEffect,
    fixes: int, reruns: int, newFix: bool, newRerun: bool, freshEvidence: bool,
    push: Push, sends: int, sendsBeforeInterruption: int, outcome: Outcome,
    staleChecked: bool, unownedWrite: bool,
    foreignStarted: bool, foreignFixes: int,
  }
  var state: State

  pure val normal: Scenario = { proof: Confirmed, push: NotDispatched, fixes: 1, reruns: 0, writable: true }
  pure val cases = Set(
    normal, { ...normal, push: Applied }, { ...normal, proof: Unconfirmed },
    { ...normal, proof: LegacyConfirmed },
    { ...normal, proof: MissingLedger }, { ...normal, proof: WrongGeneration },
    { ...normal, proof: ForeignRecovery }, { ...normal, proof: SourceActive },
    { ...normal, fixes: 2 }, { ...normal, reruns: 1 }, { ...normal, writable: false },
  )
  pure def initial(scenario: Scenario, mode: Mode): State = {
    scenario: scenario, mode: mode, tip: Source, revision: 0, epoch: 0, held: false, interrupted: false,
    observed: Set(), refused: Set(), adopted: Set(), fixes: scenario.fixes, reruns: scenario.reruns,
    publication: Uncreated, publicationAtInterruption: Uncreated, nextEffect: NoNext,
    newFix: false, newRerun: false, freshEvidence: false, push: scenario.push, sends: 0,
    sendsBeforeInterruption: 0, outcome: NotRequested, staleChecked: false, unownedWrite: false,
    foreignStarted: false, foreignFixes: 0,
  }
  action init = {
    nondet scenario = cases.oneOf()
    state' = initial(scenario, Candidate)
  }

  // Both callers can read the same source checkpoint. Reading is not a claim.
  action observe(target: Target): bool = all {
    state.tip == Source, not(state.observed.contains(target)),
    state' = { ...state, observed: state.observed.union(Set(target)) },
  }
  action adopt(target: Target): bool = all {
    state.observed.contains(target), not(state.adopted.contains(target)), not(state.refused.contains(target)),
    val proofOk = state.scenario.proof == Confirmed or state.mode == AcceptUnproved
    val ownsTip = (state.tip == Source and state.revision == 0 and not(state.held))
      or state.mode == SplitOwnership
    state' = if (proofOk and ownsTip and state.scenario.writable and state.mode != SlugOnly)
      { ...state, tip: Successor(target), revision: state.revision + 1, epoch: state.epoch + 1, held: true,
        publication: Uncreated,
        adopted: state.adopted.union(Set(target)),
        fixes: if (state.mode == ResetCounts) 0 else state.fixes,
        reruns: if (state.mode == ResetCounts) 0 else state.reruns }
      else { ...state, refused: state.refused.union(Set(target)) },
  }

  // A fresh process may claim the committed target only after the prior owner has stopped.
  action crash = all {
    state.held, not(state.interrupted),
    state' = { ...state, held: false, interrupted: true, revision: state.revision + 1,
      push: if (state.push == Pending) Unknown else state.push,
      nextEffect: if (state.nextEffect == NextPending) NextUnknown else state.nextEffect,
      sendsBeforeInterruption: state.sends, publicationAtInterruption: state.publication },
  }
  action recoverOwner(target: Target): bool = all {
    state.tip == Successor(target), state.interrupted, not(state.held),
    state' = { ...state, held: true, epoch: state.epoch + 1, revision: state.revision + 1 },
  }
  def owns(target: Target, epoch: int): bool =
    state.tip == Successor(target) and state.held and (state.epoch == epoch or state.mode == IgnoreEpoch)

  action createTarget(target: Target): bool = all {
    owns(target, state.epoch), state.publication == Uncreated,
    state' = { ...state, publication: Staging },
  }
  action publishTarget(target: Target): bool = all {
    owns(target, state.epoch), state.publication == Staging,
    state' = { ...state, publication: Published, revision: state.revision + 1 },
  }
  def mayAct(target: Target): bool = owns(target, state.epoch)
    and (state.publication == Published or state.mode == SendBeforePublication)
    and (state.nextEffect != NextUnknown or state.mode == IgnoreUnknownNext)

  // A write from the old process is checked against the current holder and fencing epoch.
  action checkOldOwner(target: Target): bool = all {
    state.interrupted, state.epoch >= 2, state.tip == Successor(target), not(state.staleChecked),
    state' = { ...state, staleChecked: true, unownedWrite: owns(target, state.epoch - 1) },
  }

  action preparePush(target: Target): bool = all {
    mayAct(target), state.nextEffect != NextPending, state.push == NotDispatched, state.outcome == NotRequested,
    state' = { ...state, push: Pending, revision: state.revision + 1 },
  }
  action dispatchPush(target: Target): bool = all {
    mayAct(target), state.push == Pending, state.outcome == NotRequested,
    state' = { ...state, sends: state.sends + 1, outcome: Sent },
  }
  action confirmPush(target: Target): bool = all {
    owns(target, state.epoch), state.push == Pending, state.outcome == Sent,
    state' = { ...state, push: Applied, revision: state.revision + 1 },
  }
  action resolvePush(target: Target): bool = all {
    owns(target, state.epoch), state.publication == Published,
    state.outcome == NotRequested or (state.interrupted and state.outcome == Sent),
    state.push == Unknown or state.push == Applied,
    state' = if (state.push == Applied) { ...state, outcome: Reconciled }
      else if (state.mode == RetryUnknownPush) { ...state, sends: state.sends + 1, outcome: Sent }
      else { ...state, outcome: Refused },
  }
  action collectNewEvidence(target: Target): bool = all {
    mayAct(target), not(state.freshEvidence), state.push != Unknown, state.push != Pending,
    state' = { ...state, freshEvidence: true, revision: state.revision + 1 },
  }
  action reserveNext(target: Target, isFix: bool): bool = all {
    mayAct(target), state.freshEvidence, state.reruns == 0,
    state.push != Unknown, state.push != Pending, not(state.newFix or state.newRerun),
    not(isFix) or state.fixes < 2,
    state' = { ...state, fixes: state.fixes + (if (isFix) 1 else 0),
      reruns: state.reruns + (if (isFix) 0 else 1), revision: state.revision + 1,
      newFix: isFix, newRerun: not(isFix), nextEffect: NextPending },
  }
  action settleNext(target: Target): bool = all {
    owns(target, state.epoch), state.nextEffect == NextPending,
    state' = { ...state, nextEffect: NextKnown, revision: state.revision + 1 },
  }
  action refuseUnknownNext(target: Target): bool = all {
    owns(target, state.epoch), state.nextEffect == NextUnknown, state.outcome == NotRequested,
    state' = { ...state, outcome: Refused },
  }

  // Independent start, even for the same PR, has a disjoint ledger and budgets.
  action startForeign = all {
    not(state.foreignStarted),
    state' = { ...state, foreignStarted: true },
  }
  action reserveForeignFix = all {
    state.foreignStarted, state.foreignFixes == 0,
    state' = { ...state, foreignFixes: 1 },
  }
  action contender(target: Target): bool = any {
    observe(target), adopt(target), recoverOwner(target), checkOldOwner(target),
    createTarget(target), publishTarget(target), settleNext(target), refuseUnknownNext(target),
    preparePush(target), dispatchPush(target), confirmPush(target), resolvePush(target),
    collectNewEvidence(target), reserveNext(target, true), reserveNext(target, false),
  }
  action step = any { contender(QueueWorker), contender(DirectCli), crash, startForeign, reserveForeignFix }

  val provenAdoption = state.adopted.size() > 0 implies state.scenario.proof == Confirmed
  val validHandoffNotRefused = (state.tip == Source and state.scenario.proof == Confirmed and state.scenario.writable)
    implies state.refused.size() == 0
  val noAdoptionAfterWriteFailure = not(state.scenario.writable)
    implies (state.tip == Source and state.adopted.size() == 0 and state.sends == 0)
  val soleSuccessor = state.adopted.size() <= 1
  val countsCarry = state.fixes == state.scenario.fixes + (if (state.newFix) 1 else 0)
    and state.reruns == state.scenario.reruns + (if (state.newRerun) 1 else 0)
    and state.fixes <= 2 and state.reruns <= 1
  val neverRepeatPush = state.sends <= 1 and (state.scenario.push == Applied implies state.sends == 0)
  val noStaleWriter = not(state.unownedWrite)
  val unknownBlocksFurtherEffects = state.push == Unknown and state.interrupted
    implies (state.sends == state.sendsBeforeInterruption and state.outcome != Reconciled)
  val nextBudgetRequiresFreshEvidence = (state.newFix or state.newRerun)
    implies (state.freshEvidence and state.adopted.size() == 1)
  val foreignBudgetStartsSeparately = state.foreignFixes > 0 implies
    (state.foreignStarted and state.foreignFixes == 1)
  val publicationPrecedesEffects = (state.push == Pending or state.nextEffect != NoNext)
    implies state.publication == Published
  val unknownNextStopsPush = state.nextEffect == NextUnknown implies
    (state.push != Pending and state.sends == state.sendsBeforeInterruption)
}
