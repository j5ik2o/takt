// -*- mode: Bluespec; -*-
// The stream of the redaction rewrite (design: docs/design/redaction-rewrite.md, section 5).
//
// The text is a list of symbols:
//   K  a key (`password=`, `--token `, `Authorization: Bearer `): it opens a value
//   V  an ordinary character (a value character when it is inside a value)
//   P  a separator (space, `;`): it ends a bare value
//   Q  a quote character
//   E  a backslash
//   N  a line terminator (\n, \r, U+2028, U+2029)
//
// Two readings read the same text. Each is a small machine over the symbols (`stepMode`):
//   - the new reading (the scanner, design 3): a backslash escapes the next symbol, a line
//     terminator included, so a quoted value can run across lines;
//   - the previous reading (the frozen e626fcce3 copy, design 2): inside a quote, a backslash
//     before a line terminator does not escape it; the value ends at that line terminator and the
//     next line is read afresh (the root of the M1 family, design 1).
// The display hides the union of what both readings hide. That union of the whole written text
// is what the stream must never show (`noLeak`).
//
// Two streams run in lockstep on the same writes:
//   ref  attempts a commit on every write;
//   skip skips the attempt when the new text cannot change the reading (design 5.4, the fix of
//        gHeadJson's rescans). `skipSound` says that skipping never changes the output.
//
// The flags select the design and the broken variants (each broken variant breaks one
// invariant; the test module has one instance per variant).
module redactionStream {
  type Sym = K | V | P | Q | E | N

  /// The commit hold-back asks both readings (false: the new reading only).
  const HOLD_UNION: bool
  /// Emitted ranges are the union of both readings (false: the new reading only).
  const EMIT_UNION: bool
  /// A forced cut carries the open construct's reading state (false: the next window starts afresh).
  const RESUME: bool
  /// The preview hides the union of both readings (false: the new reading only).
  const PREVIEW_UNION: bool
  /// The skip predicate counts the backslash run before a quote (false: any backslash escapes it).
  const ESCAPE_PARITY: bool
  /// The skip predicate also looks for the previous reading's closer, a backslash before a line
  /// terminator (false: the new reading's closers only).
  const PREV_CLOSERS: bool
  /// The skip predicate searches for closers from where the last attempt stopped reading
  /// (false: from where the last write started, which misses a closer that came in a write
  /// that did not attempt).
  const FROM_LAST_SCAN: bool
  /// The skip decision looks only at the new reading's open construct and closers (the design,
  /// section 5.4: the frozen reading holds through the shadow of the base stream, and while the new
  /// reading has a quote open no cut can appear anyway). false: either reading's open quote counts.
  const SKIP_NEW_ONLY: bool
  /// MAX_PENDING, scaled down.
  const CAP: int

  val SYMS = Set(K, V, P, Q, E, N)
  val MAXW = 2

  // Reading modes.
  val TOP = 0        // outside every construct
  val AFTER_KEY = 1  // a key was read, no value character yet (`token:⏎secret` is still open)
  val BARE = 2       // inside a bare value or the glued part after a closed quote
  val QUOTED = 3     // inside a quoted value
  val ESC = 4        // inside a quoted value, right after a backslash

  pure def isOpen(mode: int): bool = mode != 0
  pure def isQuoted(mode: int): bool = mode == 3 or mode == 4

  /// One symbol: (next mode, whether this symbol is hidden).
  pure def stepMode(mode: int, s: Sym, prev: bool): (int, bool) =
    if (mode == 0) (if (s == K) 1 else 0, false)
    else if (mode == 1) match s {
      | K => (1, false)
      | V => (2, true)
      | E => (2, true)
      | Q => (3, false)
      | N => (1, false)
      | P => (0, false)
    }
    else if (mode == 2) match s {
      | V => (2, true)
      | E => (2, true)
      | K => (2, true)
      | Q => (3, false)
      | N => (0, false)
      | P => (0, false)
    }
    else if (mode == 3) match s {
      | Q => (2, false)
      | E => (4, true)
      | _ => (3, true)
    }
    else // mode == 4
      if (prev and s == N) (0, false) else (3, true)

