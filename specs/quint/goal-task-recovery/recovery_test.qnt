// -*- mode: Bluespec; -*-
// Scenario tests for recovery.qnt. Each module imports one instance and repeats the shared step
// sequences (sc_*): an instance import cannot be passed through a parameterised module. The t_*
// runs state what that design guarantees, or for a rejected design, the trace that breaks it.
//   quint test recovery_test.qnt --main=fixedTest --match=t_
//   quint test recovery_test.qnt --main=noExecCheckTest --match=t_
//   quint test recovery_test.qnt --main=unknownAsDeadTest --match=t_
//   quint test recovery_test.qnt --main=fixedBulkAsIsTest --match=t_
//   quint test recovery_test.qnt --main=clearsOthersTest --match=t_
//   quint test recovery_test.qnt --main=postSaveAsErrorTest --match=t_
//   quint test recovery_test.qnt --main=helperNoticeTest --match=t_
module fixedTest {
  import recovery(DESIGN = "Fixed", BULK = "Fixed").* from "./recovery"

  pure val P11: Proc = { pid: 1, start: 1 }
  pure val P12: Proc = { pid: 1, start: 2 }
  pure val P13: Proc = { pid: 1, start: 3 }
  pure val P22: Proc = { pid: 2, start: 2 }

  // The incident: the owner of execution 1 is killed; the MCP tool recovers that execution.
  run sc_recover = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The same call again after the first one finished (lost response, client retry).
  run sc_replay = sc_recover.then(mcpObserve("m2", 1, false))

  // Two calls for the same execution in flight together.
  run sc_concurrentCalls = init.then(crash(P11))
    .then(mcpObserve("m1", 1, false)).then(mcpObserve("m2", 1, false))
    .then(mcpCommit("m1")).then(mcpCommit("m2"))

  run sc_liveOwner = init.then(mcpObserve("m1", 1, false))
  run sc_unreadableStart = init.then(mcpObserve("m1", 1, true))

