// -*- mode: Bluespec; -*-
// Instances of the redaction rewrite stream: the design, and one broken variant per invariant.
// Design: docs/design/redaction-rewrite.md, section 7.

module design {
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 4).* from "./redactionStream"

  /// #215: a long open quoted value is cut by force; the carry resumes the value, so the
  /// continuation after the cut stays hidden.
  run forcedCutResumesTest =
    init
      .then(write([K, Q])).then(write([V, V])).then(write([V, V]))
      .then(write([V, N]))
      .then(flush)
      .expect(ref.forced == 1 and noLeak and ref.emitted[6] and ref.emitted[7])

  /// `resumeAtValueStart`'s shape: the new reading resumes from its state at the end of the committed text
  /// (the quote still open across the escaped line terminator), so the `P` after the forced cut is hidden.
  run forcedCutEndStateTest =
    init
      .then(write([K, Q])).then(write([V, E])).then(write([N]))
      .then(write([P]))
      .then(flush)
      .expect(ref.forced == 1 and safety and ref.emitted[5])

  /// `skipHeldPrefix`'s shape: after the cut held for the secret's prefix, the write without a line terminator
  /// is read again, and both streams commit `P⏎`.
  run brokenPrefixReadTest =
    init
      .then(write([P, N])).then(write([P])).then(write([V]))
      .expect(ref.emitted.length() == 2 and not(skip.held) and skip.heldSkipped and safety)

  /// `escapeNoCarry`'s shape: a forced cut right after `\` inside a quote; the next window's `\` is escaped by it, so
  /// the following `"` closes the value. The skipping stream counts the carried backslash and reads.
  run carriedEscapeReadTest =
    init
      .then(write([K, Q])).then(write([V, V])).then(write([E]))
      .then(writeDropping([E])).then(write([Q, N]))
      .expect(ref.forced == 1 and ref.pending == [] and safety)
}

module designWide {
  // The design with a cap the scenarios below do not reach.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 16).* from "./redactionStream"

  /// P denotes a FAKE word. The first newline is inside a complete
  /// occurrence. The second is held only by the overlapping suffix.
  /// The third write (`[N]`) is the held write of READ-6: it must skip its attempt. `scanned` keeps where the last
  /// attempt stopped reading (`redactionStream.qnt`, `attempt`), so a held write leaves it as the previous write left
  /// it (`2`, after `[P,P]`), and an attempt would move it to `5` (no cut: `t.length()`) or `0` (a cut: `scanned: 0`).
  /// That pins the scan amount directly, so a version that re-reads the whole window with the same output is red.
  /// The last write is pinned to what that write itself produced: the reference commits all five symbols
  /// (`P⏎PPN`) and the `V` stays pending, and the skipping stream matches it. A cumulative `emitted.length()`
  /// alone would pass even when earlier writes, not this one, supplied the count.
  run overlappingCompletionTest =
    init.then(write([P, N])).then(write([P, P]))
      .expect(skip.scanned == 2)
      .then(write([N])).expect(skip.heldSkipped and skip.pending.length() == 5 and skip.emitted.length() == 0
        and skip.pending[0] == P and skip.pending[4] == N and skip.scanned == 2 and safety)
      .then(write([V])).expect(ref.emitted.length() == 5 and ref.pending.length() == 1 and ref.pending[0] == V
        and skip.emitted.length() == 5 and skip.pending.length() == 1 and skip.pending[0] == V and safety)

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

  /// The preview between re-reads of the frozen reading (design 5.6): `password="vvvv\⏎` holds the
  /// quote open in the new reading; the frozen reading closes it at the line terminator, opens a new value at
  /// `K`, and opens a quote at the second `Q`, so it hides the `P` that the new reading shows. The preview
  /// after the last write does not re-read (12 < 2 × 8) and hides everything, which covers the flush.
  run previewHeldTest =
    init
      .then(write([K, Q])).then(write([V, V])).then(write([V, V])).then(write([E, N]))
      .then(write([K, V])).then(write([Q])).then(write([P]))
      .expect(ref.pvHeld and previewCovers and flushNowHid(ref)[11] and not(read(ref.pending, 0, false).hid[11]))