  type Reading = { mode: int, hid: List[bool], modes: List[int] }

  /// `modes[k]` is the mode after the first k symbols; `hid[k]` says whether symbol k is hidden.
  pure def read(t: List[Sym], m0: int, prev: bool): Reading =
    t.foldl({ mode: m0, hid: [], modes: [m0] }, (acc, s) => {
      val r = stepMode(acc.mode, s, prev)
      { mode: r._1, hid: acc.hid.append(r._2), modes: acc.modes.append(r._1) }
    })

  pure def unionHid(a: List[bool], b: List[bool]): List[bool] =
    range(0, a.length()).foldl([], (out, i) => out.append(a[i] or b[i]))

  pure def hidOf(t: List[Sym], cn: int, cp: int, both: bool): List[bool] = {
    val rn = read(t, cn, false)
    val rp = read(t, cp, true)
    if (both) unionHid(rn.hid, rp.hid) else rn.hid
  }

  /// The display of the whole written text: the union of both readings, from the start.
  pure def displayHid(t: List[Sym]): List[bool] = hidOf(t, 0, 0, true)

  type Stream = {
    pending: List[Sym],
    emitted: List[bool],   // for each emitted symbol, whether it was hidden
    cn: int,               // carry: the new reading's mode at the start of `pending`
    cp: int,               // carry: the previous reading's mode at the start of `pending`
    quotedOpen: bool,      // the last attempt found no cut and a quote open in some reading
    scanned: int,          // how much of `pending` the last attempt read
    forced: int,           // forced cuts so far
    skipped: bool,         // some write skipped the attempt although it brought a line terminator
  }

  val EMPTY: Stream = { pending: [], emitted: [], cn: 0, cp: 0, quotedOpen: false, scanned: 0, forced: 0, skipped: false }

  /// The largest cut after a line terminator where the hold-back sees no open construct, or 0.
  pure def lastCut(t: List[Sym], cn: int, cp: int): int = {
    val rn = read(t, cn, false)
    val rp = read(t, cp, true)
    range(1, t.length() + 1).foldl(0, (best, c) =>
      if (t[c - 1] == N and rn.modes[c] == 0 and (not(HOLD_UNION) or rp.modes[c] == 0)) c else best)
  }

  /// One commit attempt on the window.
  pure def attempt(s: Stream): Stream = {
    val t = s.pending
    val c = lastCut(t, s.cn, s.cp)
    val hid = hidOf(t, s.cn, s.cp, EMIT_UNION)
    val rn = read(t, s.cn, false)
    val rp = read(t, s.cp, true)
    if (c > 0)
      { ...s, pending: t.slice(c, t.length()), emitted: s.emitted.concat(hid.slice(0, c)), cn: 0, cp: 0, quotedOpen: false, scanned: 0 }
    else if (t.length() > CAP)
      { ...s, pending: [], emitted: s.emitted.concat(hid),
        cn: if (RESUME) rn.mode else 0, cp: if (RESUME) rp.mode else 0,
        quotedOpen: false, scanned: 0, forced: s.forced + 1 }
    else
      { ...s, quotedOpen: isQuoted(rn.mode) or (not(SKIP_NEW_ONLY) and isQuoted(rp.mode)), scanned: t.length() }
  }

  /// Backslashes right before index i of t.
  pure def escRun(t: List[Sym], i: int): int =
    range(0, i).foldl(0, (n, k) => if (t[k] == E) n + 1 else 0)

  /// Whether t[from..] holds a symbol that can end a quoted value in some reading.
  pure def closerIn(t: List[Sym], from: int): bool =
    from.to(t.length() - 1).exists(i =>
      (t[i] == Q and (if (ESCAPE_PARITY) escRun(t, i) % 2 == 0 else escRun(t, i) == 0))
      or (not(SKIP_NEW_ONLY) and PREV_CLOSERS and t[i] == N and escRun(t, i) % 2 == 1))

  pure def writeRef(s: Stream, chunk: List[Sym]): Stream = attempt({ ...s, pending: s.pending.concat(chunk) })

