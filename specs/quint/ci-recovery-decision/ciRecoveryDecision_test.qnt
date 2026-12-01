module ciRecoveryDecision_test {
  import ciRecoveryDecision.* from "./ciRecoveryDecision"

  val collected = state.stage == Saving and state.collected
  val saved = state.stage == Investigating and state.saved
  val investigated = state.stage == Refreshing and state.investigated
  val beforeStartReran = state.reran and state.scenario.name == "before start"
  val failFastFixed = state.fixed and state.scenario.name == "fail-fast"
  val namelessFailFastFixed = state.fixed and state.scenario.name == "fail-fast without event name"
  val mixedBeforeStartFixed = state.fixed and state.scenario.name == "mixed before start"
  val failFastReran = state.reran and state.scenario.name == "fail-fast external"
  val reviewedAndPushed = state.reviewed and state.pushed
  val waitedPending = state.stage == Done and state.requested == Wait and state.scenario.prState == PendingPr
  val waitedPassed = state.stage == Done and state.requested == Wait and state.scenario.prState == PassedPr
  val stoppedIncomplete = state.stage == Done and state.origin == Fresh
    and state.requested == Stop and not(state.scenario.enough) and state.scenario.prState == FailedPr
  val stoppedLegacyLogless = state.stage == Done and state.scenario.name == "legacy logless external"
    and state.origin == Fresh and state.requested == Stop
  val stoppedLegacyLoglessDefect = state.stage == Done and state.scenario.name == "logless defect"
    and state.origin == Fresh and state.requested == Stop
  val staleTargetStopped = state.stage == Done and not(state.live) and state.requested == Stop
    and state.workspaceMatches and (state.selected == Fix or state.selected == Rerun)
  val staleWorkspaceStopped = state.stage == Done and not(state.workspaceMatches) and state.requested == Stop
    and state.live and state.selected == Fix
  val replacedSaveStopped = state.stage == Done and state.collected and not(state.saveMatches)
    and state.requested == Stop and state.scenario.enough
  def stoppedResume(route: Route): bool =
    state.stage == Done and state.origin == Restored and state.resumed == route and state.requested == Stop
  val stoppedResumedFix = stoppedResume(Fix)
  val stoppedResumedReview = stoppedResume(Review)
  val stoppedResumedRerun = stoppedResume(Rerun)
  val stoppedResumedRefresh = stoppedResume(Stop) and state.refreshed
  val stoppedWithoutRestoredIdentity = stoppedResumedRefresh and not(state.restoredIdentity)
    and state.scenario.legacy and state.stopOutput == EngineDiagnostic
  val stoppedWithoutRestoredSummary = stoppedResumedRefresh and state.restoredIdentity
    and not(state.restoredSummary) and state.scenario.legacy and state.stopOutput == EngineDiagnostic
  val pushedFromResume = state.pushed and state.resumed == Push
  val uncertainDirectPushStopped = stoppedResume(Push) and state.ledger.status == Uncertain
    and state.scenario.directPushAllowed and state.stopOutput == EngineDiagnostic and not(state.pushed)
  val directPushConditionsStopped = stoppedResume(Push) and state.ledger.status == Ready
    and not(state.scenario.directPushAllowed) and not(state.pushed)
  val recollectedAndFixed = state.restarted and state.fixed
  val newVerdictUsed = state.restarted and state.reran and state.previousVerdict == Defect
    and state.scenario.name == "new logged generation"
  val newEvidenceMissing = state.restarted and state.stage == Done and state.requested == Stop
    and not(state.collected) and state.refreshed and state.scenario.name == "omitted failure"
    and state.previousVerdict == Defect
  val unknownPrStopped = state.stage == Done and state.requested == Stop
    and state.refreshed and state.scenario.prState == UnknownPr
  val legacyLoggedFixed = state.fixed and state.scenario.name == "legacy logged"
  val legacyLoggedReran = state.reran and state.scenario.name == "legacy logged external"
  val budgetReserved = state.ledger.status == Reserved
  def restartedStopped(status: LedgerStatus): bool = state.restarted and state.stage == Done
    and state.requested == Stop and state.ledger.status == status and state.scenario.enough
    and state.scenario.prState == FailedPr and state.live and state.workspaceMatches
    and state.saved and state.investigated and state.refreshed
  val uncertainBudgetStopped = restartedStopped(Uncertain)
  val missingBudgetStopped = restartedStopped(MissingRecord)
  val mismatchedBudgetStopped = restartedStopped(WrongGeneration)
  val consumedRerunStoppedFix = restartedStopped(Ready) and state.ledger.reruns == 1
    and state.scenario.verdict == Defect and state.effectedRerun
  val consumedFixStoppedFix = restartedStopped(Ready) and state.ledger.fixes == 2
    and state.scenario.verdict == Defect and state.effectedFix

  action initLogged = state' = initial(standard, Proposed)
  action initBeforeStart = state' = initial(beforeStart, Proposed)
  action initOmitted = state' = initial(omittedJob, Proposed)
  action initUnknownJob = state' = initial(unknownJob, Proposed)
  action initUnfinished = state' = initial(unfinishedInventory, Proposed)
  action initUnknownPr = state' = initial(unknownPr, Proposed)
  action initUnproven = state' = initial(unprovenCancellation, Proposed)
  action initSecondFix = state' = initial({ ...standard, fixes: 1 }, Proposed)
  action initLegacy = state' = initial(legacyLogged, Proposed)
  action initLegacyExternal = state' = initial(legacyExternal, Proposed)
  action initNamelessFailFast = state' = initial(namelessFailFast, Proposed)
  action initPushNotAllowed = state' = initial({ ...standard, directPushAllowed: false }, Proposed)
  action initMixed = state' = initial({ ...standard, name: "mixed before start",
    evidence: evidenceFor(Set(failedJob, cancelledJob)) }, Proposed)
  action initFailFastExternal = state' = initial({ ...failFast, name: "fail-fast external", verdict: External }, Proposed)

  run resumeFixRequiresFreshCycleTest = initLogged.then(collect).then(save).then(investigate)
    .then(resumeAt(Fix)).then(useDecision).expect(stoppedResumedFix and not(state.fixed))
    .then(restartCollection).then(collect).then(save).then(investigate).then(refresh)
    .then(reserve).then(useDecision).expect(recollectedAndFixed)
  run resumeReviewStopsBeforeAgentTest = initLogged.then(collect).then(save).then(investigate)
    .then(resumeAt(Review)).then(useDecision).expect(stoppedResumedReview and not(state.reviewed))
  run beforeStartExternalCanRerunTest = initBeforeStart.then(collect).then(save)
    .then(investigate).then(refresh).then(reserve).then(useDecision).expect(beforeStartReran)
  run omittedFailureStopsTest = initOmitted.then(collect).then(save)
    .then(investigate).then(refresh).then(useDecision).expect(stoppedIncomplete)
  run noUnprovenExclusionTest = initUnproven.then(collect).then(save)
    .then(investigate).then(refresh).then(useDecision).expect(stoppedIncomplete)
  run unknownJobCannotUseBodyTest = initUnknownJob.then(collect).then(save)
    .then(investigate).then(refresh).then(useDecision).expect(stoppedIncomplete)
  run unfinishedInventoryCannotRecoverTest = initUnfinished.then(collect).then(save)
    .then(investigate).then(refresh).then(useDecision).expect(stoppedIncomplete)
  run unknownPrCannotWaitTest = initUnknownPr.then(collect).then(save)
    .then(investigate).then(refresh).then(useDecision).expect(unknownPrStopped)
  run legacyRefreshActuallyRunsTest = initLegacy.then(collect).then(save).then(investigate)
    .then(resumeAt(Stop)).then(removeRestoredIdentity).then(refresh).then(useDecision)
    .expect(stoppedWithoutRestoredIdentity)
  run legacyStopHandlesMissingSummaryTest = initLegacy.then(collect).then(save).then(investigate)
    .then(resumeAt(Stop)).then(removeRestoredSummary).then(refresh).then(useDecision)
    .expect(stoppedWithoutRestoredSummary)
  run legacyStopHandlesBothMissingInputsTest = initLegacy.then(collect).then(save).then(investigate)
    .then(resumeAt(Stop)).then(removeRestoredIdentity).then(removeRestoredSummary)
    .then(refresh).then(useDecision).expect(stoppedWithoutRestoredIdentity and not(state.restoredSummary))
  run failFastCanResolveCauseByIdWithoutEventNameTest = initNamelessFailFast.then(collect)
    .then(save).then(investigate).then(refresh).then(reserve).then(useDecision).expect(namelessFailFastFixed)
  run confirmedDirectPushCanContinueTest = initLogged.then(collect).then(save).then(investigate)
    .then(refresh).then(reserve).then(useDecision).then(useDecision).then(resumeAt(Push))
    .then(useDecision).expect(pushedFromResume and state.ledger.status == Ready)
  run directPushStopsWhenExistingConditionsFailTest = initPushNotAllowed.then(collect).then(save)
    .then(investigate).then(resumeAt(Push)).then(useDecision).expect(directPushConditionsStopped)
  run unknownFixOutcomeStopsDirectPushTest = initLogged.then(collect).then(save).then(investigate)
    .then(refresh).then(reserve).then(resumeAt(Push)).then(useDecision)
    .expect(uncertainDirectPushStopped and state.ledger.fixes == 1)
  run unknownRerunOutcomeStopsDirectPushTest = initBeforeStart.then(collect).then(save).then(investigate)
    .then(refresh).then(reserve).then(resumeAt(Push)).then(useDecision)
    .expect(uncertainDirectPushStopped and state.ledger.reruns == 1)
  run latestInvestigationReplacesVerdictTest = initLogged.then(collect).then(save).then(investigate)
    .then(resumeAt(Fix)).then(useDecision).then(restartWith(freshExternal))
    .then(collect).then(save).then(investigate).then(refresh).then(reserve).then(useDecision).expect(newVerdictUsed)
  run unknownOutcomeAfterReservationStopsTest = initLogged.then(collect).then(save)
    .then(investigate).then(refresh).then(reserve).then(resumeAt(Fix)).then(useDecision)
    .then(restartCollection).then(collect).then(save).then(investigate).then(refresh)
    .then(useDecision).expect(uncertainBudgetStopped and state.ledger.fixes == 1)
  run consumedFixSurvivesResumeTest = initSecondFix.then(collect).then(save).then(investigate)
    .then(refresh).then(reserve).then(useDecision).then(resumeAt(Review)).then(useDecision)
    .then(restartCollection).then(collect).then(save).then(investigate).then(refresh)
    .then(useDecision).expect(consumedFixStoppedFix)
  run consumedRerunSurvivesResumeTest = initBeforeStart.then(collect).then(save).then(investigate)
    .then(refresh).then(reserve).then(useDecision).then(resumeAt(Fix)).then(useDecision)
    .then(restartWith(standard)).then(collect).then(save).then(investigate).then(refresh)
    .then(useDecision).expect(consumedRerunStoppedFix)

  // Only these entry points select a deliberately incorrect abstract policy.
  action baselineFix = state' = { ...initial(standard, BaselineResume),
    stage: Using, origin: Restored, requested: Fix, resumed: Fix }
  action baselineReview = state' = { ...initial(standard, BaselineResume),
    stage: Using, origin: Restored, requested: Review, resumed: Review }
  action mutantAnnotation = state' = initial(conflictingAnnotation, OwnFailureAllowed)
  action mutantScope = state' = initial(wrongAttempt, ForeignSiblingAllowed)
  action mutantSummary = state' = initial(omittedJob, EvidenceFlagOnly)
  action mutantSaveSwap = state' = initial(standard, EvidenceFlagOnly)
  action mutantLegacyRoute = state' = initial(loglessDefect, AllowLoglessFix)
  action mutantStaleRerun = state' = initial(beforeStart, SkipLiveCheck)
  action mutantProvenance = state' = initial(unprovenCancellation, UnprovenReasonAllowed)
  action mutantUnknownJob = state' = initial(unknownJob, UnknownJobsAllowed)
  action mutantUnknownPr = state' = initial(unknownPr, UnknownPrWaits)
  action mutantBudgetWrite = state' = initial(standard, SkipBudgetWrite)
  action mutantBudgetReset = state' = { ...initial(standard, ResetBudgetOnResume),
    stage: Done, origin: Restored, ledger: { status: Ready, fixes: 2, reruns: 1 },
    spentFixes: 2, spentReruns: 1 }
  action mutantUncertainPush = state' = initial(standard, UncertainPushAllowed)
  action mutantMissingStopTemplate = state' = { ...initial(legacyLogged, MissingTemplateAllowed),
    stage: Refreshing, origin: Restored, restoredIdentity: false, restoredSummary: false }
  action mutantRequiredEventName = state' = initial(namelessFailFast, EventNameRequired)
  action useAfterChange = if (state.live) changeTarget else useDecision
  action normalOrder = any { collect, save, investigate, refresh, reserve, useDecision }
  action staleOrder = if (state.stage == Using and state.ledger.status == Reserved) useAfterChange else normalOrder
  action swapOrder = if (state.stage == Saving and state.saveMatches) replaceSaveInput else normalOrder
  action interruptForPush =
    if (state.stage == Using and state.origin == Fresh and state.ledger.status == Reserved) resumeAt(Push)
    else normalOrder
  action spentFixOrder =
    if (state.stage == Using and state.fixed and not(state.restarted)) resumeAt(Review)
    else if (state.stage == Done and state.origin == Restored) restartCollection
    else normalOrder
  action spentRerunOrder =
    if (state.stage == Done and state.reran and not(state.restarted)) resumeAt(Fix)
    else if (state.stage == Done and state.origin == Restored) restartWith(standard)
    else normalOrder
}
