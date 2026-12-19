#!/bin/bash
# コメントや手順でしか守られていない約束を確かめる。
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root" || exit 1

failures=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }

# Windows PowerShell 5.1 は BOM なしの UTF-8 を、cmd はコードページの違う文字を読み違える
# mac の grep には -P が無いので、ASCII を消して何か残るかを見る
has_non_ascii() { [ -n "$(LC_ALL=C tr -d '\000-\177' | head -c 1)" ]; }
# tr が失敗すると何も残らず、どのファイルも ASCII だけに見えるので、先に試す
if printf 'caf\303\251' | has_non_ascii; then
  non_ascii="$(git ls-files -co --exclude-standard '*.ps1' '*.ps1.tmpl' '*.cmd' | while IFS= read -r file; do
    [ -e "$file" ] && has_non_ascii <"$file" && printf '%s\n' "$file"
  done)"
  if [ -z "$non_ascii" ]; then pass "PowerShell と cmd のスクリプトが ASCII だけ"; else fail "PowerShell と cmd のスクリプトが ASCII 以外を含む: $non_ascii"; fi
else
  fail "ASCII の検査が、ASCII でない文字を見つけられない"
fi

# mac の /bin/bash (3.2) は、UTF-8 のロケールで、変数の直後の日本語のバイトを名前の一部として読み、
# set -u で止まる。zsh はどの OS でも日本語を名前の一部として読む。${} で囲む。shellcheck は見つけない
shell_scripts() {
  git ls-files -co --exclude-standard | while IFS= read -r file; do
    [ -f "$file" ] || continue
    case "$file" in *.sh | *.sh.tmpl | */dot_zshrc* | */dot_zprofile*) ;; *) head -n 1 "$file" | grep -qE '^#!.*(bash|zsh)' || continue ;; esac
    printf '%s\n' "$file"
  done
}
bare_vars() { perl -ne 'next if /^\s*#/; print "$ARGV:$.\n" if /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/' "$@"; }
scripts="$(shell_scripts)"
# perl が無いか式が壊れていると、何も見つけずに通るので、仕込んだ違反 (# の後ろ) と選ぶべきファイルで先に試す
# shellcheck disable=SC2016
if [ -z "$(printf 'echo "#$a\346\227\245"\n' | bare_vars)" ]; then
  fail "変数の直後の日本語の検査が、仕込んだ違反を見つけられない"
elif ! grep -qx home/dot_local/bin/executable_op-run <<<"$scripts" || ! grep -q '\.sh\.tmpl$' <<<"$scripts" || ! grep -qx home/dot_zshrc <<<"$scripts" || ! grep -qx home/dot_zprofile <<<"$scripts"; then
  fail "変数の直後の日本語の検査が、拡張子の無い bash のスクリプト、.sh.tmpl、zsh の設定のどれかを選ばない"
else
  found="$(while IFS= read -r file; do bare_vars "$file"; done <<<"$scripts")"
  if [ -z "$found" ]; then pass "シェルのスクリプトで、変数の直後に ASCII でない文字が無い"; else fail "シェルのスクリプトで、変数の直後に ASCII でない文字がある (\${} で囲む): $found"; fi
fi

# 表記は v の有無が違う (docs/tools.md)
mise_linux="$(sed -n 's/^MISE_VERSION="v\(.*\)"$/\1/p' provision/user.sh)"
mise_windows="$(sed -n "s/^\$MiseVersion = '\(.*\)'.*$/\1/p" bootstrap.ps1 | tr -d '\r')"
if [ -n "$mise_linux" ] && [ "$mise_linux" = "$mise_windows" ]; then
  pass "mise 本体のバージョンが揃っている ($mise_linux)"
else
  fail "mise 本体のバージョンが違う: provision/user.sh=$mise_linux bootstrap.ps1=$mise_windows"
fi

# フィンガープリントはスクリプトごとに持っている。chezmoi の外でも動く必要があるため
fingerprints="$(grep -hoE '[0-9A-F]{40}' tests/doctor.sh tests/doctor.ps1 provision/setup-credentials.sh provision/gpg_import_key.sh docs/gpg.md | sort -u)"
# desktop と mac は PC ごとの鍵なので、比べるのは Windows と WSL の鍵 ($mainSigningKey) だけ
signing_key="$(sed -n 's/^.*[$]mainSigningKey := "\([0-9A-F]*\)".*$/\1/p' home/.chezmoi.toml.tmpl)"
if [ "$(printf '%s\n' "$fingerprints" | wc -l)" -ne 1 ]; then
  fail "GPG のフィンガープリントが揃っていない: $(printf '%s ' "$fingerprints")"
elif [ "${fingerprints: -16}" != "$signing_key" ]; then
  fail "signingKey がフィンガープリントと合わない: $signing_key"
else
  pass "GPG の鍵の指定が揃っている"
fi

for file in home/.claude-settings.json provision/agent/managed-settings.json provision/research/managed-settings.json provision/t3code/work-policy.json packages/winget.json; do
  if jq empty "$file" 2>/dev/null; then pass "JSON: $file"; else fail "JSON が壊れている: $file"; fi
done

if jq -e '
  (.extraKnownMarketplaces // {} | to_entries | all(
    .value.source.source == "github" and
    (.value.source.repo | type == "string" and test("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")) and
    (.value.source.ref | type == "string" and test("^[0-9a-f]{40}$"))
  ))
