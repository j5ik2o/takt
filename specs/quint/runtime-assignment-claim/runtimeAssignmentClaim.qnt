// -*- mode: Bluespec; -*-
// One pending goal task whose saved runtime_assignment can disappear from runtime.yaml after it was
// queued (#235), claimed by the daemon's builtin worker and by a remote worker of the same project.
// Read with docs/design/issue-235-runtime-assignment-claim.md.
//
// Claimers (both run in the project's BuiltinProjectRuntime, src/features/workerPool/builtinProjectRuntime.ts):
//   Builtin — startTask (:211-285). checkQueuedTaskProviders (:238) resolves the task's assignment
//             (providerPreflight.ts:49-54). Today its failure becomes preparationFailed (:185-188, :240-241),
//             which stops the project host process (:290-294, app/worker-pool-project/index.ts:12).
//   Remote  — remote() (:150-174) -> RemoteTaskLifecycle.claim (src/infra/task/remoteTaskLifecycle.ts:248-292).
//             prepareInput (:263) -> prepareRemoteExecutionInput (remoteExecutionInput.ts:78) resolves it.
//             Today it throws RuntimeAssignmentSelectionError before the store.update that writes running (:266).
//
// A claim starts (`begin`), resolves the name and writes running (`prepare`), or, when the name is gone,
// records a setup failure under goal-execution.lock + tasks.yaml.lock, re-checking the name there
// (`record`), and publishes it (`publish`). runtime.yaml can change between any two steps
// (`vanish` / `restore`). The manager notification can fail (`diskFills`); the daemon resends a marked
// record (`daemonResend`, #170: watchSource.ts -> publishPendingGoalTaskCompletions).
//
// DESIGN:
//   "Current"  — 4ad87f64e. No handling: a thrown resolution leaves the task pending (remote) or stops the
//                project host (builtin).
//   "Precheck" — rejected alternative: check runtimeAssignmentUnavailableReason at the start of the claim and
//                record when the name is gone; a resolution that throws later is handled as today.
//   "Classify" — this design: when the resolution itself throws RuntimeAssignmentSelectionError for the
//                task's own name, record the setup failure (re-checking under the lock) with the completion
//                publication mark and publish it through publishSetupFailure.
// BREAK breaks "Classify" in one place:
//   "None", "NoRecheck" (the record is written without re-checking the name under the lock),
//   "NoMark" (the record is written without completion_publication_pending),
//   "RemoteOnly" (only the remote claim is fixed; the builtin worker keeps today's preparation failure),
//   "NoPendingCheck" (the record is written without checking under the lock that the task is still pending).
module runtimeAssignmentClaim {
  const DESIGN: str
  const BREAK: str

  type Claimer = Builtin | Remote
  type Status = Pending | Running | Failed
  type Phase = Idle | Preparing | Recording | Publishing

  val CLAIMERS: Set[Claimer] = Set(Builtin, Remote)

  var avail: bool                      // the saved name is selectable in runtime.yaml
  var status: Status
  var mark: bool                       // completion_publication_pending of the failed record
  var inbox: bool                      // the manager inbox has the failure (one eventId: its setup-… run_slug)
  var disk: bool                       // saveManagerEvent can write
  var phase: Claimer -> Phase
  // History flags read by the invariants.
  var silentRetry: bool                // a claimer returned with the task pending and unrecorded while the name is gone
  var hostClosed: bool                 // a builtin preparation failure stopped the project host
  var spuriousFail: bool               // a setup failure was written while the name was selectable
  var overwrote: bool                  // a setup failure replaced a record that was no longer pending
  var raced: bool                      // a resolution threw although the claim started with the name present
  var startedPresent: Claimer -> bool
  var lastAction: str

  def handles(c: Claimer): bool = DESIGN == "Classify" and not(BREAK == "RemoteOnly" and c == Builtin)

  action init = all {
    avail' = true, status' = Pending, mark' = false, inbox' = false, disk' = true,
    phase' = CLAIMERS.mapBy(_ => Idle), startedPresent' = CLAIMERS.mapBy(_ => true),
    silentRetry' = false, hostClosed' = false, spuriousFail' = false, overwrote' = false, raced' = false, lastAction' = "init",
  }

