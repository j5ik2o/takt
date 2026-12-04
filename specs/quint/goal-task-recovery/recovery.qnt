// -*- mode: Bluespec; -*-
// Issue #362 (r3): recovering one interrupted goal-task execution whose owner process is gone, from
// MCP. Two records in tasks.yaml: the task A being recovered, and another task B whose deletion is
// reserved by some process. Plus the project execution lock (.takt/execution.lock), the OS process
// table (PIDs are reused), and the actors that write tasks.yaml:
//   - the owner of an execution of A (finishes and saves its own result),
//   - the claimer (takes the project lock, then claims a pending A),
//   - the MCP recovery tool (new: observe the owner, then compare-and-swap in one store.update),
//   - the bulk recoverer of `takt run` / builtin inspect() (existing: failInterruptedTasksWithGoalEvents),
//   - takt_requeue_goal_task (failed -> pending, execution_id cleared),
//   - the deleter of B (reserves B's deletion, then finishes it).
//
// Code (origin/integration/takt-mcp = 90fa077dd352eecd4ae201183ce5f95afba9fc6e):
//   src/infra/task/store.ts:116-149                 TaskStore.update: clearStaleDeletions on every write
//   src/infra/task/taskDeletionService.ts:70-93     the deletion reservation (owner pid / start time)
//   src/infra/task/taskRecordMutations.ts:60-74     buildClaimedTaskRecord (new execution_id, owner pid/start)
//   src/infra/task/taskRecordMutations.ts:201-238   buildRetryTaskRecord (requeue clears execution_id/owner)
//   src/infra/task/taskLifecycleService.ts:870-951  staleInterruptedTaskCandidates / saveInterruptedRunningTasks
//   src/infra/task/taskLifecycleService.ts:1042-1060 completeTask (finds the record by name only)
//   src/infra/task/process.ts:137-146               isStaleRunningTask (bulk staleness)
//   src/infra/task/taskProcessIdentity.ts:6-34      the start time the task record saves (ps lstart)
//   src/infra/task/project-execution-lock.ts:197-252 recoverOwner / acquireProjectExecutionLock
//
// DESIGN picks the MCP recovery implementation:
//   "Fixed"         — the design: three-valued owner verdict, recover only on Dead; the write
//                     compares status, execution_id, owner_pid and owner_start_time with the observed
//                     snapshot and keeps every other record as read (no clearStaleDeletions).
//   "NoExecCheck"   — rejected: the write compares status and owner fields but not execution_id.
//   "UnknownAsDead" — rejected: an unknown verdict is treated as dead.
//   "ClearsOthers"  — rejected (review-1 heavy 1): the write goes through the plain TaskStore.update,
//                     which drops every stale deletion reservation, including B's.
//   "PostSaveAsError" — rejected (review-2 heavy 1): a failure after the save is visible (fsync of the
//                     parent directory after rename, clone gate release, goalWrite's re-read) is
//                     returned as an error although the record is already failed.
//   "HelperNotice"  — rejected (review-2 heavy 2): the notice reports what publishAndClearPendingMark
//                     says (pendingCleared: true whenever the clear callback did not throw), although
//                     the clear skipped A because A's deletion is reserved.
// BULK picks the bulk recoverer:
//   "AsIs"  — the code today: the record compared in the write is read again at save time.
//   "Fixed" — #366: the save compares execution_id and owner fields with the judged snapshot.
module recovery {
  const DESIGN: str
  const BULK: str

  type Status = Pending | Running | Failed | Completed
  // ownerPid / ownerStart 0 means null (no owner, or no start time saved).
  type TaskRec = { status: Status, exec: int, ownerPid: int, ownerStart: int, interrupted: bool }
  type Proc = { pid: int, start: int }
  // B's deletion reservation (TaskRecord.deletion): owner pid and start time.
  type OtherRec = { reserved: bool, owner: Proc }
  type Verdict = Alive | Dead | Unknown
  // Saved: the record is failed; the call still has to deliver the notice and clear the mark.
  type Phase = Idle | Observed | Saved
  type McpReq = { phase: Phase, exec: int, ownerPid: int, ownerStart: int }
  // RecoveredUnconfirmed: applied, durability not confirmed (fsync after rename failed).
  // ErrorReply: a generic error result (only the rejected PostSaveAsError gives it after a save).
  type Reply = Recovered | RecoveredUnconfirmed | ErrorReply | AlreadyRecovered | RefusedAlive | RefusedUnknown
    | RefusedReplaced | RefusedNotRunning
  // What happened to the outbox mark of the recovered execution when the call tried to clear it.
  type MarkOutcome = MarkCleared | MarkAlreadyAbsent | MarkKeptReserved | MarkKeptForResend
  // The completion outbox entry (mark) of the execution the MCP tool recovered, and A's own
  // deletion reservation (A is deletable once it is failed).
  type NoticeState = { mark: bool, reserve: OtherRec }
  type BulkPhase = BIdle | BJudged
  type Bulk = { phase: BulkPhase, judged: TaskRec }
  type Lock = { held: bool, holder: Proc }