  /// The D family of #194 (design 3.5): `password=''vvv\⏎ <S>⏎`. The value holds a backslash, so the next
  /// word after the line terminator is hidden; the stream holds the line terminator until that word ends.
  run nextWordHiddenTest =
    init
      .then(write([K, V])).then(write([E, N])).then(write([P, V])).then(write([N]))
      .then(flush)
      .expect(noLeak and ref.emitted[5] and ref.forced == 0)

  /// `valuesDropSkipped`'s shape: `P⏎PP` crosses the cut after `⏎` (the second case, `heldByPrefix` stays false);
  /// the next write drops the secret. The window stays within CAP, so only the changed values make the skipping
  /// stream read, and both streams commit `P⏎`.
  run droppedSecretReadTest =
    init
      .then(write([P, N])).then(write([P, P])).then(writeDropping([V]))
      .expect(not(secretLive) and ref.emitted.length() == 2 and safety)
}

module holdNewOnly {
  // The hold-back asks the new reading only: M1 is cut after line 2 and line 3 is read afresh.
  import redactionStream(HOLD_UNION = false, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 4).* from "./redactionStream"

  /// `password='\⏎--password='` is cut by force (the new reading has closed its quote, the previous
  /// reading has one open). The next line terminator ends the window in the new reading only, so the
  /// hold-back cuts there and the previous reading starts afresh: the `V` after it is shown.
  run cutWhilePreviousOpenLeaksTest =
    init
      .then(write([K, Q])).then(write([E, N])).then(write([K, Q]))
      .then(write([N])).then(write([V]))
      .then(flush)
      .expect(ref.forced == 1 and not(noLeak))
}

module holdNewOnlyWide {
  import redactionStream(HOLD_UNION = false, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 16).* from "./redactionStream"

  run m1LeaksTest =
    init
      .then(write([K, Q])).then(write([V, E])).then(write([N]))
      .then(write([K, Q])).then(write([Q, V])).then(write([Q, N]))
      .then(write([V, Q])).then(write([N]))
      .expect(not(noLeak))
}

module emitNewOnly {
  // Emitted ranges come from the new reading only (the prototype 1808528bf).
  import redactionStream(HOLD_UNION = true, EMIT_UNION = false, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 4).* from "./redactionStream"

  /// After the same forced cut, the separator is inside the previous reading's quote: the display hides
  /// it, the new reading does not.
  run previousOnlyLeaksTest =
    init
      .then(write([K, Q])).then(write([E, N])).then(write([K, Q]))
      .then(write([P]))
      .then(flush)
      .expect(ref.forced == 1 and not(noLeak))
}

module noResume {
  // A forced cut starts the next window afresh (#215, the base stream's forced cut).
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = false, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 4).* from "./redactionStream"

  run forcedCutLeaksTest =
    init
      .then(write([K, Q])).then(write([V, V])).then(write([V, V]))
      .then(write([V, N]))
      .then(flush)
      .expect(not(noLeak))
}

module previewNewOnly {
  // The preview reads with the new reading only.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = false,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 4).* from "./redactionStream"

  /// The same shape without the flush: a flush now would hide the separator, the preview does not.
  run previewMissesPreviousTest =
    init
      .then(write([K, Q])).then(write([E, N])).then(write([K, Q]))
      .then(write([P]))
      .expect(ref.forced == 1 and not(previewCovers))
}

