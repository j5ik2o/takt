# 秘密の伏せの作り直し：本番の設計

- 対象：`src/shared/utils/sensitive-text.ts`・`sensitive-value.ts`・`sensitive-stream.ts` と、それを呼ぶ流れの経路
- 基準：変更前 = e626fcce3。比べた試作 = 作り直し 1808528bf（`proto/redaction-proto-rewrite`）、参考 = 正規表現の第3版 4167ed255
- 比べの表：`/Users/j5ik2o/.orca/bots/sub-marshal/.tmp-proto-compare/report.md`（以下「表」）
- Quint：`specs/quint/redaction-rewrite/`
- この文書の測りの台：比べの台 `rig/` を作業ツリーの `.tmp-design/`（コミットしない）に写して流した。写しで変えたのは、ESM で動かない `require` 1か所、乱択の生成器の直し（8.2）、測りのための候補の実装（`rwU`・`rwU2`、2.3）だけである

## 結論

1. **M1 族は、作り直しが意図して外したのではない。見落としである。** 試作の台に M1 の生成器が無く、報告にも設計にも M1 の記述が無い（1節）。ただし、同じ報告は「凍った旧い実装の、順に置き換えて連ねる形」を**意図して**追わないと書いている（REPORT.md:52-59）。この2つは別の種類で、どちらも変更前より漏らす。
2. **本番は「新しい走査器 ∪ 凍った e626 の読み」にする。** 試作は走査器だけで読み、e626 が和集合に入れていた凍った読み（(b) なぞり、(c) 写しの範囲の経路、(d) 合成）と、e626 の新しい読み（(a)）を捨てた。生成器を直して入力を約10倍にすると、試作は表の7群の外でも漏らす（乱択の3族で、表示 24 件、known `{}` 38 件、流れの1文字ずつ 27 件など、2.2）。e626 の読みを凍って和集合に残すと、表示・known・ranges は作りの上で変更前より漏らさない。今ある決まり（`docs/design/sensitive-text-legacy-copy.md` の「和集合をやめるのはオーナーが決めたときだけ」）にも沿う。伏せすぎは変更前と同じ水準に留まる（2.4）。
3. 流れは試作の窓（carry＋保留）と強制の切りを土台に、(i) 確定の伏せと値の集めを和集合にする、(ii) 保留の判断を2つの読みの和にする、(iii) 開いた構文があるあいだは、その値の頭から走査器の状態（`ResumeState`）で読み直し、窓の全体を読み直さない（gHeadJson の入力1文字あたり 50 回の読みを消す）、(iv) preview を「今 flush したら伏せる範囲」以上にする、の4つを足す。状態と不変条件は Quint で書いた（7節）。
4. 関門の速さは、64→256KiB の比が **4.32 以下**（変更前の最大）、256KiB の時間が**変更前の 2.0 倍以下**（形ごと、3回の最短）。和集合を残すので、行ごとに書く形は変更前の 1.5〜1.75 倍になる（測り）。根拠は 8.3。
5. PR は4本（設計・台・red・本番）。本番は1本にまとめ、#194 の流れの経路もそこで組み直す（12節）。
6. 元帥の答え（13 節）：土台・速さの門 2.0 倍・P10 の「⊇」は認められた。次元 11 は 12（画面）と 12'（標準出力へ書き出した文字）に替える（(i)）。12' は**位置で数える**（8.1）。
7. 2026-11-29 の元帥の決めで、直す対象を3つ足した。(a) #194 の D 族の、変更前から伏せていない秘密（3.5：`\` を含む値の次の語も伏せる）。(b) 流れ・preview・known・ranges でも実行の秘密を伏せる（5.10）。(c) preview の読み直しの比を 1.25 から 2 にする（5.6、gHeadJson の速さ）。C7 の 8 形は範囲に入れず、#266 で直す（8.1 の「残る形」）。

## この版で変えた所（READ-1 を受けた1回目の直し）

読み手が変わった所だけを読めるように、節ごとに並べる。READ-1 は `/Users/j5ik2o/.orca/bots/sub-marshal/audit/takt-redaction-rewrite/READ-1.md`。

| 節 | 変えた所 | READ-1 の指摘・元帥の決め |
|---|---|---|
| 結論 | 6 を書き直し、7 を足した | 決め 1〜5 |
| 0 | 実行の秘密を流れ・known・ranges でも伏せる、に替えた | 中4、決め 4 |
| 2.3 | 次元 11 の扱いの文を、前の答え（記録に回す）に合わせた | 前の答え |
| 2.4 | 伏せすぎの表を測り直した（`over.ts` の乱数の種が実装ごとに引き継がれ、変更前の行のほかは別の入力で測っていた）。3.5 の規則の行を足した | 3.5 の伏せすぎ |
| 3.4 | D 族の行を足した | 決め 2 |
| 3.5（新） | D 族の直し：`\` を含む値の次の語。同じ根の族の表 | 決め 2 |
| 4 | `sensitiveTextRanges` に実行の秘密の範囲を足した | 決め 4 |
| 5.2 | preview が読み直しの長さを覚えること、確定の範囲と接頭辞に実行の秘密を足した | 決め 3・4 |
| 5.1・5.3・5.5 | 強制の切りの後、凍った e626 の読みは `shadow` の保留を頭に置いて読む（256 字の carry をやめた）。5.3 に、3.5 の続きと、行の終わりを含む既知の値で切らない、を足した | 中1、決め 2・4 |
| 5.6 | preview の読み直しの比を 2 にした。測りと、確定の出力が変わらないことの確かめ | 重3、決め 3 |
| 5.8b | preview が標準出力へ出るのは `ToolActivityDisplay.flush()` のときだけで、改行の無い末尾も含めて全部出る。expanded（CI とパイプラインの既定）でも出る、に書き直した | 重1、決め 6 |
| 5.9 | S-preview は時間をまたいだ単調さを見ない、を足した。S-exec を足した | 軽3、決め 4 |
| 5.10（新） | 実行の秘密の伏せ方 | 中4、決め 4 |
| 7・Quint の README | モデルに、凍った読みの強制の切りの引き継ぎ（`RESUME_PREV`）、preview の重さの上限（`PV_SMALL`・`PV_HIDE_ALL`）、3.5 の続き（`NEXT_WORD`・`HOLD_NEXT_WORD`）を足し、版を4つ足した。`previewCovers` は flush と別の式になった。表を流し直した | 中1・中2、決め 2 |
| 8.1 | 次元 11 を記録に回し、12' を位置で数える定義を書いた。次元 14（実行の秘密）と「残る形」の記録を足した。3.5 の後に (1) の数え方で測り直す、を足した | 決め 1・2・4・5、重1・重2 |
| 8.2 | 第3版の台の `rnd()` の端を直す、を足した | 軽2 |
| 8.3 | 比 2 の測り。#233 の行を時間の門に入れた | 重3、軽1 |
| 8.4 | 3.5 の伏せすぎを足した | 決め 2 |
| 9 | P7 の注、P10 の形（何を何に替えるか、落ちるべき変異、生成器）、P11（実行の秘密）を書いた | 中3、決め 4 |
| 10.1 | 3.5 と 5.10 の行を足した | 決め 2・4 |
| 10.2 | 基準1 の前に「見えることを確かめる試験は上げる」を置いた | 中6 |
| 11 | 呼ぶ側の数を 57 に直した | 軽1 |
| 12 | PR 2 に位置の台と次元 14、PR 3 に変異の確かめ、PR 4 に 3.5 と 5.10 を足した | 決め 1・2・4 |
| 13 | 前の答え（(i) で進める）と、2026-11-29 の決め 1〜7、規則に当たる3つの判断への元帥の答えを書いた。条件の表を直した | 決め全部、元帥の答え |
| 本体で直すもの／あとで直すもの（新） | 作り直しの本体と、あとで直す issue の一覧 | 元帥の答え 4 |
| 確かめていないこと | 書き直した | — |

---

## 0. 今の本番と e626 の差

作業ツリーは `origin/integration/takt-mcp` の先端（274dbf02a）から切った。e626fcce3 から先端までで、伏せのファイルに入った変更は次の2つだけである（`git diff e626fcce3 HEAD -- src/shared/utils/`）。

- `execution-secrets.ts`（新しいファイル）と `sanitizeSensitiveText(text, executionSecrets = getExecutionSecrets())`：実行の秘密を、伏せた後の文字列からさらに伏せる（c317a3d6b、#2073）。`collectEmbeddedSensitiveValues`・`collectTrackedEmbeddedSensitiveValues` も実行の秘密を値に足す（4580df131）。
- 流れの `write(text, source, substringValues?)`・`flush(source, substringValues?)` の第3引数（`providerEventLogger.ts` が credentials を渡す）。

試作はどちらも持っていない（e626 から切ったため）。本番はこの2つを保つ（11節）。

ただし今の先端でも、実行の秘密を伏せるのは表示の口（`sanitizeSensitiveText`）だけである。`setExecutionSecrets` をして流すと、redactor の `write`・`flush`、`SensitiveTextStreamBuffer`、`sanitizeSensitiveTextWithKnownValues(text, {})` は、どれも実行の秘密をそのまま出す（READ-1 の中4、`READ-1-files/rd/es.ts`）。値の集め（`collectEmbeddedSensitiveValues`・`collectTrackedEmbeddedSensitiveValues`）は実行の秘密を値に足すが、流れと known の伏せる範囲には効いていない。流れは `ToolActivityDisplay` を通って標準出力へ出る（5.8b）。元帥の決め 4 により、本番は確定・preview・known・ranges でも実行の秘密を伏せる（5.10）。

関門の基準は e626 のままにする。実行の秘密は e626 に無いので、変更前と比べる次元（8.1 の 1〜13）は実行の秘密を空にして流す（今の台と同じ）。実行の秘密は、変更前と比べずに「どの出口にも出ない」を見る次元 14 と、性質 P11 で確かめる。

## 1. M1 族は意図して外したのか

### 結論

見落としである。根拠は次のとおり。

| 見たもの | 書いてあること |
|---|---|
| 試作の台 `tools/redaction-proto/h/cases.ts` | #213 の族は「#213 v2 の読みの例と cases.mts の writes」（180行目〜）と `issue-short`（196行目、`--password=''a'⏎q…⏎<S>⏎`）だけ。M1 の生成器（第3版の台の `min1.mts`、比べの台の `cases-v3.ts:73-84` の `213-i-M1shift`）は無い |
| `tools/redaction-proto/REPORT.md:19-26` | 「変更前より漏らす件数は、どの族も 0 件」と族を並べる。M1 も `\` ⏎ の形も出てこない |
| `REPORT.md:49-61`（分かっている弱み） | M1 の記述は無い |
| コミットの文（e626fcce3..1808528bf の9本） | 本文があるのは 6fe06a5a5 だけで、M1 にも `\` にも触れていない |
| 表 §7 | 「作り直しの設計がこの族を意図して除外しているかは、報告にも設計にも書かれていない」 |

### 何が違うのか（根の原因）

M1 の入力 `password='a\` ⏎ `--password=''a'` ⏎ `<S>'` ⏎ で、2つの読みは引用符の対の取り方が違う。

- **e626 の (a) 新しい読み**の引用の式は `'(?:\\.|[^'\\])*'`（`sensitive-text.ts:37`）。`.` は行の終わり（`\n`・`\r`・U+2028・U+2029）に当たらないので、**`\` の直後が行の終わりのとき、その引用は閉じた値にならない**。1行目の値は `'a\` で行の終わりまでになり、2行目は新しく読まれる。2行目の `--password=` の値は `''a'⏎<S>'`（くっついた語で、最後の引用が改行をまたぐ）になり、`<S>` を伏せる。
- **試作の走査器**は、`\` の後ろを、行の終わりも含めて1文字のエスケープとして読み、引用符の対を文全体で取る（`sensitive-scan.ts:140-200` の `run`・`skipping`・`quotesBefore`）。1行目の `'a\⏎--password='` が閉じた値になり、2行目の `''a` の最初の `'` は1行目の引用を閉じる側に数えられる。外側の引用を数える `quotesBefore` も文の頭から数えるので、2行目の `--password=` の値は `''a'` で止まり（範囲は 26〜30、行の終わりの前）、3行目の `<S>` は鍵の無い語になる。
- 確かめ（`.tmp-design/probe-m1.ts`）：変更前の表示は `password='[REDACTED]⏎--password=[REDACTED]⏎`、試作は `password='[REDACTED]⏎<S>'⏎`。変更前の (b) なぞりと (c) 写しの範囲の経路は、単独ではどちらも `<S>` を出す。**M1 を伏せていたのは e626 の (a) だけ**である。

シェルの文法では、単一引用の中の `\` は文字どおりで、試作の読みのほうが正しい。しかし関門は「変更前より目印を多く出さない」で、文法の正しさではない。

### 意図して外したもう1つの種類（連なり）

`REPORT.md:52-59` は、`sensitive-text.pbt.test.ts` の D1/D2/D3 と composition の性質が新しい反例を出し続けること、それが「凍った旧い実装（e626 が和集合に入れている）が順に置き換えて連ねたときにだけ伏せる形」であること、それを全部まねると旧い実装の順の置き換えを写すことになることを書き、追わなかった。3つの反例を流した（`.tmp-design/probe-chain.ts`）。

| 反例（`REPORT.md:56-58`） | 表示の目印（変更前／試作） | known（変更前／試作） |
|---|---|---|
| `TOKEN=apikey: --password=\" \",<S>token=""--password=<S>a` | 0／**1** | 0／**1** |
| `https://token:p@host\|-uuser:<S>https://proxy-authorization:a@h Authorization: Basic ,"<S>` | 1／1 | 1／1 |
| `session_id: <S>: ⏎TOKEN=apikey: --password=''\|<S>;` | 1／1 | 0／**1** |

1つ目は (b) なぞりだけが伏せる（(c) は出す）。3つ目の known は (d) 合成だけが伏せる。どちらも関門の定義では漏れである。

### 理由は今も成り立つか

「連なりを文法で読むことはできない」は今も正しい。順の置き換えは、前の置き換えの結果の文字列の上で次の式を当てるので、元の文字列の文法には対応しない。**だから本番は連なりを文法でまねず、凍った写しをそのまま和集合に入れる**（2節）。外した理由（試作を小さく保つ）は試作には妥当だったが、本番には当てはまらない。性質から D1/D2/D3 を外すのは「性質の除外」で、この設計はそれをしない。

M1 を外した理由は無い（見落とし）。2節の和集合で、M1 は e626 の (a) が伏せる。

## 2. 全体の形

### 2.1 何をつなぐか

```text
表示の範囲(text)  = 走査器(text).ranges ∪ 凍った e626 の表示の範囲(text)
                     （凍った e626 = (a) e626 の新しい読み ∪ (b) なぞり ∪ (c) 写しの範囲の経路）
known の範囲      = 表示の範囲 ∪ 既知の値の出現 ∪ (d) 凍った合成
流れの確定の範囲  = 窓の上の表示の範囲 ∪ 既知の値の出現（5節）
集める値          = 走査器の値 ∪ 凍った e626 の値の集め
```

- 走査器は試作の `sensitive-scan.ts` の考え方（1回の走査、読み手ごとの引き金、範囲の和集合、値の再出現、RFC 3986 の authority）を本番として書き直したもの（3節）。#212〜#234 の直しは走査器が持つ。
- 凍った e626 は、e626fcce3 の `sensitive-text.ts` の (a) と、すでに凍っている `sensitive-text-legacy.ts`（337062193）、`sensitive-text-legacy-trace.ts`（なぞり）である。e626 から先端までの差（0節の実行の秘密）は凍った側に入れない。

### 2.2 走査器だけでは足りない（測り）

比べの表の乱択は、生成器の誤り（8.2）で異なる入力が組んだ数の約10分の1しか無い。生成器を直して、乱択の3族を流した（`.tmp-design/rig/run-fix.ts`、`results/fix-random-*.json`・`fix-v3-*.json`、IMPLS=base,rewrite,rwU）。#2103 のくじ（直した後 29,976）は試作では流しておらず、2.3 の候補でだけ流した。

| 族（直した後の異なり数） | 表示 | known `{command}` | known `{}` | ranges | 流れ given／行ごと／1文字 | preview（入力×形） |
|---|---:|---:|---:|---:|---|---:|
| 作り直しの台の乱択（20,000） | **22** | **22** | **22** | **22** | **18**／1／**18** | 159 |
| 第3版の台 random-20261128（19,853） | 1 | **6** | 1 | 1 | 3／2／5 | 583 |
| 第3版の台 random-20261129（19,726） | 1 | 3 | **15** | 1 | 2／2／4 | 700 |

- 漏らす形の多くは表の7群に無かった族で、`--proxy-user <S>…`・`--user=<S>…`・`Set-Cookie: "…` の並び（作り直しの台の乱択）、`Authorization: Bearer ⏎"'Authorization: Bearer {"cmd":"<S>…`（第3版の台）などである。
- 表示・ranges の 24 件は、走査器に (b)＋(c) を足すだけで 0 になった（測りの候補 `rwU`）。known と流れは (b)＋(c) では 0 にならない（known は (a) と (d)、流れは確定の範囲と値の集めが要る）。
- 試作の「どの族も 0 件」は、生成器が作った約 10% の入力での数である。走査器だけで関門を通すには、この先も族ごとに読み手を足し続けることになる。表の作り直しの漏れ 83 件の大半が「台に族が無かった」ことから来たのと同じ形である。

### 2.3 和集合の候補で測る

測りの候補 `rwU2`（`.tmp-design/rig/impls.ts`、`.tmp-design/impl/rwi/`、環境変数 `SHADOW=1 NO_PREVIEW_CACHE=1`）：試作の走査器に、凍った e626 の表示の範囲・値の集め・(d) 合成を足し、流れには、確定の範囲と値の集めの和、5.3 の 3（変更前の流れの切る位置）、5.6 の preview の変更前の項を足し、preview のキャッシュを切ったもの。本番のコードではない（5.4 の 3 と `ResumeState` は持たない）。表の7群を、生成器を直した後で、変更前と 8.1 の次元ごとに比べた（`results/fix-*-u5-*.json`、2026-11-29 11:34〜11:44、load average 8〜27）。

