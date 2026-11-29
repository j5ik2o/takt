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
6. 元帥の答え（13 節）：土台・速さの門 2.0 倍・P10 の「⊇」は認められた。次元 11 を 12 に替えることは条件つきで認められたが、条件 (b) の経路（preview の行を標準出力へ書き出す `ToolActivityDisplay`）が見つかったので、次元 11 は残し、扱いを元帥へ返している。

---

## 0. 今の本番と e626 の差

作業ツリーは `origin/integration/takt-mcp` の先端（274dbf02a）から切った。e626fcce3 から先端までで、伏せのファイルに入った変更は次の2つだけである（`git diff e626fcce3 HEAD -- src/shared/utils/`）。

- `execution-secrets.ts`（新しいファイル）と `sanitizeSensitiveText(text, executionSecrets = getExecutionSecrets())`：実行の秘密を、伏せた後の文字列からさらに伏せる（c317a3d6b、#2073）。`collectEmbeddedSensitiveValues`・`collectTrackedEmbeddedSensitiveValues` も実行の秘密を値に足す（4580df131）。
- 流れの `write(text, source, substringValues?)`・`flush(source, substringValues?)` の第3引数（`providerEventLogger.ts` が credentials を渡す）。

試作はどちらも持っていない（e626 から切ったため）。本番はこの2つを保つ（11節）。関門の基準は e626 のままにする。実行の秘密は e626 に無いので、関門の測りでは実行の秘密を空にして流す（今の台と同じ）。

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
- 11 を 0 にするには、変更前と同じ所で確定するか、preview で鍵の無い文字まで伏せるかしかない。前者は #234 などの直しをやめることになり、後者は preview の伏せすぎになる。11 の扱いは 13 節で副元帥に返す。

### 2.4 伏せすぎ

比べの台の `over.ts`（JSON・echo・daemon の各 100 件、表 §3 と同じ作り方）を、変更前・試作・測りの候補 `rwU2`（2.3、`SHADOW=1 NO_PREVIEW_CACHE=1 LEAN=1`）で流した（2026-11-29 11:55、load average 約 11）。

