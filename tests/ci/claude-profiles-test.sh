#!/bin/bash
# sync-claude-profilesの正常系･異常系･境界条件を偽のHOMEで試す。
# shellcheck disable=SC2016
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
script="$root/home/dot_local/bin/executable_sync-claude-profiles"
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# 手元のjqがバージョン未設定のmise shimのことがある(provision/update-skills.shと同様)
resolve_jq_dir() {
  if jq --version >/dev/null 2>&1; then
    return 0
  fi
  local cand real_jq=""
  for cand in /usr/bin/jq /opt/homebrew/bin/jq; do
    if "$cand" --version >/dev/null 2>&1; then
      real_jq="$cand"
      break
    fi
  done
  if [ -z "$real_jq" ] && command -v mise >/dev/null 2>&1; then
    real_jq="$(cd "$HOME" && mise exec jq@1.8.2 -- which jq 2>/dev/null || true)"
  fi
  if [ -n "$real_jq" ] && [ -x "$real_jq" ]; then
    mkdir -p "$work/bin"
    printf '#!/bin/bash\nexec "%s" "$@"\n' "$real_jq" >"$work/bin/jq"
    chmod +x "$work/bin/jq"
    export PATH="$work/bin:$PATH"
    return 0
  fi
  return 1
}

if ! resolve_jq_dir; then
  printf 'FAIL: テスト用のjqが見つかりません\n'
  exit 1
fi

chezmoi="$(cd "$HOME" && mise which chezmoi 2>/dev/null || command -v chezmoi || true)"

failures=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }
check() { if eval "$2" >/dev/null 2>&1; then pass "$1"; else fail "$1"; fi; }
blocked() { if eval "$2" >/dev/null 2>&1; then fail "$1"; else pass "$1"; fi; }

setup_home() {
  local h="$1" scope="${2:-personal}"
  rm -rf "$h"
  mkdir -p "$h/.claude/rules" "$h/.claude/skills/usage-cap" "$h/.claude/skills/ship-task/references" "$h/.config/dotfiles"
  printf 'common claude md\n@~/.claude/pstack-models.md\n' >"$h/.claude/CLAUDE.md"
  printf '# pstack\n' >"$h/.claude/rules/pstack.md"
  printf '# pr\n' >"$h/.claude/rules/pr.md"
  printf '# usage-cap\n' >"$h/.claude/skills/usage-cap/SKILL.md"
  printf '# ship-task\n' >"$h/.claude/skills/ship-task/SKILL.md"
  printf 'models\n' >"$h/.claude/skills/ship-task/references/models.md"
  printf '%s\n' "$scope" >"$h/.config/dotfiles/scope"
  jq -n --arg dir "$h/.local/state/review-loop" --arg scope "$scope" --slurpfile base "$root/home/.claude-settings.json" '
    ($base[0] * {permissions: {additionalDirectories: [$dir]}})
    | if $scope != "personal" then
        del(.enabledPlugins["modularity@vladikk-modularity"], .extraKnownMarketplaces["vladikk-modularity"])
      else
        .
      end
  ' >"$h/.config/dotfiles/claude-shared-settings.json"
}

run_sync() {
  local h="$1"
  shift
  HOME="$h" /bin/bash "$script" "$@"
}

# --- 1. ~/.claude-profiles不在･空のときno-op ---
h1="$work/case-noop"
setup_home "$h1"
check "プロファイル親ディレクトリ不在なら成功して何もしない" 'run_sync "$h1"'
mkdir -p "$h1/.claude-profiles"
check "プロファイル親ディレクトリが空なら成功して何もしない" 'run_sync "$h1"'

# --- 2. 正常系: 複数プロファイル･非同期資産保護･synced/.trash保護･削除追従･--dry-run･冪等性 ---
h2="$work/case-normal"
setup_home "$h2"
mkdir -p "$h2/.claude/skills/synced" "$h2/.claude/skills/.trash"
printf 'src-synced\n' >"$h2/.claude/skills/synced/from-src.md"
printf 'src-trash\n' >"$h2/.claude/skills/.trash/from-src.md"

mkdir -p "$h2/.claude-profiles/sub1/skills/synced" \
  "$h2/.claude-profiles/sub1/skills/.trash" \
  "$h2/.claude-profiles/sub1/skills/old-skill" \
  "$h2/.claude-profiles/sub1/rules" \
  "$h2/.claude-profiles/sub1/projects/p1" \
  "$h2/.claude-profiles/sub1/plugins/cache" \
  "$h2/.claude-profiles/sub2/skills/synced" \
  "$h2/.claude-profiles/.backup"