  pure val PIDS: Set[int] = Set(1, 2)
  pure val MAX_CLOCK: int = 6
  pure val MAX_EXEC: int = 3
  pure val EXECS: Set[int] = 1.to(MAX_EXEC)
  pure val CALLERS: Set[str] = Set("m1", "m2")
  pure val NOBODY: Proc = { pid: 0, start: 0 }
  pure val NO_REQ: McpReq = { phase: Idle, exec: 0, ownerPid: 0, ownerStart: 0 }
  pure val NO_TASK: TaskRec = { status: Pending, exec: 0, ownerPid: 0, ownerStart: 0, interrupted: false }
  pure val NO_RESERVATION: OtherRec = { reserved: false, owner: NOBODY }
  pure val NO_NOTICE: NoticeState = { mark: false, reserve: NO_RESERVATION }

  var task: TaskRec                 // task A
  var other: OtherRec               // task B's deletion reservation
  var notice: NoticeState           // A's outbox mark (of the MCP-recovered execution) and A's reservation
  var procs: Set[Proc]              // live processes
  var clock: int                    // last process start time handed out
  var nextExec: int
  var lock: Lock                    // .takt/execution.lock
  var mcp: str -> McpReq            // in-flight MCP recovery calls
  var bulk: Bulk
  // ghosts
  var execOwner: int -> Proc        // the real owner process of each execution
  var finished: Set[int]            // executions whose owner saved its own result
  var settled: int -> int           // terminal writes per execution
  var recoveredLive: bool           // a recovery write ended an execution whose real owner was alive
  var overwroteOther: bool          // a write meant for one execution changed another one's record
  var mcpChangedOther: bool         // an MCP step changed B's record
  var mcpChangedLock: bool          // an MCP step changed the project lock
  var refusalChangedState: bool     // an MCP step that did not recover changed A's record
  var replyLog: Set[Reply]          // replies the MCP tool has given
  var mcpRecovered: bool            // the MCP tool has recovered an execution
  var keptStaleReservation: bool    // an MCP recovery kept a reservation whose owner was dead
  var errorAfterApply: bool         // an MCP call returned an error although its save was applied
  var noticeHidMark: bool           // an MCP call reported the mark gone while it was still there
  var markLog: Set[MarkOutcome]     // mark outcomes the MCP tool has reported
  var bulkRecovered: bool
  var lastAction: str

  // ---------- functional layer ----------

  pure def pidLive(ps: Set[Proc], pid: int): bool = ps.exists(p => p.pid == pid)
  pure def startOf(ps: Set[Proc], pid: int): int =
    ps.fold(0, (acc, p) => if (p.pid == pid) p.start else acc)

  // The owner verdict (design 3.4). inspectorFails: the start time of a live PID could not be read
  // with the same contract the task record was saved with, or its format is not recognised.
  pure def verdictOf(ps: Set[Proc], ownerPid: int, ownerStart: int, inspectorFails: bool): Verdict =
    if (ownerPid == 0) Unknown
    else if (not(pidLive(ps, ownerPid))) Dead
    else if (ownerStart == 0) Unknown
    else if (inspectorFails) Unknown
    else if (startOf(ps, ownerPid) == ownerStart) Alive
    else Dead

  pure def mcpVerdict(design: str, v: Verdict): Verdict =
    if (design == "UnknownAsDead" and v == Unknown) Dead else v