| 群（群の中の異なり数） | 1 表示 | 2・3 known | 4・5 ranges | 6〜10 流れ | 11 preview どうし（given／1回／行ごと／1文字） | 12 画面 |
|---|---:|---:|---:|---:|---|---:|
| #2103（35,278） | 0 | 0 | 0 | 0 | 0 | 0 |
| 固定（841） | 0 | 0 | 0 | 0 | 0 | 0 |
| #194（3,755） | 0 | 0 | 0 | 0 | 0 | 0 |
| extra（30） | 0 | 0 | 0 | 0 | 0 | 0 |
| 乱択・作り直しの台（20,000） | 0 | 0 | 0 | 0 | 47／—／18／49 | 0 |
| 第3版の台の族（57,844） | 0 | 0 | 0 | 0 | 下の3族 | 0 |
| 　うち F3b-12pos（19） | 0 | 0 | 0 | 0 | 1／—／3／3 | 0 |
| 　うち random-20261128（19,852） | 0 | 0 | 0 | 0 | 194／70／78／204 | 0 |
| 　うち random-20261129（19,725） | 0 | 0 | 0 | 0 | 229／60／109／276 | 0 |
| issue の変種（69） | 0 | 0 | 0 | 0 | 0 | 0 |

（和は 117,817。群をまたいだ重なりは表 §0 と同じく2回数える。11 の数は「入力×書き方」で、1つの入力で最初に出た write で数える。2.4・8.3 と同じ設定 `LEAN=1` を足して流し直した `results/fix-*-u6-*.json`（11:58〜12:08、load average は始め 6.8・終わり 24）も、どの数も同じだった。）

- 次元 1〜10 と 12 は、どの群でも 0 件である。M1 族（第3版の台の 213-i-M1shift、5,040）も流れを含めて 0 件。
- 11 の残りは、どれも**画面では変更前と同じ数だけ出ている**（12 が 0）。確かめた例（`.tmp-design/probe-pv2.ts`）では、目印は鍵の無いただの文字で、変更前も新しい流れも、画面と最後の出力に同じく1回出す。違いは、その文字が変更前では「確定済みの出力」に、新しい流れでは「保留の preview」に入っていることだけである。たとえば `"<S>Authorization: Bearer ⏎--password ` を1回で書くと、変更前は1行目を確定して `"<S>Authorization: Bearer ⏎` を出し、preview は `--password ` になる。新しい流れは `Bearer ⏎` の値が次の行に来る形（#234）として1行目を保留に持つので、preview に `<S>` が入る。
- 11 を 0 にするには、変更前と同じ所で確定するか、preview で鍵の無い文字まで伏せるかしかない。前者は #234 などの直しをやめることになり、後者は preview の伏せすぎになる。元帥の答え（13 節の前の答え）で、11 は記録に回し、12 と 12' に替えた（8.1）。

### 2.4 伏せすぎ

比べの台の `over.ts`（JSON・echo・daemon の各 100 件、表 §3 と同じ作り方）を、変更前・試作・測りの候補 `rwU2`（2.3、`SHADOW=1 NO_PREVIEW_CACHE=1 LEAN=1 PCAP=1`）と、`rwU2` に 3.5 の規則を足した試作（`.tmp-design/fix1/dfix.ts`、表示の範囲にだけ足した）で流した（2026-11-29 16:25、load average 約 7、`.tmp-design/fix1/over2.ts`）。

前の版の表は測り直した。`over.ts` は乱数の種を実装ごとに戻さず、1つの種を実装の順に使い続けるので、2つ目からの実装は別の入力で測っていた（前の版の表の「後ろの行が全部読める」の分母が実装ごとに違うのはそのため）。写しの `over2.ts` で、種を種ごと（JSON・echo・daemon）に戻してから各実装を流した。変更前の行は前の版と同じ数になった（変更前は最初に流れていたため）。

| 種 | 実装 | 表示で読める | 流れ（行ごと）で読める | 後ろの行が全部読める | 表示の最悪 | 表示で半分未満の入力 |
|---|---|---:|---:|---:|---:|---:|
| JSON | 変更前 | 95.0% | 98.7% | 449/852 | 86.5% | 0/100 |
| | 試作 | 95.0% | 98.5% | 449/852 | 86.5% | 0/100 |
| | `rwU2` | 95.0% | 98.5% | 449/852 | 86.5% | 0/100 |
| | `rwU2`＋3.5 | 94.5% | —（流れには足していない） | — | 85.4% | 0/100 |
| echo | 変更前 | 99.8% | 99.9% | 595/845 | 98.8% | 0/100 |
| | 試作 | 99.8% | 99.8% | 745/845 | 98.8% | 0/100 |
| | `rwU2` | 99.8% | 99.8% | 595/845 | 98.8% | 0/100 |
| | `rwU2`＋3.5 | 99.8% | — | — | 98.8% | 0/100 |
| daemon | 変更前 | 99.8% | 99.8% | 730/830 | 99.2% | 0/100 |
| | 試作 | 99.8% | 99.8% | 730/830 | 99.2% | 0/100 |
| | `rwU2` | 99.8% | 99.8% | 730/830 | 99.2% | 0/100 |
| | `rwU2`＋3.5 | 98.9% | — | — | 94.5% | 0/100 |

この3種では、`rwU2` の伏せすぎは変更前と同じだった。3.5 の規則は、daemon の `request body {"cmd":"login password=\"<S>\""}` の値（`\` を含む）の後の行の頭の語を伏せるので、daemon の表示が 0.9 点下がる（3.5）。

第3版が伏せすぎたのは、第3版の**新しい読み**が広く伏せたためである（表 §3：echo 42.2%）。凍った e626 自体は変更前そのものなので、和集合に入れても伏せすぎは「変更前 ∪ 試作」までしか増えない。

### 2.5 置き場

| ファイル | 中身 | 固定 |
|---|---|---|
| `sensitive-scan.ts`（新） | 走査器（3節）。型 `SensitiveRange`・`ScanResult`・`OpenConstruct` | しない |
| `sensitive-text-e626.ts`（新） | e626fcce3 の `sensitive-text.ts` の (a) と、(b)・(c)・(d) をつなぐ関数（`displayRanges`・`sanitizeTextWithValues` の合成）と値の集め。`export` と import 先だけ変える | **する**（`sensitive-text-legacy.hash.test.ts` に足す） |
| `sensitive-text-legacy.ts`・`sensitive-text-legacy-trace.ts` | 今のまま（`sensitive-text-e626.ts` から使う） | 今のまま |
| `sensitive-text.ts` | 公開の口（`sanitizeSensitiveText`・`sensitiveTextRanges`・`isSensitiveKeyName` ほか）。走査器と凍った e626 をつなぎ、実行の秘密を伏せる | しない |
| `sensitive-value.ts` | known の口と `BoundedSensitiveValues` | しない |
| `sensitive-stream.ts` | 流れの核（`SensitiveTextStream`、確定を {text, ranges} で返す）と redactor（5節） | しない |

`sensitive-text-legacy-copy.md` の表に `sensitive-text-e626.ts` を足し、「直してよい場合」の決まりを同じく当てる。

## 3. 走査器（新しい読み）

試作の `sensitive-scan.ts`（1,241行）を写すのではなく、次の型と不変条件から書き直す。読み手の中身（どの形を値と読むか）は試作の REPORT.md:7-17 と同じで、ここでは型と約束と、試作から変える点を書く。

### 3.1 型

```ts
interface SensitiveRange { readonly start: number; readonly end: number }   // 元の文字列の上、半開区間

/** 読み手が見つけた1つの値。範囲と値は同じものから作る（3.2 の S2）。 */
interface Finding {
  readonly span: SensitiveRange;      // 構文の頭（鍵・スキーム・Bearer）から、伏せた所の終わりまで
  readonly hidden: SensitiveRange;    // 伏せる範囲
  readonly raw: string;               // text.slice(hidden.start, hidden.end)（引用符を含む生の値）
  readonly next?: SensitiveRange;     // 3.5 の次の語：伏せるが、値（raw の派生）には入れない
}

/** 文の終わりでまだ値を待っている構文（流れのため）。 */
interface OpenConstruct {
  readonly start: number;             // 構文の頭
  readonly valueStart: number;        // 今の値の区切りの頭（値がまだなら文の終わり）
  readonly resume: ResumeState;       // valueStart から読み直すための、走査器の状態（5.4）
  readonly closer: CloserKind;        // この構文を終えうる文字の種類（5.4）
}

/**
 * 走査器が valueStart で持っていた状態。読み手の種類、引用の種類、`\` の連なりの偶奇に加えて、
 * その読み手が値の外から参照した文脈（外側の引用の偶奇 `quotesBefore`、JSON の `\"` の深さ、
 * 文の頭からの区切り）を持つ。流れの外には中身を見せない。
 */
type ResumeState = { readonly __brand: 'ResumeState' };

type CloserKind =
  | { readonly kind: 'quote'; readonly quote: '"' | "'" | '\\"' }  // 閉じの引用符（`\` の連なりの偶奇で決める）
  | { readonly kind: 'any' };                                        // どの文字でも変わりうる（鍵の後の値の頭待ちなど）

interface ScanResult {
  readonly findings: readonly Finding[];
  readonly ranges: readonly SensitiveRange[];   // findings の hidden ∪ next（3.5）∪ 再出現（3.2 の S3）
  readonly values: ReadonlySet<string>;          // findings の raw から派生した値（3.3）
  readonly open: OpenConstruct | undefined;      // prefix モードのとき、いちばん早い開いた構文
}

function scanSensitiveText(text: string, options?: { prefix?: boolean; from?: ResumeState }): ScanResult;
```

試作との違い：

- 試作は `ranges`・`values`・`spans` を読み手ごとに別々に足していた。そのため F7（`{"cmd":"x --token "<S>""}`）で、範囲は `<S>` を伏せるのに、値は `"<S>""}` と `<S>}` しか集めず（`.tmp-design/probe-f7.ts`）、known と流れが次の行の `<S>` を出した。本番は `Finding` を1つの真実にして、範囲と値をそこから作る。
- 試作の `closers` は文字の集合（`'"'` など）で、`\` でエスケープされた引用符も閉じの候補に数えた。本番は `CloserKind` にして、閉じるかどうかを読み手と同じ規則で決める。
- 試作の `resume` は短い頭の文字列（`password=''"` など）で、強制の切りの後の carry に使っていた。文字列では、読み手が値の外から見ていた文脈（外側の引用の偶奇）が落ちる（5.4 の測り）。本番は `ResumeState` にする。

### 3.2 不変条件（PBT で確かめる）

- S1（読むほど伏せる）：どの読み手も、ほかの読み手の範囲を削らない・飛ばさない。`ranges` は各読み手の範囲の和集合である。
- S2（範囲と値は同じものから）：各 `Finding` について、`raw` から派生した値（3.3）のうち4文字以上のものは `values` に入る。逆に、`values` の値はどれも、ある `Finding` の `raw` から派生したものである。
- S3（再出現）：`values` の4文字以上の値は、文の中のどこに出ても `ranges` に入る（#214）。
- S4（span は hidden を含む）：`span.start <= hidden.start` かつ `hidden.end <= span.end`。
- S5（prefix の open）：`prefix: true` のとき、`open` があれば `open.start` はどの「終わりに届いた構文」の頭よりも前か同じで、`text.slice(0, open.start)` を prefix モードで読んだ `ranges` は、`text` の `ranges` の部分集合である（開いた構文の前の確定は、後ろの文字で変わらない）。
- S6（線形）：1回の走査は文の長さに線形。256 字を超える値の再出現は KMP、それ以下は Aho–Corasick（試作と同じ）。
- S7（読み直しの約束）：prefix モードの `open` があるとき、`scanSensitiveText(text.slice(open.valueStart) + 続き, { prefix: true, from: open.resume })` の範囲・`open`・span を `open.valueStart` だけずらしたものは、`scanSensitiveText(text + 続き, { prefix: true })` の `open.valueStart` から後ろと同じである（どの続きでも）。5.4 はこれに頼る。PBT の P8。

### 3.3 値の派生（試作から変える点）

試作の派生（Bearer/Basic を外した値、`:` の後ろ、cookie を分けた値、行ごと、鍵の間の値、REPORT.md:13）に、次の1つを足す。

- **くっついた語の各引用の中身**：`raw` がくっついた語（`"<S>""}`、`''a'"b`）のとき、各引用の中身（引用符を外したもの）を、それぞれ値にする（F7 の直し）。

### 3.4 読み手で変える点

| 形 | 試作 | 本番 | 理由 |
|---|---|---|---|
| `Authorization: Bearer abc`（`Digest`・`Basic` も） | `Authorization: [REDACTED]`（方式の語も伏せる） | `Authorization: Bearer [REDACTED]`（変更前と同じく方式の語を見せる） | 方式の語は秘密ではない。`manager-turn-failure-notification.test.ts` の 50 件と `session-compaction.test.ts` の 1 件（試験の文字列 `…api_key=top-secret and Authorization: Bearer sk-secret123456` で、変更前 `Authorization: Bearer [REDACTED]`、試作 `Authorization: [REDACTED]`。`.tmp-design/probe-sc.ts`）は、この形の違いだけで赤になっていた（10節） |
| #231 コマンドの無い `tool -p <S>` | 出す（`-p` は mysql などの後ろだけ） | 伏せる。ただし値が数字と `:` だけ（ポート）、`/`・`./`・`../`・`~` で始まるか `/` を含む（パス）、または前のコマンドが `-p` を別の意味で使う既知のもの（`mkdir`・`cp`・`install`・`docker`/`podman` の `run`/`exec`/`create`・`ssh`・`kubectl`・`pytest`・`npm`/`npx`/`pnpm`・`git`・`tar`・`unzip`・`grep`）のときは伏せない | 秘密の向きに倒す。伏せすぎは 8.4 の伏せすぎの測りで見る |
| #213 J-6 `…password=\"a\""}⏎<S>⏎`（閉じない） | 出す（`"` を外側の JSON の文字列の閉じと読む） | 閉じた値の閉じの直後にくっついた引用符で、**文の終わりまで同じ種類の引用符が来ない**ときだけ、そこから文の終わりまでを伏せる。同じ種類の引用符が後ろに来るときは今のまま（外側の閉じ） | 変更前も出す形（変更前から）。daemon の行は次の行に `"` があるのがふつうで、そのときは伏せすぎない。流れでは、この構文を `closer: quote '"'` の開いた構文として保留する（5.3） |
| M1 | 出す | 走査器は今の対の取り方のまま。凍った e626 の (a) が伏せる | 1節。走査器を e626 の引用の規則に寄せると、シェルの正しい読みで伏せていた形（`password='a\⏎b' S` の `b`）を出す |
| #194 D 族（`\` を含む値の次の語） | 出す | 伏せる（3.5） | 元帥の決め 2。変更前の伏せの関数も出す形（変更前から） |

### 3.5 D 族：`\` を含む値の次の語（元帥の決め 2）

**何が残っていたか。** #194 の D 族（比べの台の `cases-rw-fix.ts:469` の `families194` の D、3,120 入力。第3版の台の `194-v16-2-D` は同じ生成器）は、鍵の値の終わりか途中に `\` と引用符を置き、その後に目印を置く：`--password=''v…（10KB）\` ⏎ ` <S> end"` ⏎ `after` ⏎。READ-1 の重2 のとおり、変更前の伏せの関数（上限なし）も ` <S> end"` を出している。表示の上限（compact の 1,024 バイト）が、変更前の表示でたまたま1行目ごと落としていただけである。

値の長さは表示の結果を変えない（`.tmp-design/fix1/dshape.ts`、値の終わりと途中の両方の位置で、値 20 字と 10,010 字が同じ数）ので、値を 30 字にして D の 3,120 形を表示に通した（`.tmp-design/fix1/dshape2.ts`）。

| 表示 | 形の数 |
|---|---:|
| 変更前も候補 `rwU2` も伏せる | 1,192 |
| 変更前は出す、候補は伏せる（走査器が直す） | 1,376 |
| 変更前も候補も出す | **552** |
| 　うち 3.5 の規則で伏せる | 552 |

**なぜ読めないか。** 552 形の多くは、シェルの文法では目印が別の語である（`\`⏎ の後に空白、閉じた引用の後に空白、値の途中の `\'\'` の後の空白）。ただし値の中の `\` は、どの段のエスケープで読むか（シェル、JSON の文字列の中、JSON の文字列の中の JSON）で意味が変わる。daemon の行では `\\` が元の `\` で、`\"` が元の `"` である。そのため、`\` を含む値の終わりを、見た目の文字だけからは決められない。今の走査器も凍った e626 も、見た目の段で1つの終わりを選ぶので、別の段で読めば値の続きになる語を出す。3.4 の #231 と同じく、秘密の向きに倒す。

