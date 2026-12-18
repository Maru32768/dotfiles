# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Windows、WSL (Ubuntu 26.04)、WSL ではない Linux の PC、mac の設定とツールを chezmoi と mise で管理する、公開リポジトリ。設計の全体は `docs/design.md`、話題ごとの詳細は `docs/*.md` にある。挙動を変えたら、対応する文書も直す。文書とコメントは日本語で書く。

## コマンド

```bash
bash tests/ci/static.sh                 # 環境を作らずにできる検査をすべて(shellcheck、フックのテスト、jiguのテスト、op-runのテスト、setup-credentialsのテスト、split-pdfのテスト、usage-logのテスト、split-pr-stackのテスト、review-loopの記録のテスト、docs-redesignのスクリプトのテスト、docs-overviewのスクリプトのテスト、update-skillsのテスト、update-t3-codeのテスト、Claudeプロファイル同期のテスト、不変条件、レンダリング、gitleaks、actionlint)
bash tests/ci/invariants.sh             # 不変条件だけ
bash tests/ci/render.sh                 # linux、Windows、mac の 6 通りの環境を描画して置かれるものを確かめる (スキルの取得でネットワークを使う)
bash tests/ci/op-run-test.sh            # op-run (bash 版) のテスト
bash tests/ci/setup-credentials-test.sh # setup-credentials.sh のテスト(偽の gpg と ssh で、鍵の uid、副鍵、SSH の agent を確かめる)
bash tests/ci/split-pdf-test.sh         # split-pdf のテスト (pypdf を PyPI から取得する)
bash tests/ci/usage-log-test.sh         # usage-logのテスト(作ったClaude CodeとCodexのログで試す)
bash tests/ci/split-pr-stack-test.sh    # split-pr-stackのスクリプトのテスト(偽のghで試す。jqをmiseで取得する)
bash tests/ci/review-evidence-test.sh   # review-loopのevidence.shのテスト(使い捨てのリポジトリで、記録、指紋、mutationを試す)
bash tests/ci/docs-redesign-test.sh     # docs-redesignのlost.shとoutline.shのテスト(使い捨ての文書で、落ちた記述の検出と見出しの一覧を試す)
bash tests/ci/docs-overview-test.sh     # docs-overviewのview.shのテスト(使い捨てのMarkdownをHTMLに包み、中身が壊れないことと、読み込むスクリプトの固定を試す)
bash tests/ci/update-skills-test.sh     # update-skills.shのテスト(偽のgitで、スキルとマーケットプレイスの固定を上げる。jqが動かなければmiseで取得する)
bash tests/ci/update-t3-code-test.sh    # update-t3-code.shのテスト(偽のcurlで、T3 Codeの固定バージョンを上げる)
bash tests/ci/claude-profiles-test.sh   # sync-claude-profilesのテスト(偽のHOMEで複数プロファイル同期と異常系を試す)
cd home/.hooks-src/block-signing-bypass && go test ./...            # 署名回避防止フックのテスト
cd home/.hooks-src/block-signing-bypass && go test -run 'TestName' ./...  # 1 つだけ
cd home/.hooks-src/ja-style && go test ./...                        # 日本語の表記のフックのテスト
cd home/.hooks-src/jigu-guard && go test ./...                      # jigu関所･状態注入フックのテスト
cd home/.jigu-src && npm run check && npm run build                 # jiguの型検査･lint･テスト･ビルド
bash tests/ci/container.sh main         # ubuntu:26.04 のコンテナで環境を作って確かめる。agent、research、desktop (WSL ではない PC) も可。数分かかり、数 GB をダウンロードする
bash tests/doctor.sh                    # 今の環境の確認
chezmoi diff && chezmoi apply           # ホームへの反映
```

`container.sh`は作業ツリーの内容を使うので、コミット前に試せる。Windows側の検査(`tests/ci/windows.ps1`、`tests/ci/op-run-test.ps1`、`tests/ci/lab-run-test.ps1`、`tests/ci/windows-optimize-test.ps1`)はCIのwindowsジョブで動く。macの作り方はCIのmacosジョブが確かめる。CIは`docs/**`と`**.md`だけの変更では動かない(`home/`の下の`.md`、`docs/gpg.md`、`docs/agentic-workflow.md`は動く)。

## 構造の要点

