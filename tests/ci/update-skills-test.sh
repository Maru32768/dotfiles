#!/bin/bash
# provision/update-skills.shを、使い捨ての作業ツリーと、ls-remoteに決めたコミットを返す偽のgitで試す
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failures=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }
equals() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1"; printf '  want: %s\n  got:  %s\n' "$3" "$2"; fi; }

old=1111111111111111111111111111111111111111
new=2222222222222222222222222222222222222222

mkdir -p "$work/bin" "$work/tree/provision" "$work/tree/home/.chezmoidata"
cp "$root/provision/update-skills.sh" "$work/tree/provision/"
cat >"$work/bin/git" <<'EOF'
#!/bin/bash
[ "$1" = ls-remote ] && [ "$3" = HEAD ] || { echo "fake git: unsupported $*" >&2; exit 1; }
awk -v url="$2" '"https://github.com/" $1 ".git" == url { print $2 "\tHEAD" }' "$HEADS"
EOF
chmod +x "$work/bin/git"
cat >"$work/heads" <<EOF
o/fresh $old
o/stale $new
o/market $new
o/same $old
o/branch $new
o/unpinned $new
EOF

skills="$work/tree/home/.chezmoidata/skills.toml"
settings="$work/tree/home/.claude-settings.json"
cat >"$skills.orig" <<EOF
[skills.fresh]
repo = "o/fresh"
path = ""
commit = "$old"
targets = ["claude"]

[skills.stale]
repo = "o/stale"
path = "skills/stale"
commit = "$old"
targets = ["claude", "agents"]
EOF
# sameはmarketと同じ古いコミットに固定した、最新のマーケットプレイス。giturlの1行の書き方はjqで書き直すと崩れる
cat >"$settings.orig" <<EOF
{
  "enabledPlugins": {
    "p@market": true
  },
  "extraKnownMarketplaces": {
    "same": {
      "source": {
        "source": "github",
        "repo": "o/same",
        "ref": "$old"
      },
      "autoUpdate": true
    },
    "market": {
      "source": {
        "source": "github",
        "repo": "o/market",
        "ref": "$old"
      },
      "autoUpdate": true
    },
    "branch": {
      "source": {
        "source": "github",
        "repo": "o/branch",
        "ref": "main"
      }
    },
    "unpinned": {
      "source": {
        "source": "github",
        "repo": "o/unpinned"
      }
    },
    "giturl": { "source": { "source": "git", "url": "https://github.com/o/giturl.git", "ref": "$old" } }
  }
}
EOF

reset() { cp "$skills.orig" "$skills" && cp "$settings.orig" "$settings"; }
update_skills() { PATH="$work/bin:$PATH" HEADS="$work/heads" bash "$work/tree/provision/update-skills.sh" "$@"; }
run() { update_skills "$@" 2>&1; }
unchanged() { for f; do cmp -s "$f" "$f.orig" || return 1; done; }
check() { if "${@:2}"; then pass "$1"; else fail "$1"; fi; }
# 元のファイルから消えた行と足された行を、字下げも含めて"- 行"と"+ 行"で出す
changes() { diff "$1.orig" "$1" | sed -n 's/^< /- /p; s/^> /+ /p'; }
urls="stale: https://github.com/o/stale/compare/$old...$new
market: https://github.com/o/market/compare/$old...$new"
reminder="マーケットプレイスのプラグインは、反映した後にdocs/claude.mdの｢プラグイン｣の手順で入れ替えます"

reset
out="$(run --dry-run)"
equals "--dry-runは、古いスキルとマーケットプレイスのcompareのURLだけを出す" "$(grep ': https://' <<<"$out")" "$urls"
check "--dry-runはファイルを変えない" unchanged "$skills" "$settings"
equals "--dry-runは、プラグインの入れ替えを案内しない" "$(grep -cxF "$reminder" <<<"$out")" 0
equals "compareのURLは標準出力に出る" "$(update_skills --dry-run 2>/dev/null | grep ': https://')" "$urls"