  pure def writeSkip(s: Stream, chunk: List[Sym]): Stream = {
    val grown = s.pending.concat(chunk)
    val from = if (FROM_LAST_SCAN) s.scanned else s.pending.length()
    val bounded = grown.length() <= CAP
    val noNewline = not(chunk.indices().exists(i => chunk[i] == N))
    if (bounded and noNewline) { ...s, pending: grown }
    else if (bounded and s.quotedOpen and not(closerIn(grown, from))) { ...s, pending: grown, skipped: true }
    else attempt({ ...s, pending: grown })
  }

  pure def flushOf(s: Stream): Stream =
    { ...s, pending: [], emitted: s.emitted.concat(hidOf(s.pending, s.cn, s.cp, EMIT_UNION)), cn: 0, cp: 0, quotedOpen: false, scanned: 0 }

  /// What the preview hides in `pending` (the preview shows only the pending text).
  pure def previewHid(s: Stream): List[bool] = hidOf(s.pending, s.cn, s.cp, PREVIEW_UNION)
  /// What a flush right now would hide in `pending`.
  pure def flushNowHid(s: Stream): List[bool] = hidOf(s.pending, s.cn, s.cp, EMIT_UNION)

  var written: List[Sym]
  var ref: Stream
  var skip: Stream
  var done: bool

  action init = all { written' = [], ref' = EMPTY, skip' = EMPTY, done' = false }

  action write(chunk: List[Sym]): bool = all {
    not(done),
    written' = written.concat(chunk),
    ref' = writeRef(ref, chunk),
    skip' = writeSkip(skip, chunk),
    done' = false,
  }

  action flush: bool = all {
    not(done),
    written' = written,
    ref' = flushOf(ref),
    skip' = flushOf(skip),
    done' = true,
  }

  action stutter: bool = all { done, written' = written, ref' = ref, skip' = skip, done' = done }

  /// A write of one or two symbols; a flush about once in six steps; nothing after the flush.
  action step = {
    nondet a = SYMS.oneOf()
    nondet b = SYMS.oneOf()
    nondet two = Set(true, false).oneOf()
    nondet f = 0.to(5).oneOf()
    if (done) stutter else if (f == 0) flush else write(if (two) [a, b] else [a])
  }

  // ---------- invariants ----------

  pure def conserved(s: Stream, w: List[Sym]): bool = s.emitted.length() + s.pending.length() == w.length()

  /// Nothing is lost or repeated: emitted plus pending is what was written.
  val conservation = conserved(ref, written) and conserved(skip, written)
  /// The pending text stays bounded.
  val boundedPending = ref.pending.length() <= CAP + MAXW and skip.pending.length() <= CAP + MAXW

  pure def covers(emitted: List[bool], display: List[bool]): bool =
    emitted.indices().forall(i => not(display[i]) or emitted[i])

  /// The stream never shows a symbol that the display of the whole written text hides.
  val noLeak = {
    val d = displayHid(written)
    covers(ref.emitted, d) and covers(skip.emitted, d)
  }

  /// The preview of the pending text hides at least what a flush right now would hide (design 5.3).
  val previewCovers = {
    val p = previewHid(ref)
    val f = flushNowHid(ref)
    p.indices().forall(i => not(f[i]) or p[i])
  }

  /// Skipping an attempt never changes the output or the pending text.
  val skipSound = skip.emitted == ref.emitted and skip.pending == ref.pending

  val safety = conservation and boundedPending and noLeak and previewCovers and skipSound

  // ---------- witnesses (quint run --witnesses): states the invariants are checked in ----------

  val wForcedCut = ref.forced > 0
  val wSkippedNewline = skip.skipped
  val wUnforcedCut = ref.forced == 0 and ref.emitted.length() > 0 and not(done)
  /// An emitted symbol that only the previous reading hides.
  val wPreviousOnlyHide = {
    val rn = read(written, 0, false)
    val rp = read(written, 0, true)
    ref.emitted.indices().exists(i => rp.hid[i] and not(rn.hid[i]))
  }
  /// A symbol hidden after a forced cut because the carry resumed the open value.
  val wResumeHides = ref.forced > 0 and ref.cn == 3 and written.length() > ref.emitted.length()
  val wPreviewHides = previewHid(ref).indices().exists(i => previewHid(ref)[i])
}