printf '{"model":"kept-model","permissions":{"allow":["Bash(ls)"],"additionalDirectories":["/old"]},"enabledPlugins":{"pstack@pstack-claude":true}}\n' >"$h2/.claude-profiles/sub1/settings.json"
printf '{"oauth":"secret"}\n' >"$h2/.claude-profiles/sub1/.claude.json"
printf 'cred\n' >"$h2/.claude-profiles/sub1/.credentials.json"
printf 'session\n' >"$h2/.claude-profiles/sub1/projects/p1/log.jsonl"
printf 'plugin\n' >"$h2/.claude-profiles/sub1/plugins/cache/item"
printf 'sub1-synced\n' >"$h2/.claude-profiles/sub1/skills/synced/keep.md"
printf 'sub1-trash\n' >"$h2/.claude-profiles/sub1/skills/.trash/keep.md"
printf 'stale\n' >"$h2/.claude-profiles/sub1/skills/old-skill/SKILL.md"
printf 'stale\n' >"$h2/.claude-profiles/sub1/rules/old.md"
printf 'sub2-synced\n' >"$h2/.claude-profiles/sub2/skills/synced/keep2.md"
printf 'untouched\n' >"$h2/.claude-profiles/.backup/CLAUDE.md"

# dry-runは書き込まずに予定を出す
# shellcheck disable=SC2034
dry_out="$(run_sync "$h2" --dry-run)"
check "--dry-runが成功し更新･削除予定を表示する" 'grep -qF "UPDATE " <<<"$dry_out" && grep -qF "DELETE " <<<"$dry_out"'
check "--dry-runは既存ファイルを変更しない" '[ -f "$h2/.claude-profiles/sub1/skills/old-skill/SKILL.md" ] && [ ! -e "$h2/.claude-profiles/sub2/CLAUDE.md" ]'

check "複数プロファイルへ正常に同期できる" 'run_sync "$h2"'
check "sub1とsub2へCLAUDE.md･rules･skillsがコピーされる" 'cmp -s "$h2/.claude/CLAUDE.md" "$h2/.claude-profiles/sub1/CLAUDE.md" && cmp -s "$h2/.claude/CLAUDE.md" "$h2/.claude-profiles/sub2/CLAUDE.md" && cmp -s "$h2/.claude/rules/pr.md" "$h2/.claude-profiles/sub1/rules/pr.md" && cmp -s "$h2/.claude/skills/ship-task/references/models.md" "$h2/.claude-profiles/sub2/skills/ship-task/references/models.md"'
check "正本から消えたrulesとskillsが削除される" '[ ! -e "$h2/.claude-profiles/sub1/rules/old.md" ] && [ ! -e "$h2/.claude-profiles/sub1/skills/old-skill" ]'
check "syncedと.trashは正本からコピーされず同期先固有の内容が保護される" '[ "$(cat "$h2/.claude-profiles/sub1/skills/synced/keep.md")" = sub1-synced ] && [ ! -e "$h2/.claude-profiles/sub1/skills/synced/from-src.md" ] && [ "$(cat "$h2/.claude-profiles/sub1/skills/.trash/keep.md")" = sub1-trash ] && [ ! -e "$h2/.claude-profiles/sub1/skills/.trash/from-src.md" ] && [ "$(cat "$h2/.claude-profiles/sub2/skills/synced/keep2.md")" = sub2-synced ]'
check "ドット始まりの退避ディレクトリ(.backup)は触らない" '[ "$(cat "$h2/.claude-profiles/.backup/CLAUDE.md")" = untouched ] && [ ! -e "$h2/.claude-profiles/.backup/settings.json" ]'
check "認証情報･.claude.json･projects･pluginsは保持される" '[ "$(cat "$h2/.claude-profiles/sub1/.claude.json")" = "{\"oauth\":\"secret\"}" ] && [ "$(cat "$h2/.claude-profiles/sub1/.credentials.json")" = cred ] && [ "$(cat "$h2/.claude-profiles/sub1/projects/p1/log.jsonl")" = session ] && [ "$(cat "$h2/.claude-profiles/sub1/plugins/cache/item")" = plugin ]'
check "sub1のsettings.jsonで既存キーとallowが残り、共通設定とfalse上書きが効く" 'jq -e --arg dir "$h2/.local/state/review-loop" ".model == \"kept-model\" and .permissions.allow == [\"Bash(ls)\"] and .permissions.additionalDirectories == [\$dir] and .enabledPlugins[\"pstack@pstack-claude\"] == false and (.hooks.PreToolUse[0].hooks[0].command | test(\"block-signing-bypass\"))" "$h2/.claude-profiles/sub1/settings.json"'
check "settings.jsonが無いsub2にも共通設定から生成される" 'jq -e --arg dir "$h2/.local/state/review-loop" ".permissions.additionalDirectories == [\$dir] and (.hooks.PostToolUse[0].hooks[0].command | test(\"ja-style\"))" "$h2/.claude-profiles/sub2/settings.json"'