**規則（走査器の読み手に足す）。** 鍵の値の Finding の**語**（`hidden.start` から、`hidden.end` 以後の最初の空白か行の終わりまで。値の後ろにくっついた閉じの引用符や `}` を含み、伏せた値が行をまたぐときはその行の終わりも含む）が `\` を1つでも含むとき、その後ろの**次の語**も値とする。

- 語と次の語の間に置いてよいのは、空白・タブと、行の終わり1つ（直前の `\` を含む。`\r\n` は1つと数える）と、その後の空白・タブだけ。行の終わりが2つ続いたら、次の語は無い。
- 次の語は、次の空白か行の終わりまで。頭が引用符なら、その引用を値として読む（閉じなければ、3.4 の閉じない引用と同じく扱う）。
- 次の語は、位置だけを伏せる。値としては集めない：Finding に `next?: SensitiveRange`（伏せるが `raw` の派生に入れない範囲）を持たせ、`ranges` には入れ、`values` と `sensitiveValues`（5.7）には入れない。次の語を値にすると、S3 の再出現で文の中のその語を全部伏せる。daemon の例では次の語が各行の頭の `response` なので、続く行の頭を全部伏せることになる。間の空白と行の終わり、値の語の残り（`\""}` など）は伏せない（行の形を変えない）。
- 引き金は走査器の Finding だけで決める（凍った e626 の範囲は見ない）。試作で、引き金を走査器（試作の `sensitiveTextRanges`）の範囲だけから取っても、和集合の範囲から取っても、D の 552 形と下の表の R1 の 2,323 入力を同じく伏せた（`DFIX_SRC=scanner`）。
- 引き金を「値の語の末尾が `\` と引用符の並び」に狭めると、552 形のうち 268 形しか伏せない。値の途中に `\` がある形（D の `m` の位置：`''v…\'\'v… <S>`）が残るので、狭めない。

**流れ。** 値の語が `\` を含んで終わってから次の語が終わるまでは、走査器の開いた構文（`OpenConstruct`、`closer: { kind: 'any' }`）である。

- 5.3 の 1 により、その間の改行（1つ目の行の終わり）では切らない。例の `…\`⏎ は、次の write の ` <S> end"` が来るまで保留する。
- 5.5 の強制の切り（例の1つ目の write は 10KB）では、`ResumeState` に「`\` を含む値の後で、次の語を待っている」と「行の終わりを1つ越えたか」を持つ。強制の切りの後の窓は、この状態から読むので、次の語を伏せる。
- 5.4 の 2（閉じの文字が来るまで読まない）は `closer.kind === 'quote'` だけに効くので、この構文では読みを省かない。
- 5.6 の preview は「開いた構文の値の頭から文の終わりまで」の項で、次の語を待つ間の末尾を伏せる。
- Quint：`NEXT_WORD`（走査器の読みのモードに「`\` を含むむき出しの値」「その後、次の語を待つ」「行の終わりを越えて待つ」「次の語の中」の4つを足す）と、保留がこの続きの中の改行で切ってしまう版 `nextWordNoHold`（`noLeak` に違反する）。7節。

**同じ根の族（READ-1 の 12' の一覧 2,894 入力を、根で分けた）。** 一覧の各入力を、上限なしの表示（変更前・候補・候補＋3.5 の試作）に通した（`.tmp-design/fix1/classify12b.ts`。試作は表示の範囲にだけ足したもの）。

| 根 | 中身 | 族（一覧の中の入力の数） | 3.5 で表示が伏せるか |
|---|---|---|---|
| R1 `\` を含む値の次の語（D の根） | 変更前の伏せの関数も候補も目印を出す。目印は、`\` を含む値の次の語 | 194-D 486、194-v16-2-D 486、194-v16-3-A 1,288、213-i-M1shift 60（`password=\"a\`⏎`"`⏎`<S>`）、194-E 1、F3b-12pos 1、random-20261129 1 | **伏せる**（2,323 入力の全部） |
| R1' 閉じた値の次の語（`\` なし） | 194-v16-3-A の、値にも続きにも `\` が無い形（`--password=''v…''`＋` <S> end`） | 194-v16-3-A 56 | 伏せない（残る形、#267）。どの段で読んでも別の語で、伏せるには「秘密の値の次の語をいつも伏せる」が要る（伏せすぎ） |
| R2 長い値の一部の再出現 | 目印が長い値の一部として伏せられ、後の行に目印だけが出る（`token=\"a v… token=v…:<S>"`⏎`after <S>`） | 194-C 46、194-v16-3-C 46 | 伏せない（残る形、#267。#266 の次に直す）。値は `a v… :<S>` 全体で、目印だけの再出現は値の再出現（S3）に当たらない。変更前も出す |
| R3 鍵の無い目印 | 目印が鍵の後ろにも構文の中にも無い（`AKIA<S>git@…`、`glpat-<S>;`、F3-escape の3行後の `<S>`） | random-rw-seed 282、F3-escape 16、第3版の乱択 8 | 伏せない（残る形、#267。issue の中で、規則で見分けられるもの（`AKIA`・`glpat-` などの接頭辞の後の短い値）と見分けられないものに分ける）。変更前も出す |
| R4 表示は伏せる、変更前の流れは出す | 上限なしの表示は変更前も候補も伏せる。変更前の流れ（後ろの文字を知らずに確定する、5.9 の注）が出す | 194-D 36、194-v16-2-D 36、213-i-M1shift 4、F3b-12pos 1 | 表示はもともと伏せる。流れは S-leak（変更前の流れと比べる）の範囲で、変更前と同じく出す（残る形、#267） |
| — 候補が表示で直したもの | 変更前の表示は出す、候補の表示は伏せる。12' で出たのは、候補の流れが変更前の流れと同じく出すため | 194-C 20、194-v16-3-C 20 | — |

元帥の答え（13 節）：R1 をこの作り直しで直す。R1'・R2・R3・R4 は別の issue（https://github.com/j5ik2o/takt/issues/267）で、作り直しのすぐ後に直す。それまでは「残る形」（8.1）として、関門の台に「変更前と同じく出す」で記録し、退行を防ぐ。

和は 2,894（READ-1 の一覧の全部。2,889 件の「上限の押し出し」と5件の「2回書き」を含む）。R1 の 2,323 入力は、3.5 の後、上限なしの表示が目印を伏せる。ただし (1) の数え方（8.1 の 12' の記録）は本番の上限のまま流れで数えるので、何件減るかは、本番の形で全入力を流して測る（8.1）。伏せる量が増えると行が短くなり、上限の押し出しが別の入力で新しく起きうるので、一覧の 2,894 入力だけを流し直した数では足りない。

**伏せすぎ。** 試作は次の語を位置だけ伏せる（値として集めない、上の規則と同じ）。2.4 の `over.ts`（種を直したもの）で、表示の読める割合は JSON 95.0%→94.5%、daemon 99.8%→98.9%（最悪 99.2%→94.5%）、echo は変わらない。daemon で下がるのは、`request body {"cmd":"login password=\"<S>\""}` の値の語（`\"<S>\""}`）が `\` を含むので、次の行の頭の語（`response`）を伏せるためである。試作は値の終わりから次の語の終わりまでを1つの範囲で伏せる（値の語の残りと行の終わりも伏せる）ので、この数は本番の形（次の語だけを伏せる）より多く伏せた側の数である。8.4 の `-p` の 50 行は `\` を含まないので変わらない。本番の PR で 8.4 の測りに 3.5 の行を足す。

## 4. 表示・known・ranges

```ts
export function sanitizeSensitiveText(text: string, executionSecrets: readonly string[] = getExecutionSecrets()): string {
  if (!text) return text;
  return redactExecutionSecrets(maskSensitiveRanges(text, displayRanges(text)), executionSecrets);
}
function displayRanges(text: string): SensitiveRange[] {
  return [...scanSensitiveText(text).ranges, ...e626.displayRanges(text)];
}
export function sensitiveTextRanges(text: string, values: ReadonlySet<string>): SensitiveRange[] {
  return [...displayRanges(text), ...knownValueRanges(text, values), ...executionSecretRanges(text, getExecutionSecrets())];
}
export function sanitizeSensitiveTextWithKnownValues(text: string, source: unknown): string {
  const values = collectSensitiveStringValues(source);           // 走査器の値 ∪ 凍った e626 の集め
  return maskSensitiveRanges(text, [...sensitiveTextRanges(text, values.all), ...e626.composedRanges(text, values.legacy)]);
}
```

`executionSecretRanges` は 5.10。表示の口は今と同じく `redactExecutionSecrets` を伏せた後に当てる（今の振る舞いを変えない）。

- `e626.displayRanges` は e626 の `displayRanges(text, legacySequentialRanges(text, []).ranges)` そのもの、`e626.composedRanges` は e626 の `sanitizeTextWithValues` の (d) 合成（`DISPLAYED_TWICE`）。
- `knownValueRanges` は試作の `knownValueRanges`（長い値はどこでも、4文字未満は語として）。e626 の `knownValueOccurrences` と同じ規則であることを PBT で確かめる（9節 P5）。
- 不変条件 D1（作りの上で成り立つ）：どの文字列でも、表示・ranges・known が伏せる位置は、e626 の同じ関数が伏せる位置を含む。

## 5. 流れ

### 5.1 状態

```ts
class SensitiveTextStream {
  readonly sensitiveValues: BoundedSensitiveValues;   // 渡された値 ∪ 流れの中で見つけた値（5.7）
  private carry: string;           // 強制の切りの後、凍った e626 の読みのためだけに窓の頭に置く確定済みの文字列（shadow の窓より前の部分、5.5）
  private pending: string;         // まだ確定していない文字列
  private open: OpenConstruct | undefined;  // 最後に読んだときの、いちばん早い開いた構文（走査器の読み）
  private scanned: number;         // 最後に読んだときの pending の長さ（5.4）
  private start: ResumeState | undefined;  // 強制の切りの後、窓の頭で走査器が持つ状態（5.5）
  private endsRedacted: boolean;   // 直前の確定が [REDACTED] で終わったか（続きの値は印を1つにする）
  private shadow: FrozenShadow;     // 変更前の流れなら、まだ保留している区間（5.3 の 3、5.6）
}

/** 変更前（337062193）の流れの保留の写し。書いた文字列の上の絶対位置で持つ。 */
interface FrozenShadow {
  start: number;                   // 変更前の流れなら保留の頭になる位置
  text: string;                    // 書いた文字列の [start, 終わり)
  cuts: Set<number>;               // 変更前の流れが切る位置（この流れの保留の頭より後ろだけ持つ）
}
type SensitiveTextCommit = { readonly text: string; readonly ranges: readonly SensitiveRange[] };
```

窓は `carry + pending`。carry と `start` は強制の切りの後だけ空でない（5.5）。carry は凍った e626 の読みのための文脈（e626 の読みには `ResumeState` が無い）で、変更前の流れがその時点で持っている保留（`shadow.text`）のうち、窓より前の部分である。走査器は carry を読まず、`start` から読む。

### 5.2 遷移

| 操作 | すること |
|---|---|
| `write(text, source, substringValues?)` | 値を集め、`pending += text`。5.4 で読み直しを省けるなら空の確定を返す。省けなければ窓を読み、切れる所（5.3）まで確定する。切れる所が無く、`pending` が `MAX_PENDING`（10,000）を超えたら強制の切り（5.5） |
| `flush(source, substringValues?)` | 窓の全部を、文の終わりが来たものとして読み、確定する。状態を空に戻す |
| `preview(source)` | 確定の状態は変えない（5.6 の、凍った読みを最後に読み直した長さ `L` だけを覚える）。`pending` を 5.6 の範囲で伏せ、8KiB に切って返す |

確定の伏せの範囲は、窓の上の `表示の範囲(窓) ∪ 既知の値の出現(窓) ∪ substringValues の出現 ∪ 実行の秘密の出現(窓)`（5.10）を、確定する区間に切ったもの。強制の切りと flush では、既知の値と実行の秘密の、窓の末尾で切れた接頭辞も伏せる（試作の `knownValuePrefixAtEnd`）。

### 5.3 切れる所（保留）

切れる所は、窓の改行の直後 `c` のうち、次をすべて満たす最も後ろのもの。

1. 走査器の prefix モードの `open` より前（`c <= open.start`）
2. 走査器のどの `Finding.span` の内側でもない
3. **変更前の流れもそこで切る**：`c` の絶対位置が `shadow.cuts` に入っている
4. 既知の値・`substringValues`・実行の秘密（5.10）のうち行の終わりを含むものについて、窓の末尾がその値の接頭辞で、その接頭辞の頭が `c` より前なら、`c` で切らない（値が切れる所をまたいで後の write に続くと、どちらの窓でも出現にならない）

3.5 の続き（`\` を含む値の後で次の語を待つ間）は、走査器の開いた構文なので 1 で切らない。

3 が新しい。2つの読みは引用符の対の取り方が違う（1節）ので、走査器から見て閉じた改行でも、e626 の読みでは値の途中のことがある。M1 の2行目の改行がそれで、走査器だけで切ると3行目が新しい窓で読まれ、e626 の (a) の「2行目の値が3行目へ続く」読みを失う。Quint の `holdNewOnly` がこの形で `noLeak` に違反する（7節）。

`shadow` の進め方：write のたびに、新しい文字の中の改行ごとに、337062193 の保留の判断（`pendingSensitiveValueRanges`、5つの続き `''`・`"`・`'`・`\"`・`@` を足して読む）を `shadow.text` のその改行までに当て、閉じていれば、その改行の後ろを `cuts` に足して `start` をそこへ進める。`shadow.text` が `MAX_PENDING` を超えたら、変更前の強制の切りと同じく `start` を終わりへ進める。flush で空に戻す。これは変更前の `SensitiveTextStreamBuffer.write` の保留の判断を、改行1つにつき1回にしたものである（変更前は write のたびに `pending` の改行を頭から全部調べ直した。同じ判断は前の文字だけで決まるので、新しい改行だけを調べれば同じ位置が出る）。1回は `shadow.text` の長さに線形で、`shadow.text` は `MAX_PENDING` で止まる。

測りの候補で、はじめは 3 を「凍った guard が `窓[0, c)` で閉じている」と書いた。M1 の族は 0 件になったが、窓の頭と変更前の保留の頭がずれる形で preview の比べ（8.1 の 11）が合わず、guard を窓の全体に何度も当てるので遅くなる。変更前の流れの切る位置そのものを持つ形に替えた。

### 5.4 読み直しを減らす（gHeadJson の直し）

**今の形。** 試作は write のたびに窓（carry＋pending）の全体を読み直す。省くのは、(a) 新しい文字に改行が無いとき、(b) 最後の読みに開いた構文があり、新しい文字にその閉じの文字（文字の集合）が無いとき、の2つだけである（`sensitive-rewrite-stream.ts:77-84`）。

**gHeadJson で何が起きているか。** `--password=''v\'⏎` の後に `{"x":"it\'s"} q…⏎` の行が続く形で、走査器は `--password=` の値を、行をまたぐくっついた語として読み、文の終わりまで開いたままにする（`.tmp-design/probe-gh.ts`：`open.start = 0`、`closers = '"'`、範囲は 11 から文の終わりまで）。どの行にもエスケープされていない `"` があるので (b) が効かず、毎行で窓の全体を読み直す。切れる所は無いので、窓は強制の切りの 10,000 字まで育つ。測ると、入力の1文字あたり 49.7 回読み（preview つきで 98.3〜102.2 回）、ほかの形は 2.0 回だった（`.tmp-design/probe-perf.ts`）。256KiB で変更前の 7.07 倍（preview つきで 14.00 倍）はこの読み直しの数で説明が付く。閉じの判定を「`\` の連なりの偶奇で決める」に正しくしても、この形の `"` は本当に閉じの候補なので、読み直しは減らない。

**本番の形。** write のたびに、次の順で決める。どれも走査器の `open` だけで決める。走査器が開いた構文を持つ間は 5.3 の 1 で切れる所が無いので、`shadow`（5.3 の 3）がどこで切っても確定は変わらない。`shadow` は 5.3 の 3 のとおり、読み直しを省いた write でも改行ごとに進める。

1. 新しい文字に改行が無く、`pending` が `MAX_PENDING` 以下なら、読まない（試作と同じ。改行が無ければ新しい切れる所は生まれない）。
2. 最後の読みの `open` があり、`open.closer.kind === 'quote'` で、`pending` の `scanned` から後ろに**その引用を閉じうる文字**が無く、`pending` が `MAX_PENDING` 以下なら、読まない（#233 の形）。閉じうる文字は次のどれか。
   - その種類の引用符で、直前の `\` の連なり（`pending` の中で数え、新しい文字の頭より前にさかのぼってよい）が偶数個のもの。`\"` の引用（JSON の中の JSON）は、連なりを4で割った余りで決める（試作の `jsonClose` と同じ規則）
3. 最後の読みの `open` があるなら、**`open.valueStart` から後ろだけを、`open.resume` から読む**（S7）。その読みでも同じ構文が開いたまま（読みの `open.start` が頭）なら、窓の全体は読まない。`open` を、ずらした新しい読みの `open` に替え、`scanned` を進める。
4. それ以外は窓の全体を読み、5.3 で切れる所を探す。

3 が正しい理由：同じ構文が `open.start` から開いたままなら、窓の全体の読みでも、いちばん早い開いた構文の頭は `open.start` 以前にある（S5：開いた構文の前の読みは後ろの文字で変わらない）。新しい改行はどれも `open.start` より後ろなので、5.3 の 1 で切れる所にならない。`open.start` より前の改行は前の読みで調べ済みで、5.3 の 2・3 の判断も前の文字だけで決まるので変わらない。

探すのは `scanned` から（最後に読んだ所から）で、最後の write の頭からではない。1 で改行の無い write を読まずに通すので、閉じの引用符がその write で来ていることがある。Quint のモデルを書いているときに、最後の write の頭から探す形がこの反例（`fromLastWrite`）で落ちた。試作の `scannedLength` は正しく持っている。

**試作の `resume` の文字列ではだめな理由（測り）。** 3 を、試作の `resume`（文字列）を頭に付けて読む形で測りの写しに入れた（`.tmp-design/impl/rwi/`、`INCR=1`）。gHeadJson は入力の1文字あたり 49.7 回から 3.0 回になり、出力も同じだった。ところが daemonEsc（`request body {"cmd":"login token=\"a⏎` の後に `it\'s \"q\" q…⏎`）では出力が変わった（73,383 字から 6,151 字、伏せが増える向き）。走査器はその値を、構文の前の外側の引用の偶奇（`quotesBefore`）も見て読むので、`token=\"` のような短い頭からは同じ状態にならない。本番の `ResumeState` は、この文脈を持つ（3.1）。S7 は PBT の P8 で、どの割り方でも「3 で省いた流れ」と「毎回窓の全体を読む流れ」が同じ出力になることで確かめる。