reset
out="$(run market)"
equals "マーケットプレイスを上げると、プラグインの入れ替えを案内する" "$(tail -n1 <<<"$out")" "$reminder"
equals "マーケットプレイスを上げると、そのrefの行だけが変わる" "$(changes "$settings")" "-         \"ref\": \"$old\"
+         \"ref\": \"$new\""
equals "変わるのは、同じ古いコミットに固定したsameではなく、marketのref" "$(grep -A4 '"market": {' "$settings" | grep '"ref"' | tr -d ' ')" "\"ref\":\"$new\""
check "マーケットプレイスだけを上げると、スキルは変わらない" unchanged "$skills"

reset
out="$(run stale same)"
equals "スキルだけを上げても、0で終わる" "$?" 0
equals "スキルだけを上げても、プラグインの入れ替えは案内しない" "$(grep -cxF "$reminder" <<<"$out")" 0
equals "スキルを上げると、そのcommitの行だけが変わる" "$(changes "$skills")" "- commit = \"$old\"
+ commit = \"$new\""
check "スキルだけを上げると、マーケットプレイスは変わらない" unchanged "$settings"

reset
out="$(run)"
equals "引数なしで成功する" "$?" 0
equals "書き換えるときも、古いもののcompareのURLを出す" "$(grep ': https://' <<<"$out")" "$urls"
equals "引数なしで、古いものをすべて上げる" "$(changes "$skills"; changes "$settings")" "- commit = \"$old\"
+ commit = \"$new\"
-         \"ref\": \"$old\"
+         \"ref\": \"$new\""
equals "上げた後にもう一度実行すると、すべて最新" "$(run)" "すべて最新です"

reset
for name in nope unpinned; do
  if run "$name" >/dev/null; then fail "固定していない名前($name)は失敗する"; else pass "固定していない名前($name)は失敗する"; fi
done
check "名前が無いときはファイルを変えない" unchanged "$skills" "$settings"

# キーが行の先頭に無いと、refの行を見つけられない
printf '{ "extraKnownMarketplaces": { "market": { "source": { "source": "github", "repo": "o/market", "ref": "%s" } } } }\n' "$old" >"$settings.orig"
reset
out="$(run market)"
equals "refの行を書き換えられないときは失敗する" "$?" 1
equals "失敗の理由は、refの行を書き換えられないことで、標準エラーにだけ出る" "$(update_skills market 2>&1 >/dev/null)" "書き換えられない: market"

: >"$skills.orig"
echo '{}' >"$settings.orig"
reset
equals "固定が1つも無いときは、すべて最新" "$(run)" "すべて最新です"

# --- skill_sources(tag/head追従、見送り台帳、新着･消滅検知) ---
tag_old=3333333333333333333333333333333333333333
tag_obj=4444444444444444444444444444444444444444
tag_new=5555555555555555555555555555555555555555
pre_sha=6666666666666666666666666666666666666666
head_old=7777777777777777777777777777777777777777
head_new=8888888888888888888888888888888888888888

cat >"$work/bin/git" <<'EOF'
#!/bin/bash
if [ "$1" = ls-remote ] && [ "$2" = --tags ]; then
  url="$4"
  awk -v url="$url" '"https://github.com/" $1 ".git" == url { print $2 "\t" $3 }' "$TAGS"
  exit 0
fi
if [ "$1" = ls-remote ] && [ "$3" = HEAD ]; then
  awk -v url="$2" '"https://github.com/" $1 ".git" == url { print $2 "\tHEAD" }' "$HEADS"
  exit 0
fi
echo "fake git: unsupported $*" >&2
exit 1
EOF
chmod +x "$work/bin/git"

mkdir -p "$work/archives"
make_archive() {
  local out_tar="$1" prefix="$2"
  shift 2
  local stage="$work/stage"
  rm -rf "$stage"
  for rel in "$@"; do
    mkdir -p "$stage/$prefix/$(dirname "$rel")"
    printf 'ok\n' >"$stage/$prefix/$rel"
  done
  tar -czf "$out_tar" -C "$stage" "$prefix"
}

make_archive "$work/archives/o_tag_${tag_new}.tar.gz" "tag-$tag_new" \
  "plugins/p/skills/alpha/SKILL.md" \
  "plugins/p/skills/principle-keep/SKILL.md" \
  "plugins/p/skills/principle-skip/SKILL.md" \
  "plugins/p/skills/fresh-one/SKILL.md"

