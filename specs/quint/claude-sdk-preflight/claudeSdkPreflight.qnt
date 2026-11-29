// -*- mode: Bluespec; -*-
// The Claude SDK preflight (assertClaudeSdkRuntime) and the managed SDK integrity check it awaits
// (issue #245). One call: an abort may land before it, while it awaits the check, or after the
// help probe was spawned. DESIGN picks one implementation; the instances are at the end.
module claudeSdkPreflight {
  // "Current": integration/takt-mcp at 274dbf02a (the files modelled are the same at 8d76e36cf).
  // "Fixed": the design in docs/design/issue-245-claude-sdk-preflight-integrity.md.
  // "NoSecondAbortCheck", "NoVerifiedPath", "EvalBeforeCompare": Fixed minus one of its three
  // changes (3-3, 3-1, 3-2), to show each invariant fails without its change.
  const DESIGN: str

  val usesVerifiedPath: bool = DESIGN != "Current" and DESIGN != "NoVerifiedPath"
  val checksAbortBeforeSpawn: bool = DESIGN != "Current" and DESIGN != "NoSecondAbortCheck"
  val importsBeforeCompare: bool = DESIGN == "Current" or DESIGN == "EvalBeforeCompare"

  type Pc = Start | Hashing | Comparing | Probing | Done | Rejected

  var pc: Pc
  var aborted: bool
  // Inputs, chosen at init.
  var explicitPath: bool   // claude_cli_path is configured
  var tampered: bool       // a hashed file differs from .ready.json
  var redirected: bool     // package resolution leads to a CLI other than the hashed one
  // Observations.
  var spawned: bool
  var spawnedAfterAbort: bool
  var launchedUnhashed: bool
  var evaluatedRejectedSdk: bool
  var lastAction: str

  action initWith(e: bool, t: bool, r: bool): bool = all {
    pc' = Start, aborted' = false,
    explicitPath' = e, tampered' = t, redirected' = r,
    spawned' = false, spawnedAfterAbort' = false, launchedUnhashed' = false,
    evaluatedRejectedSdk' = false, lastAction' = "init",
  }

  action init = {
    nondet e = Set(true, false).oneOf()
    nondet t = Set(true, false).oneOf()
    nondet r = Set(true, false).oneOf()
    initWith(e, t, r)
  }

  action inputsUnchanged = all { explicitPath' = explicitPath, tampered' = tampered, redirected' = redirected }
  action observationsUnchanged = all {
    spawned' = spawned, spawnedAfterAbort' = spawnedAfterAbort,
    launchedUnhashed' = launchedUnhashed, evaluatedRejectedSdk' = evaluatedRejectedSdk,
  }

  // execFile: the child is created even when the signal is already aborted.
  action spawnProbe(unhashed: bool, name: str): bool = all {
    pc' = Probing, aborted' = aborted,
    spawned' = true, spawnedAfterAbort' = aborted, launchedUnhashed' = unhashed,
    evaluatedRejectedSdk' = evaluatedRejectedSdk, inputsUnchanged, lastAction' = name,
  }

  action reject(name: str): bool = all {
    pc' = Rejected, aborted' = aborted, inputsUnchanged, observationsUnchanged, lastAction' = name,
  }

  // The turn is cancelled (AbortSignal fires) at any point before the call ends.
  action abort = all {
    not(aborted), pc != Done, pc != Rejected,
    aborted' = true, pc' = pc, inputsUnchanged, observationsUnchanged, lastAction' = "abort",
  }

  // sdk-runtime.ts:39-40: the first throwIfAborted, then a configured path (no await) or the check.
  action start = all {
    pc == Start,
    if (aborted) reject("startAborted")
    else if (explicitPath) spawnProbe(false, "startExplicit")
    else all {
      pc' = Hashing, aborted' = aborted, inputsUnchanged, observationsUnchanged, lastAction' = "startInspect",
    },
  }

  // installationFiles (package.ts:90-130): hash the files; Current imports the SDK entry here.
  action hash = all {
    pc == Hashing,
    pc' = Comparing, aborted' = aborted, inputsUnchanged,
    spawned' = spawned, spawnedAfterAbort' = spawnedAfterAbort, launchedUnhashed' = launchedUnhashed,
    evaluatedRejectedSdk' = (evaluatedRejectedSdk or (importsBeforeCompare and tampered)),
    lastAction' = "hash",
  }

  // verify (package.ts:136), the await returns, and the help probe is launched in the same task.
  action compare = all {
    pc == Comparing,
    if (tampered) reject("compareMismatch")
    else if (checksAbortBeforeSpawn and aborted) reject("abortedBeforeSpawn")
    else spawnProbe(redirected and not(usesVerifiedPath), "spawnManaged"),
  }

  // The help probe ends; an abort after the spawn kills the child (execFile's signal).
  // Other outcomes of the probe (a failed help run, a missing flag) are not modelled.
  action probe = all {
    pc == Probing,
    pc' = if (aborted) Rejected else Done, aborted' = aborted,
    inputsUnchanged, observationsUnchanged, lastAction' = if (aborted) "probeKilled" else "probeDone",
  }

  // Model-only: the call has ended; repeat the state so every trace can run to the step bound.
  action finished = all {
    pc == Done or pc == Rejected,
    pc' = pc, aborted' = aborted, inputsUnchanged, observationsUnchanged, lastAction' = "finished",
  }

  action step = any { abort, start, hash, compare, probe, finished }

  // A cancelled turn does not create a CLI process.
  val noSpawnAfterAbort: bool = not(spawnedAfterAbort)
  // Without claude_cli_path, the process launched is the file the integrity check hashed.
  val launchesHashedCli: bool = not(launchedUnhashed)
  // SDK code in a recorded file that the integrity check rejects is never evaluated. Dependency
  // modules outside the recorded files are not modelled.
  val noEvalOfRejectedSdk: bool = not(evaluatedRejectedSdk)
  val safety: bool = noSpawnAfterAbort and launchesHashedCli and noEvalOfRejectedSdk

  // Witnesses: each is violated by `quint run --invariant` when the state is reachable.
  val wDone: bool = not(pc == Done and not(explicitPath))
  val wDoneExplicit: bool = not(pc == Done and explicitPath)
  val wStartAborted: bool = not(lastAction == "startAborted")
  val wCompareMismatch: bool = not(lastAction == "compareMismatch")
  val wAbortedBeforeSpawn: bool = not(lastAction == "abortedBeforeSpawn")
  val wProbeKilled: bool = not(lastAction == "probeKilled")
  val wRedirectedButHashedLaunched: bool = not(pc == Done and redirected and not(explicitPath))
  val wFinished: bool = not(lastAction == "finished")
}

module current { import claudeSdkPreflight(DESIGN = "Current").* from "./claudeSdkPreflight" }
module noSecondAbortCheck { import claudeSdkPreflight(DESIGN = "NoSecondAbortCheck").* from "./claudeSdkPreflight" }
module noVerifiedPath { import claudeSdkPreflight(DESIGN = "NoVerifiedPath").* from "./claudeSdkPreflight" }
module evalBeforeCompare { import claudeSdkPreflight(DESIGN = "EvalBeforeCompare").* from "./claudeSdkPreflight" }
module fixed { import claudeSdkPreflight(DESIGN = "Fixed").* from "./claudeSdkPreflight" }
