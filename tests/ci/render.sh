#!/bin/bash
# chezmoi のソースを環境ごとに描画して、置かれるものを確かめる。スクリプトは実行しない。
# Windows と mac 向けも、テンプレートの .chezmoi.os を差し替えて描画する。差し替えるだけなので、
# Windows と mac での実際の動作までは分からない。
# shellcheck disable=SC2016
set -uo pipefail
# 呼び出し元が export していると、「環境変数なしで init し直す」検査が何も試さずに通る
unset DOTFILES_PROFILE DOTFILES_HOST DOTFILES_WORK DOTFILES_SIGNING_KEY

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"
# HOME を差し替えると mise の shim が動かないので、先に実体を探す
chezmoi="$(cd "$HOME" && mise which chezmoi)" || exit 1
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failures=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }
check() { if eval "$2" >/dev/null 2>&1; then pass "$1"; else fail "$1"; fi; }
blocked() { if eval "$2" >/dev/null 2>&1; then fail "$1"; else pass "$1"; fi; }
# 使い方: equals <名前> <実際の値> <期待する値>
equals() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1: $2"; fi; }

# 使い方: cm <os>-<profile> <chezmoi の引数...>。KERNEL があれば、カーネルの osrelease も差し替える
cm() {
  local name="$1" os="${1%%-*}" kernel=""
  shift
  [ -n "${KERNEL:-}" ] && kernel=",\"kernel\":{\"osrelease\":\"$KERNEL\"}"
  HOME="$work/$name/fakehome" "$chezmoi" "$@" \
    --source "$root" \
    --config "$work/$name/chezmoi.toml" \
    --persistent-state "$work/$name/state.db" \
    --destination "$work/$name/home" \
    --cache "$work/cache" \
    --no-tty \
    --override-data "{\"chezmoi\":{\"os\":\"$os\"$kernel}}"
}

# chezmoi init は設定のテンプレートに --override-data を効かせず、動いている機械の OS とカーネルを読む。
# execute-template --init なら効くので、その結果を設定にする
init_of() {
  cm "$1" execute-template --init <"$root/home/.chezmoi.toml.tmpl" >"$work/$1/chezmoi.toml.new" || { rm -f "$work/$1/chezmoi.toml.new"; return 1; }
  mv "$work/$1/chezmoi.toml.new" "$work/$1/chezmoi.toml"
}

# linux-main と linux-agent は WSL、linux-desktop は WSL ではない PC。CI はどちらのカーネルでも動くので、host を指定する
prepare() {
  local name="$1" profile="${1#*-}" host=wsl work_pc=""
  case "$name" in
    windows-* | darwin-main) host="" ;;
    darwin-work) profile=main host="" work_pc=1 ;;
    linux-desktop) profile=main host=desktop ;;
  esac
  mkdir -p "$work/$name/home" "$work/$name/fakehome"
  if ! DOTFILES_PROFILE="$profile" DOTFILES_HOST="$host" DOTFILES_WORK="$work_pc" init_of "$name"; then
    fail "$name: chezmoi init"
    return 1
  fi
  check "$name: 適用できる" 'cm "$name" apply --exclude scripts,externals'
  check "$name: 適用の後に差分がない" 'cm "$name" verify --exclude scripts,externals'
}

scripts_of() { cm "$1" managed --include scripts | sort | paste -sd ' ' -; }
files_of() { (cd "$work/$1/home" && find . ! -type d | sed 's|^\./||' | sort | paste -sd ' ' -); }
# CodexとAntigravityには~/.claude/rulesが無いので、Cua Driverの指示はAGENTS.mdの末尾に足す
agents_md() { cat "$root/home/.agent-instructions.md"; [ ! -f "$work/$1/home/.claude/rules/cua-driver.md" ] || { echo; cat "$work/$1/home/.claude/rules/cua-driver.md"; }; }

# Codex が書いた設定が、マージの後も残ることを確かめるための既存の内容
mkdir -p "$work/windows-main/home/.codex"
cat >"$work/windows-main/home/.codex/config.toml" <<'EOF'
model = "kept-model"

[windows]
sandbox = "unelevated"

[projects.'C:\work\repo']
trust_level = "trusted"
EOF

# Claude Code が書いた許可も、マージの後に残ることを確かめる
mkdir -p "$work/windows-main/home/.claude"
printf '{"model":"kept-model","permissions":{"allow":["Bash(ls)"],"additionalDirectories":["D:/x"]}}' >"$work/windows-main/home/.claude/settings.json"

# review-loop の台帳は、反映の後も残る
mkdir -p "$work/linux-main/home/.local/state/review-loop/repo/branch"
printf 'kept\n' >"$work/linux-main/home/.local/state/review-loop/repo/branch/ledger.md"

# gpg-agent.conf も、管理しない行は残る。Windows の Git の gpg は CRLF で書くこともある
mkdir -p "$work/windows-main/home/.gnupg"
printf 'default-cache-ttl 34560000\r\nmax-cache-ttl 34560000\r\npinentry-program C:\\pinentry.exe\r\n' >"$work/windows-main/home/.gnupg/gpg-agent.conf"
mkdir -p "$work/darwin-work/home/.gnupg"
printf 'default-cache-ttl 600\npinentry-program /Applications/IDE.app/pinentry.sh\n' >"$work/darwin-work/home/.gnupg/gpg-agent.conf"

for name in linux-main linux-agent linux-desktop windows-main darwin-main darwin-work; do
  prepare "$name"
done

# 使い方: toml_json <os>-<profile> <ファイル>  (TOML を JSON にする。読めなければ失敗する)
toml_json() { cm "$1" execute-template --with-stdin '{{ .chezmoi.stdin | fromToml | toJson }}' <"$2"; }
# external はアーカイブを取ってきて中身まで並べるので、ここだけネットワークを使う
externals_of() { cm "$1" managed --include externals; }
expected_skills() {
  cm "$1" execute-template '{{ $d := dict "claude" ".claude/skills" "agents" ".agents/skills" }}{{ $def := list "claude" "agents" }}{{ range $n, $s := .skills }}{{ $t := $def }}{{ if hasKey $s "targets" }}{{ $t = $s.targets }}{{ end }}{{ range $t }}{{ printf "%s/%s/SKILL.md\n" (get $d .) $n }}{{ end }}{{ end }}' | sort | paste -sd ' ' -
}
actual_skills() { externals_of "$1" | grep -E '^\.(claude|agents)/skills/[^/]+/SKILL\.md$' | sort | paste -sd ' ' -; }

# --- agent に置いてよいものは、ここに挙げたものだけ。足すときは隔離への影響を考える ---
equals "linux-agent: 置かれるファイルが許可した一覧と一致" "$(files_of linux-agent)" \
  ".bash_profile .bashrc .config/git/ignore .config/mise/config.toml .config/mise/mise.lock .gitconfig .ideavimrc .tmux.conf"
