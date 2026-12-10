# CI

`.github/workflows/ci.yml` が push と週 1 回の定期実行で動く。検査の中身は `tests/ci/` にあり、手元でも同じものを実行できる。

| ジョブ | スクリプト | 内容 |
|---|---|---|
| `static` | `tests/ci/static.sh` | shellcheck、フック･`op-run`･`setup-credentials.sh`･`split-pdf`･`usage-log`･`split-pr-stack`･review-loopの`evidence.sh`･verification-harnessの`mutate.sh`と`check-tier0-guards.sh`･`jigu`(`home/.jigu-src/`)･docs-redesignのスクリプト･docs-overviewのスクリプト･`update-skills.sh`のテスト、不変条件、chezmoiのレンダリング、gitleaks、actionlint |
| `container` | `tests/ci/container.sh <main\|agent\|research\|desktop>` | `ubuntu:26.04` で環境を作り、確認と再適用まで行う。`desktop` は WSL ではない PC (`docs/desktop.md`)。`main` と `desktop` では、先に `user.sh` の予行 (`DOTFILES_PREVIEW=1`) を確かめる。置いておいた、書き換わるファイル (`useradd` が置いた `.bashrc`、`~/.config/mise/config.toml`)、消えるファイル (第三者のスキルに置いたファイル)、ホームの mise の設定 (`~/.tool-versions`) だけを出し、リポジトリの写し、mise、キャッシュのほかはホームに何も書かないこと。`doctor.sh` が `~/.tool-versions` を見つけることも確かめる |
| `macos` | `packages/Brewfile`、`provision/user.sh`、`tests/doctor.sh`、`tests/ci/setup-credentials-test.sh`、`tests/ci/render.sh` | `macos-latest`のランナーで、Homebrewの一覧と`user.sh`でmacの環境を作り、`doctor.sh`で確かめる。その前に`user.sh`の予行が、今ある`~/.zshrc`を書き換わるファイルとして出すことを確かめる。`render.sh`の検査のうち、macでしか効かないもの(HomebrewのPATH、Appleのssh)も回す(`docs/mac.md`) |
| `windows` | `tests/ci/windows.ps1`、`tests/ci/op-run-test.ps1`、`tests/ci/lab-run-test.ps1`、`tests/ci/windows-optimize-test.ps1`、`tests/ci/jigu-cmd-test.ps1`、`home/.hooks-src/jigu-guard` | Windows PowerShell 5.1での構文、Windows版の`op-run`のテスト、`lab.ps1 run`のテスト、`provision/windows-optimize.ps1`のテスト、`jigu.cmd`の終了コード伝播テスト、`jigu-guard`のWindows Goテスト、PSScriptAnalyzer |

定期実行は、固定していないもの (apt、インストーラー、Vim プラグイン) の破損に気づくためにある。

CIは`docs/**`と`**.md`だけの変更では動かない。ただし、`home/`の下の`.md`(Claudeへの指示やスキル)は`render.sh`が、`docs/gpg.md`の鍵のフィンガープリントと、`docs/agentic-workflow.md`の台帳の節の名前は`invariants.sh`が確かめるので、それだけの変更でも動く。

`.github/workflows/update-skills.yml`は、スキルとプラグインのマーケットプレイスについて、固定したコミットを上げるPRを週1回作る(`docs/skills.md`)。書き込みの権限を持つので、CIのワークフローには混ぜない。

## 手元で実行する

```bash
bash tests/ci/static.sh
```

```bash
bash tests/ci/container.sh main
```

```bash
bash tests/ci/container.sh agent
```

```bash
bash tests/ci/container.sh research
```

```bash
bash tests/ci/container.sh desktop
```

`container.sh` は作業ツリーの内容を使うので、コミットの前に試せる。1 回あたり数分かかり、数 GB をダウンロードする。

## 確かめていること