preview も同じにする。preview のたびに窓の全体を読まず、確定前の区間のうち `open.valueStart` より前は前回の伏せをそのまま使い、後ろだけを `open.resume` から読む。

不変条件 S-skip：1〜3 で読まなくても、確定の文字列と `pending` は、毎回窓の全体を読んだときと同じ（Quint `skipSound`、PBT P8）。

### 5.5 強制の切り

`pending` が `MAX_PENDING` を超え、切れる所が無いときは試作と同じ。

- 開いた構文が末尾近く（窓の後ろ半分）にあるなら、その頭の前までを確定し、構文は保留に残す。
- 長い開いた構文なら、窓を全部伏せて確定し、走査器は `open.resume` を `start` にして続きを読む（#215・#232・#234）。続きは同じ値として読まれる。試作は短い頭の文字列と末尾の `\` の連なりを carry にしていた。`ResumeState` は `\` の偶奇を持つので、本番では要らない。
- 何も開いていなければ、最後の語を保留に残す。

和集合のため、強制で確定する区間の範囲にも凍った e626 の表示の範囲を足す。

**強制の切りの後の、凍った e626 の読み（この版で直した）。** 凍った e626 の読みには `ResumeState` が無い。前の版は、強制の切りの後の窓の頭に確定済みの 256 字を carry として置き、e626 の読みはその carry から読み直すとしていた。これでは、e626 の読みだけが開いていた値（M1 の2行目の後など）は、carry の 256 字より前に頭があれば、切りの後で文脈を失う。READ-1 の中1 は、Quint で走査器だけを引き継ぐ版（凍った読みは切りの後を何の文脈も無く読む）が `noLeak` に違反することを示した（`--seed=0x8581`、書いた記号 `K N Q E N E N Q K N N V Q`）。

本番は、carry を `shadow` から取る。強制の切りで確定した位置を `X` とすると、carry は書いた文字列の `[shadow.start, X)` である。`shadow.start` は、変更前の流れがその時点で持っている保留の頭なので、切りの後の窓の凍った読みは、変更前の流れが同じ所を読むときと同じ文脈から読む。

- `shadow.start <= X` はいつも成り立つ（変更前の流れは、書いた所より後ろでは切らない）。変更前の流れも同じ所で切っていれば carry は空になる。
- carry の長さは `shadow.text` の長さで、`MAX_PENDING` ＋ 最後の write の長さで止まる（5.3 の 3：`shadow.text` が `MAX_PENDING` を超えたら、変更前の強制の切りと同じく `shadow.start` を進める）。
- carry の中の範囲は確定しない（確定済み）。carry は、凍った読みの文脈と、窓の頭で開いている値の続きを伏せるためだけに読む。
- 変更前の流れ自身が強制の切りをした所から先は、変更前の流れも文脈を失う。そこから先は変更前と同じ読みなので、関門（変更前の流れと比べる）では漏れにならない。モデルの `noLeak`（書いた全体の表示と比べる）には、この点を入れていない（7節 (d)）。

Quint の対応：`RESUME_PREV = true`（強制の切りで凍った読みの状態も引き継ぐ）がこの形である。モデルの凍った読みは、位置 i の状態が i までの記号で決まり、値の外で状態が戻るので、「変更前の保留の頭から読む」と「強制の切りで状態を引き継ぐ」は、変更前の流れが強制の切りをしない限り同じ状態になる。READ-1 の版は `resumeNewOnly`（`RESUME_PREV = false`）として残し、`noLeak` に違反することを確かめた（7節）。

速さ：凍った読みの窓は、強制の切りの後だけ最大で `MAX_PENDING` だけ長くなる（読む量は高々2倍）。8.3 の速さの門は変えず、本番の形で測り直す。

3.5 の続き（`\` を含む値の後で次の語を待つ間）で強制の切りが来たときは、走査器の `ResumeState` が「次の語を待っている」「行の終わりを1つ越えたか」を持つ（3.5）。

### 5.6 preview

**不変条件 S-preview**：どの write の後でも、preview が見せる `pending` の文字は、その時点で flush したら確定の出力でも見せる文字である。言いかえると、`preview の伏せる位置 ⊇ 今 flush したときの確定の伏せる位置`（`pending` の上で）。Quint の `previewCovers`、PBT の P7。

これを作りで満たすため、preview の範囲を次の和にする。

```text
preview の範囲 = 今 flush したときの範囲（5.2 の flush と同じ計算、窓の上）
              ∪ prefix モードの走査器の、開いた構文の値の頭から文の終わりまで
              ∪ 既知の値の、文の終わりで切れた接頭辞
              ∪ 変更前の preview（337062193 の SensitiveTextStreamBuffer.preview と同じ計算：その文字列で値を集めて伏せ、
                5つの続きで開く値を文の終わりまで伏せる）を shadow.text の上で読み、pending に切ったもの
```

最後の項は、変更前の preview が「変更前の保留」の上で伏せていた形を伏せるためである。変更前の流れは、確定の位置が新しい流れと違う（変更前のほうが早く確定することも、遅く確定することもある）。

- outer-quotes の `echo 'password: ' "x` ⏎ `<S>` では、変更前は1行目を保留に持ち、preview は `'password: '` を引用の鍵と読んで `"x⏎<S>` を伏せる（変更前自身の flush は `<S>` を出す）。新しい流れは1行目を確定済みにしているので、`pending` の `<S>` だけを読んでも伏せない。`shadow.text` は1行目から始まるので、変更前と同じく伏せる。
- 乱択の `b c<S> b cpassword="<S>…` を1文字ずつ書くと、変更前の preview は、開いた引用の中の値が4文字（`Zq24`）になった時点でそれを値として集め、前の `<S>` の頭の4文字も伏せる。preview の中で値を集めるので、shadow の上で同じ計算をしないと合わない。

試作の preview のキャッシュ（開いた引用の中で、閉じの文字が来ないあいだは前の結果を使う）は**やめる**。上の乱択の形で、閉じの文字が来なくても、集まる値が増えて前の文字の伏せが変わるからである（測りの候補で、キャッシュを切ると2件とも消えた）。**preview の重さの上限。** 1つ目の項（今 flush したときの範囲）には凍った e626 の表示が入るので、そのまま書くと preview のたびに窓の全体を凍った読みで読む。保留が長い形では、write ごとの preview が窓の長さに比例する。測りの候補では、256KiB を行ごとに書いて毎回 preview すると、gHeadJson で変更前の 16.79 倍、#233 の形で 9,389ms（preview なしは 382ms）になった（8.3）。本番は次のとおり上限を置く。

- 走査器の側は 5.4 の 3 と同じく、`open.valueStart` から後ろだけを `open.resume` から読む。
- 変更前の preview の項は `shadow.text` だけを読む（変更前の preview が読んでいた区間と同じ長さ）。
- 凍った e626 の表示（1つ目の項のうち凍った側）は、前に読んだときの `pending` の長さ `L` を覚え、`pending` が 1,024 字以下か、`2 × L` 以上に育ったときだけ窓の全体を読み直す（比 2。前の版の 1.25 から変えた。下の「比 2」）。**読み直さない preview は、`pending` の全部を伏せる**（`[REDACTED]` だけを返す）。前の読みの範囲を使い回して末尾だけを伏せる形は採らない。新しい末尾で値が4文字に育つと、その値の前の出現まで伏せが変わる（5.6 の乱択の例）ので、使い回した前の範囲では S-preview が破れる。全部を伏せれば S-preview は保たれる。読み直しは等比で間が開くので、凍った読みの仕事は窓1つにつき窓の長さの定数倍で止まる。
- 代わりに、保留が 1,024 字を超えている間は、preview が読み直さない回に何も見せない。保留が長いのは、開いた構文の中にいるとき（その中身はもともと伏せる）か、`shadow` が開いたまま走査器も切らないときである。preview だけの伏せすぎで、確定の出力は変わらない。

**比 2（元帥の決め 3）。** 比を `r` にすると、1つの窓（強制の切りまで 10,000 字）で凍った読みが読む量の和は `L × 1/(1 − 1/r)` で、`r = 1.25` では窓の長さの約5倍、`r = 2` では約2倍である。gHeadJson は開いた値が強制の切りまで続くので、毎窓これを払う（READ-1 の重3）。比を大きくすると、読み直さない回（`pending` の全部を伏せる回）が増えるだけで、preview の伏せは強まる向きにしか変わらない。伏せを弱める形ではない。

測り（`rwU2` に `INCR=1`、`SHADOW=1 NO_PREVIEW_CACHE=1 LEAN=1 PCAP=1`。READ-1 の `rd-gh.ts` を `.tmp-design/fix1/gh/` に写し、変更前と交互に5回の最短。2026-11-29 16:20、load average 6.4／5.5 の2回）。gHeadJson、256KiB、行ごと、各 write の後に preview：

| 候補の形 | 変更前との比（1回目／2回目） |
|---|---:|
| 比 1.25、走査器は窓の全体を読む（測りの候補のまま） | 2.62／2.70 |
| 比 1.25、preview の走査器の読みをゼロにした形（READ-1 の `RD_PV_NOSCAN`。5.6 の1つ目の項の最良の場合） | 2.08／2.11 |
| **比 2、走査器は窓の全体を読む** | **1.94／2.00** |
| **比 2、preview の走査器の読みをゼロ** | **1.71／1.73** |
| 比 4、走査器の読みをゼロ | 1.51／1.51 |
| preview を呼ばない | 1.25／1.27 |

比 2 だけでは門（2.0 倍）の縁にいる。5.6 の1つ目の項（走査器は `open.valueStart` から後ろだけを `open.resume` から読む）を入れると、走査器の読みがゼロの最良の場合で 1.71〜1.73 倍で、本番は 1.71〜2.00 倍の間に入る見込みである。どちらも本番の形の前提にする（8.3）。5.5 の carry（凍った読みの窓が強制の切りの後に長くなる）と 3.5 の読み手の重さは、この数に入っていない。plainLog の行ごと＋preview は比 1.25 と 2 で同じ 1.63 倍だった（保留が 1,024 字を超えない）。

確定の出力が変わらないこと：比は preview の中だけで使うので、確定の出力には効かない。測りの候補で、gHeadJson・plainLog・daemonEsc の 16KiB・64KiB を、行ごとと 4KiB ずつで書き、各 write の後に preview を呼んだ 12 通りの確定の出力（write と flush の戻りの連結）は、比 1.25 と 2 で全部同じだった（`.tmp-design/fix1/gh/rig/commit-same.ts`）。関門の台は、全入力で、各 write の後に preview を呼ぶ流し方と呼ばない流し方の確定の出力が同じことを確かめる（8.1 の 13 の注。preview が確定に効かないことの確かめで、比がいくつでも成り立つ）。

測りの候補（`.tmp-design/impl/rwi/` の `SHADOW=1`）では、outer-quotes の 2 件、乱択の画面の 2 件が消えた（8.1 の 12）。

### 5.7 見つけた値を `sensitiveValues` に入れる

試作の流れは、走査で見つけた値を自分の中の集合（`known`）にだけ入れ、公開の `sensitiveValues`（`BoundedSensitiveValues`）には source の値しか入れなかった（REPORT.md:60）。`sensitiveValues` を読んでほかの文字列を伏せる呼び手（`tool-activity-display.test.ts` の「後の出力が明かした秘密で入力を伏せる」、`daemon-tool-turn.test.ts` の「前の入力で見つけた値で、別の道具の入力と出力を伏せる」）で、これは本当の後退になる（10節）。本番は、確定のたびに、走査器と凍った e626 が見つけた値を `sensitiveValues` に入れる（変更前の `maskingRanges` と同じ）。preview だけで見つけた値は入れない（変更前と同じ）。

### 5.8 `SensitiveTextStreamBuffer` と DeepSeek・OpenCode

DeepSeek の応答（`deepseek-harness/client.ts`）と OpenCode の応答（`OpenCodeStreamHandler.ts`）は redactor ではなく、`SensitiveTextStreamBuffer`（確定を `{text, ranges}` で返す）と `maskSensitiveTextChunks`（範囲を、提供元の断片の境で割る）を使う。試作はここを変えておらず、2つの経路は変更前の流れのままだった。

本番は `SensitiveTextStream`（5.1）が `SensitiveTextCommit` を返し、`SensitiveTextStreamBuffer` はその名前を残すか、呼び手2つを `SensitiveTextStream` に移して消す（12節の本番の PR で、呼び手を移して古い名前を消す）。`createSensitiveTextStreamRedactor` は `SensitiveTextStream` に `maskSensitiveRanges` を当てる薄い包みにする（今と同じ形）。

`sensitiveValues.legacyValues` を読む所（DeepSeek の `responseBoundaryRanges`、`tool-activity/sanitize.ts`）は、凍った e626 の合成 (d) の入力なので残す（`BoundedSensitiveValues` の `legacy`／`all` の2本は今のまま）。

### 5.8b preview を使う所と、標準出力へ出る経路（元帥の答え 2 (b)、決め 6）

前の版のこの節は、設計者の台（`.tmp-design/perf/probe-tad.ts`）が `ToolActivityDisplay.flush()` を呼んでいなかったため、確定の出力を preview と取り違えていた。READ-1 の重1 が src を読み、動かして確かめた事実に直す（`READ-1-files/rd/probe-flush.ts`。設計者も `ToolActivityDisplay.ts:148-158`・`:172-250` を読んで同じことを確かめた）。

| # | 呼ぶ所 | 行き先 | 画面の外へ出るか |
|---|---|---|---|
| 1 | `features/daemon/toolTurn.ts:43` | `tool_output` の `tail` → `daemonConversationPort.ts:230`（`tui` の接続にだけ送る）→ IPC → `toolActivityDisplayStore.ts:56` → `ToolActivityDisplay.ts:89-93`（silent のモード）→ `:122` で TUI の一覧と詳細の文字 | 出ない。会話の記録に入るのは完了した道具で、`tail` を持たない。Slack・director の接続には送らない（READ-1 の 2 (b)） |
| 2 | `shared/tool-activity/runningResult.ts:26` | `ToolActivityDisplay.ts:126-127`（`resultView`）と、**`:152-156`（expanded のモードの `flush()` → `projectToolActivity` → `writeExpandedResult` → `writeLine`）** | **出る** |
| 3 | `shared/ui/ToolActivityDisplay.ts:244`（compact のモードの `flushStream`） | preview を `state.pending` に足し、`drain(state, true)`（`:194-212`）→ `writeLine` | **出る** |
| 4 | `shared/utils/sensitive-stream.ts:191` | redactor の `preview`（1〜3 の中身） | — |

**preview が標準出力へ出るのは、走っている道具があるうちに `ToolActivityDisplay.flush()` が呼ばれたときだけで、そのとき preview の全部が出る。**

- compact のモードの `tool_output` は `stream()`（`:172-184`）を通り、確定の出力だけを `drain(state, false)` で書く。`stream()` の中で preview の文字は書かない（preview は `:72` の開始の行と `:168` の見出しの道具の名前の伏せ（`sensitiveValues`）に使うだけ）。前の版が「走っている間に出た」とした `"<S>Authorization: Bearer ` と `[REDACTED]` の2行は、確定の出力だった。
- `flush()` の compact の側（`flushStream`、`:239-250`）は、preview を `state.pending` に足し、`drain(state, true)` で書く。`flush = true` なので `:197` の戻りが効かず、**改行の無い末尾も書く**。`abc ` → `def` → ` ghi` を write のたびに flush すると、`│ abc `・`│ def`・`│  ghi` の3行が出る。「改行で終わった行だけ」ではない。
- **expanded のモードも書く。** `flush()` の `:152-156` が `runningResult(entry).preview(entry)` を `projectToolActivity` に渡し、`writeExpandedResult` が `writeLine` で書く。
- **CI とパイプラインは expanded のモードになる。** `outputFns.ts:83`・`StreamDisplay.ts:46`・`parallel-logger.ts:93`・`workflowExecutionBootstrap.ts:368` は、標準出力が TTY でなければ expanded にし、`pipeline/steps.ts:374` はいつも expanded にする。CI とパイプラインの記録に残るのは、この expanded の経路である。
- `flush()` が走っている道具に当たる所：`workflowExecutionEvents.ts:696`（step:complete）・`:801`（rate_limited。display は捨てないので後でまた flush されうる）・`:1006`・`:1008`（中断の後始末）、`workflowExecution.ts:779`、`parallel-logger.ts:292` → `:269`（並列の手順の結果の表示の前）。tool_result が来る前に手順が終わるか、中断したときに当たる。
- 書き出しの行き先は `console.log`（`StreamDisplay.ts:52`）、`TaskPrefixWriter`（`outputFns.ts:87`、既定は `process.stdout.write`、`TaskPrefixWriter.ts:61`）、並列の手順の接頭辞つきの出力（`parallel-logger.ts:243-245`、既定は `process.stdout.write`、`:101`）。src の中で、これらをファイルへ写す所は無い。ほかの出口（ログ・MCP・takt-dash・記録のファイル・daemon の会話の記録）に preview は出ない（READ-1 の 2 (b)）。
- 後の確定は `unpreviewed`・`unprinted`（`:186-192`）で、書き出し済みの preview の分を除いて書く。expanded の追記だけの書き出し（`unprinted`）は、preview が前に書いた所の伏せが後で変わると、その所を書き直す（READ-1 の重2 の 5 件。同じ出現を2回書く。変更前も同じ形で2回書くことがある）。

この経路で書き出された文字は「その時点の画面」ではなく、書き出しの和である。後の write で前の文字の伏せが変わっても、書き出し済みの行は戻らない（5.9 の注 2）。次元 12（write ごとの画面）は各時点の比べで、この和とは同じではない。そのため関門は、この経路で書き出した文字そのものを次元 12' で、位置で数える（8.1）。


### 5.9 流れの不変条件（まとめ）

