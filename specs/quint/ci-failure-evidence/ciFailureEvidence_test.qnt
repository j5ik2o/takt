// -*- mode: Bluespec; -*-
// Scenario tests for issues j5ik2o/takt#116 and #256. Run:
//   quint test ciFailureEvidence_test.qnt --main fixedCodeTest
//   quint test ciFailureEvidence_test.qnt --main currentCodeTest
module fixedCodeTest {
  import ciFailureEvidence(FIXED = true).* from "./ciFailureEvidence"

  // takt-dash #85: a diagnosed test failure beside an external status reaches the fix step.
  run mixedWithExternalReachesFixTest =
    initWith(Set(Diagnosable, External)).then(collect).then(investigateAs(Defect)).then(refresh)
      .expect(phase == FixCi)

  // A job cancelled before start blocks the fix even beside a diagnosed failure.
  run mixedWithNotStartedStopsTest =
    initWith(Set(Diagnosable, NotStarted)).then(collect).then(investigateAs(Defect)).then(refresh)
      .expect(phase == Stopped and stopReason == IncompleteEvidence)

  // Jobs cancelled before start also block a rerun after an external verdict.
  run notStartedOnlyExternalStopsTest =
    initWith(Set(NotStarted)).then(collect).then(investigateAs(ExternalCause)).then(refresh)
      .expect(phase == Stopped and stopReason == IncompleteEvidence)

  // Incomplete evidence also stops recovery after a defect verdict.
  run notStartedOnlyDefectStopsTest =
    initWith(Set(NotStarted)).then(collect).then(investigateAs(Defect)).then(refresh)
      .expect(phase == Stopped and stopReason == IncompleteEvidence)

  // Only external statuses failed: nothing to diagnose, recovery stops and nothing is merged.
  run externalOnlyStopsTest =
    initWith(Set(External)).then(collect).then(investigateAs(Insufficient)).then(refresh)
      .expect(phase == Stopped and stopReason == IncompleteEvidence)

  // Evidence that should exist is missing: recovery stops even beside a diagnosed check.
  run missingEvidenceStopsTest =
    initWith(Set(Diagnosable, Missing)).then(collect).then(investigateAs(Defect)).then(refresh)
      .expect(phase == Stopped and stopReason == IncompleteEvidence)
}

module currentCodeTest {
  import ciFailureEvidence(FIXED = false).* from "./ciFailureEvidence"

  // The defect: the same mixed evidence stops before the fix step.
  run mixedWithExternalStopsBeforeFixTest =
    initWith(Set(Diagnosable, External)).then(collect).then(investigateAs(Defect)).then(refresh)
      .expect(phase == Stopped and stopReason == IncompleteEvidence)

  run notStartedOnlyStopsBeforeRerunTest =
    initWith(Set(NotStarted)).then(collect).then(investigateAs(Insufficient)).then(refresh)
      .expect(phase == Stopped and stopReason == IncompleteEvidence)
}
