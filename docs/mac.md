# mac

macも、普段の開発に使う`main`の環境にする。chezmoiのデータでは`host = "mac"`になる。hostは`chezmoi init`のときに、`.chezmoi.os`が`darwin`かどうかで決まる。`DOTFILES_HOST`はLinuxで`wsl`か`desktop`を選ぶためのもので(`docs/desktop.md`)、macでは読まない。

`agent`と`research`は作れない。`DOTFILES_PROFILE`に指定すると`chezmoi init`が止まる。

## 置くもの

WSLではないLinuxのPC(desktop)と同じものを置き、同じスクリプトを実行する。ただし、次のものは置かない(`home/.chezmoiignore`)。

| 置かないもの | 理由 |
|---|---|
| `~/.bashrc`、`~/.bash_profile` | macのシェルはzsh |
| `~/.local/bin/op-run`、`~/.claude/rules/secrets.md` | 1Passwordを使わない |

desktopと同じく、WSLgのための`~/.config/environment.d`も置かない。Linuxと同じく、Windows用のファイルも置かない。zshの設定(`~/.zprofile`、`~/.zshrc`)はmacにだけ置く。Karabiner-Elementsの設定(`~/.config/karabiner/karabiner.json`)もmacにだけ置く。

Homebrewを`/opt/homebrew`に入れるApple Siliconのmacで、macOS 15以降だけを考えている。`jq`はmacOSに入っているものを使い、macOS 15より前には入っていない。

## シェル

- `~/.zprofile`はHomebrewの環境を読み、`~/.local/bin`、`~/go/bin`、miseのshimsをPATHの先頭に足す。macOSの`/etc/zprofile`がpath_helperでシステムのパスを先頭に並べ直すので、`.zshenv`ではなくここで足す。
- `~/.zshrc`は対話のシェルの設定、`mise activate`、`GPG_TTY`、テレメトリ無効化の環境変数(`T3CODE_TELEMETRY_ENABLED=false`･`DO_NOT_TRACK=1`)を持つ。`~/.zshrc.local`があれば最後に読む(`docs/design.md`の｢ローカルの設定｣)。
- 既にある`~/.zprofile`と`~/.zshrc`は、適用すると置き換わる。残したい行は、適用する前に`~/.zshrc.local`に移す。`~/.zprofile`から移した行は、対話のシェルでだけ読まれるようになる。

## SSHとGPG

- SSHはmacOSのssh-agentを使う。GitHubの鍵は`~/.ssh/config`の`AddKeysToAgent`でssh-agentに読み込み、パスフレーズを`UseKeychain`でKeychainに保存する。仕事のホストの鍵もmacOSのssh-agentで使うので、Linuxと違って`SSH_AUTH_SOCK`をgpg-agentに向けず、gpg-agentのSSHの機能(`enable-ssh-support`)も使わない。
- `~/.ssh/config`の先頭に`IgnoreUnknown UseKeychain`を置き、Apple以外のssh(Homebrewのopensshなど)が`UseKeychain`で止まらないようにする。`IgnoreUnknown`も最初に見つけた値が使われるので、`~/.ssh/config.local`に書いた`IgnoreUnknown`は効かない。ほかに無視させたいオプションがあれば、dotfilesのこの行に足す。
- GPGのパスフレーズはpinentry-macの画面で入力する。`gpg-agent.conf`に`pinentry-program`が無いときだけ、chezmoiが`/opt/homebrew/bin/pinentry-mac`を足す(JetBrains IDEなどが書いたものは残る)。pinentry-macは`packages/Brewfile`で入る。

## Karabiner-ElementsとSteerMouse

どちらも`packages/Brewfile`に書かず、手で入れる。

- Karabiner-Elementsの設定(`~/.config/karabiner/karabiner.json`)は、chezmoiがmacにだけ置く。画面で設定を変えると、このファイルが書き換わり、`doctor.sh`の「chezmoi の管理ファイルに差分がない」が失敗する。`user.sh`の適用も、上書きしてよいかを尋ねられずに止まる。変えた設定を残すなら`chezmoi re-add ~/.config/karabiner/karabiner.json`でdotfilesに取り込み、捨てるなら`chezmoi apply`で上書きを選んで戻す。
- SteerMouseの設定ファイルにはライセンスが入っているので、dotfilesでは扱わない。代わりに、SteerMouseの「Export...」で書き出した、アプリごとの設定のうちDefaultのものを`provision/mac/Default.smsetting_app`に置く。書き出したファイルは暗号化されていて中身を読めないので、ライセンスが入っていないことも、差分で何が変わったかも確かめられない。新しいMacでは、ライセンスを入力してから「Import...」でこのファイルを読み込む。設定を変えたら、書き出し直してこのファイルを置き換える。