blocked "linux-agent: 署名やhooksPathの設定がない" 'grep -qE "signingkey|gpgsign|hooksPath" "$work/linux-agent/home/.gitconfig"'
equals "linux-agent: 実行するスクリプト" "$(scripts_of linux-agent)" "10-mise-install.sh 40-claude-code.sh"
blocked "linux-agent: review-loop の台帳の置き場を作らない" '[ -e "$work/linux-agent/home/.local/state" ]'
blocked "linux-agent: .codex がない" '[ -e "$work/linux-agent/home/.codex" ]'
blocked "linux-agent: .gemini がない" '[ -e "$work/linux-agent/home/.gemini" ]'
equals "linux-agent: external がない (スキルを置かない)" "$(externals_of linux-agent | paste -sd ' ' -)" ""

# --- スキル (home/.chezmoidata/skills.toml) ---
# check に渡す文字列の中で使う
# shellcheck disable=SC2034
skills_json="$(cm linux-main execute-template '{{ .skills | toJson }}')"
# shellcheck disable=SC2034
skill_assets_json="$(cm linux-main execute-template '{{ .skill_assets | toJson }}')"
check "スキル: commit が 40 桁のハッシュ" 'jq -e "all(.[]; .commit | test(\"^[0-9a-f]{40}$\"))" <<<"$skills_json"'
check "スキルアセット: commitが40桁のハッシュ" 'jq -e "all(.[]; .commit | test(\"^[0-9a-f]{40}$\"))" <<<"$skill_assets_json"'
check "スキル: repo が owner/name" 'jq -e "all(.[]; .repo | test(\"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$\"))" <<<"$skills_json"'
check "スキル: path の前後に / がない" 'jq -e "all(.[]; .path | test(\"^/|/$\") | not)" <<<"$skills_json"'
for name in linux-main windows-main darwin-main; do
  expected="$(expected_skills "$name")"
  check "$name: 置くスキルがある" '[ -n "$expected" ]'
  equals "$name: どのスキルにも SKILL.md が取れる" "$(actual_skills "$name")" "$expected"
  # shellcheck disable=SC2034
  agy_skills="$(cm "$name" execute-template '{{ joinPath .chezmoi.homeDir ".agents" "skills" }}')"
  check "$name: Antigravityのskills.jsonが~/.agents/skillsを絶対パスで参照する" 'jq -e --arg p "$agy_skills" ".entries == [{\"path\": \$p}]" "$work/$name/home/.gemini/config/skills.json"'
  check "$name: Antigravityのplugins.jsonにponytailを登録しない" 'jq -e ".entries == []" "$work/$name/home/.gemini/config/plugins.json"'
  # shellcheck disable=SC2034
  exts="$(externals_of "$name")"
  check "$name: poteto-modeは参照ファイルとplaybookのみ展開しSKILL.mdを置かない" 'grep -qxF ".agents/skills/poteto-mode/references/agy-tools.md" <<<"$exts" && grep -qxF ".agents/skills/poteto-mode/playbooks/eval.md" <<<"$exts" && ! grep -qxF ".agents/skills/poteto-mode/SKILL.md" <<<"$exts"'
  check "$name: Antigravityのhooks.jsonに署名回避のフックがある" 'jq -e ".\"block-signing-bypass\".PreToolUse[0] | (.matcher | test(\"run_command\")) and (.hooks[0].command | test(\"block-signing-bypass\"))" "$work/$name/home/.gemini/config/hooks.json"'
  check "$name: Antigravityのhooks.jsonにタイムアウト補完のフックがある" 'jq -e ".\"ensure-command-timeout\".PreToolUse[0] | .matcher == \"run_command\" and (.hooks[0].command | test(\"ensure-command-timeout\"))" "$work/$name/home/.gemini/config/hooks.json"'
  check "$name: Antigravityのhooks.jsonにjigu-guardのフックがある" 'jq -e "(.\"jigu-guard\".PreToolUse[0] | .matcher == \"run_command\" and (.hooks[0].command | test(\"jigu-guard\"))) and (.\"jigu-guard\".PreInvocation[0].command | test(\"jigu-guard\"))" "$work/$name/home/.gemini/config/hooks.json"'
  check "$name: Antigravityのhooks.jsonに日本語の表記のフックがある" 'jq -e "(.\"ja-style\".PostToolUse[0] | (.matcher | test(\"edit_file\")) and (.hooks[0].command | test(\"ja-style\"))) and (.\"ja-style\".PreInvocation[0].command | test(\"ja-style\"))" "$work/$name/home/.gemini/config/hooks.json"'
  check "$name: AntigravityのAGENTS.mdが共通の指示に環境で変わる指示を足したもの" 'agents_md "$name" | cmp -s - "$work/$name/home/.gemini/AGENTS.md" && agents_md "$name" | cmp -s - "$work/$name/home/.gemini/config/AGENTS.md"'
  check "$name: 共通の自作スキルが.agents/skillsと.claude/skillsに同じ内容で置かれる" '(
    count=0
    while IFS= read -r rel; do
      count=$((count + 1))
      cmp -s "$work/$name/home/.agents/skills/$rel" "$work/$name/home/.claude/skills/$rel" || exit 1
    done < <(cd "$root/home/dot_agents/skills" && find . -type f | sed "s|^\./||")
    [ "$count" -gt 0 ]
  )'
  check "$name: usage-capは.claude/skillsにだけ置く" '[ -f "$work/$name/home/.claude/skills/usage-cap/SKILL.md" ] && [ ! -e "$work/$name/home/.agents/skills/usage-cap" ]'
done

# --- Codex (config.tomlはWindowsだけ、hooks.jsonとAGENTS.mdはWindows･Linux･mac) ---
blocked "linux-main: .codex/config.toml がない" '[ -e "$work/linux-main/home/.codex/config.toml" ]'
blocked "darwin-main: .codex/config.toml がない" '[ -e "$work/darwin-main/home/.codex/config.toml" ]'
for name in linux-main windows-main darwin-main; do
  check "$name: Codexのhooks.jsonにusage-logのSessionStartフックがある" 'jq -e ".hooks.SessionStart[0] | .matcher == \"startup\" and (.hooks[0].command | test(\"usage-log\"))" "$work/$name/home/.codex/hooks.json"'
  check "$name: Codexのhooks.jsonにjigu-guardのフックがある" 'jq -e "(.hooks.SessionStart[1].hooks[0].command | test(\"jigu-guard\")) and (.hooks.PreToolUse[1] | .matcher == \"Bash\" and (.hooks[0].command | test(\"jigu-guard\")))" "$work/$name/home/.codex/hooks.json"'
  check "$name: Codexのhooks.jsonに署名回避のフックがある" 'jq -e ".hooks.PreToolUse[0] | .matcher == \"Bash|apply_patch\" and (.hooks[0].command | test(\"block-signing-bypass\"))" "$work/$name/home/.codex/hooks.json"'
  check "$name: Codexのhooks.jsonに日本語の表記のフックがある" 'jq -e ".hooks.PostToolUse[0] | .matcher == \"apply_patch\" and (.hooks[0].command | test(\"ja-style\"))" "$work/$name/home/.codex/hooks.json"'
  check "$name: CodexのAGENTS.mdが共通の指示に環境で変わる指示を足したもの" 'agents_md "$name" | cmp -s - "$work/$name/home/.codex/AGENTS.md"'