  // A live owner whose record has no start time (legacy claim).
  run sc_legacyLiveOwner = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpObserve("m1", 2, false))

  // The PID of the dead owner now belongs to another process: still dead.
  run sc_pidReused = init.then(crash(P11)).then(spawn(1)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // Observed dead, then the bulk recoverer settles it, it is requeued and claimed again before the
  // MCP write lands.
  run sc_replacedBeforeCommit = init.then(crash(P11)).then(mcpObserve("m1", 1, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpCommit("m1"))

  // Recovered and requeued; the old execution ID is sent again.
  run sc_staleIdAfterRequeue = sc_recover.then(requeue).then(mcpObserve("m2", 1, false))

  // The next claimer replaces the stale lock left by the dead owner.
  run sc_nextClaimAfterRecovery = sc_recover.then(requeue).then(spawn(2)).then(acquireLock(P22)).then(claim(P22, false))

  // Two legacy executions in a row on a reused PID (the counterexample of NoExecCheck).
  run sc_legacyPidReuse = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true)).then(crash(P12))
    .then(mcpObserve("m1", 2, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P13)).then(claim(P13, true))
    .then(mcpCommit("m1"))

  // The bulk recoverer judged execution 1 stale; MCP recovers it, it is requeued and claimed by a
  // live process, then the bulk save lands.
  run sc_bulkLateSave = init.then(crash(P11)).then(spawn(1)).then(acquireLock(P12))
    .then(bulkJudge(false)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))
    .then(requeue).then(claim(P12, false)).then(bulkSave)

  // B's deleter reserves B, then dies (its reservation is stale). A's owner dies; MCP recovers A.
  run sc_otherReservation = init.then(spawn(2)).then(reserveOther(P22)).then(crash(P22))
    .then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The save is published but the parent directory fsync fails (applied, durability unconfirmed).
  run sc_persistUnconfirmed = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", true, false))
  // A failure after the save (lock release, clone gate release, a re-read).
  run sc_afterSaveFails = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", false, true))
  // The notice is delivered and the mark is cleared.
  run sc_notifyCleared = sc_recover.then(mcpNotify("m1", true))
  // Another operation reserves A's deletion between the save and the clear.
  run sc_notifyReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(mcpNotify("m1", true))
  // The same, but the reserver has died (a stale reservation): the clear still skips A.
  run sc_notifyStaleReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(crash(P22)).then(mcpNotify("m1", true))
  // The daemon resent the notice and cleared the mark before this call's clear.
  run sc_notifyAbsent = sc_recover.then(daemonResend).then(mcpNotify("m1", true))
  // saveManagerEvent fails: the clear is not called and the mark stays for the daemon.
  run sc_notifyResend = sc_recover.then(mcpNotify("m1", false))

  run t_verdictTable = all {
    verdictOf(Set(), 0, 0, false) == Unknown,                 // owner_pid null
    verdictOf(Set(), 1, 1, false) == Dead,                    // ESRCH
    verdictOf(Set(), 1, 0, false) == Dead,                    // ESRCH, legacy record
    verdictOf(Set(P12), 1, 0, false) == Unknown,              // PID alive, no saved start time
    verdictOf(Set(P11), 1, 1, true) == Unknown,               // start time unreadable
    verdictOf(Set(P11), 1, 1, false) == Alive,
    verdictOf(Set(P12), 1, 1, false) == Dead,                 // PID reused
  }

  run t_recover = sc_recover.expect(and {
    task.status == Failed, task.interrupted, task.exec == 1,
    replyLog == Set(Recovered), settled.get(1) == 1,
    lock.held, lock.holder == P11,                            // the stale lock is left on disk
    safety,
  })

  run t_replay = sc_replay.expect(and {
    replyLog == Set(Recovered, AlreadyRecovered), settled.get(1) == 1,
    task.status == Failed, task.exec == 1, safety,
  })

  run t_concurrentCalls = sc_concurrentCalls.expect(and {
    replyLog == Set(Recovered, AlreadyRecovered), settled.get(1) == 1, safety,
  })

  run t_liveOwner = sc_liveOwner.expect(and {
    replyLog == Set(RefusedAlive), task.status == Running, task.exec == 1,
    mcp.get("m1").phase == Idle, settled.get(1) == 0,
  })

  run t_unreadableStart = sc_unreadableStart.expect(and {
    replyLog == Set(RefusedUnknown), task.status == Running, settled.get(1) == 0,
  })

  run t_legacyLiveOwner = sc_legacyLiveOwner.expect(and {
    replyLog == Set(RefusedUnknown), task.status == Running, task.exec == 2, safety,
  })

  run t_pidReused = sc_pidReused.expect(and {
    replyLog == Set(Recovered), task.status == Failed, task.exec == 1, safety,
  })

  run t_replacedBeforeCommit = sc_replacedBeforeCommit.expect(and {
    replyLog == Set(RefusedReplaced), task.status == Running, task.exec == 2,
    settled.get(1) == 1, settled.get(2) == 0, safety,
  })

  run t_staleIdAfterRequeue = sc_staleIdAfterRequeue.expect(and {
    replyLog == Set(Recovered, RefusedReplaced), task.status == Pending, task.exec == 0, safety,
  })

  run t_nextClaimAfterRecovery = sc_nextClaimAfterRecovery.expect(and {
    lock.holder == P22, task.status == Running, task.exec == 2, safety,
  })

  run t_legacyPidReuse = sc_legacyPidReuse.expect(and {
    replyLog == Set(RefusedReplaced), task.status == Running, task.exec == 3, safety,
  })

  run t_bulkLateSave = sc_bulkLateSave.expect(and {
    task.status == Running, task.exec == 2, settled.get(2) == 0, safety,
  })
  // The MCP write keeps B's stale reservation as it was (review-1 heavy 1).
  run t_otherReservation = sc_otherReservation.expect(and {
    replyLog == Set(Recovered), task.status == Failed, task.exec == 1,
    other == { reserved: true, owner: P22 }, safety,
  })

  // Any other tasks.yaml write still drops the stale reservation, as TaskStore.update does today.
  run t_otherReservationLaterWrite = sc_otherReservation.then(requeue).expect(and {
    other == NO_RESERVATION, task.status == Pending, safety,
  })
  run t_persistUnconfirmed = sc_persistUnconfirmed.expect(and {
    replyLog == Set(RecoveredUnconfirmed), task.status == Failed, task.interrupted,
    mcp.get("m1").phase == Saved, notice.mark, safety,
  })

  run t_afterSaveFails = sc_afterSaveFails.expect(and {
    replyLog == Set(Recovered), task.status == Failed, mcp.get("m1").phase == Saved, safety,
  })

  run t_notifyCleared = sc_notifyCleared.expect(and {
    markLog == Set(MarkCleared), not(notice.mark), mcp.get("m1").phase == Idle, safety,
  })

  run t_notifyReserved = sc_notifyReserved.expect(and {
    markLog == Set(MarkKeptReserved), notice.mark, notice.reserve.reserved, safety,
  })

  run t_notifyStaleReserved = sc_notifyStaleReserved.expect(and {
    markLog == Set(MarkKeptReserved), notice.mark, safety,
  })

  run t_notifyAbsent = sc_notifyAbsent.expect(and {
    markLog == Set(MarkAlreadyAbsent), not(notice.mark), safety,
  })

  run t_notifyResend = sc_notifyResend.expect(and {
    markLog == Set(MarkKeptForResend), notice.mark, safety,
  })
}