make_archive "$work/archives/o_head_${head_new}.tar.gz" "head-$head_new" \
  "skills/eng/kept/SKILL.md" \
  "skills/eng/promoted/SKILL.md" \
  "skills/in-progress/wip/SKILL.md"

cat >"$work/bin/curl" <<'EOF'
#!/bin/bash
url=""
for arg in "$@"; do
  case "$arg" in https://*) url="$arg" ;; esac
done
if [ -n "${FAIL_CURL:-}" ]; then
  exit 22
fi
repo="${url#https://github.com/}"
sha="${repo##*/archive/}"
sha="${sha%.tar.gz}"
repo="${repo%%/archive/*}"
key="${repo//\//_}_${sha}"
file="$ARCHIVES/${key}.tar.gz"
[ -f "$file" ] || { echo "fake curl: missing $file" >&2; exit 22; }
cat "$file"
EOF
chmod +x "$work/bin/curl"

cat >"$work/tags" <<EOF
o/tag $pre_sha refs/tags/v0.9.3-rc.1
o/tag $tag_obj refs/tags/v0.9.2
o/tag $tag_new refs/tags/v0.9.2^{}
o/tag $tag_old refs/tags/v0.9.1
EOF
cat >"$work/heads" <<EOF
o/head $head_new
EOF

cat >"$skills.orig" <<EOF
[skill_sources.tagsrc]
repo = "o/tag"
root = "plugins/p/skills"
track = "tag"
tag = "v0.9.1"
skip = [
  "principle-*",
]

[skill_sources.headsrc]
repo = "o/head"
root = "skills"
track = "head"
skip = [
  "in-progress/*",
]

[skills.alpha]
repo = "o/tag"
path = "plugins/p/skills/alpha"
commit = "$tag_old"

[skills.vanished]
repo = "o/tag"
path = "plugins/p/skills/vanished"
commit = "$tag_old"

[skills.principle-keep]
repo = "o/tag"
path = "plugins/p/skills/principle-keep"
commit = "$tag_old"

[skill_assets.tag-refs]
repo = "o/tag"
path = "plugins/p/skills/poteto-mode/references"
dest = "poteto-mode/references"
commit = "$tag_old"

[skills.kept]
repo = "o/head"
path = "skills/eng/kept"
commit = "$head_old"
EOF
echo '{}' >"$settings.orig"

update_src() { PATH="$work/bin:$PATH" HEADS="$work/heads" TAGS="$work/tags" ARCHIVES="$work/archives" bash "$work/tree/provision/update-skills.sh" "$@"; }

reset
out="$(update_src --dry-run 2>&1)"
equals "skill_sources: --dry-runで安定タグ(プレリリース除外･注釈付きタグ解決)のcompareを出す" "$(grep '^tagsrc ' <<<"$out")" "tagsrc (v0.9.1 -> v0.9.2): https://github.com/o/tag/compare/$tag_old...$tag_new"
equals "skill_sources: 新着(skipに一致しないもの)と昇格を検知し、principle-skipとin-progressは除外する" "$(grep '^新着(' <<<"$out")" "新着(tagsrc): fresh-one
新着(headsrc): eng/promoted"
equals "skill_sources: 採用済みが上流から消えたら消滅を出す" "$(grep '^消滅(' <<<"$out")" "消滅(tagsrc): vanished"
check "skill_sources: --dry-runはファイルを変えない" unchanged "$skills"

reset
out="$(update_src alpha 2>&1)"
equals "skill_sources: 個別スキル名指定で同じソースのスキル･アセット･tagを揃えて更新する" "$?" 0
equals "skill_sources: tagsrc配下の全commitが新SHAへ揃いheadsrcは変わらない" "$(grep -c "$tag_new" "$skills") $(grep -c "$head_old" "$skills")" "4 1"
equals "skill_sources: tag行もv0.9.2へ更新される" "$(grep '^tag = ' "$skills")" 'tag = "v0.9.2"'

reset
if FAIL_CURL=1 update_src tagsrc >/dev/null 2>&1; then
  fail "skill_sources: アーカイブ取得失敗時は非ゼロ終了する"
else
  pass "skill_sources: アーカイブ取得失敗時は非ゼロ終了する"
fi
check "skill_sources: アーカイブ取得失敗時はファイルを書き換えない" unchanged "$skills"