# 冪等性: 2回目の実行で--dry-run出力が空になり、ファイルのmtimeも変わらない
check "同期直後の--dry-runは差分を出さない" '[ -z "$(run_sync "$h2" --dry-run)" ]'
touch -t 202001010000 "$h2/.claude-profiles/sub1/CLAUDE.md" "$h2/.claude-profiles/sub1/settings.json" "$h2/.claude-profiles/sub1/rules/pr.md" "$h2/.claude-profiles/sub1/skills/ship-task/SKILL.md"
touch -t 202001010001 "$work/ref-stamp"
check "2回目の同期が成功する" 'run_sync "$h2"'
check "変更が無いファイルは再書き込みされない(mtime不変)" '[ "$work/ref-stamp" -nt "$h2/.claude-profiles/sub1/CLAUDE.md" ] && [ "$work/ref-stamp" -nt "$h2/.claude-profiles/sub1/settings.json" ] && [ "$work/ref-stamp" -nt "$h2/.claude-profiles/sub1/rules/pr.md" ] && [ "$work/ref-stamp" -nt "$h2/.claude-profiles/sub1/skills/ship-task/SKILL.md" ]'

# --- 3. modify_settings.jsonとのマージ等価性 ---
if [ -n "$chezmoi" ]; then
  h3="$work/case-equiv"
  setup_home "$h3"
  mkdir -p "$h3/fakehome" "$h3/.claude-profiles/eq1" "$h3/.claude-profiles/eq2"
  cm_eq() {
    HOME="$h3/fakehome" "$chezmoi" "$@" \
      --source "$root" \
      --config "$h3/chezmoi.toml" \
      --persistent-state "$h3/state.db" \
      --destination "$h3" \
      --cache "$work/cache" \
      --no-tty \
      --override-data '{"chezmoi":{"os":"darwin"}}'
  }
  DOTFILES_PROFILE=main DOTFILES_WORK=1 cm_eq execute-template --init <"$root/home/.chezmoi.toml.tmpl" >"$h3/chezmoi.toml"
  cm_eq execute-template <"$root/home/dot_config/dotfiles/claude-shared-settings.json.tmpl" >"$h3/.config/dotfiles/claude-shared-settings.json"

  existing_json='{"model":"kept","permissions":{"allow":["Bash(ls)"],"additionalDirectories":["/old"]},"enabledPlugins":{"pstack@pstack-claude":true,"custom@local":true},"autoCompactWindow":"wrong-type"}'
  printf '%s\n' "$existing_json" >"$h3/.claude-profiles/eq1/settings.json"
  check "modify_settings.jsonと等価性比較用の同期が成功する" 'run_sync "$h3"'

  # shellcheck disable=SC2034
  mod_empty="$(cm_eq execute-template --with-stdin "$(cat "$root/home/dot_claude/modify_settings.json")" </dev/null | jq -S .)"
  # shellcheck disable=SC2034
  sync_empty="$(jq -S . "$h3/.claude-profiles/eq2/settings.json")"
  check "空の既存設定に対する出力がmodify_settings.jsonとjq -Sで完全一致する" '[ "$mod_empty" = "$sync_empty" ]'

  # shellcheck disable=SC2034
  mod_merged="$(printf '%s\n' "$existing_json" | cm_eq execute-template --with-stdin "$(cat "$root/home/dot_claude/modify_settings.json")" | jq -S .)"
  # shellcheck disable=SC2034
  sync_merged="$(jq -S . "$h3/.claude-profiles/eq1/settings.json")"
  check "既存設定マージ結果(保持･配列置換･false上書き･型衝突)がmodify_settings.jsonと完全一致する" '[ "$mod_merged" = "$sync_merged" ]'
  check "DOTFILES_WORK=1の共通設定同期ではmodularityが除外される" 'jq -e "((.enabledPlugins // {}) | has(\"modularity@vladikk-modularity\") | not) and ((.extraKnownMarketplaces // {}) | has(\"vladikk-modularity\") | not)" "$h3/.claude-profiles/eq1/settings.json"'
