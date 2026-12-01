# 共有 TAKT の切替手順

フォークの共有 TAKT（`~/local/takt-custom`）を新しいビルドへ切り替えるときの運用手順です。本家に提案する内容ではありません。

この文書は手順の記録です。書いた時点では、共有のパス・設定・プロセスに対してどのコマンドも実行していません。

## 配置の形

- 実体は版ごとのディレクトリに置きます。名前は `~/local/takt-custom-<コミットの短縮SHA>` です（例: `~/local/takt-custom-f6c0d505`）。
- `~/local/takt-custom` は、使用中の版を指すシンボリックリンクです。利用者はこのリンク経由で `takt` を起動します。
- 切替は、新しい版のディレクトリを置いてからリンクの向き先を変える操作です。既存の版のディレクトリは上書きしません。
- この手順は、`~/local/takt-custom` がすでにリンクになっていることを前提にします。実ディレクトリのままの場合、手順 5 の `ln -sfn` はそのディレクトリの中にリンクを作ってしまいます。先に実ディレクトリを版別の名前へ移してから、リンクを作ります。

## 切替の前に知っておくこと

`takt manager`、`takt director`、`takt-mcp` は、起動した時点のプログラムを読み込んだまま動き続けます。リンクを切り替えても、起動済みのものは新しい版になりません。以下では、この3つをまとめて「常駐するコマンド」と呼びます。`takt-mcp` には、MCP クライアントが子プロセスとして起動したものと、`takt-mcp --http` で常駐させたものの両方を含みます。`takt-mcp` は、ゴールの再開時と、登録案の承認・取り下げ時に daemon へ接続します。

daemon を必要とするコマンドは、起動中の daemon を次のように扱います。

| 起動中の daemon | 扱い |
|---|---|
| バージョンが同じで、daemon が起動時に記録した実パスが、コマンドのパスの今の実体と同じ（リンク経由と実パスの違いだけ） | そのまま接続する。PID は変わらない |
| バージョンが同じで、別の版のディレクトリから起動されている | `SIGTERM` で止め、自分の版の daemon を起動する |
| バージョンが違う | `SIGTERM` で止め、自分の版の daemon を起動する |

コマンド自身のプログラムファイルが見つからない場合（版のディレクトリを消した後など）の扱いは、起動中の daemon によって変わります。バージョンが同じでパスの文字列が違う daemon は、止めずにエラーで終わります。自分の daemon を起動できないコマンドが、動いている daemon を止めないためです。バージョンが違う daemon は、この確認より先に止めます。その後の起動に失敗するので、daemon は止まったままになります。版のディレクトリは、そこから起動したコマンドをすべて終了してから消します。

このため、古い版から起動した常駐するコマンドが残ったまま新しい版のものを起動すると、両者が互いの daemon を交互に止めます。切替では、古い版の常駐するコマンドを先にすべて終了します。

同じファイルかどうかは、接続するたびに判定します。daemon 側は起動時に記録したパスをそのまま使い、コマンド側のパスだけをその時点のリンクの向き先で解決します。daemon が動いている間にその場所が別の版へのリンクに置き換わっても、古い daemon を新しい版と取り違えません。その代わり、実ディレクトリだった時期のパスを記録している daemon は、中身が同じファイルのままでも、実パスで起動したコマンドが最初に接続したときに一度だけ入れ替わります。

コマンド側には取り違えが残ります。パスをリンクの文字列で覚えているコマンドは、リンクが新しい版へ切り替わると、バージョンが同じなら、新しい版の daemon を自分の配置とみなして接続します。古い版の daemon が動いていればそれを止め、daemon がなければリンク経由で新しい版の daemon を起動します。どちらの場合も、コマンド自身は古い版のプログラムのままです。パスをリンクの文字列で覚えるのは、通常は、その場所が実ディレクトリだったときに起動し、後からリンクに置き換えられた場合だけです。これも、古い版の常駐するコマンドを先に終了する理由です。