module noExecCheckTest {
  import recovery(DESIGN = "NoExecCheck", BULK = "Fixed").* from "./recovery"

  pure val P11: Proc = { pid: 1, start: 1 }
  pure val P12: Proc = { pid: 1, start: 2 }
  pure val P13: Proc = { pid: 1, start: 3 }
  pure val P22: Proc = { pid: 2, start: 2 }

  // The incident: the owner of execution 1 is killed; the MCP tool recovers that execution.
  run sc_recover = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The same call again after the first one finished (lost response, client retry).
  run sc_replay = sc_recover.then(mcpObserve("m2", 1, false))

  // Two calls for the same execution in flight together.
  run sc_concurrentCalls = init.then(crash(P11))
    .then(mcpObserve("m1", 1, false)).then(mcpObserve("m2", 1, false))
    .then(mcpCommit("m1")).then(mcpCommit("m2"))

  run sc_liveOwner = init.then(mcpObserve("m1", 1, false))
  run sc_unreadableStart = init.then(mcpObserve("m1", 1, true))

  // A live owner whose record has no start time (legacy claim).
  run sc_legacyLiveOwner = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpObserve("m1", 2, false))

  // The PID of the dead owner now belongs to another process: still dead.
  run sc_pidReused = init.then(crash(P11)).then(spawn(1)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // Observed dead, then the bulk recoverer settles it, it is requeued and claimed again before the
  // MCP write lands.
  run sc_replacedBeforeCommit = init.then(crash(P11)).then(mcpObserve("m1", 1, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpCommit("m1"))

  // Recovered and requeued; the old execution ID is sent again.
  run sc_staleIdAfterRequeue = sc_recover.then(requeue).then(mcpObserve("m2", 1, false))

  // The next claimer replaces the stale lock left by the dead owner.
  run sc_nextClaimAfterRecovery = sc_recover.then(requeue).then(spawn(2)).then(acquireLock(P22)).then(claim(P22, false))

  // Two legacy executions in a row on a reused PID (the counterexample of NoExecCheck).
  run sc_legacyPidReuse = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true)).then(crash(P12))
    .then(mcpObserve("m1", 2, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P13)).then(claim(P13, true))
    .then(mcpCommit("m1"))

  // The bulk recoverer judged execution 1 stale; MCP recovers it, it is requeued and claimed by a
  // live process, then the bulk save lands.
  run sc_bulkLateSave = init.then(crash(P11)).then(spawn(1)).then(acquireLock(P12))
    .then(bulkJudge(false)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))
    .then(requeue).then(claim(P12, false)).then(bulkSave)

  // B's deleter reserves B, then dies (its reservation is stale). A's owner dies; MCP recovers A.
  run sc_otherReservation = init.then(spawn(2)).then(reserveOther(P22)).then(crash(P22))
    .then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The save is published but the parent directory fsync fails (applied, durability unconfirmed).
  run sc_persistUnconfirmed = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", true, false))
  // A failure after the save (lock release, clone gate release, a re-read).
  run sc_afterSaveFails = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", false, true))
  // The notice is delivered and the mark is cleared.
  run sc_notifyCleared = sc_recover.then(mcpNotify("m1", true))
  // Another operation reserves A's deletion between the save and the clear.
  run sc_notifyReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(mcpNotify("m1", true))
  // The same, but the reserver has died (a stale reservation): the clear still skips A.
  run sc_notifyStaleReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(crash(P22)).then(mcpNotify("m1", true))
  // The daemon resent the notice and cleared the mark before this call's clear.
  run sc_notifyAbsent = sc_recover.then(daemonResend).then(mcpNotify("m1", true))
  // saveManagerEvent fails: the clear is not called and the mark stays for the daemon.
  run sc_notifyResend = sc_recover.then(mcpNotify("m1", false))

  // Without the execution_id compare the late write ends the live execution 3.
  run t_legacyPidReuse = sc_legacyPidReuse.expect(and {
    replyLog == Set(Recovered), task.status == Failed, task.exec == 3,
    not(noRecoverLiveOwner), not(noOverwriteOtherExecution),
  })
}