| 名前 | 中身 | 確かめ |
|---|---|---|
| S-cons | 確定の元の文字列 ＋ pending ＝ 書いた文字列（carry は確定済みの文字列の写しで、数えない。5.5） | Quint `conservation`、PBT P6 |
| S-bound | `pending.length <= MAX_PENDING + 最後の write の長さ` | Quint `boundedPending`、PBT P6 |
| S-window | 各確定は、その確定の時点の窓の表示（4節）が伏せる位置を伏せる | PBT P6 |
| S-leak | 確定の出力は、変更前の流れより目印を多く出さない | 関門 8.1、PBT P10。Quint `noLeak` はモデルの上で「書いた全体の表示」と比べる（モデルの読みは後ろの文字で変わらないので成り立つ） |
| S-skip | 読み直しを省いても出力は同じ | Quint `skipSound`、PBT P8 |
| S-preview | preview の伏せる位置 ⊇ 今 flush したときの伏せる位置 | Quint `previewCovers`、PBT P7 |
| S-values | 確定の後、`sensitiveValues` は確定した区間で見つけた値を含む | PBT P9 |
| S-exec | 実行の秘密（5.10 の3つの書き方）は、確定・preview・known・ranges のどれにも出ない。write をまたいで割れても、強制の切りをまたいでも | 関門 8.1 の 14、PBT P11 |

注：後ろの文字で前の読みが変わる形（試作の D-9 族、J-2・J-3 の続きの行。REPORT.md:61）は、確定の後でしか分からない。流れは行を止めないので、書いた全体の表示が伏せる文字を流れが見せることがある（変更前の流れも同じく見せる）。そのため流れの性質は S-window（確定の時点の窓）と S-leak（変更前の流れと比べる）の2つで書き、「書いた全体の表示」と比べる性質は置かない。関門（8.1）はこの形も含めて数える。

注 2：S-preview は各 write の後の時点ごとの性質で、時間をまたいだ単調さ（前の preview が見せた文字を後の preview が伏せない）は見ない。preview は値の伸びる途中で前の文字を伏せ、後で見せることがある（READ-1 の軽3・重2 の5件。変更前も同じ）。書き出した preview は取り消せないので、時間をまたいだ比べは、書き出しの和を変更前と位置で比べる次元 12'（8.1）が受け持つ。

### 5.10 実行の秘密（元帥の決め 4、READ-1 の中4）

`setExecutionSecrets` で置いた値（remote task の実行の秘密）を、表示の口と同じ書き方で、流れの確定・preview・known・ranges でも伏せる。

- 書き方は `redactExecutionSecrets` と同じ3つ：そのまま、`JSON.stringify(value).slice(1, -1)`（JSON の文字列の中）、`encodeURIComponent(value)`。長さを問わず、どの出現も伏せる（4文字未満を語としてだけ伏せる `knownValueRanges` の規則は当てない。今の表示の口と同じ）。
- `executionSecretRanges(text, secrets)`：3つの書き方の出現の範囲（元の文字列の上）。`sensitiveTextRanges`・known（4節）、流れの確定（5.2）、preview（5.6 の1つ目の項）の範囲に足す。表示の口は、今の `redactExecutionSecrets` の置き換えをそのまま残す（範囲でも同じ所を伏せる）。
- write をまたいで割れる出現：強制の切りと flush と preview では、窓の末尾で切れた接頭辞を伏せる（既知の値と同じ）。行の終わりを含む秘密は、5.3 の 4 で切れる所にしない。
- 強制の切りで「最後の語を保留に残す」（5.5）とき、空白を含む秘密（や既知の値）が語の境で割れると、後ろの半分は次の窓で出現にならない。強制の切りは、窓の末尾がその値の接頭辞になっている所の頭より後ろでは切らない（接頭辞の頭の前で切り、接頭辞は保留に残す。接頭辞が窓の後ろ半分より長ければ、5.5 の長い開いた構文と同じく窓を全部伏せる）。
- 値は呼ぶたびに `getExecutionSecrets()` から読む（今の表示の口と同じ）。流れを作った後に置かれた秘密も、次の確定から伏せる。
- `collectEmbeddedSensitiveValues` が実行の秘密を値に足す今の振る舞い（`sensitive-text.ts:574`・`:589`）は残す。
- 関門：変更前（e626）に無い機能なので、変更前とは比べない。次元 14（8.1）と P11（9節）で、「どの出口にも出ない」を見る。

## 6. #194（流れの伏せ、#151 の2本目）をこの上で組み直す

#194 は「流れの経路を、新しい読み ∪ 変更前の読みの単位ごとの和集合にする」だった（PR は閉じた）。作り直しでは、5節の `SensitiveTextStream` 1つがその和集合を持つので、経路ごとに和集合を組む必要は無い。経路は次の7か所で、どれも `SensitiveTextStream`（か、その包みの redactor）を使うだけにする。

| # | 経路 | 今 | 本番 |
|---|---|---|---|
| 1 | DeepSeek の応答 | `SensitiveTextStreamBuffer`・`maskSensitiveTextChunks`・`legacyValues`・`previousDisplayRanges` | `SensitiveTextStream` の確定を `maskSensitiveTextChunks` で割る。道具の境の伏せ（`responseBoundaryRanges`）は今の (d) 合成のまま |
| 2 | OpenCode の応答 | `SensitiveTextStreamBuffer`・`maskSensitiveTextChunks` | 1 と同じ |
| 3 | daemon の toolTurn（`features/daemon/toolTurn.ts`） | redactor の write・flush・preview | そのまま（中身が変わる） |
| 4 | ToolActivityDisplay（`shared/ui/ToolActivityDisplay.ts`） | redactor の write・flush・preview と `sensitiveValues` | そのまま。5.7 の値で、後の出力が明かした秘密を入力の表示でも伏せる |
| 5 | runningResult（`shared/tool-activity/runningResult.ts`） | redactor | そのまま |
| 6 | 提供元のイベントの記録（`core/logging/providerEventLogger.ts`） | redactor の write・flush と `substringValues` | そのまま（第3引数を保つ） |
| 7 | remote worker の stderr（`features/workerPool/remoteTaskExecutor.ts`） | redactor の write・flush | そのまま |

課題の文の5か所は 1〜5。6・7 も同じ redactor を使うので、同じ関門で測る（8.1 の「流れ」の次元は redactor と `SensitiveTextStream` の両方で流す）。

## 7. Quint

`specs/quint/redaction-rewrite/redactionStream.qnt`（モデル）と `redactionStream_test.qnt`（版と場面の試験）。流し方は同じディレクトリの README.md。quint 0.32.0、`--backend=rust`。この版で、READ-1 の中1・中2 と元帥の決め 2 を受けて、モデルに3つを足し、表を全部流し直した（2026-11-29 16:18〜16:24、load average 6〜8、結果の写しは `.tmp-design/fix1/quint/`）。

### モデル

- 文は記号の列：`K` 鍵、`V` ふつうの文字、`P` 区切り、`Q` 引用符、`E` `\`、`N` 行の終わり。
- 2つの読み（`stepMode`）：新しい読み（`\` は行の終わりも含めて次の1文字をエスケープ）と、凍った e626 の読み（引用の中で `\` の直後の行の終わりはエスケープされず、値はそこで終わり、次の行は新しく読む）。モードは外・鍵の後・むき出しの値／くっついた語・引用の中・引用の中の `\` の後の5つと、新しい読みだけが持つ 3.5 の4つ（`\` を含むむき出しの値、その値の後で次の語を待つ、行の終わりを1つ越えて待つ、次の語の中）。
- 表示＝書いた全体の、2つの読みの和。
- 流れは2本を同じ write で動かす：`ref`（毎回読む）と `skip`（5.4 の 1・2 で省く）。5.4 の 3（`ResumeState` から読み直す）は、モデルではモードが状態そのものなので自明に正しく、別の版を置いていない。write は1〜2記号、flush は1回、`CAP`（MAX_PENDING の縮小）を超えたら強制の切り。
- preview は write のたびに `ref` の上で計算して状態に持つ（`withPreview`）。新しい読みは毎回読み、凍った読みは 5.6 の重さの上限のとおり、`pending` が `PV_SMALL` 以下か、最後に読み直した長さの2倍以上に育ったときだけ読み直す。読み直さない回は `pending` の全部を伏せる（`PV_HIDE_ALL`）。前の版の preview は flush と同じ式（`hidOf(pending, cn, cp, true)`）で、`previewCovers` は作りの上で常に真だった（READ-1 の中2）。この版で、`previewCovers` は flush と別の式（重さの上限つきの preview）を比べる。
- 版は定数で選ぶ：`HOLD_UNION`（5.3 の 3、(d) の注）、`EMIT_UNION`（確定の範囲の和）、`RESUME`（5.5、走査器の `ResumeState`）、`RESUME_PREV`（5.5、凍った読みを `shadow` の保留の頭から読む）、`PREVIEW_UNION`・`PV_SMALL`・`PV_HIDE_ALL`（5.6）、`NEXT_WORD`・`HOLD_NEXT_WORD`（3.5、5.3 の 1）、`ESCAPE_PARITY`・`FROM_LAST_SCAN`・`SKIP_NEW_ONLY`（5.4 の 2）。`SKIP_NEW_ONLY = true` が本番の形（走査器の `open` だけで省く）で、このとき `PREV_CLOSERS` は効かない。`skipUnion`（e626 の読みの開いた引用でも省き、閉じも両方で探す）も正しい別の形で、`newClosersOnly`（e626 の読みの開いた引用で省くのに、閉じは新しい読みでしか探さない）が誤りの形である。

### (a) 不変条件と、壊した版で違反する

`safety` = `conservation ∧ boundedPending ∧ noLeak ∧ previewCovers ∧ skipSound`。設計の版は `RESUME_PREV = true`・`PV_SMALL = 1`・`PV_HIDE_ALL = true`・`NEXT_WORD = true`・`HOLD_NEXT_WORD = true`。

| 版 | 壊した所 | 狙う不変条件 | `quint run`（max-steps 16、50,000、seed 7） | 場面の試験 |
|---|---|---|---|---|
| `design`（CAP 4） | なし | `safety` | 違反なし（12 steps・20,000・seed 1/2/3、16 steps・50,000・seed 4） | `forcedCutResumesTest` 通る |
| `designWide`（CAP 16） | なし | `safety` | 違反なし（16 steps・30,000・seed 1/2） | `m1HiddenTest`・`escapedQuotesSkippedTest`・`previewHeldTest`（読み直さない preview が flush を覆う）・`nextWordHiddenTest`（3.5）通る |
| `holdNewOnly` | 保留を新しい読みだけで決める | `noLeak` | **違反** | `holdNewOnlyWide.m1LeaksTest`（M1 で漏れる）通る |
| `emitNewOnly` | 確定の範囲を新しい読みだけにする（試作の流れ） | `noLeak` | **違反** | — |
| `noResume` | 強制の切りの後を新しく読む | `noLeak` | **違反** | `forcedCutLeaksTest` 通る |
| `resumeNewOnly`（CAP 4）・`resumeNewOnlyWide`（CAP 8）（新） | 強制の切りで走査器だけを引き継ぎ、凍った読みは文脈なしで読む（前の版の 5.5、READ-1 の中1） | `noLeak` | **違反**（両方） | — |
| `previewNewOnly` | preview を新しい読みだけにする | `previewCovers` | **違反** | — |
| `previewStale`（CAP 16、新） | 読み直さない preview が、前の読み直しの範囲を使い回し、新しい末尾は新しい読みだけで伏せる（5.6 が採らない形） | `previewCovers` | **違反** | `previewStaleLeaksTest` 通る |
| `nextWordNoHold`（CAP 8、新） | 3.5 の続きの中の改行で切る（次の窓を新しく読む） | `noLeak` | **違反** | `nextWordLeaksTest` 通る |
| `escapeAny`（CAP 8） | `\` が1つでもあれば引用符をエスケープとみなす | `skipSound` | **違反** | `doubleBackslashQuoteTest`（`\\"` で閉じる）通る |
| `skipUnion`（CAP 8） | 省く判断に e626 の読みの開いた引用も使い、閉じも両方の読みで探す（`SKIP_NEW_ONLY = false`、設計でない別の正しい形） | `safety` | 違反なし | — |
| `newClosersOnly`（CAP 16） | 省く判断に e626 の読みの開いた引用を使うのに、閉じは新しい読みのものしか探さない | `skipSound` | **違反**（前の版は届かなかった。モードが増えて届いた） | `previousCloserMissedTest`（M1 の2行目の後の `\`⏎）通る |
| `fromLastWrite` | 閉じの文字を最後の write の頭から探す | `skipSound` | **違反** | — |

### (b) 届く状態（witness）

`design`、12 steps、20,000 サンプル、seed 1（`safety` を同時に見て違反なし）。

| witness | 届いた trace |
|---|---|
| 強制の切り `wForcedCut` | 8,400 |
| 改行のある write を省いた `wSkippedNewline` | 196 |
| 強制でない確定 `wUnforcedCut` | 7,015 |
| 確定した記号のうち、e626 の読みだけが伏せるもの `wPreviousOnlyHide` | 151 |
| 強制の切りの後に、carry で値の続きを伏せる `wResumeHides` | 2,093 |
| preview が何かを伏せる `wPreviewHides` | 9,577 |
| 凍った読みを読み直さない preview `wPreviewHeld`（新） | 7,484 |
| 3.5 の次の語として伏せて確定した記号 `wNextWordHides`（新） | 1,062 |
| 凍った読みが値を開いたまま強制の切りを越えた `wFrozenResumed`（新） | 5,589 |

`designWide`（16 steps・30,000・seed 1）では順に 1,379／987／13,033／254／440／16,316／15,399／1,738／955。設計の版は `SKIP_NEW_ONLY = true`（5.4 は走査器の `open` だけで省く）。

### (c) 設計との対応

本番のコードはまだ無いので、設計の節と対応させる。muse の本番の PR で、この表に本番の行を足す。

| モデル | 設計 |
|---|---|
| `stepMode(prev = false)` | 3節の走査器の引用の読み（`\` の後を1文字エスケープ、引用は行をまたぐ）と、3.5 の続き（`NEXT_WORD`、むき出しの値だけ） |
| `stepMode(prev = true)` | 凍った e626 の (a) の引用の式（1節）。`\`＋行の終わりで値が終わる |
| `displayHid` | 4節の `displayRanges` |
| `lastCut`（`HOLD_UNION`・`HOLD_NEXT_WORD`） | 5.3 の 1〜3（3 は (d) の注のとおり近似。1 は 3.5 の続きの中で切らない） |
| `attempt` の強制の切り：`cn`（`RESUME`） | 5.5 の走査器の `ResumeState` |
| `attempt` の強制の切り：`cp`（`RESUME_PREV`） | 5.5 の、凍った読みの carry を `[shadow.start, X)` から取る形（(d) の注） |
| `writeSkip`・`closerIn`（`ESCAPE_PARITY`・`PREV_CLOSERS`・`FROM_LAST_SCAN`） | 5.4 |
| `withPreview`（`PV_SMALL`・`PV_HIDE_ALL`）・`previewHid` | 5.6 の preview の範囲と重さの上限（比 2） |
| `flushNowHid` | 5.6 の「今 flush したときの範囲」 |
| `flushOf` | 5.2 の flush |

### (d) 範囲（見ていないもの）

- 読みの中身：鍵の種類、URL、ヘッダ、既知のトークン、PEM。モデルの読みは引用と `\` と行の終わりだけを持つ。
- 3.5 は、むき出しの値の中の `\` だけを持つ。引用の中の `\`（`'v…\"'` の後の語など）と、くっついた語の閉じの引用符の後の `\` はモデルに無い。PBT の P3・P6 と関門が見る。
- 5.4 の 3 で文脈を落とす誤り（試作の文字列の `resume` で daemonEsc の出力が変わった形）。モデルの読みは文脈を持たないので出ない。PBT の P8 が見る。
- 後ろの文字で前の読みが変わる形（D-9、J-2・J-3、外側の引用の偶奇）。モデルの2つの読みは、どちらも位置 i の読みが i までの文字で決まる。
- 凍った e626 の (b) なぞりと (d) 合成（連なり）。モデルの e626 の読みは (a) の引用の規則だけである。
- 既知の値・値の集め・`substringValues`・実行の秘密（5.10）・8KiB の切り詰め。
- preview の4つの項のうち、モデルにあるのは「今 flush したときの範囲」を重さの上限つきで計算したものだけである。「開いた構文の値の頭から文の終わりまで」は、モデルの読みが後ろの文字で前を変えないので flush の範囲に含まれ、別に置いていない。「既知の値の切れた接頭辞」「変更前の preview」（5.6）は無い。S-preview のこの3項は PBT の P7 と関門の 13 で確かめる。値が4文字に育って前の出現の伏せが変わる形（5.6 の乱択の例）もモデルに無いので、`previewStale` が落ちる理由は「凍った読みだけが新しい末尾で伏せる」形だけである。
- 変更前の流れの保留（`shadow`）。モデルの `HOLD_UNION` は「e626 の読みがその改行で外にいる」で切れる所を決める。モデルの読みは位置 i の状態が i までの記号で決まり、外にいる所で状態が戻るので、`shadow` を「最後に外にいた改行から読む」として持っても同じ切る位置になる（この点は一致する）。同じ理由で、5.5 の「凍った読みの carry を `[shadow.start, X)` から取る」は、モデルでは「強制の切りで凍った読みの状態を引き継ぐ」（`RESUME_PREV = true`）と同じになる。一致しないのは `shadow` の上限で、本番は `shadow.text` が `MAX_PENDING` を超えたら変更前の強制の切りと同じく頭を進める。そこから先は e626 の読みを新しく読むので、書いた全体の表示より多く出すことがありうる。これは変更前の流れも同じ所で同じく読み直す形で、関門（変更前の流れと比べる）では数えるが、モデルの `noLeak`（書いた全体の表示と比べる）には入れていない。モデルに変更前の流れを置いて比べる不変条件は置いていない。
- 強制の切りの「末尾近くの開いた構文は保留に残す」と「何も開いていなければ最後の語を残す」。モデルの強制の切りは窓を全部確定する。


## 8. 関門の定義（Sonnet が台を作る）

### 8.1 漏れ

- 入力：比べの台 `rig/inputs.ts` の7群（#2103・固定・#194・extra・乱択・第3版の台の族・issue の変種）の和を、(text, 宣言した秘密) で重ねを除いたもの。乱択の生成器は 8.2 で直したものを使う。
- 漏れ（次元 1〜12）：宣言した秘密の4字の窓のどれかが、候補の出力に、変更前（e626fcce3 の `git archive`）の同じ次元の出力より多く出る入力。
- 門の次元（それぞれ0件。除外は足さない）：
  1. 表示 `sanitizeSensitiveText`（実行の秘密は空）
  2. known `sanitizeSensitiveTextWithKnownValues(text, {command: text})`
  3. known `sanitizeSensitiveTextWithKnownValues(text, {})`
  4. ranges `sensitiveTextRanges(text, 空)`（位置で比べる）
  5. ranges `sensitiveTextRanges(text, 宣言した秘密)`（位置で比べる）
  6〜10. 流れ（redactor）の given・1回・行ごと（400行以下）・1文字ずつ（300字以下）・4KiB ずつ（4KiB 超）
  12. 各 write の後の画面（その時点までの確定の出力 ＋ preview。write が 400 以下のとき）
  12'. 標準出力へ書き出した文字（下の「次元 12'」。位置で数える）
  13. 性質 S-preview（preview の伏せ ⊇ 今 flush したときの伏せ）が、どの write の後でも成り立つ（元帥の答え 2 (c)。PBT の P7 と同じものを、入力の全部で流す）。あわせて、各 write の後に preview を呼ぶ流し方と呼ばない流し方で、確定の出力が同じことを確かめる（5.6 の比 2 は preview の中だけで効く、の確かめ。元帥の決め 3）
  14. 実行の秘密（下の「次元 14」。変更前と比べず、0 件）
- 記録の次元（門ではない）：
  11. 各 write の後の preview どうし（同じ番号の write の後の preview を変更前と比べる）。元帥の前の答え（(i) で進める、13節）で、11 は 12 と 12' に替えた。数は記録に残す（2.3 では 1,341 件。READ-1 の 2 (a) で、その全部が画面では変更前以下だった）。
- `SensitiveTextStream`（DeepSeek・OpenCode の口）でも 6〜10 を流す。確定の `{text, ranges}` に `maskSensitiveRanges` を当てたものを、変更前の `SensitiveTextStreamBuffer` の同じものと比べる。

#### 次元 12'：標準出力へ書き出した文字（元帥の決め 1：位置で数える）

5.8b の経路で書き出した文字を、入力の上の位置で、変更前と比べる。

- **流し方。** 本物の `ToolActivityDisplay`（写し）に、同じ write の列を `tool_output` として渡す。compact と expanded の**両方**で、flush の当て方を3つ：NF（flush を呼ばず、最後に tool_result）、FEnr（各 write の後に flush、tool_result なし）、AB（write k まで流して1回 flush、tool_result なし。各 k、write が 12 以下のとき）。書き方は 6〜10 と同じ。flush のときは、本物の振る舞いのとおり preview の全部（改行の無い末尾も）が書き出される（5.8b）。
- **上限。** 候補は、本番の上限（compact は 3 行・1,024 バイト、expanded は 80 行・16KiB、`presentation.ts:11-12`）の形と、上限を外した形の両方で流す。変更前は上限を外した形で流す。
- **位置。** 書き出した各文字を、書いた文字列（write の連結）の上の位置（0 起点）に戻す。台は、変更前（337062193 の流れの写し）と候補の伏せの関数に、確定と preview のたびに {書いた文字列の上の区間, 伏せた範囲} を返す口を足し、`ToolActivityDisplay` の写しに、`writeLine` で書く各文字がどの確定・preview のどの位置から来たかを返す口を足す。伏せた区間（`[REDACTED]`）と飾り（`  │ `、見出しの行、省略の行）は位置を持たない。完了の行（`✓ Bash <1行目>`）など、確定と preview のほかから来る文字も元の位置に戻す。戻せない文字が1つでもあれば、台の誤りとして止める。
- **出現の同一視。** 宣言した秘密の、入力の中の出現ごとに、その4字の窓（4つの位置）ごとに見る。窓は、その4つの位置の文字が、1つの流し方の書き出しのどこかで、どれも伏せられずに書かれたとき「書かれた」とする（4つが1行に続いていなくてよい。1文字ずつ書く形では、変更前は1行に1文字を書く）。同じ位置を何度書いても1回と数える（変更前が書いた出現の2回目は数えない。expanded の書き直し、READ-1 の重2 の5件）。
- **漏れ。** ある流し方（モード × flush の当て方 × 書き方）で、候補（上限ありか上限なしのどちらか）が書いた窓のうち、変更前（上限なし）が同じ流し方で書かなかったものが1つでもある入力。門は 0 件。
- 変更前を上限なしで流すのは、上限が変更前の表示でたまたま隠していた目印（READ-1 の 2,889 件の押し出し）を、伏せの比べに入れないためである。変更前の伏せの関数がその目印を出していることは、READ-1 の重2 と 3.5 のとおりで、上限ありの比べはそれを候補の漏れとして数える。元帥の答え（13 節）で、この形（上限なしの変更前と比べる）を関門にすると決まった。上限で偶然隠れていた秘密は、変更前からの漏れとして数え（3.5 の R1 は直し、残りは #267）、12' の漏れには数えない。
- **0 でなければ。** 残りを1件ずつ、書いた文字が確定から来たか preview から来たかで分ける。preview から来たものが残るなら、元帥の前の答えのとおり (ii)（確定するまで preview を書き出さない）に切り替える。確定から来たものは本番の誤りとして直す（S-leak の破れ）。
- **(1) の記録。** 同じ流し方で、READ-1 の文字どおりの数え方 (1)（本番の上限のまま、書き出しの連結の目印の数を変更前と比べる）も数え、記録に残す。台ができたら、READ-1 の (1) の 2,894 件が、位置で数えたときにどう分かれるかを表に残す：(a) 変更前が上限を外せば書く位置（押し出し）、(b) 変更前が書いた位置の2回目、(c) 残り（門で落ちる）。
- **3.5 の後の (1)。** 本番の PR（3.5 を入れた後）で、(1) の数え方を全入力 117,817 で流し直し、2,894 件（うち押し出し 2,889 件）から何件減ったかと、残りが 3.5 の根の表（R1'・R2・R3・R4）のどれに当たるかを PR の本文に書く。3.5 の表では、R1 の 2,323 入力は上限なしの表示が目印を伏せるようになる。流れと上限で数える (1) の減りは測っていない。一覧の 2,894 入力だけを流し直すのでは足りない（伏せが増えて行が短くなると、別の入力で押し出しが新しく起きうる）。

#### 次元 14：実行の秘密（元帥の決め 4、5.10）

- 入力：8.1 の入力の全部で、宣言した秘密を `setExecutionSecrets` に置いて流す（ほかの次元は空のまま）。加えて、秘密を write の境のどの位置でも割る形、強制の切り（10,000 字）の前後に置く形、JSON の文字列の中の書き方（`JSON.stringify(s).slice(1, -1)`）と `encodeURIComponent(s)` の書き方で置く形、行の終わりを含む秘密、空白を含む秘密（強制の切りの「最後の語を残す」で割れる形）。
- 出口：表示・known 2つ・ranges・流れの確定（1〜10 と同じ書き方）・`SensitiveTextStream`・各 write の後の preview・画面・12' の書き出し。
- 漏れ：秘密の3つの書き方のどれかの出現の位置のうち、どれかの出口で伏せられずに出た位置がある入力。変更前とは比べない。門は 0 件。

#### 残る形（範囲の外、元帥の決め 5 と元帥の答え 2）

この作り直しでは直さず、別の issue で作り直しのすぐ後に直す形。どれも変更前から残る漏れで、関門の台に「変更前と同じく出す」で記録して、退行を防ぐ。

**#266（C7 の 8 形）。**

READ-1 の中5 の C7 の 8 形は、変更前から残る漏れで、この作り直しでは直さない（https://github.com/j5ik2o/takt/issues/266 で、すぐ後に直す）。AWS の secret（`/` 区切り、地の文）、`password is X`、`invalid api key: X`、`Incorrect API key provided: X`、`https://<token>@host`（パスワード無し）、ヘッダー名の無い `Basic X`、二重にエスケープされた JSON の `api_key`、接頭辞なしの 31 字。

