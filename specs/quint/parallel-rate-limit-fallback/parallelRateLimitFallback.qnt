// Parallel reviewers hitting a rate limit on the same provider (issue j5ik2o/takt#379).
// One parallel visit with two prepared agent reviewers, X and Y, and a fixed fallback chain. Each
// limited reviewer reserves its own next untried candidate; a sibling that did not succeed reruns
// on its last provider only in a round that reserved a candidate; a sibling that succeeded keeps
// its result. A Phase 3 limit or a limited reviewer without a candidate stops the visit with
// `rate_limited` at the parallel parent, announced once.
// Implementation: src/core/workflow/engine/parallel-rate-limit-round.ts and ParallelRunner.ts.
// Not modelled: rule re-entry, requeue, live intervention, replies that never arrive, provider
// aliases, sessions, reports.
// `stepOld` is the negative control: one shared fallback record, as before #379, breaks
// `unusedDecreases` on the fixture.
//
// Quint 0.32.0, from this directory:
//   quint typecheck parallelRateLimitFallback.qnt
//   quint run parallelRateLimitFallback.qnt --backend=typescript --seed=0x379 --max-samples=2000 --max-steps=16 --invariant=correct
//   quint run parallelRateLimitFallback.qnt --backend=typescript --seed=0x379 --max-samples=1 --max-steps=8 --init=initFixture --step=stepOld --invariant=unusedDecreases
// The first reports no violation; the second reports one. `quint-verify.json` checks `correct`.
// src/__tests__/parallel-rate-limit-fallback-mbt.integration.test.ts replays traces against the engine.
module parallelRateLimitFallback {
  // Fixed visit: two prepared children, settled replies, no external restart.
  type Child = { effective: str, used: Set[str], result: str, starts: int }
  type State = {
    x: Child, y: Child, beforeX: Child, beforeY: Child,
    chain: Set[str], rounds: int, reason: str, abortKind: str, saved: str, notices: int,
    observed: str,
  }
  var s: State

  pure val base = "claude/opus"
  pure val sameProvider = "claude/sonnet"
  pure val codex = "codex/gpt"
  pure val ordinaryFailures = Set("error", "gate", "blocked")
  pure val replies = Set("done", "limit12", "limit3", "error", "gate", "blocked")
  pure val initialChild: Child = { effective: base, used: Set(), result: "pending", starts: 1 }

  pure def first(chain: Set[str]): State = {
    x: initialChild, y: initialChild, beforeX: initialChild, beforeY: initialChild,
    chain: chain, rounds: 0, reason: "running", abortKind: "none", saved: "none", notices: 0,
    observed: "none",
  }

  action init = {
    nondet chain = Set(Set(), Set(codex), Set(sameProvider, codex)).oneOf()
    s' = first(chain)
  }
  action initFixture = s' = first(Set(codex))

  pure def available(c: Child, chain: Set[str]): Set[str] = chain.exclude(c.used)
  pure def budget(m: State): int =
    available(m.x, m.chain).size() + available(m.y, m.chain).size()

  pure def nextProvider(c: Child, chain: Set[str]): str =
    if (available(c, chain).contains(sameProvider)) sameProvider else codex

  pure def launch(c: Child, provider: str): Child =
    { ...c, effective: provider, result: "pending", starts: c.starts + 1 }

  pure def retry(c: Child, chain: Set[str]): Child =
    if (c.result == "limit12") {
      val provider = nextProvider(c, chain)
      { ...launch(c, provider), used: c.used.union(Set(provider)) }
    } else if (ordinaryFailures.contains(c.result)) launch(c, c.effective)
    else c

  pure def exhausted(c: Child, chain: Set[str]): bool =
    c.result == "limit12" and available(c, chain).size() == 0

  pure def finish(m: State, reason: str): State =
    { ...m, reason: reason, abortKind: "rate_limited", saved: "parallel-parent", notices: m.notices + 1 }

