# redaction-gate

秘密の伏せの作り直し（#283）の関門を測る台です。設計 `docs/design/redaction-rewrite.md` の 8 節（関門の定義）と 12 節の PR 2 に当たります。変更前（e626fcce3）と候補を同じ入力で流し、候補が変更前より多く秘密を出す入力を次元ごとに数えます。製品のコードは変えません。

入力の秘密は、どれも本物の鍵に似せない架空の値です（`Zq24Zq` など）。鍵の形に近い接頭辞は、実行時に断片をつないで作ります。

## 使い方

コマンドはリポジトリのルートから `node_modules/.bin/tsx` で流します。

```sh
tsx tools/redaction-gate/prepare.ts                      # .work/ に e626 の木・候補の木・表示の写しを作る
tsx tools/redaction-gate/selfcheck.ts                    # 台の自己検査（生成器と対照）
tsx tools/redaction-gate/gate.ts --candidate candidate --shard 0/10   # 漏れの次元（10 分割の 1 つ目）
tsx tools/redaction-gate/aggregate.ts candidate          # 分割の結果を次元ごとに足す
tsx tools/redaction-gate/speed.ts gate|edge|source|pair  # 速さ（8.3）
tsx tools/redaction-gate/over.ts                         # 伏せすぎの記録（8.4）
tsx tools/redaction-gate/residual.ts                     # 残る形の記録（#266・#267・40 入力・#290）
```

`prepare.ts` は、e626fcce3 を `git archive` で取り出し、作業ツリーの `src/shared` を写します。浅い clone では e626fcce3 が無いので、先に履歴を取ってください。どちらの木にも、preview と既知の値の伏せが何を伏せたかを範囲で返すフックを、決まった位置に差し込みます。差し込む位置が見つからなければ止まります。`.work/` はコミットしません。

`--candidate` には、`candidate`（作業ツリー）、`base`（e626 自身。自己検査）、`maskAll`、`mutant:<名前>`、`module:<パス>` を渡せます。`module:` は、リポジトリの外の実装を、`Impl` を返す関数を default export するモジュールとして読みます。

## 次元

| 次元 | 何を比べるか | 扱い |
|---|---|---|
| 1〜5 | 表示、known 2つ、ranges 2つ | 門 |
| 6〜10 | 流れの given・1回・行ごと・1文字ずつ・4KiB ずつ。`SensitiveTextStream` でも流す | 門 |
| 11 | 各 write の後の preview どうし | 記録 |
| 12 | 各 write の後の画面（確定 ＋ preview） | 門 |
| 12' | `ToolActivityDisplay` が標準出力へ書いた文字を、入力の位置で数える | 門 |
| 13 | preview の伏せ ⊇ その時点で flush したときの伏せ。preview を呼ぶかどうかで確定が変わらない | 門 |
| 14 | 実行の秘密が、どの出口にも3つの書き方のどれでも出ない（変更前と比べない） | 門 |

12' は、秘密の出現の各文字に、入力の位置を表す印の文字を割り当てて数えます。実装には本物の文字列を渡し、実装が返した確定・preview・既知の値の伏せの範囲から、表示に渡す文字列にだけ印を付けます。流した後に印を元の文字へ戻し、印を付けずに流した表示と1行ずつ同じかを確かめます。印を置けない文字、位置の決まらない文字列、表示の食い違いが出たら、台の誤りとして止まります。行の終わりと空白は表示の行の切り方を変えるので、印を付けません。

## 自己検査で確かめること

- 生成器：乱択の4つの生成器の異なり数が、作った数の 95% 以上で、設計 8.2 の数（20,000・29,976・19,853・19,896）と同じこと。同じ種から同じ並びが出ること。群ごとに重ねを除いた入力が 117,817 件であること
- 対照：e626 どうしは門の次元がすべて 0 件。`maskAll`（全部を伏せる）は次元 14 も含めて 0 件。7つの変異（表示・known・ranges・確定・`SensitiveTextStream`・preview の伏せをそれぞれ外す、preview を呼ぶと確定が変わる）が、それぞれの次元を赤にすること
- アダプターの正しさ：台が読む確定の列が、公開の redactor の出力と同じであること（`gate.ts` が全入力で確かめる）

CI の単体試験 `src/__tests__/redaction-gate.test.ts` は、e626 の木を使わずに、生成器と判定の仕組みだけを確かめます。

## 製品の形で初めて測れるもの

次のものは、PR 4 の本番の形（`ResumeState`、5.3 の 4 の照合など）が無いと測れません。台は行を持っていますが、今の候補で測った数は本番の形の数ではありません。

- daemonEsc の行ごと＋preview（`speed.ts edge`。2.0 倍を超えたら止めて副元帥へ上げる）
- 5.3 の 4 の照合の7条件（`speed.ts pair --pair <効率化あり>,<効率化なし>`。`prepare.ts --tree name=rev` で効率化を外した木を足す。1.2 倍を超えたら止めて副元帥へ上げる）
- 前の確定が伏せで終わったときに、次の確定の頭の `[REDACTED]` を省く流れ（`Commit.joinsPrevious`）と、確定を部分ごとに返す流れのアダプター（`emittingStream`）。PR 4 の流れは、このアダプターで読めるようにフックの差し込み位置を足す

## 速さの測り方

`speed.ts` は公開の redactor の時間を測り、1分の load average を数ごとに残します。測定の前と後と、測定の間（write 1,024 回ごと）に load average を見て、20 以上なら止まり、測っていた行を捨てます（設計 8.3 は 20 未満で測る前提）。測り終えた行は `.work/results/speed-<種類>.ndjson` に1行ずつ残るので、`--only <形の名前の頭>`（空白とコンマは `_` と書く）で形ごとに区切って流せます。縁の行（`edge`・`source`・`pair`）は、比べる2つを交互に5回流して最短を取る組を3回繰り返します。`gate.ts` も入力ごとに load average を見て、20 以上ならその分割を捨てて止まります。共有のマシンで流すときは、並列は漏れの門も含めて2本までにし、長い測定を裏で流しっぱなしにせず、分割や形ごとに区切って流してください。
