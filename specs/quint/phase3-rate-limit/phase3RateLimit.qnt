// Phase 3 rate limit (j5ik2o/takt#378). Each provider reply is one named action, so a trace
// generated with `--mbt` lists the replies in order and can be replayed against the engine
// (src/__tests__/phase3-rate-limit-mbt.integration.test.ts).
module phase3RateLimit {
  type State = {
    // "normal" | "parallel" | "team" | "monitor": the step whose judgment runs.
    origin: str,
    // Step that keeps the resume point when the run stops.
    owner: str,
    // 3 for a Phase 3 judgment; 1 for the Phase 1 turn of a loop monitor judge.
    phase: int,
    // Phase 3 method in progress: 1 structured output, 2 tag, 3 AI judge.
    method: int,
    // Untried fallback providers. Only a normal step and a loop monitor judge use them.
    candidates: int,
    // "judge" | "retry" | "selected" | "stopped" | "natural"
    // | "next_done" | "next_retry" | "next_stopped" | "requeued" | "parent_recovery"
    state: str,
    // "none" | "limit" | "selection" | "mismatch" | "provider_error" | "thrown_error"
    cause: str,
    // Abort kind: "none" | "rate_limited" | "rule_no_match" | "error"
    reason: str,
    saved: str,
    normalRetries: int,
    parallelRetries: int,
    limitMethod: int,
    ordinaryErrorSeen: bool,
    // Parallel only: what the sibling child did in the same attempt.
    sibling: str,
  }

  var s: State

  pure def initial(origin: str, owner: str, phase: int, candidates: int): State = {
    origin: origin, owner: owner, phase: phase, method: 1, candidates: candidates,
    state: "judge", cause: "none", reason: "none", saved: "none",
    normalRetries: 0, parallelRetries: 0, limitMethod: 0, ordinaryErrorSeen: false, sibling: "none",
  }

  action init = {
    nondet n = Set(0, 1, 2).oneOf()
    any {
      s' = initial("normal", "review-adjudication", 3, n),
      s' = initial("parallel", "reviewers", 3, n),
      s' = initial("team", "implement", 3, n),
      s' = initial("monitor", "ai_fix", 1, n),
      s' = initial("monitor", "ai_fix", 3, n),
    }
  }

  pure def stop(m: State, cause: str, reason: str): State =
    { ...m, state: "stopped", cause: cause, reason: reason, saved: m.owner }

  // The fault parameter selects a broken implementation for the negative controls.
  pure def onLimit(m: State, sibling: str, fault: str): State = {
    val limited = { ...m, cause: "limit", sibling: sibling, limitMethod: if (m.phase == 1) 0 else m.method }
    if (fault == "wrong_reason")
      stop(limited, "limit", "rule_no_match")
    else if (fault == "parallel_retry" and m.origin == "parallel" and m.candidates > 0)
      { ...limited, candidates: m.candidates - 1, parallelRetries: m.parallelRetries + 1 }
    else if (m.origin == "normal" and m.candidates > 0)
      { ...limited, state: "retry", candidates: m.candidates - 1, normalRetries: m.normalRetries + 1 }
    else if (m.origin == "monitor" and m.candidates > 0)
      { ...limited, state: "natural", saved: "ai_review" }
    else
      stop(limited, "limit", "rate_limited")
  }

  pure def onNoCandidate(m: State, cause: str): State =
    if (m.method < 3)
      { ...m, method: m.method + 1, ordinaryErrorSeen: m.ordinaryErrorSeen or cause == "provider_error" }
    else
      stop(m, if (m.ordinaryErrorSeen or cause == "provider_error") "provider_error" else "mismatch", "rule_no_match")

  action limitWith(fault: str): bool = all {
    s.state == "judge",
    nondet sibling = (if (s.origin == "parallel")
      Set("none", "limit", "mismatch", "phase1_limit") else Set("none")).oneOf()
    s' = onLimit(s, sibling, fault),
  }

  action limit = limitWith("none")

  action choose = all {
    s.state == "judge", s.phase == 3,
    s' = { ...s, state: "selected", cause: "selection", saved: "next" },
  }