  // isStaleRunningTask (src/infra/task/process.ts:137-146).
  pure def bulkStale(ps: Set[Proc], ownerPid: int, ownerStart: int, inspectorFails: bool): bool =
    if (ownerPid == 0 or not(pidLive(ps, ownerPid))) true
    else if (ownerStart == 0 or inspectorFails) false
    else startOf(ps, ownerPid) != ownerStart

  // TaskStore.clearStaleDeletions (store.ts:132-149): a reservation whose owner is not alive is
  // dropped before the mutator sees the records, and the drop is saved with any write.
  pure def clearStale(o: OtherRec, ps: Set[Proc]): OtherRec =
    if (o.reserved and not(ps.contains(o.owner))) NO_RESERVATION else o

  // B's record after an MCP write.
  pure def mcpOtherAfterWrite(design: str, o: OtherRec, ps: Set[Proc]): OtherRec =
    if (design == "ClearsOthers") clearStale(o, ps) else o

  // The compare-and-swap inside store.update for the MCP tool.
  pure def mcpCasHolds(design: str, t: TaskRec, r: McpReq): bool = and {
    t.status == Running,
    design == "NoExecCheck" or t.exec == r.exec,
    t.ownerPid == r.ownerPid,
    t.ownerStart == r.ownerStart,
  }

  // The reply for a record that is not (or no longer) the observed running execution.
  pure def classify(t: TaskRec, exec: int): Reply =
    if (t.exec != exec) RefusedReplaced
    else if (t.status == Failed and t.interrupted) AlreadyRecovered
    else if (t.status == Running) RefusedReplaced
    else RefusedNotRunning

  pure def interruptedRecord(t: TaskRec): TaskRec =
    { ...t, status: Failed, ownerPid: 0, ownerStart: 0, interrupted: true }

  pure def bulkCasHolds(bulkDesign: str, t: TaskRec, judged: TaskRec): bool =
    if (bulkDesign == "AsIs") t.status == Running
    else and { t.status == Running, t.exec == judged.exec,
               t.ownerPid == judged.ownerPid, t.ownerStart == judged.ownerStart }

  // ---------- state machine ----------

  // The incident: execution 1 of A is running, owned by process (1, 1), which also holds the
  // project lock. B has no deletion reservation yet.
  action init = all {
    task' = { status: Running, exec: 1, ownerPid: 1, ownerStart: 1, interrupted: false },
    other' = NO_RESERVATION,
    notice' = NO_NOTICE,
    procs' = Set({ pid: 1, start: 1 }),
    clock' = 1,
    nextExec' = 2,
    lock' = { held: true, holder: { pid: 1, start: 1 } },
    mcp' = CALLERS.mapBy(_ => NO_REQ),
    bulk' = { phase: BIdle, judged: NO_TASK },
    execOwner' = EXECS.mapBy(e => if (e == 1) { pid: 1, start: 1 } else NOBODY),
    finished' = Set(),
    settled' = EXECS.mapBy(_ => 0),
    recoveredLive' = false,
    overwroteOther' = false,
    mcpChangedOther' = false,
    mcpChangedLock' = false,
    refusalChangedState' = false,
    replyLog' = Set(),
    mcpRecovered' = false,
    keptStaleReservation' = false,
    errorAfterApply' = false,
    noticeHidMark' = false,
    markLog' = Set(),
    bulkRecovered' = false,
    lastAction' = "init",
  }

  // The MCP ghosts stay as they are in every non-MCP step.
  action mcpGhostsUnchanged: bool = all {
    mcpChangedOther' = mcpChangedOther, mcpChangedLock' = mcpChangedLock,
    refusalChangedState' = refusalChangedState, replyLog' = replyLog,
    mcpRecovered' = mcpRecovered, keptStaleReservation' = keptStaleReservation,
    errorAfterApply' = errorAfterApply, noticeHidMark' = noticeHidMark, markLog' = markLog,
  }

  action spawn(pid: int): bool = all {
    not(pidLive(procs, pid)), clock < MAX_CLOCK,
    procs' = procs.union(Set({ pid: pid, start: clock + 1 })), clock' = clock + 1,
    task' = task, other' = other, notice' = notice, nextExec' = nextExec, lock' = lock, mcp' = mcp, bulk' = bulk,
    execOwner' = execOwner, finished' = finished, settled' = settled, recoveredLive' = recoveredLive,
    overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered, mcpGhostsUnchanged,
    lastAction' = "spawn",
  }