## 仕事のPC(`work`)

chezmoiのデータの`work`は仕事のPCかどうかを表す真偽値。仕事のPCにだけ置くファイルは、この値で分ける。macに限らず、どのhostでも使える。

- `DOTFILES_WORK=1`を付けた`chezmoi init`で`true`、`DOTFILES_WORK=0`で`false`になる。ほかの値では`chezmoi init`が止まる。
- `DOTFILES_WORK`がなければ、今の値を保つ。初めての`chezmoi init`では`false`。

```bash
DOTFILES_WORK=1 chezmoi init && chezmoi apply
```

仕事のPCにだけ、PR運用の指示(`~/.claude/rules/pr.md`)を置く(`docs/claude.md`)。また、`work = true`の環境では業務情報の誤流出を防ぐため、次の境界を適用する。

- `~/.config/dotfiles/scope`に`work`を書き出し、グローバル`pre-push`フック(`~/.config/git/hooks/pre-push`)が`Maru32768`宛てと`no_push`宛てのpushをfail-closedで遮断する。
- `provision/setup-credentials.sh`は`~/dotfiles`の`remote.origin.pushurl`を`no_push`に設定する(既存の`work = true`端末では1回だけ`git -C ~/dotfiles remote set-url --push origin no_push`を実行する)。
- `.chezmoiignore`で個人リポ前提の`knowledge-capture`と`frontier-watch`、および管理者権限が要るデスクトップアプリ系のT3 Code･Cua Driver(`60-t3-code.*`･`65-t3-antigravity-hooks.*`･`70-cua-driver.*`)を除外し、`claude-shared-settings.json.tmpl`で非商用ライセンスのプラグイン(`modularity@vladikk-modularity`)をClaude Codeの共通設定から外す(`chezmoi`は後から除外した既存ファイルやマージ済みのキーを消さないため、適用済みの業務PCでは`rm -rf ~/.agents/skills/{knowledge-capture,frontier-watch} ~/.claude/skills/{knowledge-capture,frontier-watch}`および導入済みなら`claude plugin uninstall modularity@vladikk-modularity && claude plugin marketplace remove vladikk-modularity && rm -rf ~/.claude/plugins/{cache/vladikk-modularity,marketplaces/vladikk-modularity,data/modularity-vladikk-modularity,.install-manifests/modularity@vladikk-modularity.json}`、追加プロファイルがあれば各`~/.claude-profiles/<名前>`でも同様に削除してから`chezmoi apply`し、`doctor.sh`で確認する)。複数Claudeアカウント(`CLAUDE_CONFIG_DIR`)の同期(`80-claude-profiles.sh`･`sync-claude-profiles`)は`work = true`でも有効で、正本に除外スキルや非商用プラグインの共通設定が残っている場合は流出･誤配布防止のため同期を停止する(`docs/claude.md`の｢複数アカウント(`CLAUDE_CONFIG_DIR`)｣)。`packages/Brewfile`には管理者権限を要するGUI caskを入れず、私用macでは`60-t3-code.sh`経由で`brew install --cask t3-code`を導入する。
- 外部APIへコード片を送るDecision Model Linter(`jev-lint`)は`work = true`環境では使用しない。
- **業務環境でT3 Codeを使う場合のManaged Policy**: 管理者領域への配置が必要なため`chezmoi`では自動配置せず、雛形を`provision/t3code/work-policy.json`に置いている(テレメトリ･リモート接続･環境リンク･Webhook･ブラウザCookie取込･プレビュートンネル･worktreeコマンド･自動更新･エージェントのブラウザ操作を禁止し、`maxRuntimeMode`を`approval-required`、許可プロバイダを`claudeAgent`･`codex`に制限)。Desktopアプリやバックグラウンドサービスは`~/.zshrc`を読まないことがあるため、業務端末でT3 Codeを使う場合はこのポリシーを配置する(1台につきMDMプロファイルか`policy.json`の片方のみ有効にし、配置後はT3 Codeを再起動する)。

  ```bash
  # 既存のManaged Policy(MDMプロファイルや既存policy.json)の有無を確認
  t3 policy show
  # 検証に通ったときだけmacOSへ直接配置する(管理者権限が必要。Linuxは/etc/t3code/policy.json、WindowsはC:\Program Files\T3Code\policy.json)
  t3 policy check ~/dotfiles/provision/t3code/work-policy.json \
    && sudo install -d -m 755 "/Library/Application Support/T3Code" \
    && sudo install -m 644 ~/dotfiles/provision/t3code/work-policy.json "/Library/Application Support/T3Code/policy.json"
  # MDM構成プロファイルを作る場合(IT管理者に配布を依頼するとき)
  t3 policy check ~/dotfiles/provision/t3code/work-policy.json \
    && t3 policy templates --policy ~/dotfiles/provision/t3code/work-policy.json ./t3-policy-templates
  # 再起動後に読み込みを確認
  t3 policy show
  ```