  pure def finalize(m: State): State =
    if (ordinaryFailures.contains(m.x.result) or ordinaryFailures.contains(m.y.result))
      { ...m, reason: "aggregate_failure" }
    else { ...m, reason: "complete" }

  pure def decide(m: State): State =
    if (m.x.result == "limit3" or m.y.result == "limit3") finish(m, "phase3_limit")
    else if (exhausted(m.x, m.chain) or exhausted(m.y, m.chain)) finish(m, "exhausted")
    else if (m.x.result == "limit12" or m.y.result == "limit12")
      {
        ...m, x: retry(m.x, m.chain), y: retry(m.y, m.chain), rounds: m.rounds + 1,
        beforeX: m.x, beforeY: m.y, observed: "reservation",
      }
    else finalize(m)

  pure def accept(c: Child, reply: str): Child =
    if (c.result == "pending") { ...c, result: reply } else c

  def settled: bool = s.x.result != "pending" and s.y.result != "pending"

  action observe = all {
    s.reason == "running" and not(settled),
    nondet xReply = (if (s.x.result == "pending") replies else Set(s.x.result)).oneOf()
    nondet yReply = (if (s.y.result == "pending") replies else Set(s.y.result)).oneOf()
    s' = { ...s, x: accept(s.x, xReply), y: accept(s.y, yReply), observed: "reply" },
  }