module unknownAsDeadTest {
  import recovery(DESIGN = "UnknownAsDead", BULK = "Fixed").* from "./recovery"

  pure val P11: Proc = { pid: 1, start: 1 }
  pure val P12: Proc = { pid: 1, start: 2 }
  pure val P13: Proc = { pid: 1, start: 3 }
  pure val P22: Proc = { pid: 2, start: 2 }

  // The incident: the owner of execution 1 is killed; the MCP tool recovers that execution.
  run sc_recover = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The same call again after the first one finished (lost response, client retry).
  run sc_replay = sc_recover.then(mcpObserve("m2", 1, false))

  // Two calls for the same execution in flight together.
  run sc_concurrentCalls = init.then(crash(P11))
    .then(mcpObserve("m1", 1, false)).then(mcpObserve("m2", 1, false))
    .then(mcpCommit("m1")).then(mcpCommit("m2"))

  run sc_liveOwner = init.then(mcpObserve("m1", 1, false))
  run sc_unreadableStart = init.then(mcpObserve("m1", 1, true))

  // A live owner whose record has no start time (legacy claim).
  run sc_legacyLiveOwner = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpObserve("m1", 2, false))

  // The PID of the dead owner now belongs to another process: still dead.
  run sc_pidReused = init.then(crash(P11)).then(spawn(1)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // Observed dead, then the bulk recoverer settles it, it is requeued and claimed again before the
  // MCP write lands.
  run sc_replacedBeforeCommit = init.then(crash(P11)).then(mcpObserve("m1", 1, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpCommit("m1"))

  // Recovered and requeued; the old execution ID is sent again.
  run sc_staleIdAfterRequeue = sc_recover.then(requeue).then(mcpObserve("m2", 1, false))

  // The next claimer replaces the stale lock left by the dead owner.
  run sc_nextClaimAfterRecovery = sc_recover.then(requeue).then(spawn(2)).then(acquireLock(P22)).then(claim(P22, false))

  // Two legacy executions in a row on a reused PID (the counterexample of NoExecCheck).
  run sc_legacyPidReuse = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true)).then(crash(P12))
    .then(mcpObserve("m1", 2, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P13)).then(claim(P13, true))
    .then(mcpCommit("m1"))

  // The bulk recoverer judged execution 1 stale; MCP recovers it, it is requeued and claimed by a
  // live process, then the bulk save lands.
  run sc_bulkLateSave = init.then(crash(P11)).then(spawn(1)).then(acquireLock(P12))
    .then(bulkJudge(false)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))
    .then(requeue).then(claim(P12, false)).then(bulkSave)

  // B's deleter reserves B, then dies (its reservation is stale). A's owner dies; MCP recovers A.
  run sc_otherReservation = init.then(spawn(2)).then(reserveOther(P22)).then(crash(P22))
    .then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The save is published but the parent directory fsync fails (applied, durability unconfirmed).
  run sc_persistUnconfirmed = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", true, false))
  // A failure after the save (lock release, clone gate release, a re-read).
  run sc_afterSaveFails = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", false, true))
  // The notice is delivered and the mark is cleared.
  run sc_notifyCleared = sc_recover.then(mcpNotify("m1", true))
  // Another operation reserves A's deletion between the save and the clear.
  run sc_notifyReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(mcpNotify("m1", true))
  // The same, but the reserver has died (a stale reservation): the clear still skips A.
  run sc_notifyStaleReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(crash(P22)).then(mcpNotify("m1", true))
  // The daemon resent the notice and cleared the mark before this call's clear.
  run sc_notifyAbsent = sc_recover.then(daemonResend).then(mcpNotify("m1", true))
  // saveManagerEvent fails: the clear is not called and the mark stays for the daemon.
  run sc_notifyResend = sc_recover.then(mcpNotify("m1", false))

  run t_unreadableStart = sc_unreadableStart.then(mcpCommit("m1")).expect(and {
    replyLog == Set(Recovered), not(noRecoverLiveOwner),
  })

  run t_legacyLiveOwner = sc_legacyLiveOwner.then(mcpCommit("m1")).expect(and {
    replyLog == Set(Recovered), not(noRecoverLiveOwner),
  })
}

