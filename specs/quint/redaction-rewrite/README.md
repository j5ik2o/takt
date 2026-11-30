# redaction-rewrite（秘密の伏せの作り直しの流れ）

秘密の伏せを作り直した後の流れ（`SensitiveTextStream`）の、確定・保留・強制の切り・読み直しの省き・preview を書いたモデル。設計は `docs/design/redaction-rewrite.md`（5節と7節）。

文は記号の列（`K` 鍵、`V` ふつうの文字、`P` 区切り、`Q` 引用符、`E` `\`、`N` 行の終わり）。2つの読みが同じ文を読む。

- 新しい読み（走査器）：`\` は、行の終わりも含めて次の1記号をエスケープする。引用の値は行をまたぐ。
- 凍った e626 の読み：引用の中で `\` の直後の行の終わりはエスケープされず、値はそこで終わる。次の行は新しく読む（M1 族の根、設計の1節）。
- 新しい読みは、`\` を含むむき出しの値の後の次の語も値として読む（設計 3.5、#194 の D 族。`NEXT_WORD`）。
- 強制の切りで窓の全部を確定した後、新しい読みは確定の終わりの状態から続きを読む（設計 5.5、`RESUME_AT_END`）。
- 行の終わりを含む実行の秘密を1つ（`P⏎PP`、`abc⏎secret` の縮小）置き、窓の末尾がその接頭辞か、出現が切れる所をまたぐ間は切らない（設計 5.3 の 4、`SECRET_ON`）。接頭辞で保留した後は、すべての改行直後が完全一致の内部か末尾の接頭辞に覆われていれば、上限内で読みを省ける（`allCutsHeld`）。write は秘密を値から外すことがあり（`writeDropping`、1回だけ）、値が最後に読んだときと違う write も読む（`RECHECK_VALUES`）。秘密は保留にだけ使い、伏せには使わない。
- 強制の切りが `\` の直後に来た後、省く判定は `pending` の頭の `\` の連なりを、持ち越した `\` から数える（設計 5.4 の 2、`ESC_CARRY`）。

preview は write のたびに計算して状態に持つ。凍った読みは、`pending` が `PV_SMALL` 以下か、最後に読み直した長さの2倍以上に育ったときだけ読み直し、読み直さない回は `pending` の全部を伏せる（設計 5.6 の重さの上限、比 2）。

表示は、書いた全体を2つの読みで読んだ和である。流れは2本を同じ write で動かす。`ref` は write のたびに読み、`skip` は設計 5.4 の 1・2 で読みを省く（設計の版は `SKIP_NEW_ONLY = true`：新しい読みの開いた引用だけで省く）。

| ファイル | 中身 |
|---|---|
| `redactionStream.qnt` | モデル。定数で設計と壊した版を選ぶ |
| `redactionStream_test.qnt` | 版ごとの instance と場面の試験 |

## 版

| instance | 壊した所 | 違反する不変条件 |
|---|---|---|
| `design`（CAP 4）・`designWide`（CAP 16） | なし（この設計） | なし |
| `holdNewOnly`・`holdNewOnlyWide` | 保留を新しい読みだけで決める | `noLeak` |
| `emitNewOnly` | 確定の範囲を新しい読みだけにする（試作 1808528bf の流れ） | `noLeak` |
| `noResume` | 強制の切りの後を新しく読む | `noLeak` |
| `resumeNewOnly`（CAP 4）・`resumeNewOnlyWide`（CAP 8） | 強制の切りで走査器だけを引き継ぎ、凍った読みは文脈なしで読む（設計 5.5 の前の版） | `noLeak` |
| `previewStale`（CAP 16） | 読み直さない preview が前の読み直しの範囲を使い回す | `previewCovers` |
| `nextWordNoHold`（CAP 8） | 3.5 の続きの中の改行で切る | `noLeak` |
| `previewNewOnly` | preview を新しい読みだけにする | `previewCovers` |
| `escapeAny`（CAP 8） | 省く判定で、`\` が1つでもあれば引用符をエスケープとみなす | `skipSound` |
| `newClosersOnly`（CAP 16） | e626 の読みの開いた引用でも省くのに、閉じは新しい読みでしか探さない | `skipSound`（乱択と場面の試験） |
| `skipUnion`（CAP 8） | 壊していない別の形：e626 の読みの開いた引用でも省き、閉じも両方の読みで探す | なし |
| `fromLastWrite` | 閉じの文字を最後の write の頭から探す | `skipSound` |
| `resumeAtValueStart`（CAP 4） | 強制の切りの後、走査器を値の頭の状態（`open.resume`）から読む | `noLeak` |
| `skipHeldPrefix`（CAP 4） | 秘密の接頭辞で切れる所を保留した後も、読みを省く | `skipSound` |
| `heldNoAliveCheck`（CAP 4） | 保留の後、保留した接頭辞が続くかを見ずに省く | `skipSound` |
| `valuesDropSkipped`（CAP 8） | 値の集合が最後に読んだときと違う write でも、読みを省く | `skipSound` |
| `escapeNoCarry`（CAP 4） | 強制の切りの後、省く判定で `\` の連なりを `pending` の中だけで数える | `skipSound` |

## 流し方

quint 0.32.0。このディレクトリで流す。下の `quint run` は `--backend=rust` を付けて流した（設計 7 節の表）。

```sh
quint typecheck redactionStream.qnt
quint typecheck redactionStream_test.qnt