module escapeAny {
  // The skip predicate takes any backslash before a quote as an escape (`\\"` does close).
  // CAP = 8: the shape needs an open quote, two backslashes, a quote and a line terminator.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = false, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 8).* from "./redactionStream"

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
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = false, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = false, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 16).* from "./redactionStream"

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
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = false, SKIP_NEW_ONLY = true, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 4).* from "./redactionStream"

  /// A forced cut leaves a quote open; `⏎` is read with the quote open, `"` closes it in a write without a
  /// line terminator, and the next `⏎` ends the line. The skipping stream searches only that last write,
  /// misses the closer and keeps the line pending; the reference stream commits it.
  run closerInEarlierWriteMissedTest =
    init
      .then(write([K, Q])).then(write([V, V])).then(write([V]))
      .then(write([N])).then(write([Q])).then(write([N]))
      .expect(ref.forced == 1 and skip.skipped and not(skipSound))
}

module skipUnion {
  // Either reading's open quote lets a write skip, and both readings' closers are searched (sound,
  // the alternative to SKIP_NEW_ONLY).
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = false, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 8).* from "./redactionStream"
}

module resumeNewOnly {
  // The forced cut carries the scanner's state only; the frozen e626 reading starts afresh after the cut
  // (design 5.5 before this revision: a 256-character carry and no state for the frozen reading). READ-1 中1.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = false, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true,
    PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 4).* from "./redactionStream"

  /// The forced cut of `emitNewOnly`'s shape: the frozen reading's open quote is dropped, so the
  /// separator after the cut is shown.
  run frozenStateDroppedLeaksTest =
    init
      .then(write([K, Q])).then(write([E, N])).then(write([K, Q]))
      .then(write([P]))
      .then(flush)
      .expect(ref.forced == 1 and not(noLeak))
}

module resumeNewOnlyWide {
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = false, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true,
    PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 8).* from "./redactionStream"

  /// The same with a window long enough to hold the value: the forced cut comes three value characters later.
  run frozenStateDroppedLeaksTest =
    init
      .then(write([K, Q])).then(write([E, N])).then(write([K, Q]))
      .then(write([V, V])).then(write([V]))
      .then(write([P]))
      .then(flush)
      .expect(ref.forced == 1 and not(noLeak))
}

module previewStale {
  // Between re-reads, the preview reuses the frozen ranges of the last re-read and leaves the new tail to the
  // new reading (the form design 5.6 rejects).
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true,
    PV_SMALL = 1, PV_HIDE_ALL = false, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 16).* from "./redactionStream"

  run previewStaleLeaksTest =
    init
      .then(write([K, Q])).then(write([V, V])).then(write([V, V])).then(write([E, N]))
      .then(write([K, V])).then(write([Q])).then(write([P]))
      .expect(ref.pvHeld and not(previewCovers))
}

module nextWordNoHold {
  // The hold-back takes a line terminator inside the continuation of design 3.5 as a cut: the next window
  // is read afresh and the next word is shown.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true,
    PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = false, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 8).* from "./redactionStream"

  run nextWordLeaksTest =
    init
      .then(write([K, V])).then(write([E, N])).then(write([P, V])).then(write([N]))
      .then(flush)
      .expect(not(noLeak))
}

module resumeAtValueStart {
  // After a forced cut that commits the whole window, the new reading resumes from its state at the value start
  // (`open.resume`) instead of its state at the end of the committed text (design 5.5 before PR 1's review).
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true,
    PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true,
    RESUME_AT_END = false, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 4).* from "./redactionStream"

  /// `password='a\⏎` is cut by force: the new reading has the quote open across the escaped line terminator,
  /// the frozen reading has closed it. Resuming from the value start reads the next `P` as the end of a bare
  /// value and shows it; the display hides it.
  run valueStartResumeLeaksTest =
    init
      .then(write([K, Q])).then(write([V, E])).then(write([N]))
      .then(write([P]))
      .then(flush)
      .expect(ref.forced == 1 and not(noLeak))
}

