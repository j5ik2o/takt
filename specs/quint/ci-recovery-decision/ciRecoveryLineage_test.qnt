module ciRecoveryLineage_test {
  import ciRecoveryLineage.* from "./ciRecoveryLineage"

  val sourceToQueue = state.tip == Successor(QueueWorker)
  val sourceToDirect = state.tip == Successor(DirectCli)
  val confirmedSourcePush = sourceToQueue and state.push == Applied and state.sends == 1
  val appliedWithoutResend = state.outcome == Reconciled and state.scenario.push == Applied and state.sends == 0
  val interruptedAppliedWithoutResend = state.outcome == Reconciled and state.push == Applied
    and state.interrupted and state.sends == 1
  val siblingRefused = state.observed.size() == 2 and state.adopted.size() == 1 and state.refused.size() == 1
  val resumedCommittedTarget = state.interrupted and state.held and state.epoch == 2
    and state.adopted.size() == 1
  val oldOwnerRejected = resumedCommittedTarget and state.staleChecked and not(state.unownedWrite)
  val unknownStoppedWithoutResend = resumedCommittedTarget and state.outcome == Refused and state.push == Unknown
    and state.sends == state.sendsBeforeInterruption
  val independentStartWithUncertainty = state.foreignStarted and state.foreignFixes == 1
    and state.scenario.proof == Unconfirmed
  val freshEvidenceMakesRemainingFixAvailable = state.freshEvidence and state.newFix and state.fixes == 2
  val freshEvidenceMakesRerunAvailable = state.freshEvidence and state.newRerun and state.reruns == 1
  def sourceRefused(proof: SourceProof): bool =
    state.scenario.proof == proof and state.refused.size() > 0 and state.tip == Source
  val unconfirmedRefused = sourceRefused(Unconfirmed)
  val missingRefused = sourceRefused(MissingLedger)
  val generationRefused = sourceRefused(WrongGeneration)
  val foreignProofRefused = sourceRefused(ForeignRecovery)
  val activeRefused = sourceRefused(SourceActive)
  val writeFailureRefused = not(state.scenario.writable) and state.refused.size() > 0 and state.tip == Source
  val legacyRefused = sourceRefused(LegacyConfirmed) and state.sends == 0
  val fullBudgetExistingPush = state.scenario.fixes == 2 and state.fixes == 2 and state.sends == 1
  val republishedAfterInterruption = resumedCommittedTarget and state.publication == Published
    and state.publicationAtInterruption != Published
  val stagedTargetRepublished = republishedAfterInterruption and state.publicationAtInterruption == Staging
  val publishedTargetReopened = resumedCommittedTarget and state.publicationAtInterruption == Published
  val unknownFixStopsPush = state.newFix and state.nextEffect == NextUnknown
    and state.outcome == Refused and state.sends == 0
  val unknownRerunStopsPush = state.newRerun and state.nextEffect == NextUnknown
    and state.outcome == Refused and state.sends == 0

  action ready = state' = initial(normal, Candidate)
  action missing = state' = initial({ ...normal, proof: MissingLedger }, Candidate)
  action wrongGeneration = state' = initial({ ...normal, proof: WrongGeneration }, Candidate)
  action applied = state' = initial({ ...normal, push: Applied }, Candidate)
  action legacy = state' = initial({ ...normal, proof: LegacyConfirmed }, Candidate)
  action fullFixBudget = state' = initial({ ...normal, fixes: 2 }, Candidate)
  action exhausted = state' = initial({ ...normal, fixes: 2, reruns: 1 }, Candidate)

  action queueAdopts = observe(QueueWorker).then(adopt(QueueWorker))
  action queuePublishes = createTarget(QueueWorker).then(publishTarget(QueueWorker))
  action queueReady = queueAdopts.then(queuePublishes)

  run confirmedSourcePushTest = ready.then(queueReady).then(preparePush(QueueWorker))
    .then(dispatchPush(QueueWorker)).then(confirmPush(QueueWorker)).expect(confirmedSourcePush and countsCarry)
  run concurrentTargetsCannotBothAdoptTest = ready.then(observe(QueueWorker)).then(observe(DirectCli))
    .then(adopt(DirectCli)).then(adopt(QueueWorker)).expect(sourceToDirect and siblingRefused)
  run missingLedgerStopsTest = missing.then(queueAdopts).expect(missingRefused)
  run wrongGenerationStopsTest = wrongGeneration.then(queueAdopts).expect(generationRefused)
  run legacyConfirmationDoesNotAuthorizePushTest = legacy.then(queueAdopts).expect(legacyRefused)
  run existingPushNeedsNoNewFixSlotTest = fullFixBudget.then(queueReady)
    .then(preparePush(QueueWorker)).then(dispatchPush(QueueWorker)).expect(fullBudgetExistingPush and countsCarry)
  run knownAppliedPushIsReconciledTest = applied.then(queueReady).then(resolvePush(QueueWorker))
    .expect(appliedWithoutResend)
  run settledPushSurvivesInterruptionTest = ready.then(queueReady).then(preparePush(QueueWorker))
    .then(dispatchPush(QueueWorker)).then(confirmPush(QueueWorker)).then(crash)
    .then(recoverOwner(QueueWorker)).then(resolvePush(QueueWorker)).expect(interruptedAppliedWithoutResend)
  run crashBeforeReservationKeepsCommittedTargetTest = ready.then(observe(QueueWorker)).then(observe(DirectCli))
    .then(adopt(QueueWorker)).then(crash).then(adopt(DirectCli)).then(recoverOwner(QueueWorker))
    .then(checkOldOwner(QueueWorker)).expect(siblingRefused and oldOwnerRejected)
    .then(queuePublishes).expect(republishedAfterInterruption)
    .then(preparePush(QueueWorker)).then(dispatchPush(QueueWorker)).then(confirmPush(QueueWorker))
    .expect(confirmedSourcePush)
  run stagedTargetIsReopenedTest = ready.then(queueAdopts).then(createTarget(QueueWorker))
    .then(crash).then(recoverOwner(QueueWorker)).expect(state.publication == Staging)
    .then(publishTarget(QueueWorker)).expect(stagedTargetRepublished)
  run crashAfterReservationBeforeSendStopsTest = ready.then(queueReady).then(preparePush(QueueWorker))
    .then(crash).then(recoverOwner(QueueWorker)).then(resolvePush(QueueWorker))
    .expect(unknownStoppedWithoutResend and state.sends == 0)
  run crashAfterSendStopsTest = ready.then(queueReady).then(preparePush(QueueWorker)).then(dispatchPush(QueueWorker))
    .then(crash).then(recoverOwner(QueueWorker)).then(resolvePush(QueueWorker))
    .expect(unknownStoppedWithoutResend and state.sends == 1)
  run unknownNextFixBlocksPushTest = ready.then(queueReady).then(collectNewEvidence(QueueWorker))
    .then(reserveNext(QueueWorker, true)).then(crash).then(recoverOwner(QueueWorker))
    .then(refuseUnknownNext(QueueWorker)).expect(unknownFixStopsPush and countsCarry)
  run unknownNextRerunBlocksPushTest = ready.then(queueReady).then(collectNewEvidence(QueueWorker))
    .then(reserveNext(QueueWorker, false)).then(crash).then(recoverOwner(QueueWorker))
    .then(refuseUnknownNext(QueueWorker)).expect(unknownRerunStopsPush and countsCarry)
  run exhaustedCountsCarryTest = exhausted.then(queueReady).then(collectNewEvidence(QueueWorker))
    .expect(state.freshEvidence and countsCarry and state.fixes == 2 and state.reruns == 1)
    .then(startForeign).then(reserveForeignFix).expect(state.foreignFixes == 1 and countsCarry)

  action baselineSlugOnly = state' = initial(normal, SlugOnly)
  action mutantMissing = state' = initial({ ...normal, proof: MissingLedger }, AcceptUnproved)
  action mutantGeneration = state' = initial({ ...normal, proof: WrongGeneration }, AcceptUnproved)
  action mutantForeign = state' = initial({ ...normal, proof: ForeignRecovery }, AcceptUnproved)
  action mutantSplit = state' = initial(normal, SplitOwnership)
  action mutantReset = state' = initial({ ...normal, fixes: 2, reruns: 1 }, ResetCounts)
  action mutantRetry = state' = initial(normal, RetryUnknownPush)
  action mutantEpoch = state' = initial(normal, IgnoreEpoch)
  action mutantLegacy = state' = initial({ ...normal, proof: LegacyConfirmed }, AcceptUnproved)
  action mutantUnpublished = state' = initial(normal, SendBeforePublication)
  action mutantNext = state' = initial(normal, IgnoreUnknownNext)

  action queueOrder = if (state.observed.contains(QueueWorker)) adopt(QueueWorker) else observe(QueueWorker)
  action raceOrder =
    if (not(state.observed.contains(DirectCli))) observe(DirectCli)
    else if (not(state.observed.contains(QueueWorker))) observe(QueueWorker)
    else if (state.tip == Source) adopt(QueueWorker)
    else adopt(DirectCli)
  action retryOrder =
    if (state.tip == Source) queueOrder
    else if (state.publication == Uncreated) createTarget(QueueWorker)
    else if (state.publication == Staging) publishTarget(QueueWorker)
    else if (state.push == NotDispatched) preparePush(QueueWorker)
    else if (state.push == Pending and state.outcome == NotRequested) dispatchPush(QueueWorker)
    else if (not(state.interrupted)) crash
    else if (not(state.held)) recoverOwner(QueueWorker)
    else resolvePush(QueueWorker)
  action epochOrder =
    if (state.tip == Source) queueOrder
    else if (not(state.interrupted)) crash
    else if (not(state.held)) recoverOwner(QueueWorker)
    else checkOldOwner(QueueWorker)
  action unpublishedOrder = if (state.tip == Source) queueOrder else preparePush(QueueWorker)
  action nextOrder =
    if (state.tip == Source) queueOrder
    else if (state.publication == Uncreated) createTarget(QueueWorker)
    else if (state.publication == Staging) publishTarget(QueueWorker)
    else if (not(state.freshEvidence)) collectNewEvidence(QueueWorker)
    else if (state.nextEffect == NoNext) reserveNext(QueueWorker, true)
    else if (not(state.interrupted)) crash
    else if (not(state.held)) recoverOwner(QueueWorker)
    else preparePush(QueueWorker)
}