2026-11-24 の切替では、この扱いに不具合がありました（[#110](https://github.com/j5ik2o/takt/issues/110)）。切替前から動いていた manager が `~/local/takt-custom/...` という文字列で daemon のパスを覚えており、daemon が記録した実パス `~/local/takt-custom-f6c0d505/...` と文字列が違うだけで daemon を止め続けました。#110 の修正を含む版では、コマンドのパスがリンクで、daemon の記録がそのリンク先の実パスなら、同じ配置として扱います。修正を含まない版から起動した常駐するコマンドには修正が効かないので、終了させる必要があります。

## 手順

実行中の作業がない短い時間帯に行います。`<新>` は新しい版の短縮SHA、`<旧>` は切替前の版の短縮SHAです。設定ディレクトリを `TAKT_CONFIG_DIR` で変えている場合は、以下の `~/.takt` をその場所に読み替えます。

1. **実行中の作業がないことを確認する。** 実行中のゴールやタスクがあれば、終わるのを待ちます。現在の daemon は次で確認し、PID・`version`・`cliPath` を控えます。`daemon.json` が存在せず daemon 未起動（`absent`）を確認できた場合は、リンク先のみ控えます。

   ```sh
   jq '{pid,version,cliPath}' "${TAKT_CONFIG_DIR:-$HOME/.takt}/daemon.json"
   readlink ~/local/takt-custom    # 戻すときに使うので控える
   ```

2. **古い版の常駐するコマンドをすべて終了する。** 開いている `takt manager` と `takt director` の画面をすべて閉じます。`takt-mcp` は、起動元の MCP クライアントを終了するか、`takt-mcp --http` のプロセスを止めます。残っていないことを確認します。

   ```sh
   pgrep -f 'takt.*(manager|director)|takt-mcp|app/mcp/index\.js'
   ```

   この検索は、コマンドラインに `takt` と `manager` を含むだけの無関係なプロセス（takt のチェックアウトで開いたエディタなど）も拾います。表示された PID を起動元の管理画面と照合します。残っている PID を識別できない場合は切替を止めます。

3. **古い daemon の停止を確認する。** 古い版で `takt daemon stop` を実行し、終了コードが 0 であることを確認します。手順 1 で控えた PID のプロセスが終了したことをプロセス一覧で確かめます。なお、手順 1 で `daemon.json` が存在せず daemon 未起動（`absent`）を確認できていた場合は、控えた PID の終了確認は求めずそのまま切替を進めます。

   手順 2 で確認した起動元と、TAKT の記録に書き込むプロセスがすべて停止し、自動再起動も無効になっていることを確かめます。どれか一つでも確認できない場合は、ここで切替を中止します。`daemon.json` が消えたことは補助確認に使います。

4. **新しい版を配置する。** 2026-11-29 の上流取り込みを含む版へ移る場合は、先に下の「配備前と復元前に対象を確定する」と配備前の控えを済ませます。ビルドした一式を `~/local/takt-custom-<新>` に置きます。`~/local/takt-custom-<旧>` は残します。

5. **リンクを切り替える。**

   ```sh
   ln -sfn takt-custom-<新> ~/local/takt-custom
   readlink ~/local/takt-custom    # takt-custom-<新> であること
   ```

6. **新しい版の manager を起動する。** `takt manager` を起動します。daemon は manager が自動で起動します。止めていた `takt-mcp` もここで起動し直します。

7. **PID を照合する。** `cliPath` が新しい版のディレクトリを指し、その PID のプロセスが動いていることを確認します。

   ```sh
   jq '{pid,version,cliPath}' "${TAKT_CONFIG_DIR:-$HOME/.takt}/daemon.json"         # cliPath が ~/local/takt-custom-<新>/dist/app/daemon/index.js
   ps -p <daemon.json の pid> -o pid,lstart
   ```

   続けて manager をもう1つ起動し、`daemon.json` の `pid` が変わらないことを確認します。変わる場合は、古い版から起動した manager、director、`takt-mcp` のどれかが残っています。手順 2 に戻ります。PID が変わらなくても、残った古いコマンドがまだ daemon に接続していないだけのことがあります。残っていないことの確認は、手順 2 の検索で行います。

## 戻し方

切替時に 2026-11-29 の上流取り込み（#252）を含む版へ移り、そこから 2026-11-29 より前の版へ戻す場合は、先に下の #252 の手順で記録を復元します。新旧両方が 2026-11-29 より前で #252 を経由しない切替や、それ以外の切替では次の手順で戻します。

1. 手順 2 と同じ方法で常駐するコマンドをすべて終了し、`takt daemon stop` で daemon を止めます。
2. 手順 1 で控えた向き先へリンクを戻します。

   ```sh
   ln -sfn takt-custom-<旧> ~/local/takt-custom
   ```

3. `takt manager` を起動し、手順 7 と同じ方法で `cliPath` が `~/local/takt-custom-<旧>` を指すことと PID を確認します。

`~/local/takt-custom-<旧>` は、新しい版の動作を確認し終えるまで消しません。

## 終了フックを含む版へ切り替えるとき

タスク終了フック（`task_finish_hook`。[設定の説明](configuration.ja.md#タスク終了フック)）を含む版への切替も、上の手順のまま行います。この節は、その切替に固有の点だけをまとめます。

- **切替だけでは何も変わりません。** フックは、プロジェクトの `.takt/config.yaml` に `task_finish_hook` を書いたプロジェクトでだけ動きます。書いていないプロジェクトの動作は、切替前と同じです。
- **古い版は `task_finish_hook` を知りません。** 古い版はこのキーを設定の誤りとして扱い、そのプロジェクトの設定を読めなくなります。キーを書くのは、手順 7 で新しい版の daemon を確認した後にします。先に書かないでください。
- **設定は、タスクが終わるたびに読みます。** キーを書いた後に終わるタスクから効きます。manager や daemon の起動し直しは要りません。動いている実行を止める必要もありません。
- **コマンドには `HOME` や認証情報を渡しません。** 渡すのは `PATH` などの少数の変数と `TAKT_FINISH_*` だけです。通知に `HOME` や鍵が要るコマンドは、コマンドの中で設定します。
- **コマンドの実行中は実行枠を使います。** コマンドが止まると、タスク1件ごとに最大で `timeout_ms`（上限60秒）と1秒ほど、その枠の次のタスクが遅れます。最初は `timeout_ms` を短く（既定の10秒以下）にします。

### 有効にする

1. 手順 1〜7 で新しい版へ切り替え、`daemon.json` の `cliPath` が新しい版を指すことを確認します。
2. 対象のプロジェクトの `.takt/config.yaml` に書きます。コマンドは絶対パスで書きます。

   ```yaml
   task_finish_hook:
     command: [/絶対パス/notify-task]
     timeout_ms: 5000
   ```

3. 次に終わったタスクで、コマンドが1回だけ呼ばれたことを、コマンド側の記録で確認します。`takt list` の状態が、フックを書く前と同じ形で保存されていることも確認します。

### 戻し方

- **フックだけを止める。** `.takt/config.yaml` から `task_finish_hook` を消します。次に終わるタスクから呼ばれなくなります。起動し直しは要りません。保存済みのタスクの状態は、フックの有無で変わらないので、直すものはありません。
- **版ごと戻す。** 先に、`task_finish_hook` を書いたすべてのプロジェクトからこのキーを消します。残したまま古い版へ戻すと、古い版がそのプロジェクトの設定を読めません。その後、上の「戻し方」の手順でリンクを戻します。

## 2026-11-29 の上流取り込みを含む版に切り替えるとき（#252）

切替後に作成・更新したゴールには `creationOrigin` や `questionRoute` が入り、旧版はそのゴールや対応するイベントを読めません。切替担当者は次の順で作業します。

1. 手順 1〜3 で利用者の作業を止めます。manager、director、MCP クライアント、HTTP の MCP サーバーと daemon の終了を起動元で確認し、自動再起動や外部からの書き込みも止めます。
2. 手順 4 の配備前に、以下の一覧と控えを作ります。すべてそろうまで新しい版を起動しません。
3. 戻すときも新しい版の書き手をすべて止めます。記録の照合・移動を始める前に、手順 1・3 と同じ方法で新しい版の `daemon.json` の PID を控え、`takt daemon stop` の終了コード 0 とその PID のプロセス終了をプロセス一覧で確認します（`daemon.json` が存在せず未起動を確認できた場合を除く）。そのうえで切替後の記録と Git ref を保全し、復元の照合が済んでからリンクを戻します。

### 配備前と復元前に対象を確定する

- 権限 700 の新規ディレクトリを作業記録の置き場にします。担当者、日時、リンク先、設定ディレクトリの絶対実パス（`TAKT_CONFIG_DIR`、未指定なら `$HOME/.takt`）を記します。以下、この設定ディレクトリを「全体」と呼びます。
- 全体の `projects/*.json` を一件ずつ読み、`canonicalDirectory` を利用者のプロジェクト一覧と照合します。登録外で使ったプロジェクトも加えます。登録がゼロでも全体は対象です。各プロジェクトについて、その直下の `.takt` の絶対実パスと有無を記します。登録が読めない、パスが相対・リンク経由、対象が重複・入れ子、所有者が不明のいずれかなら中止します。
- 全体のディレクトリごと控えると、登録簿とその隣の問い合わせ、daemon のイベントも残ります。各プロジェクトはゴールやタスクを含む `.takt` ごと控えます。対象ごとに親ディレクトリ内の未使用の名前を一つ選び、控えの絶対パスとして一覧に記します。対象や他の控えの内側に置くとコピーが重なるので中止します。
- Git のある各リポジトリでも配備前と復元前に、実パスと `git for-each-ref --format='%(refname) %(objectname)'`、`git worktree list --porcelain` の出力を別々の非公開ファイルに保存します。ref がある場合は各時点で新しい名前へ `git bundle create <保存先> --all` を行い、`git bundle verify <保存先>` と `git bundle list-heads <保存先>` で対象 ref と OID を照合します。外部の worktree と未コミットの変更は現物を保持します。Git の ref を削除したり巻き戻したりする必要はありません。

### 一つのディレクトリを控える、または戻す

下の Python 3 スクリプトを作業記録の場所に `switch-state.py` として保存します。引数は操作、対象、控えの順です。後ろ二つには一覧の絶対実パスを指定します。親が同じ通常のディレクトリを対象とし、リンクや特殊ファイルがあれば止まります。操作中は書き込みを止めたままにします。

```python
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import sys

op, live, box = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
def require(ok):
    if not ok:
        sys.exit("一覧、控え、または現行の状態が一致しません")

require(op in ("before", "after", "check", "restore"))
require(all(p.is_absolute() and p == p.resolve() for p in (live, box)))
require(live.parent == box.parent and live != box and live != Path("/"))
home = Path.home().resolve()
config = Path(os.environ.get("TAKT_CONFIG_DIR") or home / ".takt").resolve()
require(live == config or live.name == ".takt")
require(not any(p == home or p in home.parents for p in (live, box)))
require(live.parent.is_dir())
os.umask(0o077)

def tree(p):
    if not os.path.lexists(p):
        return None
    h = hashlib.sha256()
    def visit(f):
        mode = f.lstat().st_mode
        require(stat.S_ISDIR(mode) or stat.S_ISREG(mode))
        data = ""
        if stat.S_ISREG(mode):
            d = hashlib.sha256()
            with f.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1048576), b""):
                    d.update(chunk)
            data = d.hexdigest()
        h.update(json.dumps([str(f.relative_to(p)), mode, data]).encode() + b"\n")
        if stat.S_ISDIR(mode):
            for child in sorted(f.iterdir()):
                visit(child)
    require(p.is_dir() and not p.is_symlink())
    visit(p)
    return h.hexdigest()

def record(name, value):
    with (box / name).open("x") as f:
        json.dump(value, f)

def read(name):
    f = box / name
    require(f.is_file() and not f.is_symlink())
    return json.loads(f.read_text())

def identity(p):
    digest = tree(p)
    return [p.stat().st_dev, p.stat().st_ino, digest] if digest else None

before, stage, saved = (box / n for n in ("before", "stage", "saved"))
if op == "before":
    box.mkdir(mode=0o700)
    digest = tree(live)
    if digest:
        shutil.copytree(live, before)
    require(tree(before) == digest)
    record("inventory", [str(live), str(box), digest])
else:
    require(box.is_dir() and not box.is_symlink())
    target, location, digest = read("inventory")
    require([target, location] == [str(live), str(box)] and tree(before) == digest)
    if op == "after":
        require(not any(os.path.lexists(box / n) for n in ("stage", "saved", "ready")))
        current = identity(live)
        if digest:
            shutil.copytree(before, stage)
        require(tree(stage) == digest)
        record("ready", [current, identity(stage)])
    else:
        old, new = read("ready")
        a, b, c = identity(live), identity(stage), identity(saved)
        require((new[2] if new else None) == digest)
        require((a, b, c) in ((old, new, None), (None, new, old), (new, None, old)))
        if op == "check":
            sys.exit(0)
        if (a, b, c) == (old, new, None) and old:
            live.rename(saved)
            a, c = None, old
        if (a, b, c) == (None, new, old) and new:
            stage.rename(live)
        require((identity(live), identity(stage), identity(saved)) == (new, None, old))
```

1. **配備前**　一覧の全行で `python3 switch-state.py before <対象> <控え>` を実行します。欠けている対象も「無かった」と控えます。失敗したら途中の控えを残し、原因を直して未使用の控え名でその行をやり直します。
2. **復元前**　新しい版を止めた時点の登録簿と利用者の一覧を再確認します。増えたプロジェクトでは、復元用とは別の未使用の控え名で `before` を実行し、「切替後のみ」と一覧に記します。これで新しい `.takt` 全体が残ります。Git の記録も復元前の時点で保全します。配備前の有無が不明な対象や、旧版が新規プロジェクトを直接開く可能性があれば、担当者が復旧対象を確定するまで中止します。旧版の利用を止めた新規プロジェクトは現物を保持し、一覧にその場所を残します。
3. **復元の準備**　配備前の一覧の全行で `python3 switch-state.py after <対象> <控え>` を実行します。全行の `ready` がそろうまで移動を始めません。準備のコピー中に止まったら、現行と `before` に変更がなく `saved` も無いことを確認し、その行の `stage` と `ready` のうち存在するものを未使用名に隔離して準備をやり直します。
4. **復元と再開**　全行で先に `python3 switch-state.py check <対象> <控え>` を実行します。すべて成功したら全行で `python3 switch-state.py restore <対象> <控え>` を実行します。行ごとに切替後の現物を `saved` へ移し、準備した控えを元の場所へ移します。中断したら書き手の停止を確認し、同じ一覧の先頭から **check と restore** を再実行します。ディレクトリの識別番号と内容が記録に一致する段階から続きます。
5. **引き渡し**　全行が成功したら、切替前後の登録簿・ゴール・イベントと Git の ref 名、OID、worktree を照合します。増減や対応しないものを一覧に記し、担当者が扱いを決めるまで控えと Git の現物を残します。照合後に「戻し方」の手順 2・3 でリンクと PID を確認します。
6. **異常時**　控えの欠落、想定外の移動先、ハッシュの不一致、Git の照合失敗があれば旧版を起動せず、その場で止めます。日時、担当者、最後に成功した行と操作、対象・控え・退避の場所、終了コード、リンク先、daemon の PID・version・cliPath を次の担当者に渡します。プロセスの引数、会話、認証情報は報告に含めません。

## プロジェクトで共有 TAKT を使うように固定する

mise で npm の takt（例: 0.77.0）を入れていると、`PATH` の `takt` はそちらになります。上流の版は、フォークにしかない設定キー（`task_finish_hook` など）を知りません。そのキーを書いたプロジェクトでは、`takt` が次のエラーで止まります。

```text
Configuration error: invalid (root) in <project>/.takt/config.yaml: Unrecognized key: "task_finish_hook"
```

フォークの版は、このエラーの後ろに `takt <版> does not support key "task_finish_hook"` と、動いている版を付けて出します。上流の版の文言は変わりません。

フォークのキーを使うプロジェクトでは、そのプロジェクトの中でだけ `takt` が共有 TAKT（`~/local/takt-custom`）を指すようにします。mise の npm の takt は消さず、ほかのプロジェクトではそのまま使います。

### mise.toml の書き方

プロジェクトの根に `mise.toml` を置き、`PATH` の先頭に共有 TAKT の `bin` を足します。

```toml
[env]
_.path = ["{{env.HOME}}/local/takt-custom/bin"]
```

初めて置いたときは、そのディレクトリで `mise trust` を実行します。

- **`mise activate` で `PATH` を作るシェルでだけ効きます。** `_.path` は mise が組み立てる `PATH` の先頭に入り、npm の takt より先に見つかります。`mise exec -- takt ...` でも同じです。
- **shims だけを `PATH` に入れているシェルでは効きません。** `~/.local/share/mise/shims/takt` は npm の takt の shim で、`_.path` があっても npm の takt を起動します。エージェントや CI のシェルはこの形のことがあります。そのため、次の確認を run の前に行います。
- **リンクを指します。** `_.path` には版ごとのディレクトリではなく `~/local/takt-custom/bin` を書きます。切替でリンクの向き先が変わると、プロジェクトの設定を変えずに新しい版になります。

### run の前の確認

`scripts/check-takt-runtime.sh` で、次の4つを確かめます。どれかが合わないと `NG:` の行を出し、終了コード 1 で終わります。

1. `command -v takt` が、リンクを解決した後で `~/local/takt-custom/bin/takt` と同じファイルを指すこと。
2. 共有 TAKT のビルドが、そのキーをプロジェクトの `.takt/config.yaml` のキーとして受け付けること。`dist/core/models/config-schemas.js` の `ProjectConfigSchema` を `node` で読んで調べます。`claude_cli_path` のように global の設定でしか使えないキーは `NG:` になります。キーは `--key` で指定し、繰り返して複数指定できます。値は文字どおりに照合し、正規表現や glob としては扱いません。省略すると `task_finish_hook` を調べます。
3. `DEPLOYED_FROM_COMMIT` が、版のディレクトリ名（`takt-custom-<短縮SHA>`）と合うこと。`--repo <フォークのチェックアウト> --contains <コミット>` を付けると、配置した版がそのコミットを含むことも確かめます。
4. 設定ディレクトリ（`TAKT_CONFIG_DIR`、未指定または空ならホームディレクトリの `.takt`）で、稼働中の daemon が対象ビルドのものとして応答できること。`scripts/check-takt-runtime-daemon.mjs` が設定ディレクトリを作らず・書き換えずに次を確かめ、検査結果だけを 1 行で出します（生の記録・コマンドライン・認証情報は出しません）。
   - **設定先リンクの安定性:** 検査の前後で設定ディレクトリへの経路（途中のシンボリックリンクと実ディレクトリ）および `daemon.json` が入れ替わっていないこと。
   - **稼働中 daemon の実体と配備パス:** `daemon.json` に記録された PID と起動時刻から対象プロセスの稼働を確かめ、その `cliPath` が `--root` 配下の `dist/app/daemon/index.js` の実パスと一致すること。
   - **認証済み readiness:** `daemon-ipc.json` を使って会話 IPC へ接続し、認証済みの `hello` 応答で所有者が一致すること。

   第 4 検査の結果は次のいずれかです。
   - `ok: ready pid=<PID> start=<起動時刻> entry=<実パス>`: 対象ビルドの daemon が稼働しており、認証済み readiness と設定先リンク・記録の安定性を確認できた。
   - `ok: absent`: 設定ディレクトリまたは `daemon.json` が無く、daemon が動いていない。
   - `ok: stale`: `daemon.json` は残っているが、記録されたプロセスはすでに終了している。
   - `NG: <理由>`: 別配置の daemon が稼働中（`wrong-installation`）、IPC 応答を確認できない（`ipc-unconfirmed`）、検査中にリンクや記録が変わった（`changed` / `reread-error`）、記録や経路を検証できない（`unverifiable` / `invalid-entry` / `unknown`）、期限超過（`deadline`）など。

```sh
# プロジェクトのディレクトリで実行する
/path/to/takt/scripts/check-takt-runtime.sh --key task_finish_hook --repo /path/to/takt --contains b1acb58ac
```

終了フックを使うときは、`--contains b1acb58ac` を必ず付けます。キーがあるだけでは足りません。`task_finish_hook` のキーは、フックを呼ぶ処理（`b1acb58ac`）より前のコミットで入っています。その間の版はキーを受け付けますが、タスクが終わってもフックを呼びません。

`takt --version` では見分けられません。フォークの版は、元にした上流の版番号（例: `0.76.1`）をそのまま名乗ります。

共有 TAKT の場所が違うときは `--root <ディレクトリ>` で渡します。

### 共有 TAKT を更新したとき

新しい版への切替は、上の「手順」のとおり版のディレクトリを作ってリンクを張り替えます。プロジェクトの `mise.toml` は変えません。張り替えた後、キーを使う各プロジェクトで `check-takt-runtime.sh` を実行し、4つとも `ok:` になることを確かめます。新しい版が、プロジェクトの使うキーを持たないことがあります（そのキーを足す前のコミットから作った版など）。その場合は 2 番目の確認が `NG:` になるので、キーを持つ版へ戻します。古い版や別配置の daemon が残っている場合は 4 番目の確認が `NG: wrong-installation` になるので、手順 2・3 で止めてから起動し直します。