- **今後の資格情報引き締めの選択肢**: 現在は上記の`pushurl=no_push`+グローバル`pre-push`フックの中間構成としている。後からさらに資格情報レベルで引き締めるときは、次のどちらかへ移行する。
  - 業務PCから`dotfiles`へpushしない運用にする場合: 個人GitHub用のアカウントSSH鍵(`~/.ssh/github`)を外し、`~/dotfiles`を無認証HTTPSの読取専用にする。
  - 業務PCからも`dotfiles`だけpushしたい場合: アカウントSSH鍵(`~/.ssh/github`)を外し、`Maru32768/dotfiles`単体に権限を絞ったDeploy Key(次点でFine-grained PAT)へ移行する。

## 署名鍵

desktopと同じく、PCごとの鍵で署名し、WindowsとWSLの鍵は使わない。

- 鍵のIDは、`DOTFILES_SIGNING_KEY`を付けた`chezmoi init`でchezmoiの`signingKey`に入る。その後の`chezmoi init`では、環境変数がなくても残る。
- 鍵を渡す前の`.gitconfig`には`signingkey`を書かない。

## セットアップ

1. Homebrewを入れる(<https://brew.sh>)。Xcodeのコマンドラインツールも一緒に入る。インストーラーと同じターミナルでは`brew`がPATHに無いので、新しいターミナルを開く。
2. リポジトリを取ってきて、Homebrewの一覧にあるものと設定を入れる。仕事のPCなら、`user.sh`を実行するコマンドの先頭に`DOTFILES_WORK=1`を付ける。

   ```bash
   git clone https://github.com/Maru32768/dotfiles.git ~/dotfiles
   ```

   ```bash
   brew bundle --file ~/dotfiles/packages/Brewfile
   ```

   ```bash
   bash ~/dotfiles/provision/user.sh main ~/dotfiles
   ```

3. 新しいターミナルを開いて、`~/.zprofile`のPATHを効かせる。
4. 資格情報を作る。GPGのパスフレーズはpinentry-macの画面で、SSHキーのパスフレーズはターミナルで入力する。

   ```bash
   ~/dotfiles/provision/setup-credentials.sh
   ```

   スクリプトはこのPC専用のGPG署名鍵とSSHキーを作り、それぞれの公開鍵を表示する。GPGの公開鍵は<https://github.com/settings/gpg/new>に、SSHの公開鍵は<https://github.com/settings/ssh/new>に登録して、もう一度実行する。鍵のuidとSSHキーのコメントには、ホスト名ではなく`mac`か`work-mac`が入る(uidはGitHubで公開される)。1Password(`op-run`)は使わないので、暗号化の副鍵は作らない。

5. `bash ~/dotfiles/tests/doctor.sh`で確かめる。
6. Karabiner-ElementsとSteerMouseを使うなら、手で入れる。SteerMouseの設定は「Karabiner-ElementsとSteerMouse」の手順で読み込む。

### 使っているMacに入れるとき

`user.sh`を実行する前に、次の2つを済ませる。

1. miseの版を揃える。miseが既に入っていれば、`user.sh`は入れ直さず、そのmiseでツールを入れて適用する。`mise --version`が`provision/user.sh`の`MISE_VERSION`と違えば、先に`curl -fsSL https://mise.run | MISE_VERSION=<user.shのMISE_VERSIONの値(vで始まる)> sh`で入れ直す。
2. `DOTFILES_PREVIEW=1`を付けて`user.sh`を実行する。仕事のPCなら`DOTFILES_WORK=1`も付ける。適用はせずに、次の2つを出す。

   ```bash
   DOTFILES_PREVIEW=1 bash ~/dotfiles/provision/user.sh main ~/dotfiles
   ```

   - 適用すると書き換わるか消える、今あるファイル(`M`と`D`の行)。残したい設定は、下の表の移し先へ移し、元のファイルも控えておく(`docs/design.md`の「ローカルの設定」)。
   - ホームにあるmiseの設定(`~/.tool-versions`、`~/.mise.toml`など)。dotfilesの設定より優先され、`mise.lock`に無い版が入るので、移すか消す。適用の後は`doctor.sh`が確かめる。

| 書き換わるもの | 残したい設定の移し先 |
|---|---|
| `~/.zprofile`、`~/.zshrc` | `~/.zshrc.local` |
| `~/.gitconfig` | `~/.gitconfig.local`(署名の設定は、移しても効かない) |
| `~/.ssh/config` | `~/.ssh/config.local`。colimaを使うなら、colimaが`~/.ssh/config`の先頭に書いた`.colima/ssh_config`の`Include`も、`config.local`の先頭(最初の`Host`や`Match`より前)へ移す。`Host`の後に置くと、その`Host`に合うときしか読まれず、`ssh colima`が黙ってつながらなくなる。あわせて、使うプロファイルの`colima.yaml`(`default`なら`~/.colima/default/colima.yaml`)の`sshConfig`を`false`にする。`true`のままだと、colimaが`~/.ssh/config`を書き換えるので、`doctor.sh`の「chezmoi の管理ファイルに差分がない」が失敗する |
| `~/.claude/CLAUDE.md` | `~/.claude/rules/`の、dotfilesが置かない名前のファイル |
| `~/.claude/settings.json` | 移さなくてよい。共通の設定にあるキーだけが書き換わり、ほかのキーは残る。配列(`hooks`の各イベント、`permissions.additionalDirectories`など)は丸ごと置き換わる(`docs/claude.md`) |
| そのほか(`~/.claude/skills/`の同じ名前のスキル、`~/.vimrc`、`~/.config/mise/config.toml`、`~/.config/karabiner/karabiner.json`など) | 移さない(dotfilesのものを使う)。第三者のスキルは、上流に無いファイルも消える |

次のものは予行に出ない。

- `/setup-pstack`が、dotfilesの`~/.claude/pstack-models.md`と別の場所(`~/.claude/rules/pstack-models.md`など)に書いたモデルの指定。書き換わらずに残り、食い違う2つが両方読まれるので消す。
- `~/.claude/skills/`にある、dotfilesのスキルと別の名前のシンボリックリンク(`npx skills`で入れたスキルなど)。書き換わらずに残り、`doctor.sh`が失敗にする。使い続けるスキルは`home/.chezmoidata/skills.toml`に足してから(`docs/skills.md`)、リンクを消す。同じ名前のリンクは置き換わり、予行に`M`で出る。
- 適用の後に動くスクリプトがすること。`~/.local/bin/claude`が無ければClaude Codeを入れる。`~/.zprofile`は`~/.local/bin`をHomebrewより先に置くので、HomebrewやnpmのClaude Codeがあっても、こちらが使われる。ただし、`~/.zshrc.local`でPATHの先頭に足したもの(asdfのshimなど)は、これより先になる。ghの拡張のgh-stackは、固定した版で入れ直す。

## 確かめていること

`tests/ci/render.sh`が`.chezmoi.os`を`darwin`に差し替えて、`darwin-main`と`darwin-work`を描画して適用する。hostと`work`の値、それらが残ること、置くファイルと実行するスクリプト、署名鍵、macに`agent`を作れないことを確かめる。macのhostが`DOTFILES_HOST`や設定に残ったhostで変わらないことも確かめる。Linuxのwslとdesktop、Windowsでも、`work`が同じように読まれて残ることと、PR運用の指示を置くことを確かめる。zshがあれば、zshを動かして、`~/.zshrc`が最後まで読めて`~/.zshrc.local`を読むことと、`~/.zprofile`のPATHを確かめる(CIではランナーにzshを入れる)。Karabiner-Elementsの設定がJSONとして読めることとその権限と、`gpg-agent.conf`のpinentry-macと、`~/.ssh/config`の`AddKeysToAgent`と`UseKeychain`の行も確かめる。macの`~/.ssh/config`は、`UseKeychain`をどのsshも知らない名前に替えてから実行環境のsshで読み、`IgnoreUnknown`がどのホストにも効くことを確かめる。`.chezmoi.os`を差し替えるだけなので、実際のmacでの動作はCIの`macos`のジョブで確かめる。ジョブで試さないもの(鍵の作成、pinentry-macの画面、Keychain)は`docs/ci.md`の「確かめられないこと」にある。