# 場面の試験
# 壊した版は、skipUnion（壊していない別の形）を除いて、違反を決まった道で再現する試験を持つ
for m in design designWide holdNewOnly holdNewOnlyWide emitNewOnly noResume resumeNewOnly resumeNewOnlyWide \
    previewNewOnly previewStale nextWordNoHold escapeAny newClosersOnly fromLastWrite resumeAtValueStart skipHeldPrefix valuesDropSkipped escapeNoCarry heldNoAliveCheck releaseCoveredCut; do
  quint test --main=$m redactionStream_test.qnt
done

# 設計が safety を満たす
quint run redactionStream_test.qnt --main=design --invariant=safety --max-steps=12 --max-samples=20000 --seed=1 --verbosity=1
quint run redactionStream_test.qnt --main=design --invariant=safety --max-steps=16 --max-samples=50000 --seed=4 --verbosity=1
quint run redactionStream_test.qnt --main=designWide --invariant=safety --max-steps=16 --max-samples=30000 --seed=1 --verbosity=1

# 壊した版が狙う不変条件に違反する（例）
quint run redactionStream_test.qnt --main=holdNewOnly --invariant=noLeak --max-steps=16 --max-samples=50000 --seed=7 --verbosity=1
quint run redactionStream_test.qnt --main=resumeNewOnly --invariant=noLeak --max-steps=16 --max-samples=50000 --seed=7 --verbosity=1
quint run redactionStream_test.qnt --main=previewStale --invariant=previewCovers --max-steps=16 --max-samples=50000 --seed=7 --verbosity=1

# 届く状態
quint run redactionStream_test.qnt --main=design --invariant=safety --max-steps=12 --max-samples=20000 --seed=1 --verbosity=1 \
  --witnesses wForcedCut wSkippedNewline wUnforcedCut wPreviousOnlyHide wResumeHides wPreviewHides \
    wPreviewHeld wNextWordHides wFrozenResumed wSecretHeld wSecretDropped wHeldSkipped
