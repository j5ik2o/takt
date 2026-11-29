// -*- mode: Bluespec; -*-
// Instances of the redaction rewrite stream: the design, and one broken variant per invariant.
// Design: docs/design/redaction-rewrite.md, section 7.

module design {
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, CAP = 4).* from "./redactionStream"

  /// #215: a long open quoted value is cut by force; the carry resumes the value, so the
  /// continuation after the cut stays hidden.
  run forcedCutResumesTest =
    init
      .then(write([K, Q])).then(write([V, V])).then(write([V, V]))
      .then(write([V, N]))
      .then(flush)
      .expect(ref.forced == 1 and noLeak and ref.emitted[6] and ref.emitted[7])
}

module designWide {
  // The design with a cap the scenarios below do not reach.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, CAP = 16).* from "./redactionStream"

  /// M1 (#213): `password='a\⏎--password=''a'⏎<S>'⏎`. The new reading closes the first quote on
  /// line 2 and shows the V on line 3; the previous reading hides it. The union stream holds line 2
  /// until the previous reading's quote closes, so the V is hidden.
  run m1HiddenTest =
    init
      .then(write([K, Q])).then(write([V, E])).then(write([N]))
      .then(write([K, Q])).then(write([Q, V])).then(write([Q, N]))
      .then(write([V, Q])).then(write([N]))
      .then(flush)
      .expect(noLeak and ref.emitted[11] and not(read(written, 0, false).hid[11]))

  /// gHeadJson: an open quote, then lines that hold only escaped quotes. The skipping stream
  /// skips them and still emits what the reference emits.
  run escapedQuotesSkippedTest =
    init
      .then(write([K, Q])).then(write([V, N]))
      .then(write([E, Q])).then(write([V, N]))
      .expect(skip.skipped and skipSound and skip.pending.length() == 8)
}

module holdNewOnly {
  // The hold-back asks the new reading only: M1 is cut after line 2 and line 3 is read afresh.
  import redactionStream(HOLD_UNION = false, EMIT_UNION = true, RESUME = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, CAP = 4).* from "./redactionStream"
}

module holdNewOnlyWide {
  import redactionStream(HOLD_UNION = false, EMIT_UNION = true, RESUME = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, CAP = 16).* from "./redactionStream"

  run m1LeaksTest =
    init
      .then(write([K, Q])).then(write([V, E])).then(write([N]))
      .then(write([K, Q])).then(write([Q, V])).then(write([Q, N]))
      .then(write([V, Q])).then(write([N]))
      .expect(not(noLeak))
}

module emitNewOnly {
  // Emitted ranges come from the new reading only (the prototype 1808528bf).
  import redactionStream(HOLD_UNION = true, EMIT_UNION = false, RESUME = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, CAP = 4).* from "./redactionStream"
}

module noResume {
  // A forced cut starts the next window afresh (#215, the base stream's forced cut).
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = false, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, CAP = 4).* from "./redactionStream"

  run forcedCutLeaksTest =
    init
      .then(write([K, Q])).then(write([V, V])).then(write([V, V]))
      .then(write([V, N]))
      .then(flush)
      .expect(not(noLeak))
}

module previewNewOnly {
  // The preview reads with the new reading only.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, PREVIEW_UNION = false,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, CAP = 4).* from "./redactionStream"
}

module escapeAny {
  // The skip predicate takes any backslash before a quote as an escape (`\\"` does close).
  // CAP = 8: the shape needs an open quote, two backslashes, a quote and a line terminator.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = false, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, CAP = 8).* from "./redactionStream"

  /// `password="⏎`, `\\`, `"⏎`: the quote after two backslashes closes the value.
  run doubleBackslashQuoteTest =
    init
      .then(write([K, Q])).then(write([N]))
      .then(write([E, E])).then(write([Q, N]))
      .expect(not(skipSound))
}

module newClosersOnly {
  // Either reading's open quote lets a write skip, but only the new reading's closers are searched
  // (unsound: the previous reading's quote can end with a backslash before a line terminator).
  // CAP = 16: the shape is M1's first two lines (only the previous reading still has a quote open)
  // and then a backslash before a line terminator, which ends that quote in the previous reading.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = false, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = false, CAP = 16).* from "./redactionStream"

  run previousCloserMissedTest =
    init
      .then(write([K, Q])).then(write([V, E])).then(write([N]))
      .then(write([K, Q])).then(write([Q, V])).then(write([Q, N]))
      .then(write([E, N]))
      .expect(not(skipSound) and ref.pending == [] and skip.pending.length() == 13)
}

module fromLastWrite {
  // The skip predicate searches only the latest write (a closer that came in a write without a
  // line terminator is missed: the model found this while it was being written).
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = false, SKIP_NEW_ONLY = true, CAP = 4).* from "./redactionStream"
}

module skipUnion {
  // Either reading's open quote lets a write skip, and both readings' closers are searched (sound,
  // the alternative to SKIP_NEW_ONLY).
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = false, CAP = 8).* from "./redactionStream"
}
