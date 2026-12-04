# APIキーなどの秘密情報

APIキーやトークンは、1Passwordのvaultに置く。使うときは`op-run`で、そのコマンドにだけ環境変数として渡す。`.env`や`mise.local.toml`に平文で書かない。

| もの | 置き場所 |
|---|---|
| APIキーの値 | 1Password。リポジトリや用途ごとにvaultを分ける。今あるvaultとその中身は`home/dot_claude/rules/secrets.md`に書く |
| サービスアカウントのトークン | 端末のトークンは`~/.config/op-run/token.gpg`、vault専用のトークンは`~/.config/op-run/tokens/<vault名>.gpg`。自分のGPG鍵で暗号化する。リポジトリには入れない |
| `op`(CLI) | mise(`aqua:1password/cli`、`mise.lock`で固定) |
| `op-run` | chezmoiが`~/.local/bin`に置く。Linuxはbash(`op-run`)、WindowsはPowerShell(`op-run.cmd`と`op-run.ps1`) |

Webサービスのパスワードも1Passwordに置く。長く保管する鍵は、`op-run`が読むvaultとは別の、Personal vaultに置く([長く保管する鍵](#長く保管する鍵))。デスクトップアプリ(wingetの`AgileBits.1Password`)の設定にある「1Password CLIと連携」は有効にしない。有効にすると、アプリのロックが解けている間、同じユーザーで動く`op`(Claudeも含む)が、本人のアカウントのすべてのvaultを読めるようになるため。`op`はサービスアカウントのトークンでだけ使う。

## 使い方

```bash
op-run noodlemap -- terraform plan
```

1. そのvault専用のトークン(`~/.config/op-run/tokens/noodlemap.gpg`)があればそれを、無ければ端末のトークン(`~/.config/op-run/token.gpg`)を復号する。gpg-agentのキャッシュが切れていれば、パスフレーズの入力画面が出る。
2. vault名からIDを引き、そのvaultのアイテムを取ってくる。
3. アイテムのタイトルを環境変数の名前に、アイテムの秘匿フィールドの値を環境変数の値にして、コマンドを実行する。トークンはコマンドに渡さない。

渡す変数の名前だけを確かめるには`op-run --list noodlemap`を使う。値は表示しない。トークンは実行と同じ規則で選ぶ。

複数のvaultを使うコマンドには、vault名をカンマで区切って渡す(`op-run noodlemap,cloudflare -- <コマンド>`、`op-run --list noodlemap,cloudflare`)。トークンはvaultごとに上の規則で選ぶ。同じタイトルのアイテムが複数のvaultにあれば、`op-run`は何も実行せずに失敗する。

vault名はトークンのファイル名になるので、英数字と`.`、`_`、`-`だけにし、先頭は英数字か`_`にする。ほかの名前(`..`や`/`を含むものなど)は、vault専用のトークンが無くても`op-run`が拒む。

### プロジェクトで使う

プロジェクトのリポジトリには`op-run`を書かない。OSSとして公開しているので、ほかの人の環境では動かない。リポジトリは環境変数からキーを読むだけにしておき、手元で`op-run`を通して実行する。miseのタスクも`mise exec`も呼び出し元の環境変数を引き継ぐ。

`op-run`を手で付ける代わりに、そのリポジトリの`mise.local.toml`(Gitが無視するもの)に、`op-run`を通すタスクを1つ置く。値は書かない。

```toml
[tasks.op]
description = "Run a task with the keys of the 1Password vault cadence"
run = "op-run cadence -- mise run"
```

```bash
mise run op jev-review main
```

`mise run op`の後の引数は、そのまま中の`mise run`に渡る。`mise exec`で動かすリポジトリでは、`run`を`op-run <vault> -- mise exec --`にする。

- `mise.local.toml`に、リポジトリのタスクと同じ名前のタスクを書いて上書きしない。miseはタスクを丸ごと置き換えるので、`usage`や`description`が消え、リポジトリ側の変更にも追従しない。
- `[env]`から`op-run`を呼ばない。そのディレクトリで動くすべてのプロセス(Claudeも含む)にキーが渡り、ディレクトリを移るたびに`op`がネットワークにつながる。
- `.env`や`mise.local.toml`にキーの行が残っていると、miseがそちらの値で上書きする。キーを1Passwordに移したら、その行を消す。

PowerShellからは`op-run.ps1`が、`cmd`からは`op-run.cmd`が呼ばれる。

## 端末ごとの準備

macでは`op-run`と1PasswordのCLIを入れないので、この準備は要らない(`docs/mac.md`)。

サービスアカウントは、作った後に読めるvaultを足せない。そのため、新しいvaultはそのvault専用のサービスアカウントで読む。端末のトークンを作り直さずに済み、トークンが1つ漏れても届くのはそのvaultだけになる。

1. 1PasswordのWeb画面のDeveloperから、その端末用のサービスアカウント(`windows`、`dev`など)を作る。使うvaultに読み取りだけの権限を付ける。
2. 表示されたトークンを、その端末で保存する。

   ```bash
   op-run --set-token
   ```

   入力は画面に表示されないので、1回だけ貼り付けてEnterを押す。形式が違うトークン(2回貼り付けたものなど)は、`op-run`が保存しない。入力したトークンは`git config --global user.signingkey`の鍵で暗号化される。作成画面に表示されたトークンは、1Passwordにもほかの場所にも残さない。

3. `doctor`の「1Passwordのサービスアカウントのトークン」がPASSになることを確かめる。

vaultを足すときは、端末のサービスアカウントを作り直さず、そのvaultだけを読めるサービスアカウントを端末ごとに作る。

```bash
op-run --create-token xai
```

`op-run`が本人のアカウントでサインインし、`<ホスト名>-xai`という名前で`xai`を読むだけのサービスアカウントを作り、トークンを`~/.config/op-run/tokens/xai.gpg`に保存する。トークンは画面にもクリップボードにも出ない。以後の`op-run xai`はこのトークンを使い、端末のトークンは変わらない。

- サインインでは、`op`がメールアドレス、Secret Key、パスワードを尋ねる(アカウントを`op`に足していない端末では、最初に足す)。
- 本人のアカウントはすべてのvaultに届くので、`op-run`は作り終えたら、失敗したときも、サインアウトする。このために足したアカウントは`op`から忘れさせ、前から足してあったアカウントは残す。
- サインインしている数秒の間は、同じユーザーで動くほかのプロセス(Claudeも含む)が、本人のアカウントで`op`を使えてしまう。Claudeにこのコマンドを実行させない。

複数のvaultは、カンマで区切って1回で作る(`op-run --create-token xai,grok`)。サインインは1回で、vaultごとにサービスアカウントとトークンができる。名前に使えないものが1つでもあれば、サインインせずに失敗する。

Web画面で作ったサービスアカウントのトークンは、`op-run --set-token xai`で貼り付けて保存する。

端末を作り直したら、その端末の古いサービスアカウント(vault専用のものも)をWeb画面で削除する。

`agent`と`research`の環境にはサービスアカウントを作らない。researchのAPIキーはWindows側の`op-run`から`lab.ps1 run`に渡す(`docs/research.md`)。`verify-isolation.sh`が、トークンのファイル、`OP_SERVICE_ACCOUNT_TOKEN`などの1Passwordの環境変数、`op`に追加したアカウント、APIキーの環境変数がないことを確かめる。researchの起動前の検査は、渡した`ANTHROPIC_API_KEY`だけを外した環境で実行する。

## 秘密情報を足す

Web画面かデスクトップアプリで、そのvaultにアイテムを足す。種類はAPI CredentialかPasswordにし、タイトルを環境変数の名前にする(英数字と`_`で、先頭は数字以外)。値は秘匿フィールド(API Credentialの`credential`、Passwordの`password`)に入れる。

次のとき、`op-run`は何も実行せずに失敗する。

- タイトルが環境変数の名前に使えない
- 同じタイトルが重なっている(Windowsでは、大文字と小文字だけが違うタイトルも重なりとみなす)
- 値の入った秘匿フィールドが1つではない(ログインのアイテムに追加のパスワードを足したときなど)

## 長く保管する鍵

次のものは、1PasswordのPersonal vaultに置く。

| もの | 置き方 | 失うと |
|---|---|---|
| GPGの署名鍵と失効証明書 | ドキュメントのアイテム。鍵のパスフレーズは1Passwordに入れない(`docs/gpg.md`) | 新しい鍵に替えて、GitHubに登録し直す。`op-run --set-token`でトークンを保存し直す |
| Latticeの更新の署名鍵(`%USERPROFILE%\.tauri\lattice.key`)とパスワード | 鍵はファイルの中身をそのまま、パスワードはその隣のフィールドに置く。パスワードはLatticeの`scripts/setup-updater.ps1 -CopyPassword`でクリップボードに写し、貼った後にクリップボードを消す | インストールされたLatticeが更新を受け取れなくなり、手で入れ直してもらうしかない |

- **`op-run`が読むvaultに置かない。** `op-run`はvaultのアイテムをすべて環境変数にしようとするので、そのvaultを使うコマンドに鍵まで渡るか、アイテムの検査で止まる。
- **サービスアカウントから届かない場所に置く。** サービスアカウントにはPersonal vaultの権限を付けられない。端末のトークンが1つ漏れても、署名鍵には届かない。
- **GPGの鍵を`op-run`で渡さない。** `op-run`のトークンはGPGの鍵で暗号化しているので、鍵を失ったときに`op-run`では取り出せない。1Passwordには本人のアカウントで、Web画面かデスクトップアプリから入る。
- Latticeの鍵は、リリースのときにはGitHub ActionsのSecretsが使う。Secretsは登録した後に読み出せず、`lattice.key.password.xml`はWindowsのDPAPIで暗号化してあって同じPCの同じアカウントでしか読めない。そのため、PCを失ったときに戻せるのは1Passwordの控えだけになる。手元の`.tauri`は残してよい。

## リクエストの上限

サービスアカウントのリクエストには上限がある。個人とファミリーのプランでは、アカウントのすべてのサービスアカウントを合わせて1日1,000件まで。`op-run`は1回の実行で少なくとも、vaultの一覧に1件、アイテムの一覧に1件、アイテムごとに1件を使う。キーが3つのvaultなら5件以上なので、ループの中で何百回も呼ばない。上限は[Service account rate limits](https://www.1password.dev/service-accounts/rate-limits)にある。

## 守れること、守れないこと

- ディスクに平文のAPIキーを置かない。
- 普段のシェル、IDE、Claudeの環境変数にAPIキーが入らない。
- 1つの端末のトークンが漏れても、届くのはそのサービスアカウントに許したvaultだけ。サービスアカウントには個人用のvault(Personal)の権限を付けられない。

トークンを復号できる間は、同じユーザーで動くプロセスが`op-run`を実行できる。Claudeも例外ではない。gpg-agentのキャッシュが切れれば、パスフレーズの入力を求められる。キャッシュは最後に使ってから24時間、最長72時間(`docs/gpg.md`)。

被害はキーの側の設定で小さくする。用途ごとに別のキーを発行し、使用量の上限や権限を絞る。

## 確かめていること

- `tests/ci/op-run-test.sh`と`tests/ci/op-run-test.ps1`が、偽の`gpg`と`op`で次のことを試す。秘密情報が渡ること、トークンが渡らないこと、トークンと名前と秘匿フィールドの検査、終了コード、Windowsで`cmd`を通しても引数が崩れないこと。
- CIでは本物の1Passwordと通信しない。