done
check "windows-main: Codexのhooks.jsonはcmd.exe経由で.exeを呼ぶ" 'jq -e "(.hooks.PreToolUse[0].hooks[0].command | startswith(\"cmd.exe /c \\\"\") and endswith(\"\\\\.agents\\\\hooks\\\\block-signing-bypass.exe\\\"\")) and (.hooks.PreToolUse[1].hooks[0].command | startswith(\"cmd.exe /c \\\"\") and endswith(\"\\\\.agents\\\\hooks\\\\jigu-guard.exe\\\"\")) and (.hooks.PostToolUse[0].hooks[0].command | startswith(\"cmd.exe /c \\\"\") and endswith(\"\\\\.agents\\\\hooks\\\\ja-style.exe\\\"\"))" "$work/windows-main/home/.codex/hooks.json"'
check "windows-main: Antigravityのhooks.jsonは.exeを呼ぶ" 'jq -e "(.\"block-signing-bypass\".PreToolUse[0].hooks[0].command | startswith(\"\\\"\") and endswith(\"\\\\.agents\\\\hooks\\\\block-signing-bypass.exe\\\"\")) and (.\"ensure-command-timeout\".PreToolUse[0].hooks[0].command | startswith(\"\\\"\") and endswith(\"\\\\.agents\\\\hooks\\\\ensure-command-timeout.exe\\\"\")) and (.\"jigu-guard\".PreToolUse[0].hooks[0].command | startswith(\"\\\"\") and endswith(\"\\\\.agents\\\\hooks\\\\jigu-guard.exe\\\"\")) and (.\"ja-style\".PostToolUse[0].hooks[0].command | startswith(\"\\\"\") and endswith(\"\\\\.agents\\\\hooks\\\\ja-style.exe\\\"\"))" "$work/windows-main/home/.gemini/config/hooks.json"'
# shellcheck disable=SC2034
codex_json="$(toml_json windows-main "$work/windows-main/home/.codex/config.toml")"
check "windows-main: Codex の設定が TOML として読める" '[ -n "$codex_json" ]'
check "windows-main: Codex の既存のキーが残る" 'jq -e ".model == \"kept-model\" and .projects[\"C:\\\\work\\\\repo\"].trust_level == \"trusted\"" <<<"$codex_json"'
check "windows-main: Codex の共通設定が優先される" 'jq -e ".windows.sandbox == \"elevated\"" <<<"$codex_json"'
check "Codex の設定がない環境でも共通設定から作れる" '[ "$(cm windows-main execute-template --with-stdin "$(cat "$root/home/dot_codex/modify_config.toml")" </dev/null | cm windows-main execute-template --with-stdin "{{ .chezmoi.stdin | fromToml | toJson }}")" = "$(toml_json windows-main "$root/home/.codex-config.toml")" ]'

# --- 普段の環境 ---
for file in .ssh/config .gnupg/gpg-agent.conf .claude/settings.json .claude/CLAUDE.md .tmux.conf .vimrc .local/bin/op-run .local/bin/split-pdf .local/bin/usage-log .local/bin/sync-claude-profiles .local/bin/jigu .config/dotfiles/claude-shared-settings.json .config/git/hooks/pre-push; do
  check "linux-main: $file がある" '[ -f "$work/linux-main/home/$file" ]'
done
for tool in op-run split-pdf usage-log sync-claude-profiles jigu; do
  check "linux-main: $tool が実行できる" '[ -x "$work/linux-main/home/.local/bin/$tool" ]'
done
check "linux-main: .config/git/hooks/pre-pushが実行できる" '[ -x "$work/linux-main/home/.config/git/hooks/pre-push" ]'
for file in .local/bin/op-run.ps1 .local/bin/op-run.cmd .local/bin/split-pdf.cmd .local/bin/usage-log.cmd .local/bin/jigu.cmd .zshrc .zprofile; do
  blocked "linux-main: $file がない" '[ -e "$work/linux-main/home/$file" ]'
done
blocked "linux-main: plamo-server.cmd がない" '[ -e "$work/linux-main/home/.local/bin/plamo-server.cmd" ]'
equals "linux-main: gpg-agent.conf" "$(cat "$work/linux-main/home/.gnupg/gpg-agent.conf")" 'default-cache-ttl 86400
max-cache-ttl 259200
default-cache-ttl-ssh 86400
max-cache-ttl-ssh 259200
enable-ssh-support
disable-scdaemon'
check "linux-main: コミット署名が有効" 'grep -q "gpgsign = true" "$work/linux-main/home/.gitconfig"'
check "linux-main: グローバルGitフックが有効" 'grep -q "hooksPath = ~/.config/git/hooks" "$work/linux-main/home/.gitconfig"'
check "linux-main: Claude の設定にフックがある" 'jq -e ".hooks.PreToolUse[0].hooks[0].command | test(\"block-signing-bypass\")" "$work/linux-main/home/.claude/settings.json"'
check "linux-main: Claudeの設定にjigu-guardのフックがある" 'jq -e "(.hooks.SessionStart[1].hooks[0].command | test(\"jigu-guard\")) and (.hooks.PreToolUse[1].hooks[0].command | test(\"jigu-guard\"))" "$work/linux-main/home/.claude/settings.json"'
check "linux-main: Claude の設定に日本語の表記のフックがある" 'jq -e ".hooks.PostToolUse[0] | .matcher == \"Edit|Write\" and (.hooks[0].command | test(\"ja-style\"))" "$work/linux-main/home/.claude/settings.json"'
# 初回は数分かかるので、セッションを待たせないようにバックグラウンドで動かす
check "linux-main: 開始時に usage-log の collect をバックグラウンドで動かす" 'jq -e ".hooks.SessionStart[0].hooks[0] | .async == true and (.command | test(\"usage-log\\\" collect\"))" "$work/linux-main/home/.claude/settings.json"'
equals "linux-main: 実行するスクリプト" "$(scripts_of linux-main)" "10-mise-install.sh 20-build-hooks.sh 25-build-jigu.sh 30-vim-plugins.sh 40-claude-code.sh 50-gh-extensions.sh 60-t3-code.sh 65-t3-antigravity-hooks.sh 80-claude-profiles.sh"

# --- knowledge-capture (docs/skills.md) ---
# 許可を広げるときは、何を許すことになるかを確かめてから、期待する値を直す
knowledge_tools='Bash(git remote -v) Read(~/work/blog/marulabs-knowledge/**) Edit(~/work/blog/marulabs-knowledge/knowledge/**) Bash(git -C ~/work/blog/marulabs-knowledge add *) Bash(git -C ~/work/blog/marulabs-knowledge commit *) Bash(gh repo clone Maru32768/marulabs-knowledge ~/work/blog/marulabs-knowledge)'
for name in linux-main windows-main; do
  skill="$work/$name/home/.claude/skills/knowledge-capture/SKILL.md"
  check "$name: knowledge-capture がある" '[ -f "$skill" ]'
  # description を除く frontmatter の完全一致。hooks などのキーを足して許可を広げる変更も落ちる
  equals "$name: knowledge-capture の frontmatter" "$(sed -n '1{/^---$/!q;d;};/^---$/q;/^description: /d;p' "$skill" 2>/dev/null)" "name: knowledge-capture