fi

# --- 4. 壊れたJSON･空ファイル･複数JSON連結･配列･nullの拒否と部分適用防止 ---
for bad_case in "broken:{bad" "empty:" "concat:{\"model\":\"a\"}\n{\"model\":\"b\"}" "array:[1,2]" "null:null"; do
  label="${bad_case%%:*}"
  payload="${bad_case#*:}"
  hb="$work/case-json-$label"
  setup_home "$hb"
  mkdir -p "$hb/.claude-profiles/bad" "$hb/.claude-profiles/good"
  printf '%b' "$payload" >"$hb/.claude-profiles/bad/settings.json"
  blocked "不正なsettings.json($label)を拒否して非0で終了する" 'run_sync "$hb"'
  check "不正なsettings.json($label)のプロファイルは部分適用されない" '[ ! -e "$hb/.claude-profiles/bad/CLAUDE.md" ] && [ ! -e "$hb/.claude-profiles/bad/skills" ]'
  check "不正なsettings.json($label)自体は破壊されない" '[ "$(cat "$hb/.claude-profiles/bad/settings.json")" = "$(printf "%b" "$payload")" ]'
  check "他プロファイル(good)の同期は継続して完了する" 'cmp -s "$hb/.claude/CLAUDE.md" "$hb/.claude-profiles/good/CLAUDE.md" && [ -f "$hb/.claude-profiles/good/settings.json" ]'
done

# --- 5. work環境･scope欠落時の除外スキル残留による流出阻止(fail-closed) ---
hw="$work/case-work-leak"
setup_home "$hw" work
mkdir -p "$hw/.claude/skills/knowledge-capture" "$hw/.claude-profiles/sub1"
printf '# leak\n' >"$hw/.claude/skills/knowledge-capture/SKILL.md"
blocked "work環境でknowledge-capture残留時は同期を拒否する" 'run_sync "$hw"'
check "work残留拒否時はプロファイルへコピーされない" '[ ! -e "$hw/.claude-profiles/sub1/skills" ]'
rm -f "$hw/.config/dotfiles/scope"
blocked "scope欠落時もfail-closedでknowledge-capture残留を拒否する" 'run_sync "$hw"'
printf 'unknown\n' >"$hw/.config/dotfiles/scope"
blocked "scope不正値時もfail-closedでknowledge-capture残留を拒否する" 'run_sync "$hw"'
printf 'personal\n' >"$hw/.config/dotfiles/scope"
check "scopeがpersonal明示ならknowledge-captureを含めて同期できる" 'run_sync "$hw"'
printf 'work\n' >"$hw/.config/dotfiles/scope"
rm -rf "$hw/.claude/skills/knowledge-capture"
check "残留スキル削除後はwork環境で正常に同期できる" 'run_sync "$hw"'
check "work環境で同期したプロファイルにはmodularityが入らない" 'jq -e "((.enabledPlugins // {}) | has(\"modularity@vladikk-modularity\") | not) and ((.extraKnownMarketplaces // {}) | has(\"vladikk-modularity\") | not)" "$hw/.claude-profiles/sub1/settings.json"'
cp "$hw/.config/dotfiles/claude-shared-settings.json" "$hw/clean-shared.json"
printf '{"enabledPlugins":false}\n' >"$hw/.config/dotfiles/claude-shared-settings.json"
blocked "work環境でenabledPluginsがfalse型の共通設定は同期を拒否する" 'run_sync "$hw"'
cp "$hw/clean-shared.json" "$hw/.config/dotfiles/claude-shared-settings.json"
jq '.enabledPlugins["modularity@vladikk-modularity"] = true' "$hw/.config/dotfiles/claude-shared-settings.json" >"$hw/leaked-shared.json" && mv "$hw/leaked-shared.json" "$hw/.config/dotfiles/claude-shared-settings.json"
blocked "work環境で共通設定にmodularityが残っていれば同期を拒否する" 'run_sync "$hw"'
rm -f "$hw/.config/dotfiles/scope"
blocked "scope欠落時も共通設定のmodularity残留を拒否する" 'run_sync "$hw"'
printf 'personal\n' >"$hw/.config/dotfiles/scope"
check "scopeがpersonal明示ならmodularityを含めて同期できる" 'run_sync "$hw" && jq -e ".enabledPlugins[\"modularity@vladikk-modularity\"] == true" "$hw/.claude-profiles/sub1/settings.json"'