  // runtime.yaml is edited by the user.
  action vanish = all {
    avail, avail' = false,
    status' = status, mark' = mark, inbox' = inbox, disk' = disk, phase' = phase, startedPresent' = startedPresent,
    silentRetry' = silentRetry, hostClosed' = hostClosed, spuriousFail' = spuriousFail, overwrote' = overwrote, raced' = raced, lastAction' = "vanish",
  }
  action restore = all {
    not(avail), avail' = true,
    status' = status, mark' = mark, inbox' = inbox, disk' = disk, phase' = phase, startedPresent' = startedPresent,
    silentRetry' = silentRetry, hostClosed' = hostClosed, spuriousFail' = spuriousFail, overwrote' = overwrote, raced' = raced, lastAction' = "restore",
  }
  action diskFills = all {
    disk, disk' = false,
    avail' = avail, status' = status, mark' = mark, inbox' = inbox, phase' = phase, startedPresent' = startedPresent,
    silentRetry' = silentRetry, hostClosed' = hostClosed, spuriousFail' = spuriousFail, overwrote' = overwrote, raced' = raced, lastAction' = "diskFills",
  }
  action diskFrees = all {
    not(disk), disk' = true,
    avail' = avail, status' = status, mark' = mark, inbox' = inbox, phase' = phase, startedPresent' = startedPresent,
    silentRetry' = silentRetry, hostClosed' = hostClosed, spuriousFail' = spuriousFail, overwrote' = overwrote, raced' = raced, lastAction' = "diskFrees",
  }

  // The claimer reads the pending record. Only "Precheck" also checks the name here.
  action begin(c: Claimer): bool = all {
    phase.get(c) == Idle, status == Pending,
    phase' = phase.set(c, if (DESIGN == "Precheck" and not(avail)) Recording else Preparing),
    startedPresent' = startedPresent.set(c, avail),
    avail' = avail, status' = status, mark' = mark, inbox' = inbox, disk' = disk,
    silentRetry' = silentRetry, hostClosed' = hostClosed, spuriousFail' = spuriousFail, overwrote' = overwrote, raced' = raced, lastAction' = "begin",
  }

  // Builtin: checkQueuedTaskProviders, then claimTask. Remote: prepareInput, then the running write.
  // Either resolves the name; when it is gone the call throws and nothing is written.
  action prepare(c: Claimer): bool = {
    val throws = not(avail)
    val unhandled = throws and not(handles(c))
    all {
      phase.get(c) == Preparing,
      status' = if (not(throws) and status == Pending) Running else status,
      phase' = phase.set(c, if (throws and handles(c)) Recording else Idle),
      silentRetry' = if (unhandled and status == Pending) true else silentRetry,
      hostClosed' = if (unhandled and c == Builtin) true else hostClosed,
      raced' = if (throws and startedPresent.get(c)) true else raced,
      lastAction' = if (throws) "prepareThrows" else "prepare",
      avail' = avail, mark' = mark, inbox' = inbox, disk' = disk, startedPresent' = startedPresent,
      spuriousFail' = spuriousFail, overwrote' = overwrote,
    }
  }

  // failGoalTaskSetup: under the locks, a still-pending task whose name is (re-checked) gone becomes failed.
  // When the recheck finds the name again, nothing is written and the claim returns.
  action record(c: Claimer): bool = {
    val writes = (BREAK == "NoPendingCheck" or status == Pending) and (BREAK == "NoRecheck" or not(avail))
    all {
      phase.get(c) == Recording,
      status' = if (writes) Failed else status,
      mark' = if (writes) BREAK != "NoMark" else mark,
      spuriousFail' = if (writes and avail) true else spuriousFail,
      overwrote' = if (writes and status != Pending) true else overwrote,
      phase' = phase.set(c, if (writes) Publishing else Idle),
      silentRetry' = if (not(writes) and status == Pending and not(avail)) true else silentRetry,
      lastAction' = if (writes) "record" else "recordSkipped",
      avail' = avail, inbox' = inbox, disk' = disk, startedPresent' = startedPresent,
      hostClosed' = hostClosed, raced' = raced,
    }
  }

  // publishSetupFailure -> publishAndClearPendingMark: a failed notice is warned and leaves the mark.
  action publish(c: Claimer): bool = all {
    phase.get(c) == Publishing,
    inbox' = if (disk) true else inbox,
    mark' = if (disk) false else mark,
    lastAction' = if (disk) "publish" else "publishFails",
    phase' = phase.set(c, Idle),
    avail' = avail, status' = status, disk' = disk, startedPresent' = startedPresent,
    silentRetry' = silentRetry, hostClosed' = hostClosed, spuriousFail' = spuriousFail, overwrote' = overwrote, raced' = raced,
  }