argument-hint: \"[記録する内容のメモ]\"
allowed-tools: $knowledge_tools"
  check "$name: knowledge-capture がコミットの前に gitleaks で調べる" 'grep -qF "先に\`mise -C ~/work/blog/marulabs-knowledge exec -- gitleaks dir --no-banner --redact -v --config .gitleaks.toml --exit-code 3 <記録のパス>\`を" "$skill"'
  check "$name: knowledge-capture で gitleaks の手順がコミットより前にある" '[ "$(grep -oE "exec -- gitleaks dir|commit -m" "$skill" | head -1)" = "exec -- gitleaks dir" ]'
  check "$name: knowledge-capture は gitleaks を実行できないときコミットしない" 'grep -qF "gitleaksを実行できなかったとき(許可されなかったときも)は、コミットせずに" "$skill"'
  check "$name: CLAUDE.md に記録の提案の形がある" 'grep -qF "記録候補: <タイトル案>(/knowledge-capture)" "$work/$name/home/.claude/CLAUDE.md"'
done

# --- review-loop の台帳 (docs/claude.md) ---
# 許可を広げるときは、何を許すことになるかを確かめてから、期待する値を直す
for name in linux-main windows-main; do
  # shellcheck disable=SC2034
  ledger="$(cm "$name" execute-template '{{ .chezmoi.homeDir }}')/.local/state/review-loop"
  check "$name: Claude の設定に台帳の置き場がある" 'jq -e --arg d "$ledger" ".permissions.additionalDirectories == [\$d]" "$work/$name/home/.claude/settings.json"'
  # Claude Code はセッションの開始時に無いディレクトリを外すので、反映のときに作る
  # linux-main には既存の台帳を置くので、ディレクトリがあるかではなく、反映が作るかを見る
  check "$name: 台帳の置き場のディレクトリができる" 'cm "$name" managed --include dirs --exclude externals | grep -qx ".local/state/review-loop"'
  check "$name: review-loop が台帳を許可したディレクトリに置く" 'grep -qF "~/.local/state/review-loop/<リポジトリ>/<名前>/" "$work/$name/home/.claude/skills/review-loop/SKILL.md"'
  check "$name: review-loopが終了の行の書式を持つ" 'grep -qF "\`- 終了: <" "$work/$name/home/.claude/skills/review-loop/SKILL.md"'
done
check "linux-main: 既存の review-loop の台帳が反映の後も残る" '[ "$(cat "$work/linux-main/home/.local/state/review-loop/repo/branch/ledger.md")" = kept ]'
check "linux-main: 共通の設定は permissions に台帳の置き場のほかを足さない" 'jq -e ".permissions | keys == [\"additionalDirectories\"]" "$work/linux-main/home/.claude/settings.json"'
check "windows-main: 共通の設定は permissions に台帳の置き場のほかを足さない" 'jq -e ".permissions | keys == [\"additionalDirectories\", \"allow\"]" "$work/windows-main/home/.claude/settings.json"'
check "windows-main: Claude の設定の既存のキーと permissions.allow が残る" 'jq -e ".model == \"kept-model\" and .permissions.allow == [\"Bash(ls)\"]" "$work/windows-main/home/.claude/settings.json"'

# --- usage-cap (docs/claude.md) ---
# 許可を広げるときは、何を許すことになるかを確かめてから、期待する値を直す
for name in linux-main windows-main; do
  skill="$work/$name/home/.claude/skills/usage-cap/SKILL.md"
  # description を除く frontmatter の完全一致。hooks などのキーを足して許可を広げる変更も落ちる
  equals "$name: usage-cap の frontmatter" "$(sed -n '1{/^---$/!q;d;};/^---$/q;/^description: /d;p' "$skill" 2>/dev/null)" "name: usage-cap
user-invocable: false
allowed-tools: Read(~/.local/state/usage/weekly-cap) mcp__ccd_session_mgmt__get_usage"
  # 本体が読むのは description だけなので、止まる側に倒す約束と、本体で呼ばない約束を確かめる
  check "$name: usage-cap の description が、CONTINUE のほかは止まらせる" 'sed -n "/^description: /p" "$skill" | grep -qF "返った1行目が\`CONTINUE\`なら続け、それ以外なら新しい単位を始めずに止まり"'
  check "$name: usage-cap の description が、本体には呼ばせない" 'sed -n "/^description: /p" "$skill" | grep -qF "このスキルを呼ぶのは、確かめるサブエージェントだけ。大きい仕事の本体は呼ばず"'
  check "$name: usage-cap の本文が、許可したファイルを読む" 'grep -qF "\`~/.local/state/usage/weekly-cap\`を、このままのパスでReadで読む" "$skill"'
  check "$name: usage-log cap が、usage-cap の読むファイルに書く" 'grep -qF "\".local/state/usage/usage.sqlite3\"" "$work/$name/home/.local/bin/usage-log" && grep -qF "\"weekly-cap\"" "$work/$name/home/.local/bin/usage-log"'
done

# --- ローカルのファイルの読み込み (git と SSH) ---
ghome="$work/git-home"
mkdir -p "$ghome"
printf '[user]\n\temail = local@example.com\n\tsigningkey = BBBB2222\n[commit]\n\tgpgsign = false\n[gpg]\n\tformat = ssh\n\tprogram = /bin/false\n' >"$ghome/.gitconfig.local"
gitconfig_of() { HOME="$ghome" git config -f "$work/linux-main/home/.gitconfig" --includes "$1"; }
equals "linux-main: ~/.gitconfig.local の値が勝つが、署名の設定は変えられない" "$(gitconfig_of user.email) $(gitconfig_of commit.gpgsign) $(gitconfig_of user.signingkey) $(gitconfig_of gpg.format) $(gitconfig_of gpg.program)" "local@example.com true 78324D99D34D3111 openpgp gpg"
blocked "linux-agent: .gitconfig が ~/.gitconfig.local を読まない" 'git config -f "$work/linux-agent/home/.gitconfig" --get include.path'
# config.local は ~/.ssh からの相対パスで、本物のホームを指すので、ここだけ絶対パスに替えて試す。
# UseKeychain は、どの ssh も知らない名前に替えて、IgnoreUnknown がどのホストにも効くことを Apple の ssh でも確かめる
for ssh_env in linux-main darwin-main; do
  sdir="$work/ssh-$ssh_env"
  mkdir -p "$sdir"
  sed -e "s|^Include config.local$|Include $sdir/config.local|" -e 's/UseKeychain/DotfilesUnknownOption/g' "$work/$ssh_env/home/.ssh/config" >"$sdir/config"
  printf 'Host *\n    IdentityFile ~/.ssh/other\nHost box\n    HostName box.example.org\n' >"$sdir/config.local"
  equals "$ssh_env: GitHub では、config.local の Host * の鍵より GitHub の鍵を先に試す" "$(ssh -G -F "$sdir/config" github.com </dev/null 2>/dev/null | sed -n 's|^identityfile ~/\.ssh/||p' | paste -sd ' ' -)" "github other"
  equals "$ssh_env: config.local のホストの設定が効く" "$(ssh -G -F "$sdir/config" box </dev/null 2>/dev/null | sed -n 's/^hostname //p')" box.example.org