module fixedBulkAsIsTest {
  import recovery(DESIGN = "Fixed", BULK = "AsIs").* from "./recovery"

  pure val P11: Proc = { pid: 1, start: 1 }
  pure val P12: Proc = { pid: 1, start: 2 }
  pure val P13: Proc = { pid: 1, start: 3 }
  pure val P22: Proc = { pid: 2, start: 2 }

  // The incident: the owner of execution 1 is killed; the MCP tool recovers that execution.
  run sc_recover = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The same call again after the first one finished (lost response, client retry).
  run sc_replay = sc_recover.then(mcpObserve("m2", 1, false))

  // Two calls for the same execution in flight together.
  run sc_concurrentCalls = init.then(crash(P11))
    .then(mcpObserve("m1", 1, false)).then(mcpObserve("m2", 1, false))
    .then(mcpCommit("m1")).then(mcpCommit("m2"))

  run sc_liveOwner = init.then(mcpObserve("m1", 1, false))
  run sc_unreadableStart = init.then(mcpObserve("m1", 1, true))

  // A live owner whose record has no start time (legacy claim).
  run sc_legacyLiveOwner = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpObserve("m1", 2, false))

  // The PID of the dead owner now belongs to another process: still dead.
  run sc_pidReused = init.then(crash(P11)).then(spawn(1)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // Observed dead, then the bulk recoverer settles it, it is requeued and claimed again before the
  // MCP write lands.
  run sc_replacedBeforeCommit = init.then(crash(P11)).then(mcpObserve("m1", 1, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpCommit("m1"))

  // Recovered and requeued; the old execution ID is sent again.
  run sc_staleIdAfterRequeue = sc_recover.then(requeue).then(mcpObserve("m2", 1, false))

  // The next claimer replaces the stale lock left by the dead owner.
  run sc_nextClaimAfterRecovery = sc_recover.then(requeue).then(spawn(2)).then(acquireLock(P22)).then(claim(P22, false))

  // Two legacy executions in a row on a reused PID (the counterexample of NoExecCheck).
  run sc_legacyPidReuse = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true)).then(crash(P12))
    .then(mcpObserve("m1", 2, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P13)).then(claim(P13, true))
    .then(mcpCommit("m1"))

  // The bulk recoverer judged execution 1 stale; MCP recovers it, it is requeued and claimed by a
  // live process, then the bulk save lands.
  run sc_bulkLateSave = init.then(crash(P11)).then(spawn(1)).then(acquireLock(P12))
    .then(bulkJudge(false)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))
    .then(requeue).then(claim(P12, false)).then(bulkSave)

  // B's deleter reserves B, then dies (its reservation is stale). A's owner dies; MCP recovers A.
  run sc_otherReservation = init.then(spawn(2)).then(reserveOther(P22)).then(crash(P22))
    .then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The save is published but the parent directory fsync fails (applied, durability unconfirmed).
  run sc_persistUnconfirmed = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", true, false))
  // A failure after the save (lock release, clone gate release, a re-read).
  run sc_afterSaveFails = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", false, true))
  // The notice is delivered and the mark is cleared.
  run sc_notifyCleared = sc_recover.then(mcpNotify("m1", true))
  // Another operation reserves A's deletion between the save and the clear.
  run sc_notifyReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(mcpNotify("m1", true))
  // The same, but the reserver has died (a stale reservation): the clear still skips A.
  run sc_notifyStaleReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(crash(P22)).then(mcpNotify("m1", true))
  // The daemon resent the notice and cleared the mark before this call's clear.
  run sc_notifyAbsent = sc_recover.then(daemonResend).then(mcpNotify("m1", true))
  // saveManagerEvent fails: the clear is not called and the mark stays for the daemon.
  run sc_notifyResend = sc_recover.then(mcpNotify("m1", false))

  // The bulk save reads the record again at save time and ends the live execution 2.
  run t_bulkLateSave = sc_bulkLateSave.expect(and {
    task.status == Failed, task.exec == 2, settled.get(1) == 1, settled.get(2) == 1,
    not(noRecoverLiveOwner), not(noOverwriteOtherExecution),
  })
}