- **`tests/ci/invariants.sh`:** PowerShell と cmd のスクリプトが ASCII だけ、mise 本体のバージョンが `user.sh` と `bootstrap.ps1` で同じ、GPG の鍵の指定が同じ、など。コメントや手順でしか守られていない約束をここに移す。
- **`tests/ci/render.sh`:** `linux-main`、`linux-agent`、`linux-desktop`、`windows-main`、`darwin-main`、`darwin-work`の6通りを描画して適用する。スクリプトは実行しない。スキルだけはアーカイブを実際に取ってきて、`SKILL.md`があることまで確かめるので、ネットワークを使う(`docs/skills.md`)。
- **agentに置くファイルの一覧:** 置かれるファイルが`render.sh`に書いた一覧と完全に一致しないと失敗する。足したファイルがagentに置かれると失敗するので、そのときに隔離への影響を考えて一覧を直す。数えるのはファイルとsymlinkで、空のディレクトリは数えない。

## 確かめられないこと

| 対象 | 理由 | どう確かめるか |
|---|---|---|
| systemd と `wsl.conf` の効果 | コンテナにはない。`doctor.sh --container` は飛ばす | `lab.ps1 restore-test` |
| agentとresearchの隔離 | WSLの設定に依存する。researchの通信の制限は、コンテナに`CAP_NET_ADMIN`を与えて試す(`docs/research.md`)。`verify-isolation.sh --e2e`は`claude`を偽物に替えて動かし、`~/work`がリポジトリなら止まることと、サンドボックスの外から書くものがサンドボックスから書ける場所を使わないことだけを見る | `lab.ps1 restore-test` |
| desktop のセッション (pinentry、GNOME の SSH エージェント、AppArmor の下のサンドボックス) | コンテナにはデスクトップのセッションがない | サブ PC で `doctor.sh`。確かめた結果は `docs/desktop.md` |
| macの画面と資格情報(pinentry-mac、Keychainに保存するSSHのパスフレーズ、鍵の作成) | ランナーでは画面を操作せず、鍵も作らない | 実物のMac(`docs/mac.md`) |
| Windows での適用 | `render.sh` はテンプレートの `.chezmoi.os` を差し替えるだけ。`.ps1.tmpl` の構文も見ない | `bootstrap.ps1` |

## 復元テスト

CI で確かめられないものは、実物の WSL で確かめる。Windows の PowerShell で実行する。

```powershell
powershell -ExecutionPolicy Bypass -File lab\lab.ps1 restore-test
```

GitHub の `master` から `main`、`agent`、`research` を新しく作り、`doctor.sh` と `verify-isolation.sh` で確かめて、消す。途中で失敗しても消す。ほかのインスタンスには触らない。

- 結果は `%LOCALAPPDATA%\dotfiles-lab\restore-test.json`、ログは同じ場所の `restore-test.log` に残る。
- `doctor.ps1` が結果を報告する。失敗しているか、45 日より古ければ TODO になる。
- トークンを保存してあれば、Claude を動かす検査も行う。`-NoClaude` で飛ばせる。
- 実行している `lab.ps1` は手元のものだが、作るものは `master` になる。`lab.ps1` を変えたら `~\dotfiles` も更新する。

### 定期的に実行する

月に 1 回ほど、タスクスケジューラで実行する。ログオン中にしか動かない。逃したときは次にログオンしたときに動く。

```powershell
$action = New-ScheduledTaskAction -Execute powershell -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$HOME\dotfiles\lab\lab.ps1`" restore-test"
$trigger = New-ScheduledTaskTrigger -Weekly -WeeksInterval 4 -DaysOfWeek Sunday -At 10am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RunOnlyIfNetworkAvailable
Register-ScheduledTask -TaskName dotfiles-restore-test -Action $action -Trigger $trigger -Settings $settings
```

## stable タグ

復元テストと CI の両方に通ったコミットに `stable` を付ける。署名が要るので、`dev` の端末で実行する。CI や定期実行では付けない。

```bash
bash ~/dotfiles/provision/promote-stable.sh
```

`master` を更新して壊れたら、`stable` から作り直せる。

```powershell
powershell -ExecutionPolicy Bypass -File lab\lab.ps1 new dev2 -Branch stable
```

Windows は `bootstrap.ps1 -Branch stable` で同じことができる。どちらもタグを取り出した状態になるので、作業を続けるときは `git switch master` を実行する。

直前の更新を戻すだけなら、`git revert` と `chezmoi apply` で足りる。

## CI の中で使うツール

`gitleaks` と `actionlint` は普段の環境に入れないので、`mise.lock` には載せず、`tests/ci/static.sh` にバージョンを書く。Actions は、タグの付け替えに影響されないようコミットのハッシュで固定する。