done

# --- Claude への指示 (CLAUDE.md と ~/.claude/rules、docs/claude.md) ---
topics_of() { cat "$work/$1/home/.claude/CLAUDE.md" "$work/$1/home/.claude/rules/"*.md 2>/dev/null | grep -oF -e PLaMo -e op-run -e '--assignee @me' -e 'Cua Driver' | LC_ALL=C sort -u | paste -sd, -; }
equals "windows-main: Claude への指示に出る話題" "$(topics_of windows-main)" "Cua Driver,PLaMo,op-run"
equals "linux-main: Claude への指示に出る話題" "$(topics_of linux-main)" "op-run"
equals "darwin-main: Claude への指示に出る話題" "$(topics_of darwin-main)" "Cua Driver"
equals "darwin-work: Claude への指示に出る話題" "$(topics_of darwin-work)" "--assignee @me"
# 話題の検査は CLAUDE.md と rules を区別しないので、環境で変わる文が CLAUDE.md に入ったことはここで捕まえる
check "CLAUDE.md はどの環境でも同じ" 'c="$work/linux-main/home/.claude/CLAUDE.md"; cmp -s "$c" "$work/windows-main/home/.claude/CLAUDE.md" && cmp -s "$c" "$work/linux-desktop/home/.claude/CLAUDE.md" && cmp -s "$c" "$work/darwin-main/home/.claude/CLAUDE.md" && cmp -s "$c" "$work/darwin-work/home/.claude/CLAUDE.md"'
for name in linux-main windows-main linux-desktop darwin-main darwin-work; do
  check "$name: pstack読み替えルールを置く" '[ -f "$work/$name/home/.claude/rules/pstack.md" ]'
done
for name in linux-main linux-agent linux-desktop windows-main darwin-main darwin-work; do
  case " $(scripts_of "$name") " in *" 70-cua-driver."*) want=1 ;; *) want=0 ;; esac
  equals "$name: Cua Driverの指示は、Cua Driverを入れる環境にだけ置く" "$([ -f "$work/$name/home/.claude/rules/cua-driver.md" ] && echo 1 || echo 0)" "$want"
done
blocked "linux-agent: pstack読み替えルールを置かない" '[ -e "$work/linux-agent/home/.claude/rules/pstack.md" ]'

# --- Windows ---
for file in .wslconfig OneDrive/Documents/PowerShell/Microsoft.PowerShell_profile.ps1 .claude/settings.json .claude/CLAUDE.md .vimrc .local/bin/op-run.ps1 .local/bin/op-run.cmd .local/bin/split-pdf .local/bin/split-pdf.cmd .local/bin/usage-log .local/bin/usage-log.cmd .local/bin/jigu .local/bin/jigu.cmd .config/git/hooks/pre-push; do
  check "windows-main: $file がある" '[ -f "$work/windows-main/home/$file" ]'
done
check "windows-main: plamo-server.cmd がある" '[ -f "$work/windows-main/home/.local/bin/plamo-server.cmd" ]'
check "windows-main: plamo-server は 127.0.0.1 だけで待ち受け、CORS を localhost に絞る" 'grep -qF -- "--host 127.0.0.1 --port 8077 --cors-origins localhost --no-cors-credentials" "$work/windows-main/home/.local/bin/plamo-server.cmd"'
for file in .tmux.conf .ssh .config/environment.d .local/bin/op-run .local/bin/sync-claude-profiles .config/dotfiles/claude-shared-settings.json .zshrc .zprofile; do
  blocked "windows-main: $file がない" '[ -e "$work/windows-main/home/$file" ]'
done
equals "windows-main: gpg-agent.conf は既存の行を残し、キャッシュを WSL と同じにする" "$(cat "$work/windows-main/home/.gnupg/gpg-agent.conf")" 'pinentry-program C:\pinentry.exe
default-cache-ttl 86400
max-cache-ttl 259200
default-cache-ttl-ssh 86400
max-cache-ttl-ssh 259200'
check "windows-main: .wslconfigにnetworkingMode=mirroredがある" 'grep -qx "networkingMode=mirrored" "$work/windows-main/home/.wslconfig"'
check "windows-main: .vimrc が VS Code 用" 'cmp -s "$work/windows-main/home/.vimrc" "$root/home/.vimrc-files/vscode.vimrc"'
equals "windows-main: 実行するスクリプト" "$(scripts_of windows-main)" "10-mise-install.ps1 20-build-hooks.ps1 25-build-jigu.ps1 50-gh-extensions.ps1 60-t3-code.ps1 65-t3-antigravity-hooks.ps1 70-cua-driver.ps1"

# --- WSL ではない PC (desktop) ---
data_of() { cm "$1" data --format json | jq -r "$2"; }
equals "linux-desktop: host" "$(data_of linux-desktop .host)" desktop
equals "linux-main: host" "$(data_of linux-main .host)" wsl
equals "windows-main: host と、WSL と同じ鍵" "$(data_of windows-main '.host + " " + .signingKey')" "windows 78324D99D34D3111"
# linux-main の review-loop の台帳は、上で置いたもの
equals "linux-desktop: 置かれるファイルは linux-main から WSLg の設定を除き、PLaMo のサービスと Cua Driver の指示を足したもの" "$(files_of linux-desktop)" \
  "$({ files_of linux-main | tr ' ' '\n' | grep -vxE '\.config/environment\.d/wslg\.conf|\.local/state/review-loop/repo/branch/ledger\.md'; printf '%s\n' .config/systemd/user/plamo-server.service .claude/rules/cua-driver.md; } | sort | paste -sd ' ' -)"