' home/.claude-settings.json >/dev/null 2>&1; then
  pass "extraKnownMarketplacesがすべて40桁コミットに固定されている"
else
  fail "extraKnownMarketplacesに40桁コミット未固定の項目がある(home/.claude-settings.json)"
fi

if jq -e '
  .schemaVersion == 1 and
  .organization == "Work" and
  .settings.enableAgentBrowserAccess == {value: false, locked: true} and
  .settings.enableProviderUpdateChecks == {value: false, locked: true} and
  .limits.telemetry == false and
  .limits.connect == false and
  .limits.linkedEnvironments == false and
  .limits.webhookTasks == false and
  .limits.browserCookieImport == false and
  .limits.previewTunnel == false and
  .limits.worktreeLayoutCommands == false and
  .limits.maxRuntimeMode == "approval-required" and
  .limits.clients == ["desktop", "local-browser"] and
  .limits.providers.allowedDrivers == ["claudeAgent", "codex"] and
  .limits.updates == {mode: "off", allowNightly: false}
' provision/t3code/work-policy.json >/dev/null 2>&1; then
  pass "T3 Code業務ポリシーの必須制限が有効"
else
  fail "T3 Code業務ポリシーの必須制限が不足または不正(provision/t3code/work-policy.json)"
fi

# 共通の自作スキルはhome/dot_agents/skills/を正本にし、home/dot_claude/skills/からは1行のincludeテンプレートで展開する
skill_mirror_errors=""
while IFS= read -r rel; do
  tmpl="home/dot_claude/skills/${rel}.tmpl"
  want="$(printf '{{- include "dot_agents/skills/%s" -}}' "$rel")"
  if [ ! -f "$tmpl" ]; then
    skill_mirror_errors+=$'\n'"missing: $tmpl"
  elif [ "$(cat "$tmpl")" != "$want" ]; then
    skill_mirror_errors+=$'\n'"mismatch: $tmpl"
  fi
done < <(cd home/dot_agents/skills && find . -type f | sed 's|^\./||' | sort)
while IFS= read -r rel; do
  src="home/dot_agents/skills/${rel%.tmpl}"
  if [ ! -f "$src" ]; then
    skill_mirror_errors+=$'\n'"orphan: home/dot_claude/skills/$rel"
  fi
done < <(cd home/dot_claude/skills && find . -type f -name '*.tmpl' | sed 's|^\./||' | sort)
if [ -z "$skill_mirror_errors" ]; then
  pass "共通の自作スキルがhome/dot_claude/skills/のincludeテンプレートと一致"
else
  fail "共通の自作スキルとhome/dot_claude/skills/のincludeテンプレートが食い違っている:$skill_mirror_errors"
fi