# --- 5-1b. doctor.shのno_modularity_inによる残留･破損検知(fail-closed) ---
eval "$(sed -n '/^no_modularity_in()/,/^}/p' "$root/tests/doctor.sh")"
hd="$work/case-doctor-mod"
mkdir -p "$hd/plugins"
check "doctor: 空の.claudeディレクトリはmodularity無しと判定する" 'no_modularity_in "$hd"'
printf '{"enabledPlugins":{"ponytail@ponytail":true},"extraKnownMarketplaces":{"ponytail":{}}}\n' >"$hd/settings.json"
check "doctor: 他プラグインのみのsettings.jsonは通る" 'no_modularity_in "$hd"'
printf '{"enabledPlugins":{"modularity@vladikk-modularity":false}}\n' >"$hd/settings.json"
blocked "doctor: enabledPluginsにmodularityキー(false含む)が残っていれば拒否する" 'no_modularity_in "$hd"'
printf '{"enabledPlugins":{"modularity@vladikk-modularity":true}}\n{}\n' >"$hd/settings.json"
blocked "doctor: modularityを含むJSONの後に空オブジェクトを連結しても拒否する" 'no_modularity_in "$hd"'
printf '{"enabledPlugins":false}\n' >"$hd/settings.json"
blocked "doctor: enabledPluginsがfalseならfail-closedで拒否する" 'no_modularity_in "$hd"'
printf '{"extraKnownMarketplaces":{"vladikk-modularity":{}}}\n' >"$hd/settings.json"
blocked "doctor: extraKnownMarketplacesにvladikk-modularityが残っていれば拒否する" 'no_modularity_in "$hd"'
printf '{broken' >"$hd/settings.json"
blocked "doctor: 壊れたsettings.jsonはfail-closedで拒否する" 'no_modularity_in "$hd"'
printf '[1,2]\n' >"$hd/settings.json"
blocked "doctor: 配列のsettings.jsonはfail-closedで拒否する" 'no_modularity_in "$hd"'
printf '{}\n' >"$hd/settings.json"
printf '{"version":2,"plugins":{"modularity@vladikk-modularity":[{}]}}\n' >"$hd/plugins/installed_plugins.json"
blocked "doctor: installed_plugins.jsonにmodularityが残っていれば拒否する" 'no_modularity_in "$hd"'
printf '{"version":2,"plugins":{"modularity@vladikk-modularity":[{}]}}\n{"version":2,"plugins":{}}\n' >"$hd/plugins/installed_plugins.json"
blocked "doctor: installed_plugins.jsonの連結JSONも拒否する" 'no_modularity_in "$hd"'
printf '{"version":2,"plugins":false}\n' >"$hd/plugins/installed_plugins.json"
blocked "doctor: installed_plugins.jsonのpluginsがfalseなら拒否する" 'no_modularity_in "$hd"'
printf '{"version":2,"plugins":{}}\n' >"$hd/plugins/installed_plugins.json"
printf '{"vladikk-modularity":{}}\n' >"$hd/plugins/known_marketplaces.json"
blocked "doctor: known_marketplaces.jsonにvladikk-modularityが残っていれば拒否する" 'no_modularity_in "$hd"'
printf '{"vladikk-modularity":{}}\n{}\n' >"$hd/plugins/known_marketplaces.json"
blocked "doctor: known_marketplaces.jsonの連結JSONも拒否する" 'no_modularity_in "$hd"'
printf '{}\n' >"$hd/plugins/known_marketplaces.json"
check "doctor: 空のplugins管理JSONは通る" 'no_modularity_in "$hd"'
mkdir -p "$hd/plugins/cache/vladikk-modularity"
blocked "doctor: plugins/cacheにvladikk-modularityディレクトリが残っていれば拒否する" 'no_modularity_in "$hd"'
rm -rf "$hd/plugins/cache/vladikk-modularity"
check "doctor: キャッシュ削除後は通る" 'no_modularity_in "$hd"'