  action daemonResend = all {
    status == Failed, mark, disk,
    inbox' = true, mark' = false,
    avail' = avail, status' = status, disk' = disk, phase' = phase, startedPresent' = startedPresent,
    silentRetry' = silentRetry, hostClosed' = hostClosed, spuriousFail' = spuriousFail, overwrote' = overwrote, raced' = raced, lastAction' = "daemonResend",
  }

  action step = any {
    vanish, restore, diskFills, diskFrees, daemonResend,
    nondet c = CLAIMERS.oneOf()
    any { begin(c), prepare(c), record(c), publish(c) },
  }

  // J1: no claimer returns with the task still pending and unrecorded while the name is gone
  // (the issue: the task stays pending and every claim fails the same way).
  val noSilentRetry: bool = not(silentRetry)
  // J2: a missing name never stops the builtin worker's project host.
  val hostStaysOpen: bool = not(hostClosed)
  // J3: a setup failure is written only while the name is really gone (restoring runtime.yaml in time keeps the task).
  val failedOnlyWhenGone: bool = not(spuriousFail)
  // J4: once the recording claimer returned, the failure is in the inbox or still marked for the daemon.
  val deliveredOrMarked: bool =
    (status == Failed and CLAIMERS.forall(c => phase.get(c) != Publishing)) implies (inbox or mark)
  // J5: a setup failure never replaces a record another claim already moved out of pending
  // (a running record is not overwritten with failed, and a failed one is not recorded and notified twice).
  val failsOnlyPending: bool = not(overwrote)
  val safety: bool = noSilentRetry and hostStaysOpen and failedOnlyWhenGone and deliveredOrMarked and failsOnlyPending

  // Witnesses: each must be reachable (quint run --witnesses, or quint verify --invariant not(w) reports it).
  val wVanish: bool = lastAction == "vanish"
  val wRestore: bool = lastAction == "restore"
  val wDiskFills: bool = lastAction == "diskFills"
  val wDiskFrees: bool = lastAction == "diskFrees"
  val wBegin: bool = lastAction == "begin"
  val wRecord: bool = lastAction == "record"
  val wRecordSkipped: bool = lastAction == "recordSkipped"
  val wPublish: bool = lastAction == "publish"
  val wPublishFails: bool = lastAction == "publishFails"
  val wRunning: bool = lastAction == "prepare" and status == Running
  val wPrepareThrows: bool = lastAction == "prepareThrows"
  val wResend: bool = lastAction == "daemonResend"
  val wRacedThenFailed: bool = raced and status == Failed
  val wBuiltinRecordsWhileRemotePrepares: bool =
    lastAction == "record" and phase.get(Builtin) == Publishing and phase.get(Remote) == Preparing
  val wRemoteRecordsWhileBuiltinPrepares: bool =
    lastAction == "record" and phase.get(Remote) == Publishing and phase.get(Builtin) == Preparing
  val wFailedOnlyMarked: bool = status == Failed and mark and not(inbox) and CLAIMERS.forall(c => phase.get(c) == Idle)
  val wFailedDelivered: bool = status == Failed and inbox and not(mark)
  val wRestoredKeepsPending: bool = lastAction == "recordSkipped" and status == Pending and avail
  val wSkippedAfterOtherClaim: bool = lastAction == "recordSkipped" and status != Pending
}

module current { import runtimeAssignmentClaim(DESIGN = "Current", BREAK = "None").* }
module precheck { import runtimeAssignmentClaim(DESIGN = "Precheck", BREAK = "None").* }
module classify { import runtimeAssignmentClaim(DESIGN = "Classify", BREAK = "None").* }
module brokenNoRecheck { import runtimeAssignmentClaim(DESIGN = "Classify", BREAK = "NoRecheck").* }
module brokenNoMark { import runtimeAssignmentClaim(DESIGN = "Classify", BREAK = "NoMark").* }
module brokenRemoteOnly { import runtimeAssignmentClaim(DESIGN = "Classify", BREAK = "RemoteOnly").* }
module brokenNoPendingCheck { import runtimeAssignmentClaim(DESIGN = "Classify", BREAK = "NoPendingCheck").* }