  action mismatch = all { s.state == "judge", s.phase == 3, s' = onNoCandidate(s, "mismatch") }

  action providerError = all { s.state == "judge", s.phase == 3, s' = onNoCandidate(s, "provider_error") }

  action throwAtLast = all {
    s.state == "judge", s.phase == 3, s.method == 3,
    s' = stop(s, "thrown_error", "error"),
  }

  action retryStarts = all { s.state == "retry", s' = { ...s, state: "judge", method: 1, ordinaryErrorSeen: false } }

  // After a monitor's natural transition the next step runs with its own fallback history.
  action nextDone = all { s.state == "natural", s' = { ...s, state: "next_done" } }
  action nextRetry = all { s.state == "natural", s' = { ...s, state: "next_retry" } }
  action nextStopped = all { s.state == "natural", s' = { ...s, state: "next_stopped", reason: "rate_limited" } }

  action requeue = all {
    s.state == "stopped",
    s' = { ...s, state: "requeued", candidates: 0, normalRetries: 0 },
  }

  action parentRecovery = all {
    s.state == "stopped", s.reason == "rate_limited",
    s' = { ...s, state: "parent_recovery", saved: "replan" },
  }

  action stutter = all {
    Set("selected", "stopped", "next_done", "next_retry", "next_stopped", "requeued", "parent_recovery")
      .contains(s.state),
    s' = s,
  }

  action step = any {
    limit, choose, mismatch, providerError, throwAtLast, retryStarts,
    nextDone, nextRetry, nextStopped, requeue, parentRecovery, stutter,
  }

  // Negative controls: a limit reported as rule_no_match, and a parallel retry after a limit.
  action stepWrongReason = any { limitWith("wrong_reason"), choose, mismatch, providerError, retryStarts, stutter }
  action stepParallelRetry = any { limitWith("parallel_retry"), choose, mismatch, providerError, retryStarts, stutter }

  val rateIsNotMismatch = not(s.reason == "rule_no_match" and s.cause == "limit")
  val mismatchIsNotRate = not(s.reason == "rate_limited" and s.cause == "mismatch")
  val parallelNeverRetries = s.parallelRetries == 0
  val checkpointsCorrect =
    ((s.state == "stopped" or s.state == "requeued") implies s.saved == s.owner)
    and (s.state == "parent_recovery" implies s.saved == "replan")
    and (Set("natural", "next_done", "next_retry", "next_stopped").contains(s.state) implies s.saved == "ai_review")
  val monitorDoesNotRetry =
    s.origin == "monitor" implies (s.normalRetries == 0
      and (s.state == "natural" implies s.candidates > 0)
      and ((s.state == "stopped" and s.cause == "limit") implies s.candidates == 0))
  val limitShortCircuits =
    (s.cause == "limit" and s.state == "stopped") implies (s.limitMethod == 0 or s.limitMethod == s.method)
  val retryRestartsAtFirstMethod = s.state == "retry" implies s.origin == "normal"
  val correct =
    rateIsNotMismatch and mismatchIsNotRate and parallelNeverRetries and checkpointsCorrect
    and monitorDoesNotRetry and limitShortCircuits and retryRestartsAtFirstMethod

  val normalNoCandidate = s.origin == "normal" and s.state == "stopped" and s.reason == "rate_limited" and s.normalRetries == 0
  val normalExhausted = s.origin == "normal" and s.state == "stopped" and s.reason == "rate_limited" and s.normalRetries == 2
  val normalRecovered = s.origin == "normal" and s.state == "selected" and s.normalRetries > 0
  val normalAlternativeMismatch = s.origin == "normal" and s.state == "stopped" and s.cause == "mismatch" and s.normalRetries > 0
  val trueMismatch = s.state == "stopped" and s.cause == "mismatch"
  val providerErrorStops = s.state == "stopped" and s.cause == "provider_error"
  val thrownErrorStops = s.state == "stopped" and s.cause == "thrown_error"
  val limitAtSecond = s.state == "stopped" and s.cause == "limit" and s.limitMethod == 2
  val limitAtThird = s.state == "stopped" and s.cause == "limit" and s.limitMethod == 3
  pure def stoppedAt(m: State, origin: str): bool = m.origin == origin and m.state == "stopped" and m.reason == "rate_limited"
  val parallelStopped = stoppedAt(s, "parallel") and s.sibling == "none"
  val parallelTwoLimits = stoppedAt(s, "parallel") and s.sibling == "limit"
  val parallelMixedMismatch = stoppedAt(s, "parallel") and s.sibling == "mismatch"
  val parallelMixedPhase1 = stoppedAt(s, "parallel") and s.sibling == "phase1_limit"
  val teamStopped = stoppedAt(s, "team") and s.candidates > 0
  val monitorPhase1Continues = s.origin == "monitor" and s.phase == 1 and s.state == "next_retry"
  val monitorPhase3Continues = s.origin == "monitor" and s.phase == 3 and s.state == "next_retry"
  val monitorPhase1Stops = stoppedAt(s, "monitor") and s.phase == 1
  val monitorPhase3Stops = stoppedAt(s, "monitor") and s.phase == 3
  val monitorNextCanExhaust = s.origin == "monitor" and s.state == "next_stopped"
  val resumedAfterLimit = s.state == "requeued" and s.cause == "limit"
  val parentReplans = s.state == "parent_recovery"
}
