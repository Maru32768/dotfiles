# 開発ツールのバージョン管理

ツールは mise で入れて、どの環境でも同じバージョンになるように固定する。

| ファイル | 役割 |
|---|---|
| `home/dot_config/mise/config.toml` | どこまで自動で上げてよいか (例: `python = "3.14"`) |
| `home/dot_config/mise/mise.lock` | 正確なバージョン、URL、チェックサム(Linux、Windows、mac) |
| `provision/user.sh` の `MISE_VERSION`、`bootstrap.ps1` の `$MiseVersion` | mise 本体のバージョン (揃える) |
| `packages/apt.txt` | mise で入らないもの (バージョンは Ubuntu に任せる) |
| `packages/Brewfile` | macで、miseで入らないCLIパッケージ(バージョンはHomebrewに任せる。管理者権限が要るGUIアプリのcaskは含めない) |
| `home/.chezmoidata/t3code.toml` | T3 Code CLI(`t3`)の固定するバージョン(`run_onchange_after_60-t3-code.*`が公式インストーラーで導入) |
| `home/.chezmoidata/cua_driver.toml` | Cua Driver(`cua-driver`)の固定するバージョン(`run_onchange_after_70-cua-driver.*`が私用GUI環境へ導入) |

## 更新する

`dev` で実行する。

```bash
cd ~/dotfiles/home/dot_config/mise
cp config.toml mise.lock ~/.config/mise/
cd ~
mise lock --global --bump              # lock を最新にする
mise install
bash ~/dotfiles/tests/doctor.sh
cp ~/.config/mise/mise.lock ~/dotfiles/home/dot_config/mise/
```

動作を確かめてからコミットする。1 つだけ上げるときは `mise lock --global --bump python` のように指定する。

マイナーバージョンをまたぐときは (Python の 3.14 から 3.15 など)、先に `config.toml` を書き換える。