check "linux-desktop: plamo-server は既定で 127.0.0.1 だけで待ち受け、CORS を localhost に絞る" 's="$work/linux-desktop/home/.config/systemd/user/plamo-server.service"; [ "$(grep "^Environment=" "$s")" = "Environment=PLAMO_HOST=127.0.0.1" ] && grep -qx "EnvironmentFile=-%h/.config/plamo-server.env" "$s" && grep -qF -- "--host \${PLAMO_HOST} --port 8077 --cors-origins localhost --no-cors-credentials" "$s"'
blocked "linux-main と windows-main と darwin-main: PLaMo のサービスがない" '[ -e "$work/linux-main/home/.config/systemd" ] || [ -e "$work/windows-main/home/.config/systemd" ] || [ -e "$work/darwin-main/home/.config/systemd" ]'
llama_service="$(grep -oE 'llama\.cpp\[[^]]*\]@b[0-9]+' "$root"/home/dot_config/systemd/user/plamo-server.service | grep -oE 'b[0-9]+$')"
llama_mise="$(sed -n 's/^"github:ggml-org\/llama.cpp" = { version = "\(b[0-9]*\)".*/\1/p' "$root"/home/dot_config/mise/config.toml)"
equals "llama.cpp の版は、サービスと mise の設定で揃っている" "$llama_service" "${llama_mise:-(読み取れない)}"
equals "linux-desktop: 実行するスクリプトはlinux-mainに70-cua-driver.shを足したもの" "$(scripts_of linux-desktop)" "$({ scripts_of linux-main | tr ' ' '\n'; echo 70-cua-driver.sh; } | sort | paste -sd ' ' -)"
check "linux-main: Windows 側の mise の設定を読まない" 'grep -q MISE_IGNORED_CONFIG_PATHS "$work/linux-main/home/.bash_profile"'
blocked "linux-desktop: /mnt/c を前提にしない" 'grep -q MISE_IGNORED_CONFIG_PATHS "$work/linux-desktop/home/.bash_profile"'
check "linux-desktop: コミット署名が有効" 'grep -q "gpgsign = true" "$work/linux-desktop/home/.gitconfig"'
blocked "linux-desktop: 鍵を作る前は signingkey を書かない" 'grep -q signingkey "$work/linux-desktop/home/.gitconfig"'
equals "linux-desktop: 鍵を作る前の signingKey は空" "$(data_of linux-desktop .signingKey)" ""
DOTFILES_SIGNING_KEY=1111222233334444 init_of linux-desktop >/dev/null 2>&1 && cm linux-desktop apply --exclude scripts,externals >/dev/null 2>&1
check "linux-desktop: 作った鍵が signingkey になる" 'grep -qx "	signingkey = 1111222233334444" "$work/linux-desktop/home/.gitconfig"'
check "linux-desktop: 環境変数なしで init し直せる" 'init_of linux-desktop'
equals "linux-desktop: 環境変数なしで init し直しても鍵と host が残る" "$(data_of linux-desktop '.signingKey + " " + .host')" "1111222233334444 desktop"
check "linux-main: DOTFILES_SIGNING_KEY を付けて init し直せる" 'DOTFILES_SIGNING_KEY=1111222233334444 init_of linux-main'
equals "linux-main: DOTFILES_SIGNING_KEY があっても、Windows と同じ鍵のまま" "$(data_of linux-main .signingKey)" 78324D99D34D3111
# カーネルを差し替えて、WSL とそれ以外の両方を、どの機械でも試す。host は設定に残るので、毎回作り直す
mkdir -p "$work/linux-detect/home" "$work/linux-detect/fakehome"
for kernel in 5.15.167.4-microsoft-standard-WSL2:wsl 6.8.0-49-generic:desktop; do
  rm -f "$work/linux-detect/chezmoi.toml"
  KERNEL="${kernel%%:*}" init_of linux-detect >/dev/null 2>&1
  equals "DOTFILES_HOST がなければ、カーネルから判定する (${kernel%%:*})" "$(data_of linux-detect .host)" "${kernel#*:}"
done
mkdir -p "$work/linux-bad/home" "$work/linux-bad/fakehome"
blocked "desktop に agent は作れない" 'DOTFILES_PROFILE=agent DOTFILES_HOST=desktop init_of linux-bad'
blocked "DOTFILES_HOST で mac は選べない (mac は OS で決まる)" 'DOTFILES_HOST=mac init_of linux-bad'

# --- mac ---
equals "darwin-main: work は false" "$(data_of darwin-main '.work | tojson')" false
equals "darwin-main: 置かれるファイルは linux-desktop から PLaMo のサービスと bash の設定と 1Password のものを除き、zsh と Karabiner-Elements の設定を足したもの" "$(files_of darwin-main)" \
  "$({ files_of linux-desktop | tr ' ' '\n' | grep -vxE '\.config/systemd/user/plamo-server\.service|\.bashrc|\.bash_profile|\.local/bin/op-run|\.claude/rules/secrets\.md'; printf '%s\n' .config/karabiner/karabiner.json .zprofile .zshrc; } | sort | paste -sd ' ' -)"
blocked "linux-main と windows-main: Karabiner-Elements の設定がない" '[ -e "$work/linux-main/home/.config/karabiner" ] || [ -e "$work/windows-main/home/.config/karabiner" ]'
check "darwin-main: karabiner.json が JSON として読める" 'jq -e .profiles "$work/darwin-main/home/.config/karabiner/karabiner.json"'
check "darwin-main: Karabiner-Elements の設定を、Karabiner-Elements が書くのと同じ 700 と 600 で置く" '[ -n "$(find "$work/darwin-main/home/.config/karabiner" -maxdepth 0 -perm 700)" ] && [ -n "$(find "$work/darwin-main/home/.config/karabiner/karabiner.json" -perm 600)" ]'
equals "darwin-main: 実行するスクリプトは linux-desktop と同じ" "$(scripts_of darwin-main)" "$(scripts_of linux-desktop)"
equals "darwin-main: 鍵を渡す前の signingKey は空" "$(data_of darwin-main .signingKey)" ""
equals "darwin-main: gpg-agent.conf に pinentry-mac を足し、SSH の設定はしない" "$(cat "$work/darwin-main/home/.gnupg/gpg-agent.conf")" 'pinentry-program /opt/homebrew/bin/pinentry-mac
default-cache-ttl 86400
max-cache-ttl 259200
default-cache-ttl-ssh 86400
max-cache-ttl-ssh 259200
disable-scdaemon'
equals "darwin-work: gpg-agent.conf は、2 行目以降にある既存の pinentry-program も残し、pinentry-mac を足さない" "$(cat "$work/darwin-work/home/.gnupg/gpg-agent.conf")" 'pinentry-program /Applications/IDE.app/pinentry.sh
default-cache-ttl 86400
max-cache-ttl 259200
default-cache-ttl-ssh 86400
max-cache-ttl-ssh 259200
disable-scdaemon'
check "darwin-main: GitHub の SSH の鍵を ssh-agent に読み込み、パスフレーズを Keychain に保存する" 'grep -qx "    AddKeysToAgent yes" "$work/darwin-main/home/.ssh/config" && grep -qx "    UseKeychain yes" "$work/darwin-main/home/.ssh/config"'
blocked "linux-main: SSH の設定に mac だけの行がない" 'grep -qE "UseKeychain|AddKeysToAgent" "$work/linux-main/home/.ssh/config"'
for mac_env in darwin-main darwin-work; do
  check "$mac_env: .zshrcがテレメトリ無効化の環境変数を設定する" 'grep -qx "export T3CODE_TELEMETRY_ENABLED=false" "$work/$mac_env/home/.zshrc" && grep -qx "export DO_NOT_TRACK=1" "$work/$mac_env/home/.zshrc"'
