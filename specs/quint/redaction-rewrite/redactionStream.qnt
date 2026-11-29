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
  /// The forced cut also carries the previous (frozen e626) reading's state (design 5.5: the frozen
  /// reading of the next window starts at the base stream's pending start, `shadow.start`, so it reads
  /// with the context the base stream has). false: the frozen reading starts afresh after the cut.
  const RESUME_PREV: bool
  /// The preview hides the union of both readings (false: the new reading only).
  const PREVIEW_UNION: bool
  /// The preview re-reads the frozen reading only while `pending` is at most PV_SMALL symbols long or has
  /// grown to twice the length of its last re-read (design 5.6, the cost bound; 1,024 characters and the
  /// ratio 2, scaled down).
  const PV_SMALL: int
  /// A preview that does not re-read hides all of `pending` (design 5.6). false: it reuses the frozen
  /// ranges of the last re-read and leaves the new tail to the new reading (the rejected form).
  const PV_HIDE_ALL: bool
  /// The new reading continues a bare value that holds a backslash through the next word (design 3.5, the
  /// D family of #194): after such a value ends at a separator or at one line terminator, the next word is
  /// hidden. false: the new reading of the prototype.
  const NEXT_WORD: bool
  /// The commit hold-back keeps a cut out of that continuation (design 5.3, 1). false: a line terminator
  /// inside the continuation counts as a cut.
  const HOLD_NEXT_WORD: bool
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
  /// After a forced cut that commits the whole window, the new reading resumes from its state at the end of
  /// the committed text (design 5.5, `ScanResult.end`). false: it resumes from its state at the value start
  /// of the open construct (`open.resume`, the state for re-reading from `open.valueStart`, design 5.4 3).
  const RESUME_AT_END: bool
  /// One execution secret that holds a line terminator (design 5.3 4, 5.10). A cut after a line terminator is
  /// held while the window ends with a proper prefix of it that starts before the cut, or while an occurrence
  /// of it crosses the cut. The model only holds cuts for it; it does not hide it. The secret is `P⏎PP`
  /// (`abc⏎secret`); false: there is no such secret. A write may drop the secret from the values it passes
  /// (the value set shrinks between writes: `setExecutionSecrets` replaces the set, `substringValues` comes with
  /// each call); it does not come back.
  const SECRET_ON: bool
  /// A write whose values differ from those of the last attempt is read again, even without a line terminator
  /// (design 5.4: the skips 1-3 apply only while the values of 5.3 4 are those of the last read). false: the
  /// skips apply as usual.
  const RECHECK_VALUES: bool
  /// After an attempt that held a cut for the secret's prefix, a write is read again only when that prefix no
  /// longer continues (it broke, or it became a whole occurrence), with or without a line terminator; while it
  /// continues, the write only advances the match (design 5.3 4, 5.4, READ-5's 重1). false: the skips 1-3 apply as
  /// usual and ignore the hold.
  const RECHECK_HELD: bool
  /// With RECHECK_HELD, a write is skipped only while the held prefix still continues. false: every write after the
  /// hold is skipped until the window is too long (the prefix is not tracked).
  const HELD_ALIVE_CHECK: bool
  /// The skip predicate counts the backslash that a forced cut committed right before the window (the new reading
  /// resumes in ESC) as part of the run before a quote at the window's head (design 5.4 2). false: it counts
  /// backslashes inside `pending` only.
  const ESC_CARRY: bool
  /// MAX_PENDING, scaled down.
  const CAP: int

  val SYMS = Set(K, V, P, Q, E, N)
  val SECRET: List[Sym] = if (SECRET_ON) [P, N, P, P] else []
  val MAXW = 2

  // Reading modes.
  val TOP = 0        // outside every construct
  val AFTER_KEY = 1  // a key was read, no value character yet (`token:⏎secret` is still open)
  val BARE = 2       // inside a bare value or the glued part after a closed quote
  val QUOTED = 3     // inside a quoted value
  val ESC = 4        // inside a quoted value, right after a backslash
  val BARE_E = 5     // inside a bare value that holds a backslash (new reading, NEXT_WORD)
  val AFTER_E = 6    // that value ended at a separator; the next word is still to come
  val AFTER_E_NL = 7 // that value ended at (or its separators ran to) one line terminator
  val NEXT = 8       // inside the next word after that value

  pure def isOpen(mode: int): bool = mode != 0
  pure def isQuoted(mode: int): bool = mode == 3 or mode == 4

  /// One symbol: (next mode, whether this symbol is hidden).
  pure def stepMode(mode: int, s: Sym, prev: bool): (int, bool) =
    if (mode == 0) (if (s == K) 1 else 0, false)
    else if (mode == 1) match s {
      | K => (1, false)
      | V => (2, true)
      | E => (if (NEXT_WORD and not(prev)) 5 else 2, true)
      | Q => (3, false)
      | N => (1, false)
      | P => (0, false)
    }
    else if (mode == 2) match s {
      | V => (2, true)
      | E => (if (NEXT_WORD and not(prev)) 5 else 2, true)
      | K => (2, true)
      | Q => (3, false)
      | N => (0, false)
      | P => (0, false)
    }
    else if (mode == 5) match s {
      | Q => (3, false)
      | N => (7, false)
      | P => (6, false)
      | _ => (5, true)
    }
    else if (mode == 6) match s {
      | P => (6, false)
      | N => (7, false)
      | Q => (3, false)
      | _ => (8, true)
    }
    else if (mode == 7) match s {
      | P => (7, false)
      | N => (0, false)
      | Q => (3, false)
      | _ => (8, true)
    }
    else if (mode == 8) match s {
      | P => (0, false)
      | N => (0, false)
      | _ => (8, true)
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
    pvL: int,              // the length of `pending` at the preview's last re-read of the frozen reading (0: none)
    pvFrozen: List[bool],  // what the frozen reading hid at that re-read (pvL symbols)
    pv: List[bool],        // what the preview after the latest write hides in `pending`
    pvHeld: bool,          // some preview did not re-read the frozen reading
    held: bool,            // the last attempt left a cut that only the secret's prefix kept (design 5.3 4, `heldByPrefix`)
    liveAt: bool,          // whether the secret was among the values at the last attempt
    heldFrom: int,         // with `held`: where the earliest live prefix of the secret starts in `pending`
    heldSkipped: bool,     // some write was not read because the held prefix continued
  }

  val EMPTY: Stream = { pending: [], emitted: [], cn: 0, cp: 0, quotedOpen: false, scanned: 0, forced: 0, skipped: false,
    pvL: 0, pvFrozen: [], pv: [], pvHeld: false, held: false, liveAt: SECRET_ON, heldFrom: 0, heldSkipped: false }

  /// Whether a is a proper prefix of b.
  pure def properPrefix(a: List[Sym], b: List[Sym]): bool =
    a.length() < b.length() and a.indices().forall(i => a[i] == b[i])

  /// The secret's first hold on the cut c (design 5.3 4, the first case): the window ends with a proper prefix of
  /// the secret that starts before c.
  pure def heldByPrefixAt(t: List[Sym], c: int, live: bool): bool =
    live and SECRET.length() > 0 and c > 0 and 0.to(c - 1).exists(j => properPrefix(t.slice(j, t.length()), SECRET))

  /// The secret's second hold on the cut c (the second case): an occurrence of the secret crosses c.
  pure def heldByCrossingAt(t: List[Sym], c: int, live: bool): bool = {
    val n = SECRET.length()
    live and n > 0 and c > 0 and 0.to(c - 1).exists(j => j + n > c and j + n <= t.length() and t.slice(j, j + n) == SECRET)
  }

  /// The largest cut after a line terminator where the hold-back sees no open construct, or 0. `prefixHold` and
  /// `crossHold` select which of the secret's holds apply.
  pure def lastCutBy(t: List[Sym], cn: int, cp: int, live: bool, prefixHold: bool, crossHold: bool): int = {
    val rn = read(t, cn, false)
    val rp = read(t, cp, true)
    range(1, t.length() + 1).foldl(0, (best, c) =>
      if (t[c - 1] == N and (rn.modes[c] == 0 or (not(HOLD_NEXT_WORD) and rn.modes[c] == 7))
          and (not(HOLD_UNION) or rp.modes[c] == 0)
          and (not(prefixHold) or not(heldByPrefixAt(t, c, live)))
          and (not(crossHold) or not(heldByCrossingAt(t, c, live)))) c else best)
  }

  pure def lastCut(t: List[Sym], cn: int, cp: int, live: bool): int = lastCutBy(t, cn, cp, live, true, true)

  /// Where the earliest proper prefix of the secret that the text ends with starts (the text's length if none).
  pure def prefixFrom(t: List[Sym]): int =
    range(0, t.length()).foldl(t.length(), (best, j) =>
      if (j < best and properPrefix(t.slice(j, t.length()), SECRET)) j else best)

  /// The new reading's mode at the value start of the latest construct it opened in t (the state that
  /// `open.resume` holds), or m0 when it opened none in t.
  pure def valueStartMode(t: List[Sym], m0: int): int = {
    val rn = read(t, m0, false)
    if (rn.mode == 0) 0
    else range(0, t.length()).foldl(m0, (acc, i) =>
      if (rn.modes[i] == 0 and rn.modes[i + 1] != 0) rn.modes[i + 1] else acc)
  }

  /// One commit attempt on the window.
  pure def attempt(s: Stream, live: bool): Stream = {
    val t = s.pending
    val c = lastCut(t, s.cn, s.cp, live)
    // `heldByPrefix`: some cut that only the first case of 5.3 4 keeps (the second case still applies).
    val held = lastCutBy(t, s.cn, s.cp, live, false, true) > c
    val hid = hidOf(t, s.cn, s.cp, EMIT_UNION)
    val rn = read(t, s.cn, false)
    val rp = read(t, s.cp, true)
    if (c > 0)
      { ...s, pending: t.slice(c, t.length()), emitted: s.emitted.concat(hid.slice(0, c)),
        cn: 0, cp: 0, quotedOpen: false, scanned: 0, pvL: 0, pvFrozen: [], held: held, liveAt: live,
        heldFrom: prefixFrom(t.slice(c, t.length())) }
    else if (t.length() > CAP)
      { ...s, pending: [], emitted: s.emitted.concat(hid),
        cn: if (not(RESUME)) 0 else if (RESUME_AT_END) rn.mode else valueStartMode(t, s.cn),
        cp: if (RESUME and RESUME_PREV) rp.mode else 0,
        quotedOpen: false, scanned: 0, forced: s.forced + 1, pvL: 0, pvFrozen: [], held: false, liveAt: live }
    else
      { ...s, quotedOpen: isQuoted(rn.mode) or (not(SKIP_NEW_ONLY) and isQuoted(rp.mode)), scanned: t.length(), held: held, liveAt: live,
        heldFrom: prefixFrom(t) }
  }

  /// Backslashes right before index i of t. `carried`: the window starts right after a backslash that a forced
  /// cut committed (the new reading resumes in ESC), which counts as one more backslash before t[0].
  pure def escRun(t: List[Sym], i: int, carried: bool): int =
    range(0, i).foldl(if (carried) 1 else 0, (n, k) => if (t[k] == E) n + 1 else 0)

  /// Whether t[from..] holds a symbol that can end a quoted value in some reading.
  pure def closerIn(t: List[Sym], from: int, carried: bool): bool =
    from.to(t.length() - 1).exists(i =>
      (t[i] == Q and (if (ESCAPE_PARITY) escRun(t, i, carried) % 2 == 0 else escRun(t, i, carried) == 0))
      or (not(SKIP_NEW_ONLY) and PREV_CLOSERS and t[i] == N and escRun(t, i, carried) % 2 == 1))

  /// The preview after a write (design 5.6): the new reading of `pending`, and the frozen reading either
  /// re-read or, between re-reads, everything hidden (PV_HIDE_ALL) or the last re-read's ranges reused.
  pure def withPreview(s: Stream): Stream = {
    val n = s.pending.length()
    val newHid = read(s.pending, s.cn, false).hid
    val reread = n <= PV_SMALL or n >= 2 * s.pvL
    val frozen = if (reread) read(s.pending, s.cp, true).hid else s.pvFrozen
    val pv =
      if (not(PREVIEW_UNION)) newHid
      else if (reread) unionHid(newHid, frozen)
      else if (PV_HIDE_ALL) newHid.foldl([], (out, _b) => out.append(true))
      else unionHid(newHid, range(0, n).foldl([], (out, i) => out.append(i < s.pvL and frozen[i])))
    { ...s, pvL: if (reread) n else s.pvL, pvFrozen: frozen, pv: pv, pvHeld: s.pvHeld or not(reread) }
  }

  pure def writeRef(s: Stream, chunk: List[Sym], live: bool): Stream =
    withPreview(attempt({ ...s, pending: s.pending.concat(chunk) }, live))

  pure def writeSkip(s: Stream, chunk: List[Sym], live: bool): Stream = {
    val grown = s.pending.concat(chunk)
    val from = if (FROM_LAST_SCAN) s.scanned else s.pending.length()
    val bounded = grown.length() <= CAP
    val noNewline = not(chunk.indices().exists(i => chunk[i] == N))
    if (RECHECK_VALUES and s.liveAt != live) attempt({ ...s, pending: grown }, live)
    else if (RECHECK_HELD and s.held)
      if (bounded and (not(HELD_ALIVE_CHECK) or properPrefix(grown.slice(s.heldFrom, grown.length()), SECRET))) { ...s, pending: grown, heldSkipped: true }
      else attempt({ ...s, pending: grown }, live)
    else if (bounded and noNewline) { ...s, pending: grown }
    else if (bounded and s.quotedOpen and not(closerIn(grown, from, ESC_CARRY and s.cn == 4))) { ...s, pending: grown, skipped: true }
    else attempt({ ...s, pending: grown }, live)
  }

  pure def flushOf(s: Stream): Stream =
    { ...s, pending: [], emitted: s.emitted.concat(hidOf(s.pending, s.cn, s.cp, EMIT_UNION)), cn: 0, cp: 0, quotedOpen: false, scanned: 0,
      pvL: 0, pvFrozen: [], pv: [], held: false, heldFrom: 0 }

  /// What the preview after the latest write hides in `pending` (the preview shows only the pending text).
  pure def previewHid(s: Stream): List[bool] = s.pv
  /// What a flush right now would hide in `pending`.
  pure def flushNowHid(s: Stream): List[bool] = hidOf(s.pending, s.cn, s.cp, EMIT_UNION)

  var written: List[Sym]
  var ref: Stream
  var skip: Stream
  var done: bool
  /// Whether the secret is among the values the writes pass.
  var secretLive: bool

  action init = all { written' = [], ref' = EMPTY, skip' = EMPTY, done' = false, secretLive' = SECRET_ON }

  action write(chunk: List[Sym]): bool = all {
    not(done),
    written' = written.concat(chunk),
    ref' = writeRef(ref, chunk, secretLive),
    skip' = writeSkip(skip, chunk, secretLive),
    done' = false,
    secretLive' = secretLive,
  }

  /// A write that no longer passes the secret (the value set shrinks).
  action writeDropping(chunk: List[Sym]): bool = all {
    not(done),
    secretLive,
    written' = written.concat(chunk),
    ref' = writeRef(ref, chunk, false),
    skip' = writeSkip(skip, chunk, false),
    done' = false,
    secretLive' = false,
  }

  action flush: bool = all {
    not(done),
    written' = written,
    ref' = flushOf(ref),
    skip' = flushOf(skip),
    done' = true,
    secretLive' = secretLive,
  }

  action stutter: bool = all { done, written' = written, ref' = ref, skip' = skip, done' = done, secretLive' = secretLive }

  /// A write of one or two symbols; a flush about once in six steps; nothing after the flush. About one write in
  /// eight drops the secret while it is still passed.
  action step = {
    nondet a = SYMS.oneOf()
    nondet b = SYMS.oneOf()
    nondet two = Set(true, false).oneOf()
    nondet f = 0.to(5).oneOf()
    nondet d = 0.to(7).oneOf()
    val chunk = if (two) [a, b] else [a]
    if (done) stutter else if (f == 0) flush else if (d == 0 and secretLive) writeDropping(chunk) else write(chunk)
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

  /// The preview of the pending text hides at least what a flush right now would hide (design 5.6,
  /// S-preview). The preview is computed with the cost bound of 5.6, not with the flush's expression.
  val previewCovers = {
    val p = previewHid(ref)
    val f = flushNowHid(ref)
    p.length() == f.length() and p.indices().forall(i => not(f[i]) or p[i])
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
  /// A preview between re-reads of the frozen reading (design 5.6, the cost bound).
  val wPreviewHeld = ref.pvHeld
  /// An emitted symbol hidden only because it is the next word after a bare value with a backslash.
  val wNextWordHides = {
    val rn = read(written, 0, false)
    ref.emitted.indices().exists(i => ref.emitted[i] and rn.modes[i + 1] == 8)
  }
  /// A forced cut while the frozen reading still had a value open (the frozen reading resumes).
  val wFrozenResumed = ref.forced > 0 and ref.cp != 0
  /// A cut held only by the secret's prefix (design 5.3 4, `heldByPrefix`).
  val wSecretHeld = ref.held
  /// A write the skipping stream did not read because the held prefix continued (READ-5's 重1, 案2).
  val wHeldSkipped = skip.heldSkipped
  /// The secret was dropped from the values while the window was not empty.
  val wSecretDropped = SECRET_ON and not(secretLive) and ref.pending.length() > 0
}