module clearsOthersTest {
  import recovery(DESIGN = "ClearsOthers", BULK = "Fixed").* from "./recovery"

  pure val P11: Proc = { pid: 1, start: 1 }
  pure val P12: Proc = { pid: 1, start: 2 }
  pure val P13: Proc = { pid: 1, start: 3 }
  pure val P22: Proc = { pid: 2, start: 2 }

  // The incident: the owner of execution 1 is killed; the MCP tool recovers that execution.
  run sc_recover = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The same call again after the first one finished (lost response, client retry).
  run sc_replay = sc_recover.then(mcpObserve("m2", 1, false))

  // Two calls for the same execution in flight together.
  run sc_concurrentCalls = init.then(crash(P11))
    .then(mcpObserve("m1", 1, false)).then(mcpObserve("m2", 1, false))
    .then(mcpCommit("m1")).then(mcpCommit("m2"))

  run sc_liveOwner = init.then(mcpObserve("m1", 1, false))
  run sc_unreadableStart = init.then(mcpObserve("m1", 1, true))

  // A live owner whose record has no start time (legacy claim).
  run sc_legacyLiveOwner = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpObserve("m1", 2, false))

  // The PID of the dead owner now belongs to another process: still dead.
  run sc_pidReused = init.then(crash(P11)).then(spawn(1)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // Observed dead, then the bulk recoverer settles it, it is requeued and claimed again before the
  // MCP write lands.
  run sc_replacedBeforeCommit = init.then(crash(P11)).then(mcpObserve("m1", 1, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpCommit("m1"))

  // Recovered and requeued; the old execution ID is sent again.
  run sc_staleIdAfterRequeue = sc_recover.then(requeue).then(mcpObserve("m2", 1, false))

  // The next claimer replaces the stale lock left by the dead owner.
  run sc_nextClaimAfterRecovery = sc_recover.then(requeue).then(spawn(2)).then(acquireLock(P22)).then(claim(P22, false))

  // Two legacy executions in a row on a reused PID (the counterexample of NoExecCheck).
  run sc_legacyPidReuse = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true)).then(crash(P12))
    .then(mcpObserve("m1", 2, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P13)).then(claim(P13, true))
    .then(mcpCommit("m1"))

  // The bulk recoverer judged execution 1 stale; MCP recovers it, it is requeued and claimed by a
  // live process, then the bulk save lands.
  run sc_bulkLateSave = init.then(crash(P11)).then(spawn(1)).then(acquireLock(P12))
    .then(bulkJudge(false)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))
    .then(requeue).then(claim(P12, false)).then(bulkSave)

  // B's deleter reserves B, then dies (its reservation is stale). A's owner dies; MCP recovers A.
  run sc_otherReservation = init.then(spawn(2)).then(reserveOther(P22)).then(crash(P22))
    .then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The save is published but the parent directory fsync fails (applied, durability unconfirmed).
  run sc_persistUnconfirmed = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", true, false))
  // A failure after the save (lock release, clone gate release, a re-read).
  run sc_afterSaveFails = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", false, true))
  // The notice is delivered and the mark is cleared.
  run sc_notifyCleared = sc_recover.then(mcpNotify("m1", true))
  // Another operation reserves A's deletion between the save and the clear.
  run sc_notifyReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(mcpNotify("m1", true))
  // The same, but the reserver has died (a stale reservation): the clear still skips A.
  run sc_notifyStaleReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(crash(P22)).then(mcpNotify("m1", true))
  // The daemon resent the notice and cleared the mark before this call's clear.
  run sc_notifyAbsent = sc_recover.then(daemonResend).then(mcpNotify("m1", true))
  // saveManagerEvent fails: the clear is not called and the mark stays for the daemon.
  run sc_notifyResend = sc_recover.then(mcpNotify("m1", false))

  // Through the plain TaskStore.update the MCP write drops B's reservation.
  run t_otherReservation = sc_otherReservation.expect(and {
    replyLog == Set(Recovered), other == NO_RESERVATION, not(mcpKeepsOtherTasks),
  })
}