done
if command -v zsh >/dev/null; then
  zhome="$work/zsh-home"
  mkdir -p "$zhome"
  cp "$work/darwin-main/home/.zshrc" "$work/darwin-main/home/.zprofile" "$zhome/"
  printf 'export DOTFILES_LOCAL_LOADED=1\nalias ls=local-ls\nexport GPG_TTY=local-tty\n' >"$zhome/.zshrc.local"
  # 動かしている機械の mise やシェルの環境に左右されないように、環境を空にして動かす
  zsh_in() { env -i HOME="$zhome" PATH=/usr/bin:/bin "$(command -v zsh)" "$@" </dev/null 2>/dev/null; }
  equals "darwin-main: .zshrc が最後まで読めて、最後に ~/.zshrc.local を読む (ローカルの値が勝つ)" "$(zsh_in -i -c 'print -r -- $DOTFILES_LOCAL_LOADED ${aliases[ls]} $GPG_TTY')" "1 local-ls local-tty"
  mkdir -p "$zhome/no-local"
  cp "$work/darwin-main/home/.zshrc" "$zhome/no-local/"
  # 端末が無いので、.zshrc が決める GPG_TTY は tty の出力の not a tty になる。
  # システムの rc (Ubuntu の /etc/zsh/zshrc の compinit など) の出力を混ぜないように、それは読まない
  equals "darwin-main: ~/.zshrc.local が無くても、.zshrc がエラーを出さずに最後まで読め、GPG_TTY を決める" "$(env -i HOME="$zhome/no-local" PATH=/usr/bin:/bin "$(command -v zsh)" -o no_global_rcs -i -c 'print -r -- $GPG_TTY' </dev/null 2>&1)" "not a tty"
  equals "darwin-main: .zshrcがT3CODE_TELEMETRY_ENABLEDとDO_NOT_TRACKを設定する" "$(env -i HOME="$zhome/no-local" PATH=/usr/bin:/bin "$(command -v zsh)" -o no_global_rcs -i -c 'print -r -- $T3CODE_TELEMETRY_ENABLED $DO_NOT_TRACK' </dev/null 2>&1)" "false 1"
  equals "darwin-main: .zprofile が ~/.local/bin と mise を PATH の先頭に置く" "$(zsh_in -l -c 'print -r -- ${path[1,3]}')" \
    "$zhome/.local/bin $zhome/go/bin $zhome/.local/share/mise/shims"
  equals "darwin-main: ログインシェルを入れ子にしても、PATH と fpath の項目が重ならない" "$(zsh_in -l -c 'zsh -l -c '\''u=(${(u)path}); f=(${(u)fpath}); print -r -- $(( ${#path} - ${#u} )) $(( ${#fpath} - ${#f} ))'\''')" "0 0"
elif [ -n "${CI:-}" ]; then
  fail "CI に zsh が無い (tests/ci/setup.sh で入れる)"
else
  printf 'SKIP zsh が無いので、mac の zsh の設定を動かす検査を飛ばす\n'
fi
DOTFILES_SIGNING_KEY=1111222233334444 init_of darwin-work >/dev/null 2>&1
check "darwin-work: 環境変数なしで init し直せる" 'init_of darwin-work'
equals "darwin-work: 環境変数なしで init し直しても鍵、host、work が残る" "$(data_of darwin-work '.signingKey + " " + .host + " " + (.work | tojson)')" "1111222233334444 mac true"
equals "darwin-work: T3 Code･Cua Driver系スクリプトを実行しない" "$(scripts_of darwin-work)" "10-mise-install.sh 20-build-hooks.sh 25-build-jigu.sh 30-vim-plugins.sh 40-claude-code.sh 50-gh-extensions.sh 80-claude-profiles.sh"
DOTFILES_WORK=0 init_of darwin-work >/dev/null 2>&1
equals "darwin-work: DOTFILES_WORK=0 で work が false に戻る" "$(data_of darwin-work '.work | tojson')" false
mkdir -p "$work/darwin-bad/home" "$work/darwin-bad/fakehome"
blocked "mac に agent は作れない" 'DOTFILES_PROFILE=agent init_of darwin-bad'
blocked "DOTFILES_WORK が 1 か 0 でなければ init で止まる" 'DOTFILES_WORK=yes init_of darwin-bad'
DOTFILES_HOST=desktop init_of darwin-bad >/dev/null 2>&1
equals "mac では DOTFILES_HOST を読まない" "$(data_of darwin-bad .host)" mac
mkdir -p "$work/darwin-moved/home" "$work/darwin-moved/fakehome"
printf '[data]\n    profile = "main"\n    host = "desktop"\n' >"$work/darwin-moved/chezmoi.toml"
init_of darwin-moved >/dev/null 2>&1
equals "mac では、設定に残った host も読まない" "$(data_of darwin-moved .host)" mac

# --- work ---
# work は mac に限らず、どの host でも同じに読む。Windows と WSL は bootstrap.ps1 と user.sh が
# DOTFILES_PROFILE だけを付けて init し直すので、設定に残ることが work を保つ唯一の経路になる
equals "linux-main と windows-main: work の既定は false" "$(data_of linux-main '.work | tojson') $(data_of windows-main '.work | tojson')" "false false"
equals "linux-main / windows-main / darwin-main: scopeはpersonal" "$(cat "$work/linux-main/home/.config/dotfiles/scope") $(cat "$work/windows-main/home/.config/dotfiles/scope") $(cat "$work/darwin-main/home/.config/dotfiles/scope")" "personal personal personal"
equals "darwin-work: scopeはwork" "$(cat "$work/darwin-work/home/.config/dotfiles/scope")" "work"
blocked "darwin-work: knowledge-captureとfrontier-watchを.agents/skillsに置かない" '[ -e "$work/darwin-work/home/.agents/skills/knowledge-capture" ] || [ -e "$work/darwin-work/home/.agents/skills/frontier-watch" ]'
blocked "darwin-work: knowledge-captureとfrontier-watchを.claude/skillsに置かない" '[ -e "$work/darwin-work/home/.claude/skills/knowledge-capture" ] || [ -e "$work/darwin-work/home/.claude/skills/frontier-watch" ]'
check "linux-main: 私用ではknowledge-captureとfrontier-watchを置く" '[ -f "$work/linux-main/home/.agents/skills/knowledge-capture/SKILL.md" ] && [ -f "$work/linux-main/home/.agents/skills/frontier-watch/SKILL.md" ]'
for name in linux-main windows-main linux-desktop darwin-main; do
  check "$name: 私用ではmodularityプラグインとマーケットプレイスを設定する" 'jq -e ".enabledPlugins[\"modularity@vladikk-modularity\"] == true and .extraKnownMarketplaces[\"vladikk-modularity\"].source.repo == \"vladikk/modularity\"" "$work/$name/home/.claude/settings.json"'
  if [ "$name" != windows-main ]; then
    check "$name: 私用のclaude-shared-settings.jsonにmodularityがある" 'jq -e ".enabledPlugins[\"modularity@vladikk-modularity\"] == true and .extraKnownMarketplaces[\"vladikk-modularity\"].source.repo == \"vladikk/modularity\"" "$work/$name/home/.config/dotfiles/claude-shared-settings.json"'
  fi