# 節の名前がずれると、数えた結果が黙って空になる
ledger_section='着地後に見つかった欠陥'
if grep -qxF "# ${ledger_section}" home/dot_agents/skills/review-loop/references/ledger.md &&
  grep -qF "\`sec\`を\`${ledger_section}\`にすると" docs/agentic-workflow.md; then
  pass "着地後の欠陥の節の名前が、台帳の型と数え方の説明で同じ"
else
  fail "着地後の欠陥の節の名前が、台帳の型と数え方の説明で食い違っている"
fi

# research の管理設定は agent のものと、Web のツール、Bash の通信先と書き込み先、隠す環境変数だけが違う。
# agent に足した拒否ルールなどを research に足し忘れないように
shared_settings='del(.sandbox.network.allowedDomains, .sandbox.filesystem.allowWrite, .sandbox.credentials.envVars)
  | .permissions.allow -= ["WebFetch", "WebSearch"] | .permissions.deny -= ["WebFetch", "WebSearch"]'
# jq が失敗すると両方とも空になって一致してしまうので、終了コードも見る
if agent_shared="$(jq -S "$shared_settings" provision/agent/managed-settings.json)" &&
  research_shared="$(jq -S "$shared_settings" provision/research/managed-settings.json)" &&
  [ "$agent_shared" = "$research_shared" ]; then
  pass "research の管理設定が、決めた違いのほかは agent と同じ"
else
  fail "research の管理設定が、決めた違いのほかでも agent と違う (tests/ci/invariants.sh の shared_settings)"
fi

# インストーラーに渡す値なので、正確なバージョンでなければならない
if grep -qxE '[0-9]+\.[0-9]+\.[0-9]+' provision/agent/claude-version; then
  pass "agent の Claude Code のバージョン指定"
else
  fail "agent の Claude Code のバージョン指定が不正"
fi

if grep -qxE 'version = "[0-9]+\.[0-9]+\.[0-9]+"' home/.chezmoidata/t3code.toml; then
  pass "T3 Code のバージョン指定"
else
  fail "T3 Code のバージョン指定が不正 (home/.chezmoidata/t3code.toml)"
fi

if grep -qxE 'version = "[0-9]+\.[0-9]+\.[0-9]+"' home/.chezmoidata/cua_driver.toml; then
  pass "Cua Driverのバージョン指定"
else
  fail "Cua Driverのバージョン指定が不正(home/.chezmoidata/cua_driver.toml)"
fi

# skill_sourcesに登録したrepoは、所属するskills.*とskill_assets.*のcommitを1つに揃える
source_commit_errors="$(
  awk '
    function flush() {
      if (sec == "skill_sources" && repo != "") {
        sources[repo] = name
      } else if ((sec == "skills" || sec == "skill_assets") && repo != "" && commit != "") {
        if (!(repo in first_commit)) {
          first_commit[repo] = commit
        } else if (first_commit[repo] != commit) {
          mismatch[repo] = 1
        }
      }
    }
    /^\[(skill_sources|skills|skill_assets)\./ {
      flush()
      sec = $0; sub(/^\[/, "", sec); sub(/\..*$/, "", sec)
      name = $0; sub(/^\[(skill_sources|skills|skill_assets)\./, "", name); sub(/\]$/, "", name)
      repo = ""; commit = ""
      next
    }
    /^\[/ { flush(); sec = ""; next }
    sec != "" && /^repo = /   { repo = $3; gsub(/"/, "", repo) }
    sec != "" && /^commit = / { commit = $3; gsub(/"/, "", commit) }
    END {
      flush()
      for (r in sources) {
        if (!(r in first_commit)) print sources[r] ": 所属するスキルが無い(" r ")"
        else if (r in mismatch) print sources[r] ": commitが揃っていない(" r ")"
      }
    }
  ' home/.chezmoidata/skills.toml
)"
if [ -z "$source_commit_errors" ]; then
  pass "skill_sourcesの各repoでskills.*とskill_assets.*のcommitが揃っている"
else
  fail "skill_sourcesのcommit不整合: $source_commit_errors"
fi

[ "$failures" -eq 0 ]
