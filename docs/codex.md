# Codex の設定

Codex は Windows、Linux、mac の `main` で使う。Windows の CLI は Codex のアプリが入れる。

Linux(mainとagent)とmac(main)には、T3 Codeやreview-loopのcodex reviewに使うCLIをmiseで入れる。`~/.codex/config.toml`はWindowsだけで管理し、`~/.codex/hooks.json`と`~/.codex/AGENTS.md`はWindows･Linux･macのmainに置く(`agent`には置かない)。使う前に、mainで1度`codex login`する。agentではログインしないので、CLIがあっても動かない。

| ファイル | 内容 |
|---|---|
| `home/.codex-config.toml` | 共通の設定(Windowsだけ) |
| `home/dot_codex/modify_config.toml` | 共通の設定を`~/.codex/config.toml`へマージする(Windowsだけ) |
| `home/dot_codex/AGENTS.md.tmpl` | `home/.agent-instructions.md`を`~/.codex/AGENTS.md`へ展開する(Windows･Linux･mac)。Cua Driverを入れる環境では、末尾にその使い方(`home/.chezmoitemplates/cua-driver.md.tmpl`)を足す |
| `home/dot_codex/hooks.json.tmpl` | `SessionStart`での`usage-log collect`と`jigu-guard`状態注入、コミット署名の回避を止めるフック(`~/.agents/hooks/block-signing-bypass`)、着地前関所フック(`~/.agents/hooks/jigu-guard`)、日本語の表記を検査するフック(`~/.agents/hooks/ja-style`)を登録する(`docs/claude.md`) |

`hooks.json`を初めて置いたときや書き換えたときは、Codex側で信頼(Trust)の確認が出ることがある。確認して許可すると有効になり、そのハッシュが`config.toml`の`hooks.state`に記録される。

`config.toml` は Codex 自身も書き換えるので、Claude Code の `settings.json` と同じく、丸ごと置き換えずにマージする (`docs/claude.md`)。

- 環境固有のキーは残り、同じキーは共通の設定が優先される。配列は丸ごと置き換わる。
- マージした結果はキーの順に並べ直され、`'...'` のキーは `"..."` になる。中身は変わらない (実際の設定で、72 個のキーがすべて同じ値で残ることを確かめた)。
- Codex が書き直すと書式が戻るので、`chezmoi status` には差分が出続ける。`doctor.ps1` はこのファイルを比べない。
- `config.toml` が TOML として読めないと、`chezmoi apply` が失敗する。中身は書き換えない。

## 共通にするもの、しないもの

| 共通にする | 共通にしない |
|---|---|
| `approvals_reviewer`、`[windows] sandbox`、`[features]`、`[notice]`、`[desktop]` | `model` と effort (画面から変える個人の選択) |
| git のマーケットプレイス | `projects` の信頼 (環境ごとのパス) |
| 有効にするプラグイン | アプリが書き込む `notify`、`mcp_servers.node_repl`、`local` のマーケットプレイス (固有のパスやパイプ名を含む) |
| | `hooks.state` の信頼のハッシュ |

ほかに管理しないもの:

- `~/.codex/rules/default.rules` は、承認したコマンドがたまったもの。プロジェクトのパスを多く含む。
- `auth.json`、履歴、セッション、sqlite、キャッシュ。

画面から変えた設定を共通にしたいときは、`home/.codex-config.toml` に書き写して反映し直す。

## 確かめていないこと

新しい Windows で、`openai-bundled` などアプリが登録するマーケットプレイスより先にプラグインを有効にしたとき、Codex がどう扱うか。