1PasswordのCLI(`aqua:1password/cli`)は、aquaの定義からバージョンの一覧を引けないので、`config.toml`に正確なバージョンを書いている。そのため、`--bump`では上がらない。上げるときは、[リリースノート](https://releases.1password.com/developers/cli/)で新しいバージョンを確かめて`config.toml`を書き換え、`mise lock --global aqua:1password/cli`を実行する。短い名前の`1password`ならバージョンを範囲で書けるが、vfoxのプラグイン(GitHubに置かれたLuaのコード)を動かすことになるので使わない。

mise 本体は `MISE_VERSION` と `$MiseVersion` を書き換える。ずれていると CI が失敗する。引数なしの `mise self-update` で上げると、別の環境とずれる。 Linux と mac の `user.sh` は、入っている mise を入れ直さないので、上げた後に `curl -fsSL https://mise.run | MISE_VERSION=<v で始まる版> sh` で手元の mise を揃える。揃っていなければ `doctor.sh` が失敗にする。 Windows の mise は winget で入れているので、バージョンが違ってもセットアップは止めず、警告だけ出す。

## T3 Codeのバージョン管理

T3 Code CLI(`t3`)は`home/.chezmoidata/t3code.toml`で安定版のバージョンを固定し、`home/run_onchange_after_60-t3-code.{sh,ps1}.tmpl`が公式インストーラー(`T3CODE_VERSION`指定、GitHub Releasesの`SHA256SUMS`検証付き)でWindows･Linux･macOS(Apple Silicon)の私用`main`環境へ導入する(`agent`･`research`および管理者権限の無い業務PC`work = true`には入れない)。同じスクリプトがDesktopアプリも導入する(Windowsは`winget`で`T3Tools.T3Code`、macOSは`brew --cask t3-code`、WSLではないLinuxの`desktop`は対話端末またはパスワードなし`sudo`が可能なときにGitHub Releasesの`.deb`を`sudo apt-get install`で導入。Windowsは`packages/winget.json`にも併記し、macの`packages/Brewfile`には業務macとの共用のため含めない)。Desktopアプリは自身の自動更新やレジストリ反映の遅延があるため、未導入時は導入し、版更新時はベストエフォートで追従する。

`.github/workflows/update-t3-code.yml`が週1回(日曜5:00 JST)に`provision/update-t3-code.sh`を実行し、新しい安定版リリースがあれば`bot/update-t3-code`ブランチとPRを作る。スキル更新(`docs/skills.md`)と同様にリリースノートとcompare URLを確認し、手元で署名して取り込む。

```bash
bash ~/dotfiles/provision/update-t3-code.sh --dry-run
```

業務PCでT3 Codeを使う場合は、テレメトリ･リモート接続･Cookie取込等を禁止するManaged Policyの雛形(`provision/t3code/work-policy.json`)を検証･配置して利用する(手順は`docs/mac.md`の｢仕事のPC(`work`)｣)。

## Cua DriverとT3 CodeのMCP連携

T3 Codeは標準の`preview_*`で内蔵ブラウザ操作ができるが、OS全体のComputer Useや普段使いのChrome(ログイン済みセッション)操作･DevToolsデバッグには次の2つを組み合わせる。

- **Cua Driver(`cua-driver`)**: `home/.chezmoidata/cua_driver.toml`で版固定し、`home/run_onchange_after_70-cua-driver.{sh,ps1}.tmpl`が私用GUI環境(Windows･macOS･Linux `desktop`)へ公式インストーラー(SHA256SUMS検証付き)で導入する(`wsl`･`agent`･`research`･`work = true`には入れない)。`chezmoi`管理の各種エージェント設定を書き換えないよう`CUA_DRIVER_NO_CONNECT=1`で入れ、テレメトリを無効化する。T3 Codeからは`t3_mcp_server_update`で`cua-driver mcp`を登録して全プロバイダ共通で使う。いつ使うかは、エージェントへの指示(`~/.claude/rules/cua-driver.md`とCodex･Antigravityの`AGENTS.md`、`docs/claude.md`の｢環境で変わる指示｣)に書く
- **`chrome-devtools-mcp`**: Chrome 144以降の`chrome://inspect/#remote-debugging`(｢Allow remote debugging for this browser instance｣を有効化)に対し、T3 CodeのMCPサーバーとして`npx -y chrome-devtools-mcp@latest --autoConnect --no-usage-statistics`を登録する。WSL(`dev`)側のスレッドからWindowsのChromeへ繋ぐため、`home/dot_wslconfig`に`networkingMode=mirrored`を入れている(WSL側T3環境では`--userDataDir "/mnt/c/Users/<Windowsユーザー>/AppData/Local/Google/Chrome/User Data"`を併記する)

## プロジェクトの mise.lock

`lockfile = true` は全プロジェクトに効くので、`.mise.toml` のあるリポジトリで `mise install` すると、そこにも `mise.lock` ができる。`lockfile = false` にするとグローバルの `mise.lock` も無視されて固定が効かなくなるので (古いバージョンをロックに書いて確かめた)、設定は外さない。

代わりに `~/.config/git/ignore` で `mise.lock` と `.mise/` を無視する。追跡済みのファイルには影響しない。プロジェクトで新しく `mise.lock` をコミットするときは `git add -f` を使う。

## 固定できていないもの

| 対象 | 理由 |
|---|---|
| `rust`, `goimports` | rustup と `go install` で入るので、バージョンの固定だけでチェックサムはない |
| Claude Code (`main`) | 公式のインストーラーで入れて、自動更新に任せている。`agent` はバージョンを固定する (`docs/agent.md`) |
| Antigravity CLI(`agy`) | miseで入れるが、バックグラウンドで自分を新しい版に上げる。miseの固定が効くのは入れたときの版だけ |
| Vim プラグイン | vim-plug が最新を取得する。`linux.vimrc` が変わると、足りないものを導入し直す |
| `plamo-server.service`のllama.cpp | 版は固定するが、`mise.lock`に載らないのでチェックサムはない |
| エージェントのスキル | コミットで固定するが、チェックサムはない (`docs/skills.md`) |
| `apt.txt` のパッケージ | Ubuntu の更新に任せる |

## PLaMo 3 Translate

翻訳専用のLLMであるPLaMo 3 Translateを、Windowsのllama.cppで動かす。`plamo-server`(既定は2B、`plamo-server 8b`で8B)が、OpenAI互換のAPIを`http://127.0.0.1:8077`で提供する。モデルは初回の起動でHugging Faceから`~/.cache/huggingface/hub`に取得する(2Bは1.8GB、8Bは5.3GB)。使い方(翻訳の向き、用語集、文体の指定)はモデルカード(https://huggingface.co/pfnet/plamo-3-translate-2b-GGUF)にある。

- llama.cppのWindows向けのビルドはプレリリースにしかなく、`latest`では取得できない。上げるときは`config.toml`のタグ(`b12317`など)を書き換えて`mise lock --global`する
- CUDA版は本体とcudartが別のzipで、miseでは片方しか入らないので、Vulkan版にしている。GTX 1080で測った速さ(Q4_K_M、トークン/秒)は次のとおりで、翻訳時間のほとんどを占める生成の速さはCUDA版と変わらない(約6,900字を2Bで25秒)

| ビルド | 2Bの入力の処理 | 2Bの生成 | 8Bの入力の処理 | 8Bの生成 |
|---|---:|---:|---:|---:|
| CUDA 12.4 | 1863 | 85 | 638 | 35 |
| Vulkan | 883 | 94 | 263 | 36 |

- 8Bが16kの文脈で使うVRAMは、Windowsで7.7GB、Ubuntuで5.6GiB(デスクトップの画面を含む)。Windowsでは、ほかのアプリがGPUを使っていると足りなくなる
- CORSは既定ですべてのオリジンを許すので、ブラウザで開いたページから応答を読めないように`--cors-origins localhost`で絞る

### Linuxで常駐させる

WSLではないLinuxのPC(`desktop`)には、8Bを動かすsystemdのユーザーサービス`plamo-server.service`を置く。GPUのあるPCでだけ有効にする。llama.cppのVulkan版とモデルは、初回の起動で取得する。ほかの環境に入れないようにmiseの`config.toml`には書かず、llama.cppの版はサービスの中で指定する。`config.toml`のタグ(Windows向け)を上げるときは、サービスで指定した版も一緒に上げる(`tests/ci/render.sh`が比べる)。この版は`mise.lock`には載らない。サービスを変えて`chezmoi apply`したら、`systemctl --user daemon-reload`と`systemctl --user try-restart plamo-server`で反映する。

```bash
systemctl --user enable --now plamo-server
```

ログインしていないときも動かすには、lingerを有効にする。

```bash
sudo loginctl enable-linger "$USER"
```

既定では`127.0.0.1`だけで待ち受ける。ほかのPCから使うときは、`~/.config/plamo-server.env`に`PLAMO_HOST=<このPCのLANのアドレス>`を書いて再起動し(`127.0.0.1`では待ち受けなくなる)、LANのサブネットからの接続をufwで許可する。ufwが無効だと接続元を絞れないので、先に`sudo ufw status`で有効なことを確かめる。LANの誰でも使え、認証が無く通信も平文なので、信頼できるLANでだけ開き、LANの外には出さない。

```bash
sudo ufw allow from <LANのサブネット> to any port 8077 proto tcp
```

## Windows

`aws-cli` は mise では Windows に入らないので、`config.toml` で Linux と macOS に限定し、Windows では `winget` で入れる。

Google Cloudの`gcloud`は、miseではvfoxのプラグイン(GitHubに置かれたLuaのコード)でしか入らないので、OSのパッケージで入れる。Windowsは`winget`の`Google.CloudSDK`、macは`packages/Brewfile`の`gcloud-cli`、Linuxは`provision/root.sh`がGoogleのaptリポジトリを登録して`google-cloud-cli`を入れる。Linuxでは`main`にだけ入れ、`agent`と`research`には入れない。版は固定しない。認証(`gcloud auth login`と`gcloud auth application-default login`)はブラウザで本人が行う。

## 自作のコマンド

chezmoiが`~/.local/bin`に置く。agentの環境には置かない。

| コマンド | 内容 |
|---|---|
| `op-run` | 1Passwordに置いたAPIキーを、指定したコマンドにだけ環境変数として渡す(`docs/secrets.md`) |
| `split-pdf` | PDFを、しおりごとか、指定したページの前(`--at`)で切ったファイルに分ける。しおりの深さは`--level`で選ぶ。`--at`のページは、本に印刷された番号がPDFに記録されていれば、その番号で指定する。PDFのページ番号で指定するときは`#N`と書く。uvのスクリプトなので、初回にpypdfを取得する。Windowsでは`split-pdf.cmd`を通して動く |
| `usage-log` | `collect`はClaude CodeとCodexのログから、API呼び出しごとのトークン数と、時刻、セッション、プロジェクト、モデル、スキル、サブエージェントなどの属性を`~/.local/state/usage/usage.sqlite3`に写す。会話の中身は写さない。読めない行と形の違う行は飛ばし、その数を`collect`の出力と`report`の表に出す。`collect`はClaude CodeのSessionStartのフックが動かす(`docs/claude.md`)。`report --by`はスキル、サブエージェント、モデル、プロジェクト、日などの単位で、APIの定価に換算した費用とその割合を出す。サブエージェントの呼び出しにスキルが付いていなければ、その費用は、親がそれを起こしたときに動いていたスキルの費用に含める。単価の表はスクリプトの中にあり、既定のモデルが変わったら直す。単価の表に無いモデル(Codexのモデルなど)は、費用に入れず、トークン数と件数だけを出す。`cap`は、大きい仕事を止める週の枠の消費率を決める。`usage-cap`スキルで確かめる大きい仕事は、消費率がそこに達したら止まる(`docs/claude.md`の「大きい仕事の上限」)。Windowsでは`usage-log.cmd`を通して動く |
| `jigu` | 変更を着地させる前の決定論ゲートと実行状態を管理するTypeScript(Node 26)製CLI(`docs/jigu.md`)。`home/.jigu-src/`から`chezmoi apply`時にテスト･ビルドして`~/.local/bin/jigu.mjs`へ配置し、`~/.local/state/jigu/jigu.sqlite`に状態と入力指紋を記録する。Windowsでは`jigu.cmd`を通して動く |