# --- 5-2. 大文字小文字違いのSynced除外と改行ファイル名の安全処理 ---
hc="$work/case-edge-names"
setup_home "$hc"
mkdir -p "$hc/.claude/skills/Synced" "$hc/.claude-profiles/sub1/skills/synced"
printf 'upper-synced\n' >"$hc/.claude/skills/Synced/from-src.md"
printf 'keep-synced\n' >"$hc/.claude-profiles/sub1/skills/synced/keep.md"
nl_file="$hc/.claude-profiles/sub1/skills/"$'\n'
printf 'newline-name\n' >"$nl_file"
check "Synced除外と改行ファイル名を含む同期が成功する" 'run_sync "$hc"'
check "大文字小文字違いのSyncedは同期されない" '[ ! -e "$hc/.claude-profiles/sub1/skills/Synced" ] && [ "$(cat "$hc/.claude-profiles/sub1/skills/synced/keep.md")" = keep-synced ]'
check "改行のみのファイル名だけを消し、skills全体やsyncedは保護される" '[ ! -e "$nl_file" ] && [ -f "$hc/.claude-profiles/sub1/skills/usage-cap/SKILL.md" ] && [ -f "$hc/.claude-profiles/sub1/skills/synced/keep.md" ]'

# --- 5-3. cp失敗時に空ファイル上書きや既存スキル消失が起きない ---
hf="$work/case-cp-fail"
setup_home "$hf"
mkdir -p "$hf/.claude-profiles/sub1/skills/usage-cap" "$hf/failbin"
printf 'orig-claude\n' >"$hf/.claude-profiles/sub1/CLAUDE.md"
printf '{"model":"orig"}\n' >"$hf/.claude-profiles/sub1/settings.json"
printf 'orig-cap\n' >"$hf/.claude-profiles/sub1/skills/usage-cap/SKILL.md"
printf '#!/bin/bash\nexit 1\n' >"$hf/failbin/cp"
chmod +x "$hf/failbin/cp"
blocked "cp失敗時は非0で終了する" 'PATH="$hf/failbin:$PATH" run_sync "$hf"'
check "cp失敗時に既存CLAUDE.md･settings.json･skillsが壊れない" '[ "$(cat "$hf/.claude-profiles/sub1/CLAUDE.md")" = orig-claude ] && [ "$(cat "$hf/.claude-profiles/sub1/settings.json")" = "{\"model\":\"orig\"}" ] && [ "$(cat "$hf/.claude-profiles/sub1/skills/usage-cap/SKILL.md")" = orig-cap ]'

# --- 5-4. 同期中のTERMで即終了しロック解除･後続処理が止まる ---
hsig="$work/case-sigterm"
setup_home "$hsig"
mkdir -p "$hsig/.claude-profiles/sub1" "$hsig/sigbin"
real_cp="$(command -v cp)"
cat >"$hsig/sigbin/cp" <<EOF
#!/bin/bash
if [ ! -e "$hsig/sig-fired" ]; then
  : >"$hsig/sig-fired"
  kill -TERM "\$PPID"
  exit 143
fi
exec "$real_cp" "\$@"
EOF
chmod +x "$hsig/sigbin/cp"
blocked "同期中にTERMを受けたら非0で終了する" 'PATH="$hsig/sigbin:$PATH" run_sync "$hsig"'
check "TERM終了後にロックが残らず後続ファイル(settings.json)が作られない" '[ ! -e "$hsig/.claude-profiles/.sync.lock" ] && [ ! -e "$hsig/.claude-profiles/sub1/settings.json" ]'

# --- 6. 空の正本による全削除防止 ---
he="$work/case-empty-src"
setup_home "$he"
mkdir -p "$he/.claude-profiles/sub1/skills/keep"
printf 'keep\n' >"$he/.claude-profiles/sub1/skills/keep/SKILL.md"
rm -rf "$he/.claude/skills/usage-cap"
blocked "正本に必須スキルが無いときは同期を拒否する" 'run_sync "$he"'
check "正本不備時は同期先のskillsを消さない" '[ -f "$he/.claude-profiles/sub1/skills/keep/SKILL.md" ]'