  // SIGKILL / crash. Nothing is cleaned up: the lock directory, the running record and B's
  // reservation stay.
  action crash(p: Proc): bool = all {
    procs.contains(p),
    procs' = procs.exclude(Set(p)),
    task' = task, other' = other, notice' = notice, clock' = clock, nextExec' = nextExec, lock' = lock, mcp' = mcp, bulk' = bulk,
    execOwner' = execOwner, finished' = finished, settled' = settled, recoveredLive' = recoveredLive,
    overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered, mcpGhostsUnchanged,
    lastAction' = "crash",
  }

  // acquireProjectExecutionLock: publish, or replace a holder whose recorded identity is not alive.
  action acquireLock(p: Proc): bool = all {
    procs.contains(p),
    not(lock.held) or not(procs.contains(lock.holder)),
    lock' = { held: true, holder: p },
    task' = task, other' = other, notice' = notice, procs' = procs, clock' = clock, nextExec' = nextExec, mcp' = mcp, bulk' = bulk,
    execOwner' = execOwner, finished' = finished, settled' = settled, recoveredLive' = recoveredLive,
    overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered, mcpGhostsUnchanged,
    lastAction' = "acquireLock",
  }

  // A live holder releases when it owns no running execution.
  action releaseLock: bool = all {
    lock.held, procs.contains(lock.holder),
    not(task.status == Running and execOwner.get(task.exec) == lock.holder),
    lock' = { held: false, holder: NOBODY },
    task' = task, other' = other, notice' = notice, procs' = procs, clock' = clock, nextExec' = nextExec, mcp' = mcp, bulk' = bulk,
    execOwner' = execOwner, finished' = finished, settled' = settled, recoveredLive' = recoveredLive,
    overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered, mcpGhostsUnchanged,
    lastAction' = "releaseLock",
  }

  // A live process reserves B's deletion (taskDeletionService.reserve, one store.update).
  action reserveOther(p: Proc): bool = all {
    procs.contains(p), not(clearStale(other, procs).reserved),
    other' = { reserved: true, owner: p }, notice' = notice,
    task' = task, procs' = procs, clock' = clock, nextExec' = nextExec, lock' = lock, mcp' = mcp, bulk' = bulk,
    execOwner' = execOwner, finished' = finished, settled' = settled, recoveredLive' = recoveredLive,
    overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered, mcpGhostsUnchanged,
    lastAction' = "reserveOther",
  }

  // The live deleter finishes or clears its reservation.
  action finishOther: bool = all {
    other.reserved, procs.contains(other.owner),
    other' = NO_RESERVATION, notice' = notice,
    task' = task, procs' = procs, clock' = clock, nextExec' = nextExec, lock' = lock, mcp' = mcp, bulk' = bulk,
    execOwner' = execOwner, finished' = finished, settled' = settled, recoveredLive' = recoveredLive,
    overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered, mcpGhostsUnchanged,
    lastAction' = "finishOther",
  }