| 種 | 実装 | 表示で読める | 流れ（行ごと）で読める | 後ろの行が全部読める | 表示の最悪 | 表示で半分未満の入力 |
|---|---|---:|---:|---:|---:|---:|
| JSON | 変更前 | 95.0% | 98.7% | 449/852 | 86.5% | 0/100 |
| | 試作 | 94.4% | 98.4% | 408/845 | 86.6% | 0/100 |
| | `rwU2` | 94.9% | 98.4% | 462/842 | 86.2% | 0/100 |
| echo | 変更前 | 99.9% | 99.9% | 615/865 | 98.8% | 0/100 |
| | 試作 | 99.8% | 99.8% | 751/851 | 98.8% | 0/100 |
| | `rwU2` | 99.9% | 99.9% | 587/852 | 98.8% | 0/100 |
| daemon | 変更前 | 99.9% | 99.9% | 734/834 | 99.2% | 0/100 |
| | 試作 | 99.9% | 99.9% | 761/861 | 99.2% | 0/100 |
| | `rwU2` | 99.8% | 99.8% | 740/840 | 99.2% | 0/100 |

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
  readonly ranges: readonly SensitiveRange[];   // findings の hidden ∪ 再出現（3.2 の S3）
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
  return [...displayRanges(text), ...knownValueRanges(text, values)];
}
export function sanitizeSensitiveTextWithKnownValues(text: string, source: unknown): string {
  const values = collectSensitiveStringValues(source);           // 走査器の値 ∪ 凍った e626 の集め
  return maskSensitiveRanges(text, [...sensitiveTextRanges(text, values.all), ...e626.composedRanges(text, values.legacy)]);
}
```

- `e626.displayRanges` は e626 の `displayRanges(text, legacySequentialRanges(text, []).ranges)` そのもの、`e626.composedRanges` は e626 の `sanitizeTextWithValues` の (d) 合成（`DISPLAYED_TWICE`）。
- `knownValueRanges` は試作の `knownValueRanges`（長い値はどこでも、4文字未満は語として）。e626 の `knownValueOccurrences` と同じ規則であることを PBT で確かめる（9節 P5）。
- 不変条件 D1（作りの上で成り立つ）：どの文字列でも、表示・ranges・known が伏せる位置は、e626 の同じ関数が伏せる位置を含む。

## 5. 流れ

### 5.1 状態

```ts
class SensitiveTextStream {
  readonly sensitiveValues: BoundedSensitiveValues;   // 渡された値 ∪ 流れの中で見つけた値（5.7）
  private carry: string;           // 確定済みで、続きの読みのためだけに窓の頭に置く文字列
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

窓は `carry + pending`。carry と `start` は強制の切りの後だけ空でない（5.5）。carry は凍った e626 の読みのための文脈（e626 の読みには `ResumeState` が無い）で、走査器は `start` から読む。

### 5.2 遷移

| 操作 | すること |
|---|---|
| `write(text, source, substringValues?)` | 値を集め、`pending += text`。5.4 で読み直しを省けるなら空の確定を返す。省けなければ窓を読み、切れる所（5.3）まで確定する。切れる所が無く、`pending` が `MAX_PENDING`（10,000）を超えたら強制の切り（5.5） |
| `flush(source, substringValues?)` | 窓の全部を、文の終わりが来たものとして読み、確定する。状態を空に戻す |
| `preview(source)` | 状態を変えない。`pending` を 5.6 の範囲で伏せ、8KiB に切って返す |

確定の伏せの範囲は、窓の上の `表示の範囲(窓) ∪ 既知の値の出現(窓) ∪ substringValues の出現` を、確定する区間に切ったもの。強制の切りと flush では、既知の値の、窓の末尾で切れた接頭辞も伏せる（試作の `knownValuePrefixAtEnd`）。

### 5.3 切れる所（保留）

切れる所は、窓の改行の直後 `c` のうち、次をすべて満たす最も後ろのもの。

1. 走査器の prefix モードの `open` より前（`c <= open.start`）
2. 走査器のどの `Finding.span` の内側でもない
3. **変更前の流れもそこで切る**：`c` の絶対位置が `shadow.cuts` に入っている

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

和集合のため、強制で確定する区間の範囲にも凍った e626 の表示の範囲を足す。凍った e626 の読みには resume が無いので、carry を置いた後の窓では e626 の読みは文の頭から読み直しになる。その間の漏れを防ぐのは、走査器側の resume と「長い開いた構文は全部伏せる」である（Quint `noResume` が resume を外すと `noLeak` に違反する）。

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
- 凍った e626 の表示（1つ目の項のうち凍った側）は、前に読んだときの `pending` の長さ `L` を覚え、`pending` が 1,024 字以下か、`1.25 × L` 以上に育ったときだけ窓の全体を読み直す。**読み直さない preview は、`pending` の全部を伏せる**（`[REDACTED]` だけを返す）。前の読みの範囲を使い回して末尾だけを伏せる形は採らない。新しい末尾で値が4文字に育つと、その値の前の出現まで伏せが変わる（5.6 の乱択の例）ので、使い回した前の範囲では S-preview が破れる。全部を伏せれば S-preview は保たれる。読み直しは等比で間が開くので、凍った読みの仕事は窓1つにつき窓の長さの定数倍で止まる。
- 代わりに、保留が 1,024 字を超えている間は、preview が読み直さない回に何も見せない。保留が長いのは、開いた構文の中にいるとき（その中身はもともと伏せる）か、`shadow` が開いたまま走査器も切らないときである。preview だけの伏せすぎで、確定の出力は変わらない（測っていない）。

測りの候補（`.tmp-design/impl/rwi/` の `SHADOW=1`）では、outer-quotes の 2 件、乱択の画面の 2 件が消えた（8.1 の 12）。

### 5.7 見つけた値を `sensitiveValues` に入れる

試作の流れは、走査で見つけた値を自分の中の集合（`known`）にだけ入れ、公開の `sensitiveValues`（`BoundedSensitiveValues`）には source の値しか入れなかった（REPORT.md:60）。`sensitiveValues` を読んでほかの文字列を伏せる呼び手（`tool-activity-display.test.ts` の「後の出力が明かした秘密で入力を伏せる」、`daemon-tool-turn.test.ts` の「前の入力で見つけた値で、別の道具の入力と出力を伏せる」）で、これは本当の後退になる（10節）。本番は、確定のたびに、走査器と凍った e626 が見つけた値を `sensitiveValues` に入れる（変更前の `maskingRanges` と同じ）。preview だけで見つけた値は入れない（変更前と同じ）。

### 5.8 `SensitiveTextStreamBuffer` と DeepSeek・OpenCode

DeepSeek の応答（`deepseek-harness/client.ts`）と OpenCode の応答（`OpenCodeStreamHandler.ts`）は redactor ではなく、`SensitiveTextStreamBuffer`（確定を `{text, ranges}` で返す）と `maskSensitiveTextChunks`（範囲を、提供元の断片の境で割る）を使う。試作はここを変えておらず、2つの経路は変更前の流れのままだった。

本番は `SensitiveTextStream`（5.1）が `SensitiveTextCommit` を返し、`SensitiveTextStreamBuffer` はその名前を残すか、呼び手2つを `SensitiveTextStream` に移して消す（12節の本番の PR で、呼び手を移して古い名前を消す）。`createSensitiveTextStreamRedactor` は `SensitiveTextStream` に `maskSensitiveRanges` を当てる薄い包みにする（今と同じ形）。

`sensitiveValues.legacyValues` を読む所（DeepSeek の `responseBoundaryRanges`、`tool-activity/sanitize.ts`）は、凍った e626 の合成 (d) の入力なので残す（`BoundedSensitiveValues` の `legacy`／`all` の2本は今のまま）。

### 5.8b preview を使う所（元帥の答え 2 (b) の確かめのため）

| # | 場所 | preview の行き先 |
|---|---|---|
| 1 | `src/features/daemon/toolTurn.ts:43` | `tool_output` の `tail` に入れる → `src/features/manager/daemonConversationPort.ts:230`（`tool_output` は port が `tui` の接続にだけ送る）→ IPC（`conversationIpcClient.ts`、`conversationTransferReceiver.ts:74` の型）→ `src/features/manager/toolActivityDisplayStore.ts:56`（`appendOutput(key, text, tail)`）→ `ToolActivityDisplay.ts:89-93`（`previews` に置き、`:122` で `classifyToolResult(entry.output + preview)` に使う）。設計者がたどったのはここまで。daemon の会話の記録（snapshot・保存）、MCP のイベント、takt-dash への送りに `tail` が入るかは、`tool_output` の型と `daemonConversationPort.ts:230` の絞りを見ただけで、先まではたどっていない（読み手が確かめる） |
| 2 | `src/shared/tool-activity/runningResult.ts:26` | `ToolActivityDisplay.ts:126-127`（`resultView`、末尾の `[REDACTED]` を落とす）と `:154`（展開表示の `projectToolActivity`）。その先の表示の外への行き先はたどっていない |
| 3 | `src/shared/ui/ToolActivityDisplay.ts:239-246`（流れの表示） | **preview を `state.pending` に足し、`drain(state, true)`（`:194-212`）が `writeLine` で書き出す**。動かして確かめた（`.tmp-design/perf/probe-tad.ts`、測りの候補の redactor）：compact のモードでは、走っている間に preview が書き出される。`"<S>Authorization: Bearer ⏎` ⏎ `x⏎` では、完了の前に `│ "<S>Authorization: Bearer ` と `│ [REDACTED]` の2行が出た（改行の無い末尾の `[REDACTED]` も出る）。改行の無いふつうの文字（`abc def ghi`）は完了まで出なかった。expanded のモードは完了の後にだけ書き出した。長く開いた値（`password="` の後に 30 行）では、走っている間は何も出ず、5.6 の preview の上限を入れても入れなくても、完了の後の出力は同じ（重ねて出したり、書き直したりはしなかった）。後の確定は `unpreviewed`・`unprinted`（`:187-192`）で、書き出し済みの preview の分を除いて書く。`writeLine` の行き先は `StreamDisplay.ts:52`（`console.log`）、`features/tasks/execute/outputFns.ts:87`（タスクの接頭辞つきの出力）、`core/workflow/engine/parallel-logger.ts:243`（並列の手順の接頭辞つきの出力）。TUI の会話の表示（`features/tui/`・`toolActivityDisplayStore.ts`）は `writeLine` が空の関数 |

**3 は、preview が画面の外へ出ていく経路である。** 改行で終わった preview の行は、確定の出力と同じ標準出力に書き出され、あとから取り消せない（端末のスクロール、パイプラインの記録、CI の記録に残る）。確定の出力とは別の行として書かれるのではなく、確定の出力の代わりに先に書かれ、確定の側はその分を書かない。元帥の答え 2 (b) の「その経路があれば次元11 は残し、元帥へ上げる」に当たるので、次元 11 は関門に残し、副元帥へ返した（13 節）。

この経路では、書き出された preview は「その時点の画面」ではなく、書き出しの和になる。後の write で前の文字の読みが変わって伏せが増えても（5.6 の乱択の例、5.9 の注の形）、書き出し済みの行は戻らない。次元 12（write ごとの画面）は各時点の比べで、この和とは同じではない。

### 5.9 流れの不変条件（まとめ）

| 名前 | 中身 | 確かめ |
|---|---|---|
| S-cons | 確定の元の文字列 ＋ pending ＝ 書いた文字列（carry は確定の末尾の写し） | Quint `conservation`、PBT P6 |
| S-bound | `pending.length <= MAX_PENDING + 最後の write の長さ` | Quint `boundedPending`、PBT P6 |
| S-window | 各確定は、その確定の時点の窓の表示（4節）が伏せる位置を伏せる | PBT P6 |
| S-leak | 確定の出力は、変更前の流れより目印を多く出さない | 関門 8.1、PBT P10。Quint `noLeak` はモデルの上で「書いた全体の表示」と比べる（モデルの読みは後ろの文字で変わらないので成り立つ） |
| S-skip | 読み直しを省いても出力は同じ | Quint `skipSound`、PBT P8 |
| S-preview | preview の伏せる位置 ⊇ 今 flush したときの伏せる位置 | Quint `previewCovers`、PBT P7 |
| S-values | 確定の後、`sensitiveValues` は確定した区間で見つけた値を含む | PBT P9 |

注：後ろの文字で前の読みが変わる形（試作の D-9 族、J-2・J-3 の続きの行。REPORT.md:61）は、確定の後でしか分からない。流れは行を止めないので、書いた全体の表示が伏せる文字を流れが見せることがある（変更前の流れも同じく見せる）。そのため流れの性質は S-window（確定の時点の窓）と S-leak（変更前の流れと比べる）の2つで書き、「書いた全体の表示」と比べる性質は置かない。関門（8.1）はこの形も含めて数える。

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

`specs/quint/redaction-rewrite/redactionStream.qnt`（モデル）と `redactionStream_test.qnt`（版と場面の試験）。流し方は同じディレクトリの README.md。quint 0.32.0。

### モデル

- 文は記号の列：`K` 鍵、`V` ふつうの文字、`P` 区切り、`Q` 引用符、`E` `\`、`N` 行の終わり。
- 2つの読み（`stepMode`）：新しい読み（`\` は行の終わりも含めて次の1文字をエスケープ）と、凍った e626 の読み（引用の中で `\` の直後の行の終わりはエスケープされず、値はそこで終わり、次の行は新しく読む）。モードは外・鍵の後・むき出しの値／くっついた語・引用の中・引用の中の `\` の後の5つ。
- 表示＝書いた全体の、2つの読みの和。
- 流れは2本を同じ write で動かす：`ref`（毎回読む）と `skip`（5.4 の 1・2 で省く）。5.4 の 3（`ResumeState` から読み直す）は、モデルではモードが状態そのものなので自明に正しく、別の版を置いていない。write は1〜2記号、flush は1回、`CAP`（MAX_PENDING の縮小）を超えたら強制の切り。
- 版は定数で選ぶ：`HOLD_UNION`（5.3 の 3、(d) の注）、`EMIT_UNION`（確定の範囲の和）、`RESUME`（5.5 の carry）、`PREVIEW_UNION`（5.6）、`ESCAPE_PARITY`・`FROM_LAST_SCAN`・`SKIP_NEW_ONLY`（5.4 の 2）。`SKIP_NEW_ONLY = true` が本番の形（走査器の `open` だけで省く）で、このとき `PREV_CLOSERS` は効かない。`skipUnion`（e626 の読みの開いた引用でも省き、閉じも両方で探す）も正しい別の形で、`newClosersOnly`（e626 の読みの開いた引用で省くのに、閉じは新しい読みでしか探さない）が誤りの形である。

### (a) 不変条件と、壊した版で違反する

`safety` = `conservation ∧ boundedPending ∧ noLeak ∧ previewCovers ∧ skipSound`。

| 版 | 壊した所 | 狙う不変条件 | `quint run`（max-steps 16、50,000、seed 7） | 場面の試験 |
|---|---|---|---|---|
| `design`（CAP 4） | なし | `safety` | 違反なし（12 steps・20,000・seed 1/2/3、16 steps・50,000・seed 4） | `forcedCutResumesTest` 通る |
| `designWide`（CAP 16） | なし | `safety` | 違反なし（16 steps・30,000・seed 1/2） | `m1HiddenTest`・`escapedQuotesSkippedTest` 通る |
| `holdNewOnly` | 保留を新しい読みだけで決める | `noLeak` | **違反** | `holdNewOnlyWide.m1LeaksTest`（M1 で漏れる）通る |
| `emitNewOnly` | 確定の範囲を新しい読みだけにする（試作の流れ） | `noLeak` | **違反** | — |
| `noResume` | 強制の切りの後を新しく読む | `noLeak` | **違反** | `forcedCutLeaksTest` 通る |
| `previewNewOnly` | preview を新しい読みだけにする | `previewCovers` | **違反** | — |
| `escapeAny`（CAP 8） | `\` が1つでもあれば引用符をエスケープとみなす | `skipSound` | **違反** | `doubleBackslashQuoteTest`（`\\"` で閉じる）通る |
| `skipUnion`（CAP 8） | 省く判断に e626 の読みの開いた引用も使い、閉じも両方の読みで探す（`SKIP_NEW_ONLY = false`、設計でない別の正しい形） | `safety` | 違反なし | — |
| `newClosersOnly`（CAP 16） | 省く判断に e626 の読みの開いた引用を使うのに、閉じは新しい読みのものしか探さない | `skipSound` | 違反なし（届かない） | `previousCloserMissedTest`（M1 の2行目の後の `\`⏎）で違反を確かめた |
| `fromLastWrite` | 閉じの文字を最後の write の頭から探す | `skipSound` | **違反** | — |

`newClosersOnly` の違反は、M1 の2行目まで（13 記号）を読んだ後でしか起きず、乱択では届かなかった。場面の試験で確かめた。

### (b) 届く状態（witness）

`design`、12 steps、20,000 サンプル、seed 1（`safety` を同時に見て違反なし）。

| witness | 届いた trace |
|---|---|
| 強制の切り `wForcedCut` | 8,175 |
| 改行のある write を省いた `wSkippedNewline` | 192 |
| 強制でない確定 `wUnforcedCut` | 7,308 |
| 確定した記号のうち、e626 の読みだけが伏せるもの `wPreviousOnlyHide` | 21 |
| 強制の切りの後に、carry で値の続きを伏せる `wResumeHides` | 2,021 |
| preview が何かを伏せる `wPreviewHides` | 6,361 |

`designWide`（16 steps・30,000・seed 1）では順に 1,093／954／13,733／33／384／10,679。設計の版は `SKIP_NEW_ONLY = true`（5.4 は走査器の `open` だけで省く）。

### (c) 設計との対応

本番のコードはまだ無いので、設計の節と対応させる。muse の本番の PR で、この表に本番の行を足す。

| モデル | 設計 |
|---|---|
| `stepMode(prev = false)` | 3節の走査器の引用の読み（`\` の後を1文字エスケープ、引用は行をまたぐ） |
| `stepMode(prev = true)` | 凍った e626 の (a) の引用の式（1節）。`\`＋行の終わりで値が終わる |
| `displayHid` | 4節の `displayRanges` |
| `lastCut`（`HOLD_UNION`） | 5.3 の 1〜3（3 は (d) の注のとおり近似） |
| `attempt` の強制の切り（`RESUME`） | 5.5 |
| `writeSkip`・`closerIn`（`ESCAPE_PARITY`・`PREV_CLOSERS`・`FROM_LAST_SCAN`） | 5.4 |
| `previewHid`・`flushNowHid` | 5.6 |
| `flushOf` | 5.2 の flush |

### (d) 範囲（見ていないもの）

- 読みの中身：鍵の種類、URL、ヘッダ、既知のトークン、PEM。モデルの読みは引用と `\` と行の終わりだけを持つ。
- 5.4 の 3 で文脈を落とす誤り（試作の文字列の `resume` で daemonEsc の出力が変わった形）。モデルの読みは文脈を持たないので出ない。PBT の P8 が見る。
- 後ろの文字で前の読みが変わる形（D-9、J-2・J-3、外側の引用の偶奇）。モデルの2つの読みは、どちらも位置 i の読みが i までの文字で決まる。
- 凍った e626 の (b) なぞりと (d) 合成（連なり）。モデルの e626 の読みは (a) の引用の規則だけである。
- 既知の値・値の集め・`substringValues`・8KiB の切り詰め・preview の変更前の項（5.6 の最後の項）。
- 変更前の流れの保留（`shadow`）。モデルの `HOLD_UNION` は「e626 の読みがその改行で外にいる」で切れる所を決める。モデルの読みは位置 i の状態が i までの記号で決まり、外にいる所で状態が戻るので、`shadow` を「最後に外にいた改行から読む」として持っても同じ切る位置になる（この点は一致する）。一致しないのは `shadow` の上限で、本番は `shadow.text` が `MAX_PENDING` を超えたら変更前の強制の切りと同じく頭を進める。そこから先は e626 の読みを新しく読むので、書いた全体の表示より多く出すことがありうる。これは変更前の流れも同じ所で同じく読み直す形で、関門（変更前の流れと比べる）では数えるが、モデルの `noLeak`（書いた全体の表示と比べる）には入れていない。
- 強制の切りの「末尾近くの開いた構文は保留に残す」と「何も開いていなければ最後の語を残す」。モデルの強制の切りは窓を全部確定する。

## 8. 関門の定義（Sonnet が台を作る）

### 8.1 漏れ

- 入力：比べの台 `rig/inputs.ts` の7群（#2103・固定・#194・extra・乱択・第3版の台の族・issue の変種）の和を、(text, 宣言した秘密) で重ねを除いたもの。乱択の生成器は 8.2 で直したものを使う。
- 漏れ：宣言した秘密の4字の窓のどれかが、候補の出力に、変更前（e626fcce3 の `git archive`）の同じ次元の出力より多く出る入力。
- 次元（それぞれ0件）：
  1. 表示 `sanitizeSensitiveText`（実行の秘密は空）
  2. known `sanitizeSensitiveTextWithKnownValues(text, {command: text})`
  3. known `sanitizeSensitiveTextWithKnownValues(text, {})`
  4. ranges `sensitiveTextRanges(text, 空)`（位置で比べる）
  5. ranges `sensitiveTextRanges(text, 宣言した秘密)`（位置で比べる）
  6〜10. 流れ（redactor）の given・1回・行ごと（400行以下）・1文字ずつ（300字以下）・4KiB ずつ（4KiB 超）
  11. 各 write の後の preview（write が 400 以下のとき。比べるのは、表と同じく同じ番号の write の後の preview どうし）
  12. 各 write の後の画面（その時点までの確定の出力 ＋ preview。11 と同じ write）
- 除外は足さない。12 は表に無かった次元で、11 と並べて足す。
  13. 性質 S-preview（preview の伏せ ⊇ 今 flush したときの伏せ）が、どの write の後でも成り立つ（元帥の答え 2 (c)。PBT の P7 と同じものを、8.1 の入力の全部で流す）
- 次元 11 は元帥の答え 2 で「12 に替えてよい（条件つき）」となったが、条件 (b) の経路が見つかった（5.8b の 3）ので、**次元 11 は関門に残す**。2.3 の測りで 11 だけが 0 にならないので、このままでは関門を通らない。扱いは 13 節で元帥へ返している。
- `SensitiveTextStream`（DeepSeek・OpenCode の口）でも 6〜10 を流す。確定の `{text, ranges}` に `maskSensitiveRanges` を当てたものを、変更前の `SensitiveTextStreamBuffer` の同じものと比べる。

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

### 8.3 速さ

- 64→256KiB の比：表 §4-2 の 4 つの形（plainLog・jsonLog・gHeadJson・daemonEsc）× 4KiB／行ごと × preview あり／なし の 16 行と、#233 の形（開いた `"` の中に短い行、行ごと）を足した 18 行の、どれも **4.32 以下**（3回の最短）。4.32 は変更前の最大（表 §4-2）。変更前自身が 4 を超える行が4つあり（4.32・4.19・4.18・4.15）、64KiB 側が 8〜262ms と小さいので比が揺れる。4.32 を超えた行は、load average 20 以下で1回だけ測り直し、2回とも超えたら落とす。
- 256KiB の時間：同じ 18 行のどれも、**変更前の 2.0 倍以下**（3回の最短どうし）。#233 の行は変更前が2乗で 256KiB を測れないので、この門の外にし、比の門だけを当てる。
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
- 既存の性能の試験（`sensitive-text-sanitize.performance.test.ts`、64KiB 500ms・256KiB 2000ms を含む。今の先端では 81 件）は緩めない。測りの候補を公開の口（`sensitiveText.ts` の表示・known・redactor）に差して流すと、**81 件とも通った**（231 秒、2026-11-29 12:09〜12:12、load average 23→10、`.tmp-design/perf/`）。ただし `sanitizeTextWithValues` と `Phase1ExecutionLog` の試験は今の本番のままの関数を通るので、本番の形では本番の PR で流し直す。
- 測りは load average を一緒に記録し、50 を超えている間は測らない。

### 8.4 伏せすぎ（門ではなく記録）

`over.ts` の3種で、表示と流れの「読める割合」を変更前・候補で並べて出す。門にはしないが、表示で半分未満しか読めない入力が変更前より増えたら、本番の PR の本文に書く。#231 のコマンドの無い `-p` の伏せすぎは、`-p` のよくある使い方（`mkdir -p`・`docker run -p 8080:80`・`ssh -p 22`・`pytest -p no:cacheprovider`・`cp -p` など）を並べた 50 行で、変更前と同じだけ読めることを見る。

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
| P7 | S-preview：どの write の後でも、preview の伏せる位置 ⊇ 写しの redactor で今 flush したときの伏せる位置 | P6 と同じ |
| P8 | S7 と S-skip：5.4 の 1〜3 で読みを省く流れと、毎回窓の全体を読む参照の流れ（試験の中に置く、5.2 を素直に書いたもの）が、どの割り方でも同じ確定と preview を返す | 開いた引用・`\` の連なり・外側の引用・改行を多く含む断片、daemonEsc と gHeadJson の頭 |
| P9 | S-values：`write` の後、確定した区間で走査器と凍った e626 が見つけた値が `sensitiveValues` にある | P6 と同じ |
| P10 | 流れ ⊇ 変更前の流れ（`legacy-sensitive-stream.ts` の写し、目印の数で）。今の `sensitive-stream-equality.pbt.test.ts`（等しい）を、元帥の答え 3 のとおり Sonnet が書き換える。試験の中に、理由と代わりに守る性質の名前（S-leak）を書き、伏せを1つ外す変異で落ちることを確かめる | 今の生成器 |

P10 を「⊇」に替えるのは、流れが変更前と同じであることをやめる設計（#194 の目的）から来る。今の性質は1本目の PR の「流れは変更前の流れのまま」を確かめていた。「⊇」は「等しい」より弱いので副元帥へ返し、元帥が認めた（13 節の 3）。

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
| J-6 | 出す | 閉じないまま終われば伏せる | 多く伏せる |

### 10.2 Sonnet が1件ずつ向きを付ける基準

赤の試験ごとに、期待の文字列と本番の文字列を、元の文字列の位置で並べ（`[REDACTED]` を元の区間に戻す）、次で分ける。

赤の向き付けと期待の直しは Sonnet がする（元帥の条件4。muse は既存の試験の期待に触らない）。sensitive の外の赤（manager-turn-failure-notification など）は、特に「伏せの変更で通知の文面が変わっただけか」を、元の文字列の位置で並べて確かめる。

1. **多く伏せる**：本番の伏せる位置 ⊋ 期待の伏せる位置。期待を本番に合わせて直してよい。直すときは、増えた位置がどの 10.1 の行によるかを試験の名前か注釈に書く。
2. **形が変わる**：伏せる位置の集合は同じで、`[REDACTED]` の数や区切り、確定の分け方だけが違う。期待を直してよい。10.1 の行を書く。
3. **本当の後退**：期待が伏せていた位置のどれかを本番が見せる。**期待を直さない**。本番の誤りとして muse に返す。試作の tool-activity-display の1件（`echo revealed-value` が `revealed-value` を出す）と daemon-tool-turn の1件は 5.7 の後退で、本番では赤のままではいけない。
4. 位置で並べられない（伏せ方の文字列以外が変わった、例外が変わった）ものは、副元帥に上げる。

性質の試験（`*.pbt.test.ts`）の赤は 1〜3 で分けず、性質が正しいかを先に読む。性質を変えるなら 9 節の表に書いてから変える。

## 11. 公開の関数の署名と呼ぶ側

既定どおり、4つの公開の関数の署名は変えない。

| 関数 | 署名（今と同じ） | 呼ぶ側（`src` の本番のコード） |
|---|---|---|
| `sanitizeSensitiveText` | `(text: string, executionSecrets?: readonly string[]) => string` | 58 ファイル（`grep -rlw sanitizeSensitiveText src`、テストを除く） |
| `sensitiveTextRanges` | `(text: string, values: ReadonlySet<string>) => SensitiveRange[]` | `core/workflow/phase1-execution-log.ts`、`infra/deepseek-harness/client.ts`、`shared/utils/sensitive-stream.ts` |
| `sanitizeSensitiveTextWithKnownValues` | `(text: string, source: unknown) => string` | `core/workflow/companion/selection.ts`、`dynamic-facets/dynamicFacetSelectorCoordinator.ts`、`dynamic-parallel/selector-coordinator.ts`、`infra/opencode/attempt-runner.ts`、`infra/opencode/OpenCodeStreamHandler.ts`、`shared/tool-activity/presentation.ts`、`shared/tool-activity/sanitize.ts` |
| `createSensitiveTextStreamRedactor` | `() => SensitiveTextStreamRedactor`（`write(text, source, substringValues?)`・`flush(source, substringValues?)`・`preview(source)`・`sensitiveValues`） | `core/logging/providerEventLogger.ts`、`features/daemon/toolTurn.ts`、`features/workerPool/remoteTaskExecutor.ts`、`shared/tool-activity/runningResult.ts`、`shared/ui/ToolActivityDisplay.ts` |

試作は `write`・`flush` の第3引数 `substringValues` と、`sanitizeSensitiveText` の `executionSecrets` を落としていた（e626 から切ったため）。本番は保つ。

ほかの export で、呼ぶ側があるもの（変えない）：`previousSensitiveTextRanges`・`previousDisplayRanges`・`substringSensitiveRanges`・`collectTrackedEmbeddedSensitiveValues`（`phase1-execution-log.ts`・DeepSeek）、`TrackedSensitiveValues`・`legacyValues`（DeepSeek・`tool-activity/sanitize.ts`）、`BoundedSensitiveValues`・`createBoundedSensitiveValues`（10 ファイル）、`sanitizeSensitiveValueWithKnownValues`（toolTurn）、`sanitizeSensitiveValueWithStringReplacerAndKnownValues`（OpenCode の道具の入力）。これらは凍った e626 の側から今と同じものを返す。

変えるのは `SensitiveTextStreamBuffer`（DeepSeek・OpenCode の2か所）だけで、5.8 のとおり呼び手を `SensitiveTextStream` に移す。`SensitiveTextCommit` の形は変えない。

## 12. 分け方（PR と順）

| # | PR | 中身 | 担当 | 前提 |
|---|---|---|---|---|
| 1 | 設計 | この文書と `specs/quint/redaction-rewrite/` | Opus（この枝） | 別の Opus の読み |
| 2 | 台 | 比べの台を `tools/redaction-gate/` に置く（7群、8.2 の生成器の直し、8.1 の12次元、8.3 の速さ、8.4 の伏せすぎ、e626 の `git archive` を作る手順）。本番のコードは触らない。e626 を候補にして流すと全次元が 0 件であること（台の自己検査）を PR に書く | Sonnet | 1 |
| 3 | red | 9 節の性質と、10.1 の形の固定例を足す（落ちる）。既存の赤は 10.2 で向きを付けた表を PR に付ける（このPRでは期待を直さない） | Sonnet | 1、2 |
| 4 | 本番 | 3〜6 節。走査器、凍った e626 の写し（ハッシュで固定）、和集合、流れ、7 つの経路、`SensitiveTextStreamBuffer` の呼び手の移し。2 の台で全次元 0 件、8.3 の速さ、Quint の対応表に本番の行を足す。**既存の試験の期待には触らない**（元帥の条件4） | muse | 1〜3 |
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

### 2 (b) について、設計者が見つけたこと（元帥へ返す）

5.8b の 3 のとおり、`ToolActivityDisplay` の流れの表示は、改行で終わった preview の行を標準出力へ書き出す（`ToolActivityDisplay.ts:239-246`、`:194-212`）。行き先は `console.log`・タスクの接頭辞つきの出力・並列の手順の出力で、端末だけでなく、パイプラインや CI の記録にも残りうる。確定の出力と「別に」書くのではなく、確定の出力の代わりに先に書く形だが、書いた後で取り消せないので、元帥の答え 2 (b) の「経路」に当たると判断した。そのため、この設計では次元 11 を関門に残している（8.1）。次元 11 は 2.3 の測りで 0 にならないので、このままでは関門を通らない。元帥に決めてほしいのは次のどれか。

- (i) 3 の経路を「画面」とみなして 11 を 12 に替える（12 は書き出しの和ではなく各時点の比べなので、書き出しの和で比べる次元 12' を足すのがよい：`ToolActivityDisplay` の compact のモードに同じ write の列を流し、書き出した行の連結を変更前と比べる）。12' の数は**測っていない**（次元 11 の残りの入力で流せば出る。台の `.tmp-design/perf` は公開の口を候補に差してあるので、そのまま使える）。
- (ii) 3 の経路で preview を書き出さないようにする（改行で終わった preview の行も、確定するまで書き出さない。`ToolActivityDisplay` の振る舞いが変わり、流れの表示が確定まで遅れる）。本番の PR の範囲が広がる。
- (iii) 11 を残し、確定の位置を変更前に戻すか、preview で鍵の無い文字まで伏せる（2.3）。

設計者が推すのは (i) の 12' を足す形である。12' は書き出された文字そのものを比べるので、3 の経路の漏れを直接数える。

### 元帥の条件1〜6 と照らした表

| 条件 | この設計 |
|---|---|
| 1. 台の族の和で、変更前より漏らす入力が次元ごとに 0。生成器を直し、異なり数を増やしてから関門にする | 8.1・8.2。直した生成器で 117,817 入力（2.3）。次元 11 だけが 0 にならない（上の 2 (b)） |
| 2. 速さは変更前と比べる。比は 4.32 以下、256KiB の時間は変更前の何倍以内か | 8.3。比 4.32 以下、時間 2.0 倍以下（答え 1 で決まった） |
| 3. M1 族・F7・preview・J-6・#231 のコマンド無しの -p を直す。別の Opus か Codex が読む。M1 族を意図して外したかを先に確かめる | 1 節（見落とし）、3.3（F7）、3.4（J-6・#231・M1）、5.6（preview）。この文書の後に別の Opus が読む |
| 4. 単体試験の赤は Sonnet が1件ずつ向きを書いて直す。sensitive の外は通知の文面が変わっただけかを特に見る。muse には触らせない | 10.2、12 節の 4'。はじめの版は本番の PR（muse）で期待を直すと書いていたので直した |
| 5. M1 族を2回直しても 0 にならなければ、第3版の和の考え方を作り直しの上にかぶせる案を試作で比べる | はじめから和集合をかぶせる形を採った。答え 1 で前倒しが決まった |
| 6. #194 は作り直しの上で組み直す。第16版の道は閉じる | 6 節 |

## 確かめていないこと

- 2.3・2.4・8.3 の数は測りの候補 `rwU2` のもので、本番の形とは次の点が違う：走査器は試作のまま（3.3・3.4 の変更、`Finding`、`ResumeState` は無い）、5.4 の 3 は試作の文字列の `resume`（daemonEsc で出力が変わる、5.4）、5.6 の preview の重さの上限は無い（キャッシュを切っただけ）、`SensitiveTextStream`（DeepSeek・OpenCode の口）は測っていない。
- `ResumeState` で daemonEsc の出力が変わらないことは、本番で P8 が確かめる。
- preview の重さの上限（5.6）を入れた後の gHeadJson・#233 の preview つきの時間と、preview の末尾が伏せられる量は測っていない。
- #231 のコマンドの無い `-p` の規則（3.4）と J-6 の規則の伏せすぎは測っていない。
- 既存の単体試験は流していない（数は比べの結果の JSON から数えた）。性能の試験（64KiB 500ms・256KiB 2000ms）も候補では流していない。
- 次元 11 の残りが全部「画面では同じ」ことは、12 が 0 であることと、例4つ（`.tmp-design/probe-pv2.ts`）で確かめた。全件を1件ずつは見ていない。
- Quint は `quint run` の乱択と場面の試験だけで、`quint verify`（TLC）は使っていない。
- 測りの台の写しと候補は `.tmp-design/`（コミットしない）にある。load average が 50 を超えた間（11:00 前後に 86、11:11 に 54）の測りは止めて捨て、測り直した。