  action step = any {
    observe,
    all { s.reason == "running" and settled, s' = decide({ ...s, observed: "decision" }) },
    all { s.reason != "running", s' = s },
  }

  // Negative control: first limited child replaces the sole fallback record.
  // Fixture: Claude limits both; Codex succeeds only for X.
  pure def oldDecide(m: State): State = {
    val chooseX = m.x.result == "limit12"
    val chosen = if (chooseX) m.x else m.y
    if (exhausted(chosen, m.chain)) finish({ ...m, observed: "decision" }, "exhausted")
    else {
      val withFallback = { ...launch(chosen, codex), used: Set(codex) }
      val other = if (chooseX) m.y else m.x
      val reset = { ...launch(other, base), used: Set() }
      {
        ...m, x: if (chooseX) withFallback else reset, y: if (chooseX) reset else withFallback,
        beforeX: m.x, beforeY: m.y, rounds: m.rounds + 1, observed: "reservation",
      }
    }
  }
  action observeFixture = all {
    s.reason == "running" and not(settled),
    s' = { ...s,
      x: accept(s.x, if (s.x.effective == codex) "done" else "limit12"),
      y: accept(s.y, "limit12"), observed: "reply",
    },
  }
  action stepFixture = any {
    observeFixture,
    all { s.reason == "running" and settled, s' = decide({ ...s, observed: "decision" }) },
    all { s.reason != "running", s' = s },
  }
  action stepOld = any {
    observeFixture,
    all { s.reason == "running" and settled, s' = oldDecide(s) },
    all { s.reason != "running", s' = s },
  }

  val unusedDecreases = s.observed == "reservation" implies
    budget(s) < available(s.beforeX, s.chain).size() + available(s.beforeY, s.chain).size()

  pure def usedOnce(before: Child, after: Child): bool =
    if (before.result == "limit12")
      not(before.used.contains(after.effective)) and
        after.used == before.used.union(Set(after.effective))
    else after.used == before.used

  val noRepeatedCandidate = s.observed == "reservation" implies
    usedOnce(s.beforeX, s.x) and usedOnce(s.beforeY, s.y)

  pure def validLaunch(before: Child, after: Child): bool =
    if (before.result == "done") after == before
    else if (ordinaryFailures.contains(before.result))
      after.starts == before.starts + 1 and after.effective == before.effective and
        after.result == "pending"
    else before.result == "limit12" and after.starts == before.starts + 1 and
      after.result == "pending"

  val noCompletedRerun = s.observed == "reservation" implies
    (s.beforeX.result == "done" implies s.x == s.beforeX) and
    (s.beforeY.result == "done" implies s.y == s.beforeY)

  val ordinaryOnlyWithReservation = s.observed == "reservation" implies
    (s.beforeX.result == "limit12" or s.beforeY.result == "limit12") and
    validLaunch(s.beforeX, s.x) and validLaunch(s.beforeY, s.y)

  val phase3First =
    ((s.observed == "decision" and (s.x.result == "limit3" or s.y.result == "limit3"))
      implies s.reason == "phase3_limit") and
    (s.observed == "reservation" implies
      s.beforeX.result != "limit3" and s.beforeY.result != "limit3")

  val exhaustionOnlyWhenNeeded = (s.reason == "exhausted") implies
    exhausted(s.x, s.chain) or exhausted(s.y, s.chain)

  val singleStopNotification = if (Set("phase3_limit", "exhausted").contains(s.reason))
    s.saved == "parallel-parent" and s.notices == 1 and s.abortKind == "rate_limited"
    else s.saved == "none" and s.notices == 0 and s.abortKind == "none"

  val finiteBound = s.rounds <= 2 * s.chain.size() and
    s.x.starts <= 1 + s.rounds and s.y.starts <= 1 + s.rounds

  val correct = unusedDecreases and noRepeatedCandidate and noCompletedRerun and
    ordinaryOnlyWithReservation and phase3First and exhaustionOnlyWhenNeeded and
    singleStopNotification and finiteBound

  val bothSwitch = s.observed == "reservation" and s.beforeX.result == "limit12" and
    s.beforeY.result == "limit12" and s.x.effective == codex and s.y.effective == codex
  val bothRecover = s.reason == "complete" and s.x.effective == codex and s.y.effective == codex
  val preservesSuccess = s.observed == "reservation" and s.beforeX.result == "done"
  pure def retriedOrdinary(m: State, kind: str): bool =
    m.observed == "reservation" and m.beforeX.result == kind and m.beforeY.result == "limit12"
  val retriedError = retriedOrdinary(s, "error")
  val retriedGate = retriedOrdinary(s, "gate")
  val retriedBlocked = retriedOrdinary(s, "blocked")
  val ordinaryAloneStops = s.reason == "aggregate_failure" and s.rounds == 0
  val phase3BeatsReadyCandidate = s.reason == "phase3_limit" and s.x.result == "limit3" and
    s.y.result == "limit12" and available(s.y, s.chain).size() > 0
  val phase3AfterRetry = s.reason == "phase3_limit" and s.rounds > 0
  val emptyChainStops = s.reason == "exhausted" and s.chain.size() == 0
  val exhaustedAfterSwitch = s.reason == "exhausted" and s.rounds > 0 and s.notices == 1
  val oneExhaustsOtherAvailable = s.reason == "exhausted" and exhausted(s.x, s.chain) and
    s.y.result == "limit12" and not(exhausted(s.y, s.chain))
  val preservesSuccessfulFallback = s.observed == "reservation" and
    s.beforeX.result == "done" and s.beforeX.effective != base
  val mixedFailureOnExhaustion = s.reason == "exhausted" and ordinaryFailures.contains(s.x.result)
  val triesOtherModel = s.observed == "reservation" and s.x.effective == sameProvider
  val modelThenOtherProvider = s.observed == "reservation" and
    s.beforeX.effective == sameProvider and s.x.effective == codex
  val fixtureStopsAfterFourCalls = s.reason == "exhausted" and s.rounds == 1 and
    s.x.starts == 2 and s.x.effective == codex and s.x.result == "done" and
    s.y.starts == 2 and s.y.effective == codex and s.y.result == "limit12" and
    s.saved == "parallel-parent" and s.notices == 1
  val oldAlternates = s.rounds == 3 and s.x.effective == codex and s.y.effective == base
}
