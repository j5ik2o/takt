module ciRecoveryDecision {
  // Scope is an opaque (host, repository, PR, HEAD, run, attempt) identity.
  type Key = (int, int)
  type Log = Body | Empty | LogUnknown
  type Reason = BeforeStart | FailFast | UnknownReason
  type Conclusion = Failed | Cancelled | NonFailing | UnknownConclusion
  type EventName = OmittedName | ReportedName(str)
  type Job = {
    key: Key, name: str, bound: bool, completed: bool, conclusion: Conclusion,
    log: Log, annotationsComplete: bool, ownFailure: bool,
    reason: Reason, unassigned: bool, noExecution: bool, interrupted: bool,
    ordered: bool, siblingName: EventName, siblingId: int, provenOrigin: bool, matrixBound: bool,
  }
  type Evidence = { required: Set[Key], jobs: Set[Job], reconciled: bool, checksKnown: bool }
  type Classification = Logged | ExcludedBeforeStart | ExcludedFailFast | Missing
  type Policy = Candidate | IgnoreOwnFailure | IgnoreSiblingScope | TrustUnprovenReason
    | AcceptUnknownJobs | RequireEventName
  type Verdict = Defect | External | Insufficient
  type Route = Stop | Fix | Review | Rerun | Wait | Push

  pure def hasCause(job: Job, jobs: Set[Job], policy: Policy): bool = {
    val inventory = jobs.filter(peer => peer.key._1 == job.key._1 or policy == IgnoreSiblingScope)
    val causes = inventory.filter(peer => peer.key != job.key and peer.key._2 == job.siblingId)
    causes.size() == 1 and causes.exists(peer =>
      peer.bound and peer.completed and peer.conclusion == Failed and peer.log == Body
        and inventory.filter(entry => entry.name == peer.name).size() == 1
        and (match job.siblingName {
          | OmittedName => policy != RequireEventName
          | ReportedName(name) => name == peer.name
        }))
  }

  pure def classify(job: Job, jobs: Set[Job], policy: Policy): Classification = {
    if (not(job.bound and job.completed
      and (job.conclusion == Failed or job.conclusion == Cancelled or policy == AcceptUnknownJobs))) Missing
    else if (job.log == Body) Logged
    else if (not(job.conclusion == Cancelled and job.log == Empty and job.annotationsComplete
      and (job.provenOrigin or policy == TrustUnprovenReason)
      and (not(job.ownFailure) or policy == IgnoreOwnFailure))) Missing
    else if (job.reason == BeforeStart and job.unassigned and job.noExecution) ExcludedBeforeStart
    else if (job.reason == FailFast and job.matrixBound and job.interrupted and not(job.unassigned) and job.ordered
      and hasCause(job, jobs, policy))
      ExcludedFailFast
    else Missing
  }

  pure def complete(evidence: Evidence, policy: Policy): bool = all {
    evidence.reconciled,
    evidence.checksKnown,
    evidence.required.size() > 0,
    evidence.required.subseteq(evidence.jobs.map(job => job.key)),
    evidence.jobs.forall(job => job.bound and job.completed and
      (job.conclusion != UnknownConclusion or policy == AcceptUnknownJobs)),
    evidence.jobs.filter(job => job.conclusion == Failed or job.conclusion == Cancelled)
      .forall(job => evidence.required.contains(job.key)),
    evidence.jobs.size() == evidence.jobs.map(job => job.key).size(),
    evidence.jobs.filter(job => evidence.required.contains(job.key)).forall(job =>
      classify(job, evidence.jobs, policy) != Missing),
  }

  pure def logged(evidence: Evidence): bool = evidence.jobs.exists(job =>
    evidence.required.contains(job.key) and classify(job, evidence.jobs, Candidate) == Logged)

  pure val cancelledJob: Job = {
    key: (1, 22), name: "test", bound: true, completed: true, conclusion: Cancelled,
    log: Empty, annotationsComplete: true, ownFailure: false,
    reason: BeforeStart, unassigned: true, noExecution: true, interrupted: false,
    ordered: false, siblingName: OmittedName, siblingId: 0, provenOrigin: true, matrixBound: false,
  }
  pure val failedJob: Job = {
    ...cancelledJob, key: (1, 20), name: "build", conclusion: Failed,
    log: Body, reason: UnknownReason, unassigned: false, noExecution: false, provenOrigin: false,
  }
  pure val failFastJob: Job = {
    ...cancelledJob, reason: FailFast, unassigned: false, noExecution: false,
    interrupted: true, ordered: true, siblingName: ReportedName("build"), siblingId: 20, matrixBound: true,
  }
  pure def evidenceFor(jobs: Set[Job]): Evidence = {
    required: jobs.map(job => job.key), jobs: jobs, reconciled: true, checksKnown: true,
  }
  type Stage = Collecting | Saving | Investigating | Refreshing | Using | Done
  type Origin = Fresh | Restored
  type PrState = FailedPr | PendingPr | PassedPr | UnknownPr
  type LedgerStatus = Ready | Reserved | Uncertain | MissingRecord | WrongGeneration
  type Ledger = { status: LedgerStatus, fixes: int, reruns: int }
  type StopOutput = NoStopOutput | EngineDiagnostic | WorkflowDiagnostic
  type Mode = Proposed | BaselineResume | OwnFailureAllowed | ForeignSiblingAllowed
    | EvidenceFlagOnly | AllowLoglessFix | SkipLiveCheck | UnprovenReasonAllowed
    | UnknownJobsAllowed | UnknownPrWaits | SkipBudgetWrite | ResetBudgetOnResume
    | UncertainPushAllowed | MissingTemplateAllowed | EventNameRequired
  type Case = {
    name: str, evidence: Evidence, enough: bool, hasBody: bool, writable: bool,
    verdict: Verdict, legacy: bool, reruns: int, fixes: int, prState: PrState, directPushAllowed: bool,
  }
  type State = {
    scenario: Case, mode: Mode, stage: Stage, origin: Origin, live: bool,
    collected: bool, saved: bool, investigated: bool, requested: Route,
    fixed: bool, reviewed: bool, reran: bool, pushed: bool, resumed: Route, restarted: bool,
    beganRepairWhileStale: bool, saveMatches: bool, workspaceMatches: bool,
    refreshed: bool, selected: Route, previousVerdict: Verdict, ledger: Ledger,
    spentFixes: int, spentReruns: int, startedWithoutReservation: bool,
    restoredIdentity: bool, restoredSummary: bool, stopOutput: StopOutput,
    effectedFix: bool, effectedRerun: bool,
  }
  var state: State

  pure val standard: Case = {
    name: "logged", evidence: evidenceFor(Set(failedJob)), enough: true,
    hasBody: true, writable: true, verdict: Defect, legacy: false,
    reruns: 0, fixes: 0, prState: FailedPr, directPushAllowed: true,
  }
  pure val beforeStart: Case = {
    ...standard, name: "before start", evidence: evidenceFor(Set(cancelledJob)),
    hasBody: false, verdict: External,
  }
  pure val failFast: Case = {
    ...standard, name: "fail-fast", evidence: evidenceFor(Set(failedJob, failFastJob)),
  }
  pure val namelessFailFast: Case = {
    ...failFast, name: "fail-fast without event name",
    evidence: evidenceFor(Set(failedJob, { ...failFastJob, siblingName: OmittedName })),
  }
  pure val conflictingAnnotation: Case = {
    ...failFast, name: "own failure annotation", enough: false,
    evidence: evidenceFor(Set(failedJob, { ...failFastJob, ownFailure: true })),
  }
  pure val wrongAttempt: Case = {
    ...failFast, name: "foreign sibling", enough: false,
    evidence: evidenceFor(Set({ ...failedJob, key: (2, 20) }, failFastJob)),
  }
  pure val omittedJob: Case = {
    ...standard, name: "omitted failure", enough: false,
    evidence: { ...standard.evidence, required: Set((1, 20), (1, 22)) },
  }
  pure val loglessDefect: Case = { ...beforeStart, name: "logless defect", verdict: Defect, legacy: true }
  pure val unprovenCancellation: Case = {
    ...beforeStart, name: "unproven GitHub cancellation", enough: false,
    evidence: evidenceFor(Set({ ...cancelledJob, provenOrigin: false })),
  }
  pure val unknownJob: Case = {
    ...standard, name: "unknown required job", enough: false, hasBody: false,
    evidence: evidenceFor(Set({ ...failedJob, conclusion: UnknownConclusion })),
  }
  pure val unfinishedInventory: Case = {
    ...standard, name: "unfinished nonrequired job", enough: false,
    evidence: { ...standard.evidence, jobs: Set(failedJob,
      { ...failedJob, key: (1, 30), completed: false, conclusion: NonFailing }) },
  }
  pure val unknownPr: Case = { ...standard, name: "unknown PR", prState: UnknownPr }
  pure val legacyLogged: Case = { ...standard, name: "legacy logged", legacy: true }
  pure val legacyExternal: Case = { ...legacyLogged, name: "legacy logged external", verdict: External }
  pure val freshExternal: Case = {
    ...standard, name: "new logged generation", verdict: External,
    evidence: evidenceFor(Set({ ...failedJob, key: (2, 20) })),
  }

  pure val cases = Set(
    standard, beforeStart, failFast, namelessFailFast, conflictingAnnotation, wrongAttempt, omittedJob, loglessDefect,
    unprovenCancellation, unknownJob, unfinishedInventory, unknownPr, legacyLogged, legacyExternal,
    { ...standard, name: "existing push conditions fail", directPushAllowed: false },
    { ...beforeStart, name: "legacy logless external", legacy: true },
    { ...standard, name: "mixed before start", evidence: evidenceFor(Set(failedJob, cancelledJob)) },
    { ...failFast, name: "fail-fast external", verdict: External },
    { ...failFast, name: "unproven GitHub fail-fast", enough: false,
      evidence: evidenceFor(Set(failedJob, { ...failFastJob, provenOrigin: false })) },
    { ...failFast, name: "fail-fast matrix unknown", enough: false,
      evidence: evidenceFor(Set(failedJob, { ...failFastJob, matrixBound: false })) },
    { ...failFast, name: "fail-fast cause ID differs", enough: false,
      evidence: evidenceFor(Set(failedJob, { ...failFastJob, siblingId: 30 })) },
    { ...failFast, name: "fail-fast event name differs", enough: false,
      evidence: evidenceFor(Set(failedJob, { ...failFastJob, siblingName: ReportedName("other") })) },
    { ...failFast, name: "fail-fast before runner", enough: false,
      evidence: evidenceFor(Set(failedJob, { ...failFastJob, interrupted: false, unassigned: true })) },
    { ...unknownJob, name: "nonfailing required job",
      evidence: evidenceFor(Set({ ...failedJob, conclusion: NonFailing })) },
    { ...failFast, name: "ambiguous sibling", enough: false,
      evidence: evidenceFor(Set(failedJob, failFastJob, { ...failedJob, key: (1, 30) })) },
    { ...failFast, name: "sibling log unavailable", enough: false, hasBody: false,
      evidence: evidenceFor(Set({ ...failedJob, log: LogUnknown }, failFastJob)) },
    { ...beforeStart, name: "contradictory runner", enough: false,
      evidence: evidenceFor(Set({ ...cancelledJob, unassigned: false })) },
    { ...beforeStart, name: "executed steps", enough: false,
      evidence: evidenceFor(Set({ ...cancelledJob, noExecution: false })) },
    { ...beforeStart, name: "unknown annotations", enough: false,
      evidence: evidenceFor(Set({ ...cancelledJob, annotationsComplete: false })) },
    { ...beforeStart, name: "unknown log", enough: false,
      evidence: evidenceFor(Set({ ...cancelledJob, log: LogUnknown })) },
    { ...beforeStart, name: "wrong job", enough: false,
      evidence: evidenceFor(Set({ ...cancelledJob, bound: false })) },
    { ...beforeStart, name: "external checks only", enough: false,
      evidence: evidenceFor(Set()) },
    { ...standard, name: "partial write", writable: false },
    { ...standard, name: "incomplete inventory", enough: false,
      evidence: { ...standard.evidence, reconciled: false } },
    { ...standard, name: "unknown check", enough: false,
      evidence: { ...standard.evidence, checksKnown: false } },
    { ...standard, name: "unattributed verdict", verdict: Insufficient },
    { ...standard, name: "rerun budget", verdict: External, reruns: 1 },
    { ...standard, name: "fix budget", fixes: 2 },
    { ...standard, name: "one fix spent", fixes: 1 },
    { ...omittedJob, name: "CI now pending", prState: PendingPr },
    { ...standard, name: "CI now passed", prState: PassedPr },
  )

  pure def initial(scenario: Case, mode: Mode): State = {
    scenario: scenario, mode: mode, stage: Collecting, origin: Fresh, live: true,
    collected: false, saved: false, investigated: false, requested: Stop,
    fixed: false, reviewed: false, reran: false, pushed: false, resumed: Stop, restarted: false,
    beganRepairWhileStale: false, saveMatches: true, workspaceMatches: true, refreshed: false,
    selected: Stop, previousVerdict: Insufficient,
    ledger: { status: Ready, fixes: scenario.fixes, reruns: scenario.reruns },
    spentFixes: scenario.fixes, spentReruns: scenario.reruns, startedWithoutReservation: false,
    restoredIdentity: true, restoredSummary: true, stopOutput: NoStopOutput,
    effectedFix: false, effectedRerun: false,
  }
  action init = {
    nondet scenario = cases.oneOf()
    state' = initial(scenario, Proposed)
  }

  val policy = if (state.mode == OwnFailureAllowed) IgnoreOwnFailure
    else if (state.mode == ForeignSiblingAllowed) IgnoreSiblingScope
    else if (state.mode == UnprovenReasonAllowed) TrustUnprovenReason
    else if (state.mode == UnknownJobsAllowed) AcceptUnknownJobs
    else if (state.mode == EventNameRequired) RequireEventName else Candidate

  action collect = all {
    state.stage == Collecting,
    state' = { ...state, stage: Saving, collected: complete(state.scenario.evidence, policy) },
  }
  action save = all {
    state.stage == Saving,
    state' = { ...state, stage: Investigating, saved: state.scenario.writable
      and ((state.saveMatches and complete(state.scenario.evidence, policy))
        or state.mode == EvidenceFlagOnly) },
  }
  action replaceSaveInput = all {
    state.stage == Saving, state.saveMatches,
    state' = { ...state, saveMatches: false },
  }
  action investigate = all {
    state.stage == Investigating,
    state' = { ...state, stage: Refreshing, investigated: state.saved },
  }

  val canUse = state.origin == Fresh and (state.live or state.mode == SkipLiveCheck)
    and state.workspaceMatches and state.saved and state.investigated and state.scenario.prState == FailedPr
  val canRepair = canUse and state.scenario.verdict == Defect and state.ledger.reruns == 0
    and (logged(state.scenario.evidence) or state.mode == AllowLoglessFix)
  val canFix = canRepair and state.ledger.fixes < 2
  val canRerun = canUse and state.ledger.reruns == 0 and state.scenario.verdict == External
    and (not(state.scenario.legacy) or logged(state.scenario.evidence))
  val refreshRoute =
    if (state.live and (state.scenario.prState == PendingPr or state.scenario.prState == PassedPr
      or (state.mode == UnknownPrWaits and state.scenario.prState == UnknownPr))) Wait
    else if (state.ledger.status == Ready and canFix) Fix
    else if (state.ledger.status == Ready and canRerun) Rerun
    else Stop
  action refresh = all {
    state.stage == Refreshing,
    state' = { ...state, stage: Using, requested: refreshRoute, selected: refreshRoute, refreshed: true },
  }
  action changeTarget = all {
    state.stage == Using, state.live, state.origin == Fresh,
    state' = { ...state, live: false },
  }
  action changeWorkspace = all {
    state.stage == Using, state.workspaceMatches, state.origin == Fresh,
    state' = { ...state, workspaceMatches: false },
  }
  action resumeAt(route: Route): bool = all {
    (state.stage == Refreshing or state.stage == Using or (state.stage == Done and state.reran)),
    state.origin == Fresh, not(state.restarted),
    state' = { ...state, stage: if (route == Stop) Refreshing else Using, origin: Restored,
      requested: route, resumed: route, collected: false, saved: false, investigated: false,
      fixed: false, reviewed: false, reran: false, pushed: false, refreshed: false, selected: Stop,
      previousVerdict: state.scenario.verdict,
      ledger: { ...state.ledger, status: if (state.ledger.status == Reserved) Uncertain else state.ledger.status } },
  }
  action damageLedger(status: LedgerStatus): bool = all {
    (state.stage == Refreshing or state.stage == Using),
    state.origin == Restored, state.ledger.status == Ready,
    (status == MissingRecord or status == WrongGeneration),
    state' = { ...state, ledger: { ...state.ledger, status: status } },
  }
  action removeRestoredIdentity = all {
    state.stage == Refreshing, state.origin == Restored, state.restoredIdentity,
    state' = { ...state, restoredIdentity: false },
  }
  action removeRestoredSummary = all {
    state.stage == Refreshing, state.origin == Restored, state.restoredSummary,
    state' = { ...state, restoredSummary: false },
  }
  val missingStopInputs = state.origin == Restored
    and not(state.restoredIdentity and state.restoredSummary)
  val directPushReady = state.resumed == Push and state.scenario.directPushAllowed
    and (state.ledger.status == Ready or state.mode == UncertainPushAllowed)
  def stopRecovery(engineDiagnostic: bool): State = { ...state, requested: Stop, stage: Done,
    stopOutput: if (engineDiagnostic or (missingStopInputs and state.mode != MissingTemplateAllowed))
      EngineDiagnostic else WorkflowDiagnostic,
  }
  action reserve = all {
    state.stage == Using, state.ledger.status == Ready,
    ((state.requested == Fix and canFix) or (state.requested == Rerun and canRerun)),
    val fixCost = if (state.requested == Fix) 1 else 0
    val rerunCost = if (state.requested == Rerun) 1 else 0
    state' = { ...state, ledger: {
      status: Reserved,
      fixes: state.ledger.fixes + (if (state.mode == SkipBudgetWrite) 0 else fixCost),
      reruns: state.ledger.reruns + (if (state.mode == SkipBudgetWrite) 0 else rerunCost),
    }, spentFixes: state.spentFixes + fixCost, spentReruns: state.spentReruns + rerunCost },
  }
  action useDecision = all {
    state.stage == Using,
    not(state.ledger.status == Ready and
      ((state.requested == Fix and canFix) or (state.requested == Rerun and canRerun))),
    val reserved = state.ledger.status == Reserved and (state.mode == SkipBudgetWrite
      or (state.ledger.fixes == state.spentFixes and state.ledger.reruns == state.spentReruns))
    val settled = if (state.ledger.status == Reserved) { ...state.ledger, status: Ready } else state.ledger
    state' = match state.requested {
      | Fix => if ((canRepair and reserved) or state.mode == BaselineResume)
        { ...state, fixed: true, effectedFix: true, requested: Review,
          beganRepairWhileStale: not(state.live and state.workspaceMatches),
          ledger: settled, startedWithoutReservation: state.mode == SkipBudgetWrite }
        else { ...stopRecovery(false), ledger: settled }
      | Review => if ((canRepair and state.fixed and state.ledger.status == Ready) or state.mode == BaselineResume)
        { ...state, reviewed: true, requested: Push,
          beganRepairWhileStale: state.beganRepairWhileStale or not(state.live and state.workspaceMatches) }
        else stopRecovery(false)
      | Push => if ((canRepair and state.reviewed and state.ledger.status == Ready)
        or directPushReady or state.mode == BaselineResume)
        { ...state, pushed: true, stage: Done }
        else stopRecovery(state.resumed == Push and state.ledger.status != Ready)
      | Rerun => if (canUse and reserved and state.scenario.verdict == External)
        { ...state, reran: true, effectedRerun: true, stage: Done, ledger: settled,
          startedWithoutReservation: state.mode == SkipBudgetWrite }
        else { ...stopRecovery(false), ledger: settled }
      | Wait => if (state.live) { ...state, stage: Done } else stopRecovery(false)
      | Stop => stopRecovery(false)
    },
  }
  // An explicit new recovery cycle after the operator has reconciled the workspace.
  action restartWith(latest: Case): bool = all {
    state.stage == Done, state.origin == Restored, state.requested == Stop,
    // Legacy contexts have no durable ledger and cannot silently start over.
    state' = { ...initial(latest, state.mode), restarted: true, previousVerdict: state.previousVerdict,
      ledger: if (state.mode == ResetBudgetOnResume) initial(latest, state.mode).ledger else state.ledger,
      spentFixes: state.spentFixes, spentReruns: state.spentReruns,
      effectedFix: state.effectedFix, effectedRerun: state.effectedRerun },
  }
  action restartCollection = restartWith(state.scenario)
  action chooseResume = {
    nondet route = Set(Fix, Review, Rerun, Stop, Push).oneOf()
    resumeAt(route)
  }
  action step = any {
    collect, save, replaceSaveInput, investigate, refresh, changeTarget, changeWorkspace,
    reserve, useDecision, restartCollection, restartWith(freshExternal), restartWith(omittedJob),
    damageLedger(MissingRecord), damageLedger(WrongGeneration), removeRestoredIdentity, removeRestoredSummary,
    chooseResume,
  }

  val collectedCorrectly = state.stage != Collecting and state.origin == Fresh
    implies state.collected == state.scenario.enough
  val savedCorrectly = state.saved implies (state.scenario.enough and state.scenario.writable
    and state.collected and state.saveMatches and state.origin == Fresh)
  val noRestoredUse = state.origin == Restored implies
    (not(state.fixed) and not(state.reviewed) and not(state.reran)
      and (not(state.pushed) or state.resumed == Push))
  val repairHasEvidence = (state.fixed or state.reviewed) implies
    (state.scenario.enough and state.scenario.hasBody and state.scenario.writable
      and state.investigated and state.scenario.verdict == Defect and state.ledger.fixes <= 2
      and state.ledger.reruns == 0)
  val rerunHasEvidence = state.reran implies
    (state.scenario.enough and state.scenario.writable and state.investigated
      and state.scenario.verdict == External and state.ledger.reruns <= 1
      and (not(state.scenario.legacy) or state.scenario.hasBody))
  val repairStartsLive = not(state.beganRepairWhileStale)
  val terminalUsesLiveTarget = (state.reran or (state.pushed and state.resumed != Push)) implies
    (state.live and state.workspaceMatches)
  val waitsOnlyForKnownPr = state.requested == Wait implies
    (state.scenario.prState == PendingPr or state.scenario.prState == PassedPr)
  val durableBudget = not(state.startedWithoutReservation)
    and state.ledger.fixes == state.spentFixes and state.ledger.reruns == state.spentReruns
    and state.spentFixes <= 2 and state.spentReruns <= 1
  val unusableLedgerStopsEffects = (state.fixed or state.reviewed or state.reran or state.pushed) implies
      (state.ledger.status == Ready or state.ledger.status == Reserved)
  val directPushUsesExistingConditions = (state.pushed and state.resumed == Push) implies
    (state.ledger.status == Ready and state.scenario.directPushAllowed)
  val stopTemplatesHaveInputs = state.stopOutput == WorkflowDiagnostic implies not(missingStopInputs)
}