done
check "darwin-work: workではsettings.jsonからmodularityを除外する" 'jq -e "((.enabledPlugins // {}) | has(\"modularity@vladikk-modularity\") | not) and ((.extraKnownMarketplaces // {}) | has(\"vladikk-modularity\") | not)" "$work/darwin-work/home/.claude/settings.json"'
check "darwin-work: workではclaude-shared-settings.jsonからmodularityを除外する" 'jq -e "((.enabledPlugins // {}) | has(\"modularity@vladikk-modularity\") | not) and ((.extraKnownMarketplaces // {}) | has(\"vladikk-modularity\") | not)" "$work/darwin-work/home/.config/dotfiles/claude-shared-settings.json"'
for entry in linux-work-wsl:wsl linux-work-desktop:desktop windows-work:; do
  name="${entry%%:*}"
  mkdir -p "$work/$name/home" "$work/$name/fakehome"
  DOTFILES_HOST="${entry#*:}" DOTFILES_WORK=1 init_of "$name" >/dev/null 2>&1
  equals "$name: DOTFILES_WORK=1 で work が true" "$(data_of "$name" '.work | tojson')" true
  check "$name: PR運用の指示を置く" 'cm "$name" cat "$work/$name/home/.claude/rules/pr.md" | grep -qF -- "--assignee @me"'
  equals "$name: scopeはwork" "$(cm "$name" cat "$work/$name/home/.config/dotfiles/scope")" "work"
  check "$name: workではsettings.jsonからmodularityを除外する" 'cm "$name" cat "$work/$name/home/.claude/settings.json" | jq -e "((.enabledPlugins // {}) | has(\"modularity@vladikk-modularity\") | not) and ((.extraKnownMarketplaces // {}) | has(\"vladikk-modularity\") | not)"'
  if [ "$name" != windows-work ]; then
    check "$name: workではclaude-shared-settings.jsonからmodularityを除外する" 'cm "$name" cat "$work/$name/home/.config/dotfiles/claude-shared-settings.json" | jq -e "((.enabledPlugins // {}) | has(\"modularity@vladikk-modularity\") | not) and ((.extraKnownMarketplaces // {}) | has(\"vladikk-modularity\") | not)"'
  fi
  check "$name: 環境変数なしで init し直せる" 'init_of "$name"'
  equals "$name: 環境変数なしで init し直しても work が残る" "$(data_of "$name" '.work | tojson')" true
  DOTFILES_WORK=0 init_of "$name" >/dev/null 2>&1
  equals "$name: DOTFILES_WORK=0 で work が false に戻る" "$(data_of "$name" '.work | tojson')" false
done
# work ができる前の設定。init し直さずに apply する機械では、これがそのまま読まれる
mkdir -p "$work/linux-legacy/home" "$work/linux-legacy/fakehome"
printf '[data]\n    profile = "main"\n    host = "wsl"\n    name = "Maru32768"\n    email = "maru32768@gmail.com"\n    signingKey = "78324D99D34D3111"\n' >"$work/linux-legacy/chezmoi.toml"
check "work がない設定でも適用できる" 'cm linux-legacy apply --exclude scripts,externals'
blocked "work がない設定では PR運用の指示を置かない" '[ -e "$work/linux-legacy/home/.claude/rules/pr.md" ]'
check "workがない設定ではmodularityを設定する" 'jq -e ".enabledPlugins[\"modularity@vladikk-modularity\"] == true and .extraKnownMarketplaces[\"vladikk-modularity\"].source.repo == \"vladikk/modularity\"" "$work/linux-legacy/home/.claude/settings.json"'

# --- プロファイル ---
profile_of() { sed -n 's/^ *profile = "\(.*\)"$/\1/p' "$work/$1/chezmoi.toml"; }
check "linux-agent: 環境変数なしで init し直せる" 'init_of linux-agent'
equals "環境変数なしで init し直しても agent のまま" "$(profile_of linux-agent)" agent
mkdir -p "$work/linux-default/home" "$work/linux-default/fakehome"
init_of linux-default >/dev/null 2>&1
equals "新しい環境の既定は main" "$(profile_of linux-default)" main

# --- init_of と本物の init ---
# 動いている機械の OS なら差し替えが要らないので、本物の chezmoi init と同じ設定になることを、
# 新しく作るときと、設定がある状態で環境変数なしでやり直すときの両方で確かめる。
# 設定が残ることの検査はどれも init_of を通るので、やり直しの比較がそれを本物の init につなぐ。
# つなぐのは、Linux (CI) では profile、host、work で、mac では signingKey と work。
# Linux では host を wsl にするので、テンプレートは既存の設定の signingKey を読まない
real_os="$(uname -s | tr '[:upper:]' '[:lower:]')"
fresh="$real_os-fresh" again="$real_os-again" first_profile=main
# mac には agent を作れない。Linux では、本物の init でも agent が残ることを確かめる
[ "$real_os" = linux ] && first_profile=agent
mkdir -p "$work/$fresh/home" "$work/$fresh/fakehome" "$work/$again/home" "$work/$again/fakehome"
DOTFILES_PROFILE=$first_profile DOTFILES_HOST=wsl DOTFILES_WORK=1 DOTFILES_SIGNING_KEY=1111222233334444 cm "$fresh" init </dev/null >/dev/null 2>&1 &&
  mv "$work/$fresh/chezmoi.toml" "$work/$fresh/real.toml"
DOTFILES_PROFILE=$first_profile DOTFILES_HOST=wsl DOTFILES_WORK=1 DOTFILES_SIGNING_KEY=1111222233334444 init_of "$fresh" >/dev/null 2>&1
check "init_of は本物の chezmoi init と同じ設定を作る (${real_os}、新しく作る)" 'cmp -s "$work/$fresh/real.toml" "$work/$fresh/chezmoi.toml"'
cp "$work/$fresh/real.toml" "$work/$again/chezmoi.toml" && cm "$again" init </dev/null >/dev/null 2>&1 &&
  mv "$work/$again/chezmoi.toml" "$work/$again/real.toml" && cp "$work/$fresh/real.toml" "$work/$again/chezmoi.toml"
# 失敗すると写した前の設定が残り、正しいやり直しと同じ中身になるので、成否も見る
check "init_of で環境変数なしでやり直せる ($real_os)" 'init_of "$again"'
check "init_of は本物の chezmoi init と同じ設定を作る (${real_os}、環境変数なしでやり直す)" 'cmp -s "$work/$again/real.toml" "$work/$again/chezmoi.toml"'
equals "本物の chezmoi init でも、やり直すと profile が残る ($real_os)" "$(sed -n 's/^ *profile = "\(.*\)"$/\1/p' "$work/$again/real.toml")" "$first_profile"

# --- テンプレートから作られるシェルスクリプト ---
for template in "$root"/home/*.sh.tmpl "$root"/home/dot_bashrc.tmpl "$root"/home/dot_bash_profile.tmpl; do
  rendered="$work/rendered-$(basename "$template")"
  for name in linux-main linux-agent linux-desktop; do
    if ! cm "$name" execute-template <"$template" >"$rendered" 2>"$rendered.err"; then
      fail "$name: $(basename "$template") を描画できない: $(cat "$rendered.err")"
      continue
    fi
    check "$name: $(basename "$template") の構文" 'bash -n "$rendered"'
  done
  case "$template" in
    *.sh.tmpl) check "shellcheck: $(basename "$template")" 'shellcheck -s bash "$rendered"' ;;
  esac
done

if [ "$failures" -gt 0 ]; then
  printf '\n%s 件の問題があります\n' "$failures"
  exit 1
fi