module skipHeldPrefix {
  // The skips of design 5.4 apply after an attempt that held a cut for the secret's prefix.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true,
    PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true,
    RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = false, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 4).* from "./redactionStream"

  /// The secret is `P⏎PP` (`abc⏎secret`). `P⏎P` holds the cut after `⏎` (`abc⏎sec`); `V` (`X`, no line
  /// terminator) breaks the prefix, so the reference commits `P⏎`. The skipping stream does not read and keeps
  /// the whole window.
  run brokenPrefixSkippedTest =
    init
      .then(write([P, N])).then(write([P])).then(write([V]))
      .expect(ref.emitted.length() == 2 and skip.held and not(skipSound))
}

module valuesDropSkipped {
  // The skips of design 5.4 apply after a write whose values differ from those of the last read.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true,
    PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true,
    RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = false, ESC_CARRY = true, CAP = 8).* from "./redactionStream"

  /// `abc⏎secret` written whole holds the cut after `⏎` by the second case of 5.3 4 (the occurrence crosses it), so
  /// `heldByPrefix` stays false. The next write, `X` without a line terminator, no longer passes the secret: the
  /// reference commits `P⏎`, the skipping stream does not read and keeps the whole window.
  run droppedSecretSkippedTest =
    init
      .then(write([P, N])).then(write([P, P])).then(writeDropping([V]))
      .expect(ref.emitted.length() == 2 and not(skipSound))
}

module escapeNoCarry {
  // The skip predicate counts backslashes inside `pending` only, after a forced cut that ended right after `\`.
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true,
    PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true,
    RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = false, CAP = 4).* from "./redactionStream"

  /// `password="vv\` is cut by force; `\` then `"⏎` follow. The `\` after the cut is escaped by the committed one,
  /// so the `"` closes the value and the reference commits the line. Counting only `pending`, the skipping stream
  /// takes the `"` as escaped, skips, and keeps the line.
  run carriedEscapeMissedTest =
    init
      .then(write([K, Q])).then(write([V, V])).then(write([E]))
      .then(writeDropping([E])).then(write([Q, N]))
      .expect(ref.forced == 1 and ref.pending == [] and not(skipSound))
}

module heldNoAliveCheck {
  // After the hold, writes are skipped without tracking whether the held prefix still continues (design 5.4 needs the
  // match state of 5.3 4).
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true,
    PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true,
    RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = false, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 4).* from "./redactionStream"

  /// `P⏎P` holds the cut after `⏎`; `V` breaks the prefix, so the reference commits `P⏎`. Skipping without the match
  /// keeps the whole window.
  run deadPrefixSkippedTest =
    init
      .then(write([P, N])).then(write([P])).then(write([V]))
      .expect(ref.emitted.length() == 2 and not(skipSound))
}

module releaseCoveredCut {
  import redactionStream(HOLD_UNION = true, EMIT_UNION = true, RESUME = true, RESUME_PREV = true, PREVIEW_UNION = true,
    ESCAPE_PARITY = true, PREV_CLOSERS = true, FROM_LAST_SCAN = true, SKIP_NEW_ONLY = true, PV_SMALL = 1, PV_HIDE_ALL = true, NEXT_WORD = true, HOLD_NEXT_WORD = true, RESUME_AT_END = true, SECRET_ON = true, RECHECK_HELD = true, HELD_ALIVE_CHECK = true, RECHECK_VALUES = true, ESC_CARRY = true, CAP = 16).* from "./redactionStream"

  /// Mutate just the candidate's proved-empty return into an ordinary commit
  /// with the value hold omitted. The reference still sees the live value.
  action release = all {
    not(done), secretLive, skip.held,
    allCutsHeld(skip.pending.append(P), true),
    written' = written.append(P),
    ref' = writeRef(ref, [P], true),
    skip' = withPreview(attempt({ ...skip, pending: skip.pending.append(P) }, false)),
    done' = done, secretLive' = secretLive,
  }
  run prematureCommitTest =
    init.then(write([P, N])).then(write([P])).then(release)
      .expect(not(skipSound))
}