台は、この 8 形を固定の入力に置き（`READ-1-files/rd/c7.ts` の形）、表示・known 2つ・流れ（1回・行ごと・1文字）・画面のそれぞれで「変更前と同じく出す」を期待として記録する。候補の出力が変更前と違えば台が知らせる。多く出す向きは 1〜12' の漏れとして落ち、多く伏せる向き（#266 の直しが入ったとき）は期待を直して記録を更新する。これで、#266 までの間にこの 8 形の扱いが黙って変わることを防ぐ。

**#267（3.5 で直さない根）。** https://github.com/j5ik2o/takt/issues/267 。3.5 の表の R1'（閉じた値の次の語、`\` なし、194-v16-3-A の 56 入力）、R2（長い値の一部の再出現、194-C・194-v16-3-C の 92 入力。#266 の次に直す）、R3（鍵の無い目印、306 入力。issue の中で、規則で見分けられるものと見分けられないものに分ける）、R4（表示は伏せ、変更前の流れが出す、77 入力）。台は、READ-1 の一覧（`READ-1-files/results/dim12prime.tsv`）のうちこの4つの根の入力を固定の入力に置き、上限なしの表示・known 2つ・流れ（1回・行ごと）で「変更前と同じく出す」を期待として記録する。扱いは #266 の 8 形と同じ（多く出す向きは漏れとして落ち、多く伏せる向きは記録を更新する）。

### 8.2 乱択の生成器

比べの台の3つの生成器（`cases-rw.ts:149`・`:443`、`cases-v3.ts:155`）は `seed = (seed * 1103515245 + 12345) & 0x7fffffff` で、積が 2^53 を超えて下の桁を失い、短い周期に落ちる。さらに `seed % n` は線形合同法の下の桁を使うので、周期の短い桁で選ぶ。

直し：

```ts
seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;   // 2^32 の剰余で正しく計算する（2^53 を超えない）
const pick = (n: number) => Math.floor((seed / 0x80000000) * n);   // 上の桁で選ぶ
```

直した後の異なり数（`.tmp-design/rig/distinct.ts`）：

| 生成器 | 組んだ数 | 直す前 | 直した後 |
|---|---:|---:|---:|
| 作り直しの台の乱択 `randomCases` | 20,000 | 2,017 | 20,000 |
| #2103 のくじ `familyLottery` | 30,000 | 11,238 | 29,976 |
| 第3版の台 random-20261128 | 20,000 | 1,695 | 19,853 |
| 第3版の台 random-20261129 | 20,000 | 1,720 | 19,896 |

関門の前提：台は、乱択の各生成器の異なり数を出力し、それぞれ組んだ数の 95% 以上であることを確かめてから漏れを数える。下回ったら台の誤りとして止める。

第3版の台の写し `cases-v3-fix.ts:155` の `rnd()` は `seed / 0x7fffffff` で選ぶので、`seed` が `0x7fffffff` のとき 1 を返し、`TOK[ntok]` が `undefined` になる（`join` で空になるだけで止まらない。READ-1 の軽2）。台では、上の `pick` と同じく `/ 0x80000000` にそろえる。

### 8.3 速さ

- 64→256KiB の比：表 §4-2 の 4 つの形（plainLog・jsonLog・gHeadJson・daemonEsc）× 4KiB／行ごと × preview あり／なし の 16 行と、#233 の形（開いた `"` の中に短い行、行ごと）を足した 18 行の、どれも **4.32 以下**（3回の最短）。4.32 は変更前の最大（表 §4-2）。変更前自身が 4 を超える行が4つあり（4.32・4.19・4.18・4.15）、64KiB 側が 8〜262ms と小さいので比が揺れる。4.32 を超えた行は、load average 20 以下で1回だけ測り直し、2回とも超えたら落とす。
- 256KiB の時間：同じ 18 行のどれも、**変更前の 2.0 倍以下**（3回の最短どうし）。#233 の行も門に入れる。前の版は「変更前が2乗で 256KiB を測れない」として門の外にしていたが、READ-1 は変更前の #233・行ごと・preview なしを 256KiB で測れた（32,027ms、3回の最短。候補は 432ms）ので、外す理由が無い（READ-1 の軽1）。変更前が長くかかる行は、3回の最短の代わりに1回で測ってよい（変更前の時間が分母なので、門を緩める向きにはならない）。
  - 根拠：試作は gHeadJson の行ごとを除き 0.12〜0.45 倍だった（表 §4-2）。この設計は凍った e626 の読みを確定のたびに足すので、試作より遅い。測りの候補（`rwU2`、`SHADOW=1 NO_PREVIEW_CACHE=1 LEAN=1`：確定した区間だけに凍った読みを当てる）の 256KiB は次のとおり（2026-11-29 11:52〜11:54、load average 10.7〜14.5、`.tmp-design/rig/speed-fix.ts`）。**gHeadJson の行だけ** `INCR=1`（5.4 の 3 を試作の文字列の resume で入れたもの。daemonEsc では出力が変わる形なので、ほかの行には入れていない）で測った。

    | 形 | 4KiB ずつ（preview なし／あり） | 行ごと（preview なし／あり） |
    |---|---|---|
    | plainLog | 1.03／1.00 | 1.70／1.63 |
    | jsonLog | — | 1.49／1.47 |
    | gHeadJson | 1.12／1.32 | 1.30／**16.79** |
    | daemonEsc | 1.15／1.11 | 1.75／1.69 |
    | #233（変更前は測れない。試作との比） | 17.0／14.8（409／472ms） | 19.1／**447**（382／9,389ms） |

    行ごとに書く形が 1.5〜1.75 倍になるのは、確定する行ごとに凍った e626 の表示（(a)・(b)・(c)）と値の集めを当て、`shadow` の保留の判断（変更前と同じ5回の読み）も行うためで、凍った読み1回が変更前の流れの1行あたりの仕事とほぼ同じ重さである。**和集合を残す限り、1.0 倍は届かない。** 2.0 倍は、測った最大 1.75 倍に 14% の余地を残し、第3版（2.15〜2.63 倍）を通さない値である。太字の2つは preview の重さの上限（5.6）を入れる前の数である。上限を測りの候補に入れて測り直すと（`PCAP=1`、12:14〜12:15、load average 11〜13）、preview つきの行は plainLog 1.02／1.77、jsonLog 0.76／1.53、daemonEsc 1.09／1.61、gHeadJson 0.99／**2.86**（行ごとは `INCR=1`）、#233 は 423／800ms（試作との比 13.6／38）になった。gHeadJson の行ごと＋preview がまだ 2.0 倍を超えるのは、測りの候補の preview が走査器の側で窓の全体を読むためで、5.6 の「走査器の側は `open.valueStart` から後ろだけを読む」を入れていない。本番ではこれも入れて 2.0 倍の中に入れる（門の前提）。#233 の preview なし 382ms は `shadow` の保留の判断（開いた `"` の中で変更前の guard が開いたまま、改行ごとに `shadow.text` を読む）で、変更前の流れ自身もこの形で同じ判断をする（変更前は 500 行で 59,828ms）。
  - gHeadJson の行ごと（試作で 7.07 倍、preview つき 14.00 倍）は、5.4 の 3 で直すことを門の前提にする。測りの候補では、preview なしで 1.30 倍になった。
  - **gHeadJson の行ごと＋preview（READ-1 の重3、元帥の決め 3）。** READ-1 は全入力の測り直しで、比 1.25 の形では 2.61 倍、preview の走査器の読みをゼロにしても 2.08 倍と測った。比を 2 にして測ると（5.6 の「比 2」の表）、走査器が窓の全体を読むままで 1.94／2.00 倍、走査器の読みをゼロにして 1.71／1.73 倍だった。本番は、比 2 と 5.6 の1つ目の項（走査器は `open.valueStart` から後ろだけを読む）の両方を前提にし、1.71〜2.00 倍の間を見込む（1.71 は走査器の読みをゼロにした最良の場合）。比 2 だけでは門の縁にいるので、走査器の側を入れずに通すことはできない。5.5 の carry と 3.5 の重さは測っていない。本番の形で 2.0 倍を超えたら、伏せを弱める形は採らず、比をさらに上げる（比 4 で走査器ゼロなら 1.51 倍）か、凍った読みの preview を差分にするかを、測りをつけて副元帥へ返す（元帥の決めは比 2 なので、変えるなら決めを仰ぐ）。
  - 5.5 の直し（強制の切りの後、凍った読みの carry を `shadow` から取る）で、強制の切りの後の凍った読みの窓は最大で `MAX_PENDING` だけ長くなる。gHeadJson と #233 はこの形に当たるので、本番の形で測り直す（門は変えない）。
- 既存の性能の試験（`sensitive-text-sanitize.performance.test.ts`、64KiB 500ms・256KiB 2000ms を含む。今の先端では 81 件）は緩めない。測りの候補を公開の口（`sensitiveText.ts` の表示・known・redactor）に差して流すと、**81 件とも通った**（231 秒、2026-11-29 12:09〜12:12、load average 23→10、`.tmp-design/perf/`）。ただし `sanitizeTextWithValues` と `Phase1ExecutionLog` の試験は今の本番のままの関数を通るので、本番の形では本番の PR で流し直す。
- 測りは load average を一緒に記録し、50 を超えている間は測らない。