```

結果の表は設計の文書の7節にある。`quint verify` は使っていない（`specs/quint/sensitive-stream-buffer/README.md` の記録のとおり、この種のモデルで Apalache は対照の版の違反を見落とした）。

## 不変条件

| 名前 | 意味 |
|---|---|
| `conservation` | 確定した記号の数 ＋ 保留の数 ＝ 書いた数（2本とも） |
| `boundedPending` | 保留は `CAP + 2` を超えない |
| `noLeak` | 確定した記号のうち、書いた全体の表示が伏せるものは、確定でも伏せている |
| `previewCovers` | preview（重さの上限つきで計算したもの）は、今 flush したら伏せる記号をどれも伏せる |
| `skipSound` | 読みを省いた流れは、毎回読む流れと同じ確定・保留・preview を持つ |
| `safety` | 上の5つ |

## 見ていないもの

- 読みの中身（鍵の種類、URL、ヘッダ、既知のトークン、PEM）。モデルの読みは引用と `\` と行の終わりだけである。
- 後ろの文字で前の読みが変わる形（試作の D-9 族、J-2・J-3、外側の引用の偶奇）。モデルの読みは、位置 i の読みが i までの記号で決まる。そのため、設計 5.4 の 3（`ResumeState` から読み直す）はモデルでは自明に正しく、文脈を落とす誤り（試作の文字列の `resume` で daemonEsc の出力が変わった形）は出ない。これは PBT の P8 が見る。
- 凍った e626 の (b) なぞりと (d) 合成（連なり）。
- 既知の値、値の集め、`substringValues`、実行の秘密、8KiB の切り詰め、preview の「既知の値の切れた接頭辞」と変更前の項（設計 5.6）。
- 3.5 の続きは、むき出しの値の中の `\` だけ。引用の中の `\` の後の語は無い。
- 設計 3.5 の範囲は、値の語の残りから次の語の終わりまでの1つの範囲（間の区切りと行の終わりも伏せる）。モデルの `NEXT_WORD` は、値の語と次の語の記号だけを伏せ、間の `P`・`N` は伏せない。区切りを伏せるかは次の語が来るかで決まり、位置 i の伏せが i までの記号で決まるモデルの形に入らない。`P`・`N` は秘密の記号ではないので `noLeak` には効かない。
- 実行の秘密の伏せ、5.10 の強制の切りの後の接頭辞の持ち越し、既知の値。モデルの秘密は切れる所の保留にだけ使う。
- 変更前の流れの保留（設計の `shadow`）。モデルの `HOLD_UNION` は「窓の頭から読んだ e626 の読みが外にいる」で切れる所を決める近似である。設計 5.5 の「凍った読みの carry を `shadow` の保留から取る」は、モデルでは `RESUME_PREV = true`（強制の切りで凍った読みの状態も引き継ぐ）になる。変更前の流れ自身の強制の切りは無い。
- 強制の切りの「末尾近くの開いた構文は保留に残す」と「何も開いていなければ最後の語を残す」。モデルの強制の切りは窓を全部確定する。
- PR #299 の追加条件のうち、区切りのない長い語は P6、後続の引用符で保留が解ける J-6 は P8、完全な値と交差する切り候補・通常確定での続きの更新は P11 と次元 14 で検査する。モデルは語を残す部分確定、J-6 の先読み、値の続きの伏せを表現していない。
- flush の後の write。モデルは flush で終わる。
- 設計の3回目の直しで足した所：`shadow` の PEM の単位（設計 5.3 の 3。PEM の塊の中では頭を進めない）、3.5 の次の語が無いときの値の語の残りの伏せ（モデルのむき出しの値は語の全部を伏せるので、語の残りに当たる記号が無い）、`sensitiveValues` の3つの入れ物と値の集めを1回にまとめる項（設計 5.7）。モデルは変えていない。P9・P10 と関門の台が見る。

## READ-6 の自己重複

`designWide.overlappingCompletionTest` は、完全一致が最初の改行を覆い、重なる接頭辞が次の改行を保留し、その接頭辞が崩れた write で確定が進む列を調べる。`releaseCoveredCut.prematureCommitTest` は、覆われた改行を早く出す変異で `skipSound` の違反を確認する。両方の流れで同じタイミングに preview を呼び、伏せた位置の列も比較する。

`allCutsHeld` は窓の全改行を列挙した十分条件を表す。実装のキューが余分な候補を残せば通常の読みに戻る。KMP の失敗表・キューの償却量・複数値はモデルの外にあり、設計 5.3 の一時試作と PR 2・4 の台で扱う。