module postSaveAsErrorTest {
  import recovery(DESIGN = "PostSaveAsError", BULK = "Fixed").* from "./recovery"

  pure val P11: Proc = { pid: 1, start: 1 }
  pure val P12: Proc = { pid: 1, start: 2 }
  pure val P13: Proc = { pid: 1, start: 3 }
  pure val P22: Proc = { pid: 2, start: 2 }

  // The incident: the owner of execution 1 is killed; the MCP tool recovers that execution.
  run sc_recover = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The same call again after the first one finished (lost response, client retry).
  run sc_replay = sc_recover.then(mcpObserve("m2", 1, false))

  // Two calls for the same execution in flight together.
  run sc_concurrentCalls = init.then(crash(P11))
    .then(mcpObserve("m1", 1, false)).then(mcpObserve("m2", 1, false))
    .then(mcpCommit("m1")).then(mcpCommit("m2"))

  run sc_liveOwner = init.then(mcpObserve("m1", 1, false))
  run sc_unreadableStart = init.then(mcpObserve("m1", 1, true))

  // A live owner whose record has no start time (legacy claim).
  run sc_legacyLiveOwner = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpObserve("m1", 2, false))

  // The PID of the dead owner now belongs to another process: still dead.
  run sc_pidReused = init.then(crash(P11)).then(spawn(1)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // Observed dead, then the bulk recoverer settles it, it is requeued and claimed again before the
  // MCP write lands.
  run sc_replacedBeforeCommit = init.then(crash(P11)).then(mcpObserve("m1", 1, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpCommit("m1"))

  // Recovered and requeued; the old execution ID is sent again.
  run sc_staleIdAfterRequeue = sc_recover.then(requeue).then(mcpObserve("m2", 1, false))

  // The next claimer replaces the stale lock left by the dead owner.
  run sc_nextClaimAfterRecovery = sc_recover.then(requeue).then(spawn(2)).then(acquireLock(P22)).then(claim(P22, false))

  // Two legacy executions in a row on a reused PID (the counterexample of NoExecCheck).
  run sc_legacyPidReuse = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true)).then(crash(P12))
    .then(mcpObserve("m1", 2, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P13)).then(claim(P13, true))
    .then(mcpCommit("m1"))

  // The bulk recoverer judged execution 1 stale; MCP recovers it, it is requeued and claimed by a
  // live process, then the bulk save lands.
  run sc_bulkLateSave = init.then(crash(P11)).then(spawn(1)).then(acquireLock(P12))
    .then(bulkJudge(false)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))
    .then(requeue).then(claim(P12, false)).then(bulkSave)

  // B's deleter reserves B, then dies (its reservation is stale). A's owner dies; MCP recovers A.
  run sc_otherReservation = init.then(spawn(2)).then(reserveOther(P22)).then(crash(P22))
    .then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The save is published but the parent directory fsync fails (applied, durability unconfirmed).
  run sc_persistUnconfirmed = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", true, false))
  // A failure after the save (lock release, clone gate release, a re-read).
  run sc_afterSaveFails = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", false, true))
  // The notice is delivered and the mark is cleared.
  run sc_notifyCleared = sc_recover.then(mcpNotify("m1", true))
  // Another operation reserves A's deletion between the save and the clear.
  run sc_notifyReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(mcpNotify("m1", true))
  // The same, but the reserver has died (a stale reservation): the clear still skips A.
  run sc_notifyStaleReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(crash(P22)).then(mcpNotify("m1", true))
  // The daemon resent the notice and cleared the mark before this call's clear.
  run sc_notifyAbsent = sc_recover.then(daemonResend).then(mcpNotify("m1", true))
  // saveManagerEvent fails: the clear is not called and the mark stays for the daemon.
  run sc_notifyResend = sc_recover.then(mcpNotify("m1", false))

  // The record is failed, but the call answers with a generic error.
  run t_persistUnconfirmed = sc_persistUnconfirmed.expect(and {
    replyLog == Set(ErrorReply), task.status == Failed, not(noErrorAfterApplied),
  })

  run t_afterSaveFails = sc_afterSaveFails.expect(and {
    replyLog == Set(ErrorReply), task.status == Failed, not(noErrorAfterApplied),
  })
}

module helperNoticeTest {
  import recovery(DESIGN = "HelperNotice", BULK = "Fixed").* from "./recovery"