  // buildClaimedTaskRecord. legacy: the claimer could not read its own start time (null is saved).
  action claim(p: Proc, legacy: bool): bool = all {
    procs.contains(p), lock.held, lock.holder == p,
    task.status == Pending, nextExec <= MAX_EXEC, not(clearStale(notice.reserve, procs).reserved),
    task' = { status: Running, exec: nextExec, ownerPid: p.pid,
              ownerStart: if (legacy) 0 else p.start, interrupted: false },
    other' = clearStale(other, procs),
    notice' = { ...notice, reserve: clearStale(notice.reserve, procs) },
    execOwner' = execOwner.set(nextExec, p),
    nextExec' = nextExec + 1,
    procs' = procs, clock' = clock, lock' = lock, mcp' = mcp, bulk' = bulk,
    finished' = finished, settled' = settled, recoveredLive' = recoveredLive,
    overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered, mcpGhostsUnchanged,
    lastAction' = "claim",
  }

  // The owner saves its own result. completeTask / failTask find the record by name and an active
  // status only (taskLifecycleService.ts:1042-1048), not by execution_id.
  action ownerFinish(e: int, ok: bool): bool = all {
    EXECS.contains(e), procs.contains(execOwner.get(e)), not(finished.contains(e)),
    e < nextExec,
    task.status == Running or task.status == Pending,
    task' = { ...task, status: if (ok) Completed else Failed, ownerPid: 0, ownerStart: 0, interrupted: false },
    other' = clearStale(other, procs),
    notice' = { ...notice, reserve: clearStale(notice.reserve, procs) },
    finished' = finished.union(Set(e)),
    settled' = settled.setBy(e, n => n + 1),
    overwroteOther' = (overwroteOther or task.exec != e),
    procs' = procs, clock' = clock, nextExec' = nextExec, lock' = lock, mcp' = mcp, bulk' = bulk,
    execOwner' = execOwner, recoveredLive' = recoveredLive,
    bulkRecovered' = bulkRecovered, mcpGhostsUnchanged, lastAction' = "ownerFinish",
  }

  // takt_requeue_goal_task: failed -> pending, execution_id and owner cleared.
  action requeue: bool = all {
    task.status == Failed, not(clearStale(notice.reserve, procs).reserved),
    task' = NO_TASK,
    other' = clearStale(other, procs),
    notice' = { ...notice, reserve: clearStale(notice.reserve, procs) },
    procs' = procs, clock' = clock, nextExec' = nextExec, lock' = lock, mcp' = mcp, bulk' = bulk,
    execOwner' = execOwner, finished' = finished, settled' = settled, recoveredLive' = recoveredLive,
    overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered, mcpGhostsUnchanged,
    lastAction' = "requeue",
  }

  // MCP tool, first half: read the record and observe the owner outside the store lock. A refusal
  // or a replay answer is returned here without any write.
  action mcpObserve(c: str, e: int, inspectorFails: bool): bool = {
    val v = mcpVerdict(DESIGN, verdictOf(procs, task.ownerPid, task.ownerStart, inspectorFails))
    val observable = task.status == Running and task.exec == e
    all {
      mcp.get(c).phase == Idle, EXECS.contains(e), e < nextExec,
      if (observable and v == Dead)
        all { mcp' = mcp.set(c, { phase: Observed, exec: e, ownerPid: task.ownerPid, ownerStart: task.ownerStart }),
              replyLog' = replyLog }
      else
        all { mcp' = mcp,
              replyLog' = replyLog.union(Set(
                if (not(observable)) classify(task, e)
                else if (v == Alive) RefusedAlive
                else RefusedUnknown)) },
      task' = task, other' = other, notice' = notice, procs' = procs, clock' = clock, nextExec' = nextExec, lock' = lock, bulk' = bulk,
      execOwner' = execOwner, finished' = finished, settled' = settled, recoveredLive' = recoveredLive,
      overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered,
      mcpChangedOther' = mcpChangedOther, mcpChangedLock' = mcpChangedLock,
      refusalChangedState' = refusalChangedState, mcpRecovered' = mcpRecovered,
      keptStaleReservation' = keptStaleReservation,
      errorAfterApply' = errorAfterApply, noticeHidMark' = noticeHidMark, markLog' = markLog,
      lastAction' = "mcpObserve",
    }
  }

  // MCP tool, second half: one TaskStore.updateTask. The project lock is neither taken nor touched.
  // The ghosts compare the records before and after this step.
  //   persistFails: the rename published the new tasks.yaml but the parent directory fsync failed
  //                 (isPublishedPrivateArtifactError inside the write): applied, durability unconfirmed.
  //   afterFails:   a failure after the save (tasks.yaml lock release, clone gate release, a re-read).
  action mcpCommitWith(c: str, persistFails: bool, afterFails: bool): bool = {
    val r = mcp.get(c)
    val wins = mcpCasHolds(DESIGN, task, r)
    val newTask = if (wins) interruptedRecord(task) else task
    val newOther = if (wins) mcpOtherAfterWrite(DESIGN, other, procs) else other
    val newLock = lock
    val failsAfterApply = wins and (persistFails or afterFails)
    val asError = DESIGN == "PostSaveAsError" and failsAfterApply
    val reply =
      if (not(wins)) classify(task, r.exec)
      else if (asError) ErrorReply
      else if (persistFails) RecoveredUnconfirmed
      else Recovered
    all {
      r.phase == Observed,
      mcp' = mcp.set(c, if (wins and not(asError)) { ...r, phase: Saved } else NO_REQ),
      task' = newTask,
      other' = newOther,
      notice' = if (wins) { ...notice, mark: true } else notice,
      lock' = newLock,
      settled' = if (wins) settled.setBy(task.exec, n => n + 1) else settled,
      recoveredLive' = (recoveredLive or (wins and procs.contains(execOwner.get(task.exec)))),
      overwroteOther' = (overwroteOther or (wins and task.exec != r.exec)),
      mcpChangedOther' = (mcpChangedOther or newOther != other),
      mcpChangedLock' = (mcpChangedLock or newLock != lock),
      refusalChangedState' = (refusalChangedState or (not(wins) and newTask != task)),
      replyLog' = replyLog.union(Set(reply)),
      mcpRecovered' = (mcpRecovered or wins),
      keptStaleReservation' = (keptStaleReservation
        or (wins and other.reserved and not(procs.contains(other.owner)) and newOther == other)),
      errorAfterApply' = (errorAfterApply or (wins and reply == ErrorReply)),
      noticeHidMark' = noticeHidMark, markLog' = markLog,
      procs' = procs, clock' = clock, nextExec' = nextExec, bulk' = bulk,
      execOwner' = execOwner, finished' = finished, bulkRecovered' = bulkRecovered,
      lastAction' = "mcpCommit",
    }
  }

  action mcpCommit(c: str): bool = mcpCommitWith(c, false, false)

  // MCP tool, after the save: deliver the notice (publishAndClearPendingMark) and clear the mark of
  // the recovered execution with clearCompletionPublicationPendingOnly (TaskStore.updateTask).
  //   delivered = false: saveManagerEvent failed (retry_needed); the clear is not called.
  // The clear skips A while A's deletion is reserved (taskLifecycleService.ts:123), stale or not.
  action mcpNotify(c: str, delivered: bool): bool = {
    val outcome =
      if (not(delivered)) MarkKeptForResend
      else if (notice.reserve.reserved) MarkKeptReserved
      else if (notice.mark) MarkCleared
      else MarkAlreadyAbsent
    val newMark = if (outcome == MarkCleared) false else notice.mark
    val reported = if (DESIGN == "HelperNotice" and delivered) MarkCleared else outcome
    all {
      mcp.get(c).phase == Saved,
      mcp' = mcp.set(c, NO_REQ),
      notice' = { ...notice, mark: newMark },
      markLog' = markLog.union(Set(reported)),
      noticeHidMark' = (noticeHidMark
        or ((reported == MarkCleared or reported == MarkAlreadyAbsent) and newMark)),
      task' = task, other' = other, procs' = procs, clock' = clock, nextExec' = nextExec, lock' = lock,
      bulk' = bulk, execOwner' = execOwner, finished' = finished, settled' = settled,
      recoveredLive' = recoveredLive, overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered,
      mcpChangedOther' = mcpChangedOther, mcpChangedLock' = mcpChangedLock,
      refusalChangedState' = refusalChangedState, replyLog' = replyLog, mcpRecovered' = mcpRecovered,
      keptStaleReservation' = keptStaleReservation, errorAfterApply' = errorAfterApply,
      lastAction' = "mcpNotify",
    }
  }

  // Another operation reserves A's deletion once A is failed (taskDeletionService.reserve; a plain
  // TaskStore.update, so it also drops B's stale reservation).
  action reserveA(p: Proc): bool = all {
    procs.contains(p), task.status == Failed, not(clearStale(notice.reserve, procs).reserved),
    notice' = { ...notice, reserve: { reserved: true, owner: p } },
    other' = clearStale(other, procs),
    task' = task, procs' = procs, clock' = clock, nextExec' = nextExec, lock' = lock, mcp' = mcp, bulk' = bulk,
    execOwner' = execOwner, finished' = finished, settled' = settled, recoveredLive' = recoveredLive,
    overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered, mcpGhostsUnchanged,
    lastAction' = "reserveA",
  }

  // The live deleter of A clears its reservation (the deletion itself is abstracted away).
  action finishA: bool = all {
    notice.reserve.reserved, procs.contains(notice.reserve.owner),
    notice' = { ...notice, reserve: NO_RESERVATION },
    task' = task, other' = other, procs' = procs, clock' = clock, nextExec' = nextExec, lock' = lock, mcp' = mcp,
    bulk' = bulk, execOwner' = execOwner, finished' = finished, settled' = settled,
    recoveredLive' = recoveredLive, overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered,
    mcpGhostsUnchanged, lastAction' = "finishA",
  }

  // The daemon's resend pass delivers the outbox entry and clears the mark (watchSource.ts:154-179).
  action daemonResend: bool = all {
    notice.mark, not(notice.reserve.reserved),
    notice' = { ...notice, mark: false },
    task' = task, other' = other, procs' = procs, clock' = clock, nextExec' = nextExec, lock' = lock, mcp' = mcp,
    bulk' = bulk, execOwner' = execOwner, finished' = finished, settled' = settled,
    recoveredLive' = recoveredLive, overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered,
    mcpGhostsUnchanged, lastAction' = "daemonResend",
  }

  // Bulk recoverer, first half: staleInterruptedTaskCandidates (no project lock in builtin inspect()).
  action bulkJudge(inspectorFails: bool): bool = all {
    bulk.phase == BIdle, task.status == Running,
    bulkStale(procs, task.ownerPid, task.ownerStart, inspectorFails),
    bulk' = { phase: BJudged, judged: task },
    task' = task, other' = other, notice' = notice, procs' = procs, clock' = clock, nextExec' = nextExec, lock' = lock, mcp' = mcp,
    execOwner' = execOwner, finished' = finished, settled' = settled, recoveredLive' = recoveredLive,
    overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered, mcpGhostsUnchanged,
    lastAction' = "bulkJudge",
  }

  // Bulk recoverer, second half: saveInterruptedRunningTasks. A save with no matching record returns
  // undefined from the mutator, so nothing is written and B is not touched.
  action bulkSave: bool = all {
    bulk.phase == BJudged,
    bulk' = { phase: BIdle, judged: NO_TASK },
    if (bulkCasHolds(BULK, task, bulk.judged))
      all {
        task' = interruptedRecord(task),
        other' = clearStale(other, procs),
        notice' = { ...notice, reserve: clearStale(notice.reserve, procs) },
        settled' = settled.setBy(task.exec, n => n + 1),
        recoveredLive' = (recoveredLive or procs.contains(execOwner.get(task.exec))),
        overwroteOther' = (overwroteOther or task.exec != bulk.judged.exec),
        bulkRecovered' = true,
      }
    else
      all { task' = task, other' = other, notice' = notice, settled' = settled, recoveredLive' = recoveredLive,
            overwroteOther' = overwroteOther, bulkRecovered' = bulkRecovered },
    procs' = procs, clock' = clock, nextExec' = nextExec, lock' = lock, mcp' = mcp,
    execOwner' = execOwner, finished' = finished, mcpGhostsUnchanged,
    lastAction' = "bulkSave",
  }

  action step = {
    nondet pid = PIDS.oneOf()
    nondet e = EXECS.oneOf()
    nondet c = CALLERS.oneOf()
    nondet b = Set(true, false).oneOf()
    any {
      spawn(pid),
      all { procs != Set(), nondet p = procs.oneOf() crash(p) },
      all { procs != Set(), nondet p = procs.oneOf() acquireLock(p) },
      all { procs != Set(), nondet p = procs.oneOf() claim(p, b) },
      all { procs != Set(), nondet p = procs.oneOf() reserveOther(p) },
      finishOther,
      releaseLock,
      ownerFinish(e, b),
      requeue,
      mcpObserve(c, e, b),
      all { nondet f1 = Set(true, false).oneOf() nondet f2 = Set(true, false).oneOf() mcpCommitWith(c, f1, f2) },
      mcpNotify(c, b),
      all { procs != Set(), nondet p = procs.oneOf() reserveA(p) },
      finishA,
      daemonResend,
      bulkJudge(b),
      bulkSave,
    }
  }

  // ---------- invariants ----------

  // A recovery never ends an execution whose owner process is still alive.
  val noRecoverLiveOwner: bool = not(recoveredLive)
  // Every execution gets at most one terminal write (owner result or recovery, not both, not twice).
  val settleOnce: bool = EXECS.forall(e => settled.get(e) <= 1)
  // A write meant for one execution never changes the record of another one.
  val noOverwriteOtherExecution: bool = not(overwroteOther)
  // At most one execution is being worked on by a live owner that has not saved its result.
  val noDuplicateLiveExecution: bool =
    EXECS.filter(e => e < nextExec and procs.contains(execOwner.get(e)) and not(finished.contains(e))).size() <= 1
  // A new claim happens only after every earlier execution has been settled.
  val priorExecutionsSettled: bool =
    task.status == Running implies EXECS.forall(e => e < task.exec implies settled.get(e) >= 1)
  // A live owner of the running execution keeps the project lock, so no other claimer can run.
  val liveRunningOwnerHoldsLock: bool =
    (task.status == Running and procs.contains(execOwner.get(task.exec)))
      implies (lock.held and lock.holder == execOwner.get(task.exec))
  // An MCP step never changes another task's record (B's deletion reservation included).
  val mcpKeepsOtherTasks: bool = not(mcpChangedOther)
  // An MCP step never changes the project lock.
  val mcpKeepsLock: bool = not(mcpChangedLock)
  // An MCP step that does not recover leaves A's record as it was.
  val refusalKeepsState: bool = not(refusalChangedState)
  // An MCP call whose save was applied never answers with an error (review-2 heavy 1).
  val noErrorAfterApplied: bool = not(errorAfterApply)
  // An MCP call never reports the mark cleared or absent while it is still in the outbox (review-2 heavy 2).
  val noticeNeverHidesMark: bool = not(noticeHidMark)

  val safety: bool = and {
    noRecoverLiveOwner, settleOnce, noOverwriteOtherExecution,
    noDuplicateLiveExecution, priorExecutionsSettled, liveRunningOwnerHoldsLock,
    mcpKeepsOtherTasks, mcpKeepsLock, refusalKeepsState,
    noErrorAfterApplied, noticeNeverHidesMark,
  }

  // ---------- witnesses (reachability) ----------

  val wRecovered: bool = replyLog.contains(Recovered)
  val wAlreadyRecovered: bool = replyLog.contains(AlreadyRecovered)
  val wRefusedAlive: bool = replyLog.contains(RefusedAlive)
  val wRefusedUnknown: bool = replyLog.contains(RefusedUnknown)
  val wRefusedReplaced: bool = replyLog.contains(RefusedReplaced)
  val wRefusedNotRunning: bool = replyLog.contains(RefusedNotRunning)
  val wBulkRecovered: bool = bulkRecovered
  // A later execution's owner reuses PID 1 with a different start time.
  val wPidReused: bool = task.status == Running and task.exec > 1 and task.ownerPid == 1 and task.ownerStart != 1
  // Right after an MCP recovery, the stale lock of the dead owner is still on disk.
  val wStaleLockAfterMcpRecovery: bool =
    lastAction == "mcpCommit" and replyLog.contains(Recovered) and task.status == Failed and task.interrupted
      and lock.held and not(procs.contains(lock.holder))
  // A second execution was claimed after an MCP recovery.
  val wSecondExecutionAfterMcp: bool = mcpRecovered and task.status == Running and task.exec > 1
  // An MCP recovery kept B's reservation although its owner was dead.
  val wKeptStaleReservation: bool = keptStaleReservation
  val wRecoveredUnconfirmed: bool = replyLog.contains(RecoveredUnconfirmed)
  val wMarkCleared: bool = markLog.contains(MarkCleared)
  val wMarkAlreadyAbsent: bool = markLog.contains(MarkAlreadyAbsent)
  val wMarkKeptReserved: bool = markLog.contains(MarkKeptReserved)
  val wMarkKeptForResend: bool = markLog.contains(MarkKeptForResend)
}

module fixed {
  import recovery(DESIGN = "Fixed", BULK = "Fixed").*
}

// The bulk recoverer as it is today (before #366), with the MCP tool as designed.
module fixedBulkAsIs {
  import recovery(DESIGN = "Fixed", BULK = "AsIs").*
}

module noExecCheck {
  import recovery(DESIGN = "NoExecCheck", BULK = "Fixed").*
}

module unknownAsDead {
  import recovery(DESIGN = "UnknownAsDead", BULK = "Fixed").*
}

module clearsOthers {
  import recovery(DESIGN = "ClearsOthers", BULK = "Fixed").*
}

module postSaveAsError {
  import recovery(DESIGN = "PostSaveAsError", BULK = "Fixed").*
}

module helperNotice {
  import recovery(DESIGN = "HelperNotice", BULK = "Fixed").*
}