- **chezmoi のソースは `home/`** (`.chezmoiroot`)。`dot_`、`private_`、`executable_`、`modify_`、`run_onchange_after_NN-*`、`.tmpl` は chezmoi の命名規則。ホームのファイルを直接編集せず、ここを編集する。
- **環境は OS、host、プロファイルの組み合わせ。** host は `windows`、`wsl`、`desktop` (WSL ではない Linux の PC)、`mac` で、Linux では `chezmoi init` のときにカーネルから決まり、`DOTFILES_HOST` で指定もできる。desktop と mac は `main` だけで、署名鍵は PC ごと (`docs/desktop.md`、`docs/mac.md`)。仕事の PC かどうかは、どの host でもデータの `work` (`DOTFILES_WORK`) で表す。 プロファイルは `main` (普段の開発) と `agent` (Claude を動かす使い捨ての WSL) で、`DOTFILES_PROFILE` で決まる (`home/.chezmoi.toml.tmpl`)。インスタンスの `research` (Web を読ませる使い捨ての WSL) は、ホームに `agent` のファイルを置く。どの環境に何を置かないかは `home/.chezmoiignore` で決める。
- **agent に置くファイルの一覧は `tests/ci/render.sh` に書いてあり、完全一致で検査する。** `home/` に足したファイルが agent に置かれると失敗するので、隔離への影響を考えてから一覧を直す。数えるのはファイルとsymlinkで、空のディレクトリは数えない。
- **Claude Code と Codex の設定はマージする。** `home/.claude-settings.json` と `home/.codex-config.toml` が共通部分で、`home/dot_claude/modify_settings.json` と `home/dot_codex/modify_config.toml` が既存のファイルへマージする。配列は丸ごと置き換わる。モデルと effort は共通の設定に入れない (`docs/claude.md`)。
- **`home/dot_claude/CLAUDE.md` はユーザー全体の指示** (`~/.claude/CLAUDE.md`) で、このファイルとは別物。どの環境でも同じ中身にし、環境で変わる指示は`home/dot_claude/rules/`に分けて`home/.chezmoiignore`で置き分ける(`docs/claude.md`)。
- **スキル:** 第三者のものは`home/.chezmoidata/skills.toml`に出どころとコミットだけを書き、externalで`~/.claude/skills`と`~/.agents/skills`の両方へ取ってくる。中身はリポジトリに入れない。共通の自作スキルは`home/dot_agents/skills/<名前>/`を正本にし、`home/dot_claude/skills/<名前>/`の`include`テンプレートでClaude Code側にも展開する。Claude Code専用の自作スキル(`usage-cap`)だけは`home/dot_claude/skills/`に直接置く。Antigravityは`home/dot_gemini/config/skills.json`で`~/.agents/skills`を読む(`docs/skills.md`)。
- **ツール:** miseの`home/dot_config/mise/config.toml`と`mise.lock`で固定する。T3 Codeは`home/.chezmoidata/t3code.toml`で版固定し、私用`main`(`work = false`)のみ`run_onchange_after_60-t3-code.*`でCLI(`t3`)とDesktopアプリ(Windows: `winget`、macOS: `brew --cask`、Linux `desktop`: 対話時`.deb`)を導入する(Windowsは`packages/winget.json`にも併記。`packages/Brewfile`には業務macとの共用のためGUI caskを含めない)。Cua Driver(`cua-driver`)は`home/.chezmoidata/cua_driver.toml`で版固定し、私用GUI環境(Windows･macOS･Linux `desktop`)のみ`run_onchange_after_70-cua-driver.*`で導入する。miseで入らないものだけ`packages/apt.txt`(macは`packages/Brewfile`)、Windowsアプリは`packages/winget.json`(`docs/tools.md`)。
- **入口:** Windows は `bootstrap.ps1`、WSL のインスタンスは `lab/lab.ps1` (Windows 側から作成・削除・`restore-test`) が `provision/root.sh` と `provision/user.sh` を流す。macは`packages/Brewfile`と`provision/user.sh`(`docs/mac.md`)。
- **agent の隔離:** `provision/agent/` (管理設定 `managed-settings.json`、起動の `agent-claude.sh`、固定する Claude Code のバージョン `claude-version`)。効果は `tests/verify-isolation.sh` が実際に試す。`allowWrite` に足した場所は `agent-claude.sh` で先に作る (`docs/agent.md`)。
- **research の隔離:** agent と同じ隔離に、`provision/research/` (管理設定、起動の `research-claude.sh`、uid 2100 の通信で LAN の宛先を拒否する `firewall.sh`) を足す。プロファイルごとの違いは `lab/lab.ps1` の `$Profiles`、`provision/root.sh`、`tests/verify-isolation.sh` の表にある。管理設定は決めた違いのほかは agent と同じで、`tests/ci/invariants.sh` が比べる。nftables のルールは全インスタンスで共有されるので、uid で絞る (`docs/research.md`)。

## 守ること

- `tests/ci/invariants.sh` が検査している約束: PowerShell と cmd のスクリプトは ASCII だけ (Windows PowerShell 5.1 は BOM なしの UTF-8 を、cmd はコードページの違う文字を読み違える)。mise 本体のバージョンは `provision/user.sh` の `MISE_VERSION` と `bootstrap.ps1` の `$MiseVersion` で揃える。GPG のフィンガープリントは各スクリプトで揃える。
- PowerShell のスクリプトは Windows PowerShell 5.1 でも動くように書く。
- 改行は LF (`.gitattributes`)。
- 公開リポジトリなので、秘密情報を入れない (gitleaks が履歴すべてを調べる)。APIキーは1Passwordと`op-run`で渡す (`docs/secrets.md`)。
- CI の Actions はコミットのハッシュで固定する。CI 専用のツール (gitleaks、actionlint) のバージョンは `tests/ci/static.sh` に書き、`mise.lock` には載せない。
- `block-signing-bypass` フックが署名を回避する操作を拒否する。署名できないときは回避せず、失敗を報告して止まる。止めるコマンドと通すコマンドの一覧は `main_test.go` にあり、ルールを直す前にケースを足す。
- コミットメッセージは日本語。1 行目に変更の要約、本文に理由を書く。