reset
update_src >/dev/null 2>&1
out="$(update_src --dry-run --check-sources tagsrc 2>&1)"
equals "skill_sources: 最新でも--check-sourcesで新着･消滅を確かめられる" "$(grep -E '^(新着|消滅)\(' <<<"$out")" "消滅(tagsrc): vanished
新着(tagsrc): fresh-one"

# 同じSHAに新しい安定タグが付いたときもURL行を出し、週次workflowのgrepが0件失敗しない
cat >"$work/tags" <<EOF
o/tag $tag_old refs/tags/v0.9.2
o/tag $tag_old refs/tags/v0.9.1
EOF
make_archive "$work/archives/o_tag_${tag_old}.tar.gz" "tag-$tag_old" \
  "plugins/p/skills/alpha/SKILL.md" \
  "plugins/p/skills/vanished/SKILL.md" \
  "plugins/p/skills/principle-keep/SKILL.md"
reset
out="$(update_src tagsrc 2>&1)"
equals "skill_sources: 同一SHAの新タグでもreleases/tagのURL行を出す" "$(grep ': https://github.com/' <<<"$out")" "tagsrc (v0.9.1 -> v0.9.2): https://github.com/o/tag/releases/tag/v0.9.2"
equals "skill_sources: 同一SHAの新タグでtag行が更新される" "$(grep '^tag = ' "$skills")" 'tag = "v0.9.2"'

# root=""のタグ追従 + skipの文字クラスglob(["foo[0-9]", "two"]) + コメント内"]"
make_archive "$work/archives/o_flat_${tag_new}.tar.gz" "flat-$tag_new" \
  "kept/SKILL.md" \
  "foo1/SKILL.md" \
  "two/SKILL.md" \
  "brandnew/SKILL.md"
cat >"$work/tags" <<EOF
o/flat $tag_new refs/tags/v1.2.3
o/flat $tag_old refs/tags/v1.2.2
EOF
cat >"$skills.orig" <<EOF
[skill_sources.flat]
repo = "o/flat"
root = ""
track = "tag"
tag = "v1.2.2"
skip = ["foo[0-9]", "two"] # 除外 [理由]

[skills.kept]
repo = "o/flat"
path = "kept"
commit = "$tag_old"
EOF
echo '{}' >"$settings.orig"
reset
out="$(update_src --dry-run 2>&1)"
equals "skill_sources: rootが空でもtag追従が壊れない" "$(grep '^flat ' <<<"$out")" "flat (v1.2.2 -> v1.2.3): https://github.com/o/flat/compare/$tag_old...$tag_new"
equals "skill_sources: skipの文字クラスglobと後続項目がすべて除外され新着だけが出る" "$(grep '^新着(' <<<"$out")" "新着(flat): brandnew"
equals "skill_sources: rootが空でも採用済みが消滅と誤認されない" "$(grep -c '^消滅(' <<<"$out")" 0

# 未知のtrackは書き換え前に拒否する
cat >"$skills.orig" <<EOF
[skill_sources.bad]
repo = "o/flat"
root = ""
track = "tags"
tag = "v1.2.2"

[skills.kept]
repo = "o/flat"
path = "kept"
commit = "$tag_old"
EOF
reset
if update_src >/dev/null 2>&1; then
  fail "skill_sources: 未知のtrackは失敗する"
else
  pass "skill_sources: 未知のtrackは失敗する"
fi
check "skill_sources: 未知のtrack失敗時はファイルを変えない" unchanged "$skills"

# tag行が書き換えられない異常時は、同一ファイルのcommitも含め部分更新を残さない
cat >"$skills.orig" <<EOF
[skill_sources.broken]
repo = "o/flat"
root = ""
track = "tag"

[skills.kept]
repo = "o/flat"
path = "kept"
commit = "$tag_old"
EOF
reset
if update_src >/dev/null 2>&1; then
  fail "skill_sources: tag行が無いtag追従は書き換えに失敗する"
else
  pass "skill_sources: tag行が無いtag追従は書き換えに失敗する"
fi
check "skill_sources: 後半の書き換え失敗時も実ファイルを部分更新しない" unchanged "$skills"

if [ "$failures" -gt 0 ]; then
  printf '\n%d件の問題があります\n' "$failures"
  exit 1
fi