### 8.4 伏せすぎ（門ではなく記録）

`over.ts` の3種で、表示と流れの「読める割合」を変更前・候補で並べて出す。台は、乱数の種を実装ごとに戻してから流す（2.4。今の `over.ts` は種を実装の順に使い続けるので、実装ごとに入力が違う）。門にはしないが、表示で半分未満しか読めない入力が変更前より増えたら、本番の PR の本文に書く。#231 のコマンドの無い `-p` の伏せすぎは、`-p` のよくある使い方（`mkdir -p`・`docker run -p 8080:80`・`ssh -p 22`・`pytest -p no:cacheprovider`・`cp -p` など）を並べた 50 行で、変更前と同じだけ読めることを見る。

3.5（`\` を含む値の次の語）の伏せすぎは、`over.ts` の daemon の種（`"` を含む値の後の行）と、`\` を含む値の後に続けてふつうの語が来る行（`--password=a\b next`、Windows のパス `password=C:\Users\x next`、daemon の `{"cmd":"login token=\"a\" --verbose"}`）を並べた 50 行で、伏せる語の数を記録する。試作の測りは 2.4 と 3.5。

## 9. 性質（PBT）

除外なし。秘密は実行時に部品をつないで作る（`['Zq','24','Zq'].join('')` の形。文字のまま置かない、高いエントロピーにしない）。

| # | 性質 | 生成器 |
|---|---|---|
| P1 | 表示 ⊇ 凍った e626 の表示（位置で）。今の `sensitive-text.pbt.test.ts` の D1/D2/D3 はそのまま残す | 今の生成器＋8.1 の族の断片 |
| P2 | known ⊇ 凍った e626 の known（文字列の目印の数で）。今の composition の性質はそのまま残す | 同上 |
| P3 | S2：走査器の `values` と `findings` が対応する | 断片を並べた文 |
| P4 | S3：4文字以上の値の再出現は伏せる | 値を前後に置いた文 |
| P5 | `knownValueRanges` と e626 の `knownValueOccurrences` が同じ範囲を返す | 値の集合と文 |
| P6 | 流れの S-cons・S-bound・S-window：どの write の割り方でも、確定の連結は書いた文字列を元の位置で伏せたもので、各確定は、その確定の時点の窓（carry＋確定した区間）の表示（4節）が伏せる位置を伏せる | 8.1 の族の断片を 1〜6,000 字の write に割る |
| P7 | S-preview：どの write の後でも、preview の伏せる位置 ⊇ 写しの redactor で今 flush したときの伏せる位置。5.6 の4つの項（開いた構文の値の頭から終わり、既知の値の切れた接頭辞、変更前の preview、読み直さない回の全部を伏せる）はモデルで確かめていない（7節 (d)）ので、この性質と関門の 13 が受け持つ。時間をまたいだ単調さは見ない（5.9 の注 2） | P6 と同じ。`pending` が 1,024 字を超えて読み直さない回を作る write（2,000〜6,000 字）を含める |
| P8 | S7 と S-skip：5.4 の 1〜3 で読みを省く流れと、毎回窓の全体を読む参照の流れ（試験の中に置く、5.2 を素直に書いたもの）が、どの割り方でも同じ確定と preview を返す | 開いた引用・`\` の連なり・外側の引用・改行を多く含む断片、daemonEsc と gHeadJson の頭 |
| P9 | S-values：`write` の後、確定した区間で走査器と凍った e626 が見つけた値が `sensitiveValues` にある | P6 と同じ |
| P10 | 流れ ⊇ 変更前の流れ（`legacy-sensitive-stream.ts` の写し、目印の数で）。今の `sensitive-stream-equality.pbt.test.ts`（等しい）を、元帥の答え 3 のとおり Sonnet が書き換える。何を何に替えるかは下の「P10 の形」 | 今の生成器＋下の断片 |
| P11 | S-exec：実行の秘密を置いて流すと、表示・known・ranges・確定・`SensitiveTextStream`・preview のどれにも、秘密の3つの書き方の出現の位置が伏せられずに出ない（5.10）。write の境・強制の切りをまたいでも | 秘密を実行時に部品から作り、write の境のどこでも割る。10,000 字の前後に置く。JSON の書き方・URI の書き方・行の終わりを含む秘密・空白を含む秘密 |

P10 を「⊇」に替えるのは、流れが変更前と同じであることをやめる設計（#194 の目的）から来る。今の性質は1本目の PR の「流れは変更前の流れのまま」を確かめていた。「⊇」は「等しい」より弱いので副元帥へ返し、元帥が認めた（13 節の 3）。

### P10 の形（READ-1 の中3）

今の `sensitive-stream-equality.pbt.test.ts` は3つの性質を持つ。それぞれを次に替える。どれも、試験の中に、替えた理由と、代わりに守る性質の名前を書く。

| 今の性質（`:89-140`） | 替えた後 | 代わりに守る性質 |
|---|---|---|
| (1) `SensitiveTextStreamBuffer` の確定・preview・値の数が等しい（`expectSameTracking`） | 確定：flush の後の確定の連結（`maskSensitiveRanges` を当てたもの）の目印 ≤ 変更前。preview：各 write の後の画面（それまでの確定 ＋ preview）の目印 ≤ 変更前の同じ時点の画面（8.1 の 12 と同じ比べ。preview どうしの比べは、次元 11 と同じく残りが出る形なので置かない。元帥の前の答え (i) で 11 を 12 に替えたのと同じ扱い）。値：`legacyValues` ⊇ 変更前の `values`、`values` ⊇ 変更前の `values`（集合として。5.7 で値が増えるので、等しさは崩れる）。上限の数（`legacyExhausted`・`skippedValueCount`・`skippedValueBytes`・`truncatedSourceCount`・`hasUntrackedValues`）は、候補の `legacyValues` が上限に達していない間は等しいことを見る。上限に達した後は見ない（候補は値を多く集めるので、先に上限に達しうる） | S-leak、S-values、画面（次元 12） |
| (2) redactor の出力と preview が等しい | (1) の確定と画面と同じ比べを redactor で行う。加えて P7（S-preview） | S-leak、S-preview |
| (3) DeepSeek の道具の境の範囲が等しい | `responseBoundaryRanges` の範囲 ⊇ 変更前の範囲（位置で）。(1) の `legacyValues` ⊇ から作る | S-leak（道具の境） |

上限の数の等しさを「上限に達していない間」だけにするのは、等しさを ⊇ に替えたこと（元帥の答え 3）から来る付きの変更で、ほかの性質は外さない。元帥の答え（13 節）でこの形に決まり、狭めた分を次の性質で守る。

- **P10-cap（足す）：候補が上限に達したときは、変更前も上限に達している**（同じ操作の列で、候補の `legacyExhausted` が真になった時点で、変更前の `exhausted` も真）。
- この性質は、候補が値を多く集めるため、伏せが正しい場合でも崩れることがありうる（候補だけが先に上限に達する）。崩れたときの代わりの形も置く：**P10-cap'：候補が上限に達したとき、その時点までの確定の出力の目印は変更前以下**（漏れの側で守る。上限に達した後に値を追えなくなっても、変更前より出さない）。
- PR 3 で、P10-cap を既定の 400 回と、上限に届く長い操作の列（値を多く含む断片）で流し、落ちた反例が「伏せは正しいが候補だけが先に上限に達した」ものか（誤った赤）を読み手が見分けられるように、反例ごとに両方の上限の数と確定の目印の数を出す。誤った赤が出るなら P10-cap' を採り、出ないなら P10-cap を採る。どちらを採ったかと、測った反例の数を PR に書く。
- ⊇ に替えた性質（P10 の確定・画面・値・道具の境）が、伏せを1つ外す変異で落ちることは、Sonnet が PR 3 の試験で確かめる（下の「落ちるべき変異」）。

**落ちるべき変異。** 和集合なので、走査器の読み手を1つ外しても凍った e626 が伏せて、P10 が落ちない変異がある。P10 が落ちることを確かめる変異は、凍った e626 が代わりに伏せない所を外すものにする（Quint の版に対応）。

| 変異 | 対応する Quint の版 | 落ちる性質 |
|---|---|---|
| 確定の範囲を走査器だけにする | `emitNewOnly` | P10 |
| 5.3 の 3（`shadow` の切る位置）を外す | `holdNewOnly` | P10（M1） |
| 強制の切りで `ResumeState` を引き継がない | `noResume` | P10（#215・#234） |
| 強制の切りの後、凍った読みの carry を空にする | `resumeNewOnly` | P10（M1 の後に 10,500 字、READ-1 の ADV3・ADV4 の形） |
| 3.5 の続きの中の改行で切る | `nextWordNoHold` | P10（D 族） |
| 読み直さない preview が前の範囲を使い回す | `previewStale` | P7 |

PR 3 に、各変異を当てた本番の写しで P10 と P7 を既定の 400 回で流し、どれも落ちることを確かめる台を置き、結果の表を PR に付ける（変異は試験の写しの中だけで作り、本番のコードには置かない）。

**生成器。** 今の生成器（`helpers/sensitive-text-arbitraries.ts` の `leakText`・`chunksOf`）は、M1 の形を偶然にしか作らず（READ-1 で 50,000 件のうち 15 件、0.03%）、10,000 字を超える write を作らない（最長 1,818 字）。P10 の生成器に次を足し、それぞれが引いた入力の 5% 以上に入ることを試験の中で数えて確かめる。

- M1 の断片（`password='a\`⏎`--password=''a'`⏎`<S>'`⏎、行の終わりを U+2028・CRLF にしたもの）
- F7（`{"cmd":"x --token "<S>""}`⏎`later <S>`）、J-6（`{"cmd":"x password=\"a\""}`⏎`<S>`⏎）、D-9 の続きの行
- 3.5 の D 族の形（`\` を含む値、改行の有無、次の語に目印）
- 10,000 字を超える write（強制の切り）と、開いた値の後に 10,500 字を置く形

P6 は「書いた全体の表示」とは比べない。後ろの文字で前の読みが変わる形（5.9 の注）では、流れは確定の時点で全体の表示を知らないので、変更前の流れも新しい流れも成り立たない性質になる。全体と比べる漏れは P10（変更前の流れと比べる）と関門の 8.1 が見る。P6 で全体の表示と比べる形に除外を足すことはしない。

## 10. 既存の単体試験の赤

試作では 241 件（11 ファイル）が赤だった（表 §5）。sensitive の外は 54 件と表にあるが、比べの結果の JSON（`unit-rewrite-*.json`）を数えると 53 件である（manager-turn-failure-notification 50・daemon-tool-turn 1・tool-activity-display 1・session-compaction 1）。元帥の条件4の「54件」との1件の差は、Sonnet が赤を流し直すときに確かめる。

### 10.1 本番で変わる文字列の形

| 形 | 変更前 | 本番 | 向き |
|---|---|---|---|
| 認証ヘッダの方式の語 | `Authorization: Bearer [REDACTED]` | 同じ（3.4。試作は `Authorization: [REDACTED]`） | 変わらない |
| 閉じない引用（#213 B-5・B-6・B-7） | 次の行の秘密を出す | 開きの引用符の後ろから文の終わりまで伏せる | 多く伏せる |
| URL の userinfo（#212・#218・#219） | `https://[REDACTED]@`（表示）と `https://[REDACTED]`（流れ）が食い違う | 表示と流れが同じ。`@` を含むパスワードは最後の `@` まで伏せる | 形が変わる／多く伏せる |
| 再出現（#214） | 同じ文の別の位置の値を出す | 伏せる | 多く伏せる |
| 流れの確定の位置 | 変更前の保留の判断で確定 | 2つの読みの和で保留（5.3）。変更前より遅く確定することがある | 形が変わる（確定の分け方） |
| `-p`（#231） | mysql などの後ろでも伏せない形がある | 3.4 の規則で伏せる | 多く伏せる |
| `\` を含む値の次の語（#194 D 族） | 出す | 伏せる（3.5） | 多く伏せる |
| 実行の秘密（流れ・preview・known・ranges） | 出す | 伏せる（5.10） | 多く伏せる |
| J-6 | 出す | 閉じないまま終われば伏せる | 多く伏せる |

### 10.2 Sonnet が1件ずつ向きを付ける基準

赤の試験ごとに、期待の文字列と本番の文字列を、元の文字列の位置で並べ（`[REDACTED]` を元の区間に戻す）、次で分ける。

赤の向き付けと期待の直しは Sonnet がする（元帥の条件4。muse は既存の試験の期待に触らない）。sensitive の外の赤（manager-turn-failure-notification など）は、特に「伏せの変更で通知の文面が変わっただけか」を、元の文字列の位置で並べて確かめる。

0. **見えることを確かめる試験は先に分ける**：試験の名前か期待が「伏せない」「見える」「読める」を確かめているもの（`-p` のポート、`mkdir -p` のパス、方式の語 `Bearer` を見せる、秘密でない語が残る、など）は、1〜3 に回さず 4（副元帥に上げる）に回す。そういう試験では、増えた伏せこそが誤りのことがある（READ-1 の中6）。3.5 の次の語の伏せ（10.1 の行）で赤になったものも、ここに当たれば 4 に回す。
1. **多く伏せる**：本番の伏せる位置 ⊋ 期待の伏せる位置で、0 に当たらないもの。期待を本番に合わせて直してよい。直すときは、増えた位置がどの 10.1 の行によるかを試験の名前か注釈に書く。
2. **形が変わる**：伏せる位置の集合は同じで、`[REDACTED]` の数や区切り、確定の分け方だけが違う。期待を直してよい。10.1 の行を書く。
3. **本当の後退**：期待が伏せていた位置のどれかを本番が見せる。**期待を直さない**。本番の誤りとして muse に返す。試作の tool-activity-display の1件（`echo revealed-value` が `revealed-value` を出す）と daemon-tool-turn の1件は 5.7 の後退で、本番では赤のままではいけない。
4. 位置で並べられない（伏せ方の文字列以外が変わった、例外が変わった）ものは、副元帥に上げる。

性質の試験（`*.pbt.test.ts`）の赤は 1〜3 で分けず、性質が正しいかを先に読む。性質を変えるなら 9 節の表に書いてから変える。

## 11. 公開の関数の署名と呼ぶ側

既定どおり、4つの公開の関数の署名は変えない。

| 関数 | 署名（今と同じ） | 呼ぶ側（`src` の本番のコード） |
|---|---|---|
| `sanitizeSensitiveText` | `(text: string, executionSecrets?: readonly string[]) => string` | 57 ファイル（`grep -rlw sanitizeSensitiveText src`、テストを除く。`shared/utils/sensitive*` も除くと 53。前の版の 58 は数え違い、READ-1 の軽1） |
| `sensitiveTextRanges` | `(text: string, values: ReadonlySet<string>) => SensitiveRange[]` | `core/workflow/phase1-execution-log.ts`、`infra/deepseek-harness/client.ts`、`shared/utils/sensitive-stream.ts` |
| `sanitizeSensitiveTextWithKnownValues` | `(text: string, source: unknown) => string` | `core/workflow/companion/selection.ts`、`dynamic-facets/dynamicFacetSelectorCoordinator.ts`、`dynamic-parallel/selector-coordinator.ts`、`infra/opencode/attempt-runner.ts`、`infra/opencode/OpenCodeStreamHandler.ts`、`shared/tool-activity/presentation.ts`、`shared/tool-activity/sanitize.ts` |
| `createSensitiveTextStreamRedactor` | `() => SensitiveTextStreamRedactor`（`write(text, source, substringValues?)`・`flush(source, substringValues?)`・`preview(source)`・`sensitiveValues`） | `core/logging/providerEventLogger.ts`、`features/daemon/toolTurn.ts`、`features/workerPool/remoteTaskExecutor.ts`、`shared/tool-activity/runningResult.ts`、`shared/ui/ToolActivityDisplay.ts` |

試作は `write`・`flush` の第3引数 `substringValues` と、`sanitizeSensitiveText` の `executionSecrets` を落としていた（e626 から切ったため）。本番は保つ。署名は変えずに、`sensitiveTextRanges`・`sanitizeSensitiveTextWithKnownValues`・redactor・`SensitiveTextStream` の中身で実行の秘密も伏せる（5.10）。

ほかの export で、呼ぶ側があるもの（変えない）：`previousSensitiveTextRanges`・`previousDisplayRanges`・`substringSensitiveRanges`・`collectTrackedEmbeddedSensitiveValues`（`phase1-execution-log.ts`・DeepSeek）、`TrackedSensitiveValues`・`legacyValues`（DeepSeek・`tool-activity/sanitize.ts`）、`BoundedSensitiveValues`・`createBoundedSensitiveValues`（10 ファイル）、`sanitizeSensitiveValueWithKnownValues`（toolTurn）、`sanitizeSensitiveValueWithStringReplacerAndKnownValues`（OpenCode の道具の入力）。これらは凍った e626 の側から今と同じものを返す。

変えるのは `SensitiveTextStreamBuffer`（DeepSeek・OpenCode の2か所）だけで、5.8 のとおり呼び手を `SensitiveTextStream` に移す。`SensitiveTextCommit` の形は変えない。

## 12. 分け方（PR と順）

| # | PR | 中身 | 担当 | 前提 |
|---|---|---|---|---|
| 1 | 設計 | この文書と `specs/quint/redaction-rewrite/` | Opus（この枝） | 別の Opus の読み |
| 2 | 台 | 比べの台を `tools/redaction-gate/` に置く（7群、8.2 の生成器の直し（第3版の台の `rnd()` を含む）、8.1 の門の次元 1〜10・12・12'・13・14 と記録の次元 11、8.1 の「残る形」の 8 形の記録、8.3 の速さ（#233 を時間の門に入れる）、8.4 の伏せすぎ（種を実装ごとに戻す）、e626 の `git archive` を作る手順）。12' は位置で数える台（変更前の流れの写しと候補の伏せの関数に区間と範囲を返す口、`ToolActivityDisplay` の写しに書いた文字の出所を返す口）を作り、READ-1 の (1) の 2,894 件の分かれ方の表を PR に書く。本番のコードは触らない。e626 を候補にして流すと、次元 14 を除く全次元が 0 件であること（台の自己検査）を PR に書く | Sonnet | 1 |
| 3 | red | 9 節の性質（P10 は「P10 の形」のとおり書き換え、P11 を足す）と、10.1 の形の固定例を足す（落ちる）。P10・P7 が9節の変異でどれも落ちることを確かめる台と、生成器の断片が 5% 以上入ることの数えを置く。既存の赤は 10.2 で向きを付けた表を PR に付ける（このPRでは期待を直さない） | Sonnet | 1、2 |
| 4 | 本番 | 3〜6 節と 5.10。走査器（3.5 を含む）、凍った e626 の写し（ハッシュで固定）、和集合、流れ（5.5 の `shadow` からの carry、5.6 の比 2 と走査器の `open.valueStart` からの読み）、実行の秘密、7 つの経路、`SensitiveTextStreamBuffer` の呼び手の移し。2 の台で門の次元が全部 0 件、8.3 の速さ、3.5 の後の (1) の数（8.1）、Quint の対応表に本番の行を足す。`ToolActivityDisplay` は変えない（12' が 0 でなければ (ii) で変える、8.1）。**既存の試験の期待には触らない**（元帥の条件4） | muse | 1〜3 |
| 4' | 赤の直し（4 の枝の上の別のコミット） | 4 の本番の出力で既存の赤を流し直し、10.2 で1件ずつ向きを書いて、1・2 の期待を直す。3 の本当の後退は直さずに muse へ返す | Sonnet | 4 |

本番を走査器と流れの2本に分けない。走査器だけを先に入れると、流れ（変更前の流れ）と表示の読みが食い違う期間ができ、その期間の関門が定まらない。#194 も 4 に入れる（6節）。

## 13. 元帥の答え（2026-11-29、副元帥経由）と、残ること

### 答えと条件

1. **土台（走査器 ∪ 凍った e626）：認める。** 今ある決まり（`sensitive-text-legacy-copy.md`）に沿い、条件5 の比べにも当たる。条件5 の順の前倒し（最初から和集合をかぶせる。和に入れるのは凍った e626 そのもので、第3版の新しい読みは入れない）も、この答えで決まった。速さの門は「256KiB が変更前の 2.0 倍以内」でよい。
   - 条件：読み手が、生成器を直した後の全入力（117,817）で、次元ごとの 0 件と速さを測り直す。設計者の数字（2.3・2.4・8.3）のままでは通さない。
2. **次元 11 を次元 12 に替えること：条件つきで認める。**
   - (a) 読み手が、次元 11 の残りの全件で、画面（次元 12）では変更前と同じか少ないことを確かめる。
   - (b) preview が画面のほかに出ていく先が無いことを確かめる（ログ・MCP のイベント・takt-dash への送り・記録のファイルに、preview が確定の出力と別に書かれる経路）。経路があれば次元 11 は残し、元帥へ上げる。preview を使う所の一覧は 5.8b。
   - (c) S-preview を関門に入れる（8.1 の 13）。
3. **sensitive-stream-equality.pbt の「等しい」を「⊇（目印の数で）」に替えること：認める。**
   - 条件：書き換えは Sonnet がし、理由と、代わりに守っている性質の名前（S-leak、9 節の P10）を試験の中に書く。⊇ に替えた試験が、わざと漏らす変異（伏せを1つ外す）で落ちることを確かめる。9 節の P10 はこの答えのとおり「⊇」に替える。
4. 元帥の条件1〜6 と照らした表は下に置く。

### 前の答え：次元 11 は (i) で進める（READ-1 の前、副元帥経由）

前の版は、`ToolActivityDisplay` が preview を標準出力へ書き出す経路を見つけて、(i) 11 を 12 に替え、書き出しを比べる 12' を足す、(ii) 確定するまで preview を書き出さない、(iii) 11 を残して確定の位置か preview の伏せを変える、のどれにするかを返した。元帥の答えは次のとおり（副元帥の読み手への頼み `state/spec-711-read-opus.md` の写し）。

- (i) で進める。12' の比べは、変更前（e626）が同じ経路で書き出していた行と比べる。変更前も書き出していたなら、増えた目印だけを漏れと数える。書き出しの区切りも本番と同じにする。
- 12' が 0 件にならなければ、(ii)（確定するまで書き出さない）に切り替える。(iii) は採らない。
- gHeadJson が設計の形でも 2.0 倍に収まらない見込みなら、そう書く（速さのために伏せを弱める形は採らない）。

前の版がこの経路を「compact のモードで改行で終わった行が走っている間に出る」と書いたのは誤りで、READ-1 の重1 のとおり、出るのは `flush()` のときだけで、改行の無い末尾も含めて全部、expanded のモードでも出る（5.8b）。

### 2026-11-29 の元帥の決め（READ-1 を受けて）

| # | 決め | この版での形 |
|---|---|---|
| 1 | 次元 12' は (3) 位置で数える形を関門にする（変更前が書いた出現の2回目は数えない）。位置で追う台は Sonnet が作る。台ができたら、(1) の 2,894 件が位置で数えたときにどう分かれるかを表に残す | 8.1 の「次元 12'」。compact と expanded の両方、flush のときは preview の全部（改行の無い末尾も）。出現は入力の上の位置で同じとみなす。分かれ方の表は PR 2 |
| 2 | D 族の「変更前から伏せていない秘密」を直す対象に足す。直す形を書き、直した後に (1) で 2,889 件がどれだけ減るかを測る。同じ根の族をほかにも洗う | 3.5（規則、流れ、同じ根の族の表、伏せすぎ）。(1) の測りは 8.1 の「3.5 の後の (1)」 |
| 3 | gHeadJson の preview の読み直しの比を 2 にする。確定の出力が変わらないことを関門の台で確かめる | 5.6 の「比 2」、8.3。確かめは 8.1 の 13 の注（preview を呼ぶ／呼ばないで確定が同じ） |
| 4 | 流れと known の口でも実行の秘密を伏せる | 0 節、5.10、次元 14、P11 |
| 5 | C7 の 8 形はこの作り直しに入れない（#266）。「残る形」として書き、台に「変更前と同じく出す」で記録する | 8.1 の「残る形」 |
| 6 | 重1 を直す | 5.8b、この節の前の答えの注 |
| 7 | 中1・中2・中3・中6・軽1〜3 を直す | 中1：5.5・7節。中2：7節（preview の重さの上限のモデル）。中3：9節の「P10 の形」。中6：10.2 の 0。軽1：8.3・11節・2.2 の数の注は下。軽2：8.2。軽3：5.9 の注 2 |

軽1 の残り：2.2 の表の random-20261129「19,726」と 2.3 の「19,725」の差は、重ねを除く前と後の数で、矛盾ではない（READ-1 の軽1。読み手の測りでは重ねを除いた後が 19,725）。8.2 の「19,896」は族の中だけの異なり数（宣言した秘密を含めず、族をまたいだ重ねを除く前）である。

### 元帥の答え：規則に当たる3つの判断（2026-11-29、副元帥経由）

この版の案を副元帥に返し、元帥が3つとも案の形に条件を足して決めた。

1. **次元 12' は、上限なしの変更前と比べる形で関門にする。** 上限で偶然隠れていた秘密は、変更前からの漏れとして数える（8.1）。
2. **D 族は R1 を直す。** R1'・R2・R3・R4 は重い別の issue（https://github.com/j5ik2o/takt/issues/267）で、作り直しのすぐ後に直す。設計に「残る形」として書き（#266 と #267 の番号つき）、関門の台に「変更前と同じく出す」で記録して、退行を防ぐ（3.5、8.1）。R2 は #266 の次に直し、R3 は issue の中で、規則で見分けられるものと見分けられないものに分ける。
3. **P10 は案の形。** 狭めた分を P10-cap で守り、P10-cap が誤った赤を出すときの代わりの P10-cap' も置き、読み手が測ってどちらを採るか決める（9 節）。⊇ の性質が、伏せを1つ外す変異で落ちることは Sonnet が試験で確かめる。
4. 元帥から：作り直しの範囲が広がり続けているので、次の読みの後に、作り直しの本体と、あとで直す別の issue の一覧を1つの表にして元帥へ回す。その元の一覧は、この文書の末尾の「本体で直すもの／あとで直すもの」。

中1 の直し方（5.5）：READ-1 は「モデルを `RESUME_PREV = false` に直して違反を (d) に書く」か「変更前の流れと比べる不変条件を足す」を挙げた。この版はどちらでもなく、本番の形を「凍った読みの carry を `shadow` の保留から取る」に直し、モデルの `RESUME_PREV = true` をその形に対応させた。READ-1 の版は `resumeNewOnly` として残し、違反することを確かめた。変更前の流れのモデルと比べる不変条件は置いていない（7節 (d)）。設計の中の判断なので、問わずに書いた。

### 元帥の条件1〜6 と照らした表

| 条件 | この設計 |
|---|---|
| 1. 台の族の和で、変更前より漏らす入力が次元ごとに 0。生成器を直し、異なり数を増やしてから関門にする | 8.1・8.2。直した生成器で 117,817 入力（2.3）。READ-1 の測り直しで、門の次元 1〜10・12 は 0 件。11 は記録に回した（前の答え）。12' は位置で数える台で測る（PR 2） |
| 2. 速さは変更前と比べる。比は 4.32 以下、256KiB の時間は変更前の何倍以内か | 8.3。比 4.32 以下、時間 2.0 倍以下（答え 1 で決まった）。gHeadJson の行ごと＋preview は比 2 と走査器の読みの上限を前提に 1.71〜2.00 倍の見込み（5.5 の carry と 3.5 の重さは測っていない） |
| 3. M1 族・F7・preview・J-6・#231 のコマンド無しの -p を直す。別の Opus か Codex が読む。M1 族を意図して外したかを先に確かめる | 1 節（見落とし）、3.3（F7）、3.4（J-6・#231・M1）、3.5（D 族）、5.6（preview）。READ-1 が読んだ。この版の後にもう一度読む |
| 4. 単体試験の赤は Sonnet が1件ずつ向きを書いて直す。sensitive の外は通知の文面が変わっただけかを特に見る。muse には触らせない | 10.2（0 を足した）、12 節の 4' |
| 5. M1 族を2回直しても 0 にならなければ、第3版の和の考え方を作り直しの上にかぶせる案を試作で比べる | はじめから和集合をかぶせる形を採った。答え 1 で前倒しが決まった |
| 6. #194 は作り直しの上で組み直す。第16版の道は閉じる | 6 節。#194 の D 族の伏せていない秘密も 3.5 で直す |

## 確かめていないこと

- 2.3・8.3 の数は測りの候補 `rwU2` のもので、本番の形とは次の点が違う：走査器は試作のまま（3.3・3.4・3.5 の変更、`Finding`、`ResumeState` は無い）、5.4 の 3 は試作の文字列の `resume`（daemonEsc で出力が変わる、5.4）、5.5 の `shadow` からの carry は無い、5.6 の走査器の `open.valueStart` からの読みは無い、5.10（実行の秘密）は無い、`SensitiveTextStream`（DeepSeek・OpenCode の口）は測っていない。READ-1 が 2.3・8.3 を全入力で測り直した（READ-1 の表）。
- 3.5 の規則は、表示の範囲にだけ足した試作（`.tmp-design/fix1/dfix.ts`）で、READ-1 の 12' の一覧の 2,894 入力と、D・3-A の生成器の形を、上限なしの表示で測っただけである。流れ・known・12' の (1) の数は測っていない（本番の PR で測る、8.1）。試作は値の終わりから次の語の終わりまでを1つの範囲で伏せるので、伏せすぎの数（2.4）は本番の形より多く伏せた側の数である。
- 5.5 の直し（`shadow` からの carry）は、Quint のモデルでだけ確かめた。本番の形での M1 の後に 10,500 字の形（READ-1 の ADV3・ADV4）と速さは、本番の PR で測る。
- 比 2 の速さは gHeadJson と plainLog の行ごと＋preview だけを測った（5.6）。ほかの行は比 1.25 の READ-1 の測りのまま（比を大きくすると preview の仕事は減る向きなので、遅くなる向きは無い見込み）。確定の出力が比で変わらないことは 12 通りでだけ確かめた。
- 2.4 の測り直しは `over.ts` の3種 300 件だけで、#231・J-6・3.5 の伏せすぎの 50 行（8.4）は作っていない。
- `ResumeState` で daemonEsc の出力が変わらないことは、本番で P8 が確かめる。
- #231 のコマンドの無い `-p` の規則（3.4）と J-6 の規則の伏せすぎは測っていない。
- 既存の単体試験は流していない（数は比べの結果の JSON から数えた）。性能の試験 81 件は READ-1 が候補で流して通った。
- 次元 12' を位置で数える台は作っていない（Sonnet の PR 2）。READ-1 の (1) の 2,894 件が位置でどう分かれるかは、台ができてから表にする。
- Quint は `quint run` の乱択と場面の試験だけで、`quint verify`（TLC）は使っていない。
- 測りの台の写しと候補は `.tmp-design/`（コミットしない）にある。この版の測りは `.tmp-design/fix1/` で、load average はどれも 10 以下だった。

## 本体で直すもの／あとで直すもの

元帥の答え 4 のとおり、次の読みの後に元帥へ回す表の元である。「本体」は 12 節の PR 4（と台・red の PR 2・3）で直すもの、「あとで」は作り直しの後に別の issue で直すもの。

### 本体（この作り直し）で直すもの

| # | 直すもの | 節 | 関門・性質 |
|---|---|---|---|
| 1 | 和集合の土台（走査器 ∪ 凍った e626）と、表示・known・ranges | 2・4 | 次元 1〜5、P1〜P5 |
| 2 | M1 族（見落とし。凍った e626 の (a) が伏せる） | 1・3.4 | 次元 1〜12'、`holdNewOnly` |
| 3 | F7（くっついた語の各引用の中身を値にする） | 3.3 | 次元 2・3・6〜10 |
| 4 | 認証ヘッダの方式の語を見せる（変更前と同じ） | 3.4 | 10.1 |
| 5 | #231 のコマンドの無い `-p` | 3.4 | 次元 1〜12'、8.4 の 50 行 |
| 6 | #213 J-6 の閉じない引用 | 3.4 | 同上 |
| 7 | #194 D 族の、`\` を含む値の次の語（R1、2,323 入力） | 3.5 | 次元 1〜12'、8.1 の (1) の記録、`nextWordNoHold` |
| 8 | 流れの保留（`shadow` の切る位置）、読み直しの省き（gHeadJson）、強制の切りと `ResumeState`、凍った読みの carry を `shadow` から取る | 5.3〜5.5 | 次元 6〜10、P6・P8、Quint |
| 9 | preview（S-preview、比 2、走査器の `open.valueStart` からの読み、キャッシュをやめる） | 5.6 | 次元 12・12'・13、P7、8.3 |
| 10 | 見つけた値を `sensitiveValues` に入れる（試作の後退の直し） | 5.7 | P9、10.2 の 3 |
| 11 | `SensitiveTextStreamBuffer` の呼び手（DeepSeek・OpenCode）を `SensitiveTextStream` に移す | 5.8・11 | 次元 6〜10（`SensitiveTextStream`） |
| 12 | 実行の秘密を、流れ・preview・known・ranges でも伏せる | 5.10 | 次元 14、P11 |
| 13 | #194 の流れの7経路を、この流れの上で組み直す | 6 | 次元 6〜12' |
| 14 | 等しさの性質を ⊇ に替える（P10、P10-cap か P10-cap'） | 9 | 変異の確かめ（PR 3） |
| 15 | 台の直し（生成器の 2^53、第3版の `rnd()`、`over.ts` の種、12' を位置で数える台） | 2.4・8.1・8.2・8.4 | 台の自己検査（PR 2） |
| 16 | 既存の単体試験の赤の向き付けと期待の直し（Sonnet） | 10 | 10.2 |

### あとで直すもの（別の issue）

どれも変更前から残る漏れで、この作り直しでは増えも減りもしない。関門の台に「変更前と同じく出す」で記録して、退行を防ぐ（8.1 の「残る形」）。

| issue | 中身 | 入力の数（READ-1） | 順 |
|---|---|---|---|
| https://github.com/j5ik2o/takt/issues/266 | C7 の 8 形：AWS の secret（`/` 区切り、地の文）、`password is X`、`invalid api key: X`、`Incorrect API key provided: X`、`https://<token>@host`（パスワード無し）、ヘッダー名の無い `Basic X`、二重にエスケープされた JSON の `api_key`、接頭辞なしの 31 字 | 固定の 8 形（`READ-1-files/rd/c7.ts`） | 作り直しのすぐ後 |
| https://github.com/j5ik2o/takt/issues/267 の R2 | 長い値の一部の再出現（`token=\"a v… token=v…:<S>"`⏎`after <S>`） | 92 | #266 の次 |
| https://github.com/j5ik2o/takt/issues/267 の R1' | 閉じた値の次の語（`\` なし。`--password=''v…''`＋` <S> end`） | 56 | #267 の中で決める |
| https://github.com/j5ik2o/takt/issues/267 の R3 | 鍵の無い目印（`AKIA<S>git@…`、`glpat-<S>;` など）。規則で見分けられるもの（既知の接頭辞の後の短い値）と見分けられないものに分ける | 306 | #267 の中で分ける |
| https://github.com/j5ik2o/takt/issues/267 の R4 | 表示は伏せ、流れが後ろの文字を知らずに確定して出す（5.9 の注） | 77 | #267 の中で決める |

ほかに、この設計の範囲の外で、利用者が選ぶ設定として残るもの：`allowSensitiveData`（全文を残す設定）のときの NDJSON と OTLP のスパンは伏せの関数を通らない（READ-1 の「C7 の出口」）。issue にはしていない。