  pure val P11: Proc = { pid: 1, start: 1 }
  pure val P12: Proc = { pid: 1, start: 2 }
  pure val P13: Proc = { pid: 1, start: 3 }
  pure val P22: Proc = { pid: 2, start: 2 }

  // The incident: the owner of execution 1 is killed; the MCP tool recovers that execution.
  run sc_recover = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The same call again after the first one finished (lost response, client retry).
  run sc_replay = sc_recover.then(mcpObserve("m2", 1, false))

  // Two calls for the same execution in flight together.
  run sc_concurrentCalls = init.then(crash(P11))
    .then(mcpObserve("m1", 1, false)).then(mcpObserve("m2", 1, false))
    .then(mcpCommit("m1")).then(mcpCommit("m2"))

  run sc_liveOwner = init.then(mcpObserve("m1", 1, false))
  run sc_unreadableStart = init.then(mcpObserve("m1", 1, true))

  // A live owner whose record has no start time (legacy claim).
  run sc_legacyLiveOwner = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpObserve("m1", 2, false))

  // The PID of the dead owner now belongs to another process: still dead.
  run sc_pidReused = init.then(crash(P11)).then(spawn(1)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // Observed dead, then the bulk recoverer settles it, it is requeued and claimed again before the
  // MCP write lands.
  run sc_replacedBeforeCommit = init.then(crash(P11)).then(mcpObserve("m1", 1, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true))
    .then(mcpCommit("m1"))

  // Recovered and requeued; the old execution ID is sent again.
  run sc_staleIdAfterRequeue = sc_recover.then(requeue).then(mcpObserve("m2", 1, false))

  // The next claimer replaces the stale lock left by the dead owner.
  run sc_nextClaimAfterRecovery = sc_recover.then(requeue).then(spawn(2)).then(acquireLock(P22)).then(claim(P22, false))

  // Two legacy executions in a row on a reused PID (the counterexample of NoExecCheck).
  run sc_legacyPidReuse = init.then(crash(P11)).then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P12)).then(claim(P12, true)).then(crash(P12))
    .then(mcpObserve("m1", 2, false))
    .then(bulkJudge(false)).then(bulkSave).then(requeue)
    .then(spawn(1)).then(acquireLock(P13)).then(claim(P13, true))
    .then(mcpCommit("m1"))

  // The bulk recoverer judged execution 1 stale; MCP recovers it, it is requeued and claimed by a
  // live process, then the bulk save lands.
  run sc_bulkLateSave = init.then(crash(P11)).then(spawn(1)).then(acquireLock(P12))
    .then(bulkJudge(false)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))
    .then(requeue).then(claim(P12, false)).then(bulkSave)

  // B's deleter reserves B, then dies (its reservation is stale). A's owner dies; MCP recovers A.
  run sc_otherReservation = init.then(spawn(2)).then(reserveOther(P22)).then(crash(P22))
    .then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommit("m1"))

  // The save is published but the parent directory fsync fails (applied, durability unconfirmed).
  run sc_persistUnconfirmed = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", true, false))
  // A failure after the save (lock release, clone gate release, a re-read).
  run sc_afterSaveFails = init.then(crash(P11)).then(mcpObserve("m1", 1, false)).then(mcpCommitWith("m1", false, true))
  // The notice is delivered and the mark is cleared.
  run sc_notifyCleared = sc_recover.then(mcpNotify("m1", true))
  // Another operation reserves A's deletion between the save and the clear.
  run sc_notifyReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(mcpNotify("m1", true))
  // The same, but the reserver has died (a stale reservation): the clear still skips A.
  run sc_notifyStaleReserved = sc_recover.then(spawn(2)).then(reserveA(P22)).then(crash(P22)).then(mcpNotify("m1", true))
  // The daemon resent the notice and cleared the mark before this call's clear.
  run sc_notifyAbsent = sc_recover.then(daemonResend).then(mcpNotify("m1", true))
  // saveManagerEvent fails: the clear is not called and the mark stays for the daemon.
  run sc_notifyResend = sc_recover.then(mcpNotify("m1", false))

  // publishAndClearPendingMark says pendingCleared: true; the mark is still in the outbox.
  run t_notifyReserved = sc_notifyReserved.expect(and {
    markLog == Set(MarkCleared), notice.mark, not(noticeNeverHidesMark),
  })
}
