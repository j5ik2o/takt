// -*- mode: Bluespec; -*-
// Scenario tests for the Claude SDK preflight (issue #245). Run:
//   quint test claudeSdkPreflight_test.qnt --main currentTest
//   quint test claudeSdkPreflight_test.qnt --main fixedTest
// initWith(explicitPath, tampered, redirected).

// integration/takt-mcp at 274dbf02a: the three holes as concrete traces.
module currentTest {
  import claudeSdkPreflight(DESIGN = "Current").* from "./claudeSdkPreflight"

  // Hole 3: the turn is cancelled while the check is awaited; the probe is still spawned.
  run abortDuringCheckSpawnsTest =
    initWith(false, false, false).then(start).then(abort).then(hash).then(compare)
      .expect(and { pc == Probing, spawnedAfterAbort, not(noSpawnAfterAbort) })

  // Hole 1: the check passes and the resolved CLI, not the hashed one, is launched.
  run redirectedLaunchesUnhashedTest =
    initWith(false, false, true).then(start).then(hash).then(compare).then(probe)
      .expect(and { pc == Done, launchedUnhashed, not(launchesHashedCli) })

  // Hole 2: a tampered SDK entry is evaluated before the check rejects it.
  run tamperedSdkEvaluatedTest =
    initWith(false, true, false).then(start).then(hash).then(compare)
      .expect(and { pc == Rejected, evaluatedRejectedSdk, not(noEvalOfRejectedSdk) })
}

// The design: every path of the three abort points and the two faulty inputs.
module fixedTest {
  import claudeSdkPreflight(DESIGN = "Fixed").* from "./claudeSdkPreflight"

  run abortBeforeCallTest =
    initWith(false, false, false).then(abort).then(start)
      .expect(and { pc == Rejected, not(spawned), lastAction == "startAborted" })

  run abortDuringCheckTest =
    initWith(false, false, false).then(start).then(abort).then(hash).then(compare)
      .expect(and { pc == Rejected, not(spawned), lastAction == "abortedBeforeSpawn", safety })

  run abortAfterSpawnTest =
    initWith(false, false, false).then(start).then(hash).then(compare).then(abort).then(probe)
      .expect(and { pc == Rejected, spawned, not(spawnedAfterAbort), lastAction == "probeKilled", safety })

  run redirectedLaunchesHashedTest =
    initWith(false, false, true).then(start).then(hash).then(compare).then(probe)
      .expect(and { pc == Done, not(launchedUnhashed), safety })

  run tamperedNotEvaluatedTest =
    initWith(false, true, false).then(start).then(hash).then(compare)
      .expect(and { pc == Rejected, not(spawned), not(evaluatedRejectedSdk), safety })

  run explicitPathSkipsCheckTest =
    initWith(true, true, true).then(start).then(probe)
      .expect(and { pc == Done, spawned, not(launchedUnhashed), not(evaluatedRejectedSdk), safety })
}
