# redaction-rewrite（秘密の伏せの作り直しの流れ）

秘密の伏せを作り直した後の流れ（`SensitiveTextStream`）の、確定・保留・強制の切り・読み直しの省き・preview を書いたモデル。設計は `docs/design/redaction-rewrite.md`（5節と7節）。

文は記号の列（`K` 鍵、`V` ふつうの文字、`P` 区切り、`Q` 引用符、`E` `\`、`N` 行の終わり）。2つの読みが同じ文を読む。

- 新しい読み（走査器）：`\` は、行の終わりも含めて次の1記号をエスケープする。引用の値は行をまたぐ。
- 凍った e626 の読み：引用の中で `\` の直後の行の終わりはエスケープされず、値はそこで終わる。次の行は新しく読む（M1 族の根、設計の1節）。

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
| `previewNewOnly` | preview を新しい読みだけにする | `previewCovers` |
| `escapeAny`（CAP 8） | 省く判定で、`\` が1つでもあれば引用符をエスケープとみなす | `skipSound` |
| `newClosersOnly`（CAP 16） | e626 の読みの開いた引用でも省くのに、閉じは新しい読みでしか探さない | `skipSound`（場面の試験で） |
| `skipUnion`（CAP 8） | 壊していない別の形：e626 の読みの開いた引用でも省き、閉じも両方の読みで探す | なし |
| `fromLastWrite` | 閉じの文字を最後の write の頭から探す | `skipSound` |

## 流し方

quint 0.32.0。このディレクトリで流す。

```sh
quint typecheck redactionStream.qnt
quint typecheck redactionStream_test.qnt

# 場面の試験
for m in design designWide holdNewOnlyWide noResume escapeAny newClosersOnly; do
  quint test --main=$m redactionStream_test.qnt
done

# 設計が safety を満たす
quint run redactionStream_test.qnt --main=design --invariant=safety --max-steps=12 --max-samples=20000 --seed=1 --verbosity=1
quint run redactionStream_test.qnt --main=design --invariant=safety --max-steps=16 --max-samples=50000 --seed=4 --verbosity=1
quint run redactionStream_test.qnt --main=designWide --invariant=safety --max-steps=16 --max-samples=30000 --seed=1 --verbosity=1

# 壊した版が狙う不変条件に違反する（例）
quint run redactionStream_test.qnt --main=holdNewOnly --invariant=noLeak --max-steps=16 --max-samples=50000 --seed=7 --verbosity=1

# 届く状態
quint run redactionStream_test.qnt --main=design --invariant=safety --max-steps=12 --max-samples=20000 --seed=1 --verbosity=1 \
  --witnesses wForcedCut wSkippedNewline wUnforcedCut wPreviousOnlyHide wResumeHides wPreviewHides
```

結果の表は設計の文書の7節にある。`quint verify` は使っていない（`specs/quint/sensitive-stream-buffer/README.md` の記録のとおり、この種のモデルで Apalache は対照の版の違反を見落とした）。

## 不変条件

| 名前 | 意味 |
|---|---|
| `conservation` | 確定した記号の数 ＋ 保留の数 ＝ 書いた数（2本とも） |
| `boundedPending` | 保留は `CAP + 2` を超えない |
| `noLeak` | 確定した記号のうち、書いた全体の表示が伏せるものは、確定でも伏せている |
| `previewCovers` | preview は、今 flush したら伏せる記号をどれも伏せる |
| `skipSound` | 読みを省いた流れは、毎回読む流れと同じ確定と保留を持つ |
| `safety` | 上の5つ |

## 見ていないもの

- 読みの中身（鍵の種類、URL、ヘッダ、既知のトークン、PEM）。モデルの読みは引用と `\` と行の終わりだけである。
- 後ろの文字で前の読みが変わる形（試作の D-9 族、J-2・J-3、外側の引用の偶奇）。モデルの読みは、位置 i の読みが i までの記号で決まる。そのため、設計 5.4 の 3（`ResumeState` から読み直す）はモデルでは自明に正しく、文脈を落とす誤り（試作の文字列の `resume` で daemonEsc の出力が変わった形）は出ない。これは PBT の P8 が見る。
- 凍った e626 の (b) なぞりと (d) 合成（連なり）。
- 既知の値、値の集め、`substringValues`、8KiB の切り詰め、preview の変更前の項（設計 5.6 の最後の項）。
- 変更前の流れの保留（設計の `shadow`）。モデルの `HOLD_UNION` は「窓の頭から読んだ e626 の読みが外にいる」で切れる所を決める近似である。
- 強制の切りの「末尾近くの開いた構文は保留に残す」と「何も開いていなければ最後の語を残す」。モデルの強制の切りは窓を全部確定する。
- flush の後の write。モデルは flush で終わる。