# --- 7. 種別不一致(ディレクトリがsettings.jsonの位置にある等) ---
ht="$work/case-type-mismatch"
setup_home "$ht"
mkdir -p "$ht/.claude-profiles/bad/settings.json" "$ht/.claude-profiles/good"
blocked "settings.jsonがディレクトリなら拒否する" 'run_sync "$ht"'
check "種別不一致のプロファイルは部分適用されず他プロファイルは進む" '[ ! -e "$ht/.claude-profiles/bad/CLAUDE.md" ] && [ -f "$ht/.claude-profiles/good/settings.json" ]'

# --- 8. 排他ロック競合 ---
hl="$work/case-lock"
setup_home "$hl"
mkdir -p "$hl/.claude-profiles/sub1" "$hl/.claude-profiles/.sync.lock"
blocked "ロック取得中なら同期を中断する" 'run_sync "$hl"'
check "ロック競合時でも--dry-runは実行できる" 'run_sync "$hl" --dry-run'

# --- 9. シンボリックリンク境界検査(symlink作成できる環境で実施) ---
if ln -s "$work" "$work/can-symlink" 2>/dev/null; then
  rm -f "$work/can-symlink"

  # 9-1. 親ディレクトリがsymlink
  hs1="$work/case-sym-parent"
  setup_home "$hs1"
  mkdir -p "$hs1/real-profiles/sub1"
  ln -s "$hs1/real-profiles" "$hs1/.claude-profiles"
  blocked "親~/.claude-profilesがsymlinkなら拒否する" 'run_sync "$hs1"'

  # 9-2. プロファイルがsymlink(外部を壊さずスキップ)
  hs2="$work/case-sym-profile"
  setup_home "$hs2"
  mkdir -p "$hs2/outside" "$hs2/.claude-profiles/real"
  printf 'outside\n' >"$hs2/outside/CLAUDE.md"
  ln -s "$hs2/outside" "$hs2/.claude-profiles/link-prof"
  check "プロファイルがsymlinkならスキップして実プロファイルのみ同期する" 'run_sync "$hs2"'
  check "symlink先ディレクトリは書き換えられない" '[ "$(cat "$hs2/outside/CLAUDE.md")" = outside ] && [ ! -e "$hs2/outside/settings.json" ]'
  check "実プロファイルは正常に同期される" 'cmp -s "$hs2/.claude/CLAUDE.md" "$hs2/.claude-profiles/real/CLAUDE.md"'

  # 9-3. プロファイル内部のskillsがsymlink / 壊れたsymlink / synced内symlinkの許容
  hs3="$work/case-sym-inner"
  setup_home "$hs3"
  mkdir -p "$hs3/outside-skills/keep" "$hs3/.claude-profiles/bad-skills" "$hs3/.claude-profiles/bad-broken/rules" "$hs3/.claude-profiles/ok-synced/skills/synced"
  printf 'keep\n' >"$hs3/outside-skills/keep/SKILL.md"
  ln -s "$hs3/outside-skills" "$hs3/.claude-profiles/bad-skills/skills"
  ln -s "$hs3/nonexistent" "$hs3/.claude-profiles/bad-broken/rules/broken.md"
  ln -s "$hs3/outside-skills/keep" "$hs3/.claude-profiles/ok-synced/skills/synced/ext-link"
  blocked "同期先配下にsymlinkや壊れたsymlinkがあれば拒否する" 'run_sync "$hs3"'
  check "symlink先の外部skillsは削除されない" '[ -f "$hs3/outside-skills/keep/SKILL.md" ]'
  check "除外対象のskills/synced内のsymlinkはエラーにせず同期を完了する" 'cmp -s "$hs3/.claude/CLAUDE.md" "$hs3/.claude-profiles/ok-synced/CLAUDE.md"'

  # 9-4. 正本skills内のsymlink拒否
  hs4="$work/case-sym-src"
  setup_home "$hs4"
  mkdir -p "$hs4/outside" "$hs4/.claude-profiles/sub1"
  ln -s "$hs4/outside" "$hs4/.claude/skills/link-skill"
  blocked "正本skills配下にsymlinkがあれば同期を拒否する" 'run_sync "$hs4"'
else
  printf 'SKIP: この環境ではシンボリックリンクを作成できないため境界検査を飛ばします\n'
fi

if [ "$failures" -gt 0 ]; then
  printf '\n%s件の検査が失敗しました\n' "$failures"
  exit 1
fi
printf '\nすべての検査に通りました\n'
