#!/bin/bash
# home/.chezmoidata/skills.tomlで固定したスキルと、home/.claude-settings.jsonでコミットに固定した
# プラグインのマーケットプレイスを、出どころの上流に上げる。
# どちらもエージェントへの指示なので、表示したcompareのURLと新着･消滅の一覧を読んでから反映する。
#
#   provision/update-skills.sh                  すべて
#   provision/update-skills.sh rust-skills ...  指定したものだけ(スキル、ソース、マーケットプレイスの名前)
#   provision/update-skills.sh --dry-run        書き換えずに、新しいコミットと新着･消滅を表示する
#   provision/update-skills.sh --check-sources  コミットが最新でも、skill_sourcesの新着･消滅を確かめる
set -euo pipefail

home="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/home"
skills="$home/.chezmoidata/skills.toml"
settings="$home/.claude-settings.json"
dry_run=false
check_sources=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=true; shift ;;
    --check-sources) check_sources=true; shift ;;
    --) shift; break ;;
    -*) echo "不明なオプション: $1" >&2; exit 2 ;;
    *) break ;;
  esac
done

# CIのランナーにはmiseが無く、手元のjqはバージョンを決めていないmiseのshimのことがある
jq=(jq)
"${jq[@]}" --version >/dev/null 2>&1 || jq=(mise exec jq@1.8.2 -- jq)

# 空白文字をIFSに使うとBashのreadが連続区切りを畳み、空フィールド(root=""など)で列がずれるためUS(\x1f)で区切る
us=$'\x1f'

# skill_sources: name repo root track tag
source_rows="$(
  awk '
    function flush() {
      if (name != "") printf "%s\037%s\037%s\037%s\037%s\n", name, repo, root, track, tag
    }
    /^\[skill_sources\./ {
      flush()
      name = $0; sub(/^\[skill_sources\./, "", name); sub(/\]$/, "", name)
      repo = ""; root = ""; track = "head"; tag = ""
      next
    }
    /^\[/ { flush(); name = ""; next }
    name != "" && /^repo = /  { repo = $3; gsub(/"/, "", repo) }
    name != "" && /^root = /  { root = $3; gsub(/"/, "", root) }
    name != "" && /^track = / { track = $3; gsub(/"/, "", track) }
    name != "" && /^tag = /   { tag = $3; gsub(/"/, "", tag) }
    END { flush() }
  ' "$skills" | tr -d '\r'
)"

# skill_sourcesのskip: name pattern (1行1パターン。文字列内の"]"やコメント内の"]"を配列終端と誤認しないよう文字単位で読む)
skip_rows="$(
  awk '
    function parse_skip_chunk(str,   i, ch) {
      for (i = 1; i <= length(str); i++) {
        ch = substr(str, i, 1)
        if (in_str) {
          if (esc) {
            buf = buf ch
            esc = 0
          } else if (ch == "\\") {
            esc = 1
          } else if (ch == "\"") {
            printf "%s\037%s\n", name, buf
            buf = ""
            in_str = 0
          } else {
            buf = buf ch
          }
        } else {
          if (ch == "#") break
          else if (ch == "\"") { in_str = 1; buf = ""; esc = 0 }
          else if (ch == "]") { in_skip = 0; break }
        }
      }
    }
    /^\[skill_sources\./ {
      name = $0; sub(/^\[skill_sources\./, "", name); sub(/\]$/, "", name)
      in_skip = 0; in_str = 0; esc = 0; buf = ""
      next
    }
    /^\[/ { name = ""; in_skip = 0; in_str = 0; esc = 0; buf = ""; next }
    name != "" && /^skip = \[/ {
      in_skip = 1
      line = $0; sub(/^skip = \[/, "", line)
      parse_skip_chunk(line)
      next
    }
    name != "" && in_skip {
      parse_skip_chunk($0)
    }
  ' "$skills" | tr -d '\r'
)"

# skills / skill_assets / marketplace: name repo commit kind path
rows="$(
  awk '
    function flush() {
      if (name != "" && commit != "") printf "%s\037%s\037%s\037%s\037%s\n", name, repo, commit, section, path
    }
    /^\[(skills|skill_assets)\./ {
      flush()
      section = $0
      sub(/^\[/, "", section); sub(/\..*$/, "", section)
      name = $0; sub(/^\[(skills|skill_assets)\./, "", name); sub(/\]$/, "", name)
      repo = ""; commit = ""; path = ""
      next
    }
    /^\[/ { flush(); name = ""; next }
    name != "" && /^repo = /   { repo = $3; gsub(/"/, "", repo) }
    name != "" && /^path = /   { path = $3; gsub(/"/, "", path) }
    name != "" && /^commit = / { commit = $3; gsub(/"/, "", commit) }
    END { flush() }
  ' "$skills" | tr -d '\r'
  "${jq[@]}" -r '
    .extraKnownMarketplaces // {} | to_entries[]
    | select(.value.source | .source == "github" and (.ref // "" | test("^[0-9a-f]{40}$")))
    | "\(.key)\u001f\(.value.source.repo)\u001f\(.value.source.ref)\u001fmarketplace\u001f"
  ' "$settings" | tr -d '\r'
)"

declare -A src_repo=()
declare -A src_root=()
declare -A src_track=()
declare -A src_tag=()
declare -A repo_to_src=()
source_order=()
while IFS="$us" read -r sname srepo sroot strack stag; do
  [ -n "$sname" ] || continue
  case "$strack" in
    tag | head) ;;
    *) echo "不明なtrack(${sname}): $strack" >&2; exit 1 ;;
  esac
  src_repo[$sname]="$srepo"
  src_root[$sname]="$sroot"
  src_track[$sname]="$strack"
  src_tag[$sname]="$stag"
  repo_to_src[$srepo]="$sname"
  source_order+=("$sname")
done <<<"$source_rows"

# 指定された名前が存在するかを確かめ、skill_sourcesに属する名前は同じソース全体へ広げる
declare -A want_names=()
declare -A want_sources=()
if [ "$#" -gt 0 ]; then
  for want in "$@"; do
    if [ -n "${src_repo[$want]:-}" ]; then
      want_sources[$want]=1
      continue
    fi
    row_repo="$(awk -F '\037' -v n="$want" '$1 == n { print $2; found = 1; exit } END { exit !found }' <<<"$rows")" || {
      echo "固定したスキルにもマーケットプレイスにもない: $want" >&2
      exit 1
    }
    if [ -n "${repo_to_src[$row_repo]:-}" ]; then
      want_sources[${repo_to_src[$row_repo]}]=1
    else
      want_names[$want]=1
    fi
  done
fi

is_selected_row() {
  local name="$1" repo="$2"
  if [ "${#want_names[@]}" -eq 0 ] && [ "${#want_sources[@]}" -eq 0 ]; then
    return 0
  fi
  if [ -n "${want_names[$name]:-}" ]; then
    return 0
  fi
  local src="${repo_to_src[$repo]:-}"
  [ -n "$src" ] && [ -n "${want_sources[$src]:-}" ]
}

is_selected_source() {
  local src="$1"
  if [ "${#want_names[@]}" -eq 0 ] && [ "${#want_sources[@]}" -eq 0 ]; then
    return 0
  fi
  [ -n "${want_sources[$src]:-}" ]
}

resolve_stable_tag() {
  local repo="$1"
  local tags_out
  tags_out="$(git ls-remote --tags --sort=-v:refname "https://github.com/${repo}.git" 'refs/tags/v*')"
  awk '
    {
      sha = $1
      ref = $2
      peeled = (ref ~ /\^\{\}$/)
      tag = ref
      sub(/^refs\/tags\//, "", tag)
      sub(/\^\{\}$/, "", tag)
      if (tag !~ /^v[0-9]+\.[0-9]+\.[0-9]+$/) next
      if (best == "") best = tag
      if (tag == best) {
        if (peeled) { best_peeled = sha }
        else if (best_plain == "") { best_plain = sha }
      }
    }
    END {
      if (best == "") exit 1
      sha = (best_peeled != "" ? best_peeled : best_plain)
      if (sha == "") exit 1
      printf "%s\037%s\n", best, sha
    }
  ' <<<"$tags_out"
}

resolve_head() {
  local repo="$1"
  git ls-remote "https://github.com/${repo}.git" HEAD | awk 'NR == 1 { print $1 }'
}

declare -A latest=()
declare -A latest_tag=()

resolve_for_repo() {
  local repo="$1"
  if [ -n "${latest[$repo]:-}" ]; then
    return 0
  fi
  local src="${repo_to_src[$repo]:-}"
  if [ -n "$src" ] && [ "${src_track[$src]}" = "tag" ]; then
    local resolved
    resolved="$(resolve_stable_tag "$repo")" || { echo "取得できない: $repo" >&2; exit 1; }
    latest_tag[$repo]="${resolved%%"$us"*}"
    latest[$repo]="${resolved#*"$us"}"
  else
    latest[$repo]="$(resolve_head "$repo")"
  fi
  [ -n "${latest[$repo]}" ] || { echo "取得できない: $repo" >&2; exit 1; }
}

inspect_source_archive() {
  local src="$1" commit="$2"
  local repo="${src_repo[$src]}"
  local root="${src_root[$src]}"
  local tar_list
  tar_list="$(curl -fsSL --retry 3 --retry-delay 2 "https://github.com/${repo}/archive/${commit}.tar.gz" | tar -tz)" || {
    echo "アーカイブを取得できない: $repo ($commit)" >&2
    exit 1
  }
  [ -n "$tar_list" ] || { echo "アーカイブが空: $repo ($commit)" >&2; exit 1; }

  local upstream_skills
  upstream_skills="$(
    awk -v root="$root" '
      {
        line = $0
        sub(/^[^/]+\//, "", line)
        prefix = (root == "" ? "" : root "/")
        if (prefix != "" && index(line, prefix) != 1) next
        rel = substr(line, length(prefix) + 1)
        if (rel !~ /\/SKILL\.md$/) next
        sub(/\/SKILL\.md$/, "", rel)
        print rel
      }
    ' <<<"$tar_list" | LC_ALL=C sort -u
  )"

  local adopted_skills
  adopted_skills="$(
    awk -F '\037' -v repo="$repo" -v root="$root" '
      $4 == "skills" && $2 == repo {
        p = $5
        prefix = (root == "" ? "" : root "/")
        if (prefix != "" && index(p, prefix) == 1) {
          print substr(p, length(prefix) + 1)
        } else {
          print p
        }
      }
    ' <<<"$rows" | LC_ALL=C sort -u
  )"

  local -a skips=()
  while IFS="$us" read -r sname pat; do
    [ "$sname" = "$src" ] && skips+=("$pat")
  done <<<"$skip_rows"

  local rel pat skipped
  while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    if ! grep -qxF -- "$rel" <<<"$upstream_skills"; then
      printf '消滅(%s): %s\n' "$src" "$rel"
    fi
  done <<<"$adopted_skills"

  while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    if grep -qxF -- "$rel" <<<"$adopted_skills"; then
      continue
    fi
    skipped=false
    if [ "${#skips[@]}" -gt 0 ]; then
      for pat in "${skips[@]}"; do
        # shellcheck disable=SC2053
        if [[ "$rel" == $pat ]]; then
          skipped=true
          break
        fi
      done
    fi
    if ! $skipped; then
      printf '新着(%s): %s\n' "$src" "$rel"
    fi
  done <<<"$upstream_skills"
}

# フェーズ1: すべての更新候補を解決し、skill_sourcesのアーカイブ検査まで完了させてから書き換える
declare -a pending_updates=()
declare -A source_changed=()
declare -A source_old_commits=()
changed=0

while IFS="$us" read -r name repo commit kind _path; do
  [ -n "$name" ] || continue
  is_selected_row "$name" "$repo" || continue
  resolve_for_repo "$repo"
  new="${latest[$repo]}"
  [ "$new" = "$commit" ] && continue
  changed=$((changed + 1))
  pending_updates+=("${name}${us}${repo}${us}${commit}${us}${kind}${us}${new}")
  src="${repo_to_src[$repo]:-}"
  if [ -n "$src" ]; then
    source_changed[$src]=1
    if ! grep -qxF -- "$commit" <<<"${source_old_commits[$src]:-}"; then
      source_old_commits[$src]="${source_old_commits[$src]:+${source_old_commits[$src]}$'\n'}${commit}"
    fi
  else
    printf '%s: https://github.com/%s/compare/%s...%s\n' "$name" "$repo" "$commit" "$new"
  fi
done <<<"$rows"

if [ "${#source_order[@]}" -gt 0 ]; then
  for src in "${source_order[@]}"; do
    is_selected_source "$src" || continue
    repo="${src_repo[$src]}"
    resolve_for_repo "$repo"
    new="${latest[$repo]}"
    new_tag="${latest_tag[$repo]:-}"
    old_tag="${src_tag[$src]:-}"
    tag_diff=false
    if [ "${src_track[$src]}" = "tag" ] && [ -n "$new_tag" ] && [ "$new_tag" != "$old_tag" ]; then
      tag_diff=true
      source_changed[$src]=1
    fi
    if [ -n "${source_changed[$src]:-}" ]; then
      if [ -n "${source_old_commits[$src]:-}" ]; then
        while IFS= read -r old_commit; do
          [ -n "$old_commit" ] || continue
          if [ "${src_track[$src]}" = "tag" ] && [ -n "$new_tag" ]; then
            label="${src} (${old_tag:-unknown} -> ${new_tag})"
          else
            label="$src"
          fi
          printf '%s: https://github.com/%s/compare/%s...%s\n' "$label" "$repo" "$old_commit" "$new"
        done <<<"${source_old_commits[$src]}"
      elif $tag_diff; then
        changed=$((changed + 1))
        printf '%s (%s -> %s): https://github.com/%s/releases/tag/%s\n' "$src" "${old_tag:-unknown}" "$new_tag" "$repo" "$new_tag"
      fi
      inspect_source_archive "$src" "$new"
    elif $check_sources; then
      inspect_source_archive "$src" "$new"
    fi
  done
fi

# フェーズ2: 一時コピー上で全書き換えを検証してから実ファイルへ一括反映し、途中失敗による部分更新を防ぐ
marketplace_changed=false
if ! $dry_run && [ "$changed" -gt 0 ]; then
  stage_dir="$(mktemp -d)"
  trap 'rm -rf "$stage_dir"' EXIT
  stage_skills="$stage_dir/skills.toml"
  stage_settings="$stage_dir/claude-settings.json"
  cp "$skills" "$stage_skills"
  cp "$settings" "$stage_settings"
  skills_modified=false
  settings_modified=false

  if [ "${#pending_updates[@]}" -gt 0 ]; then
    for entry in "${pending_updates[@]}"; do
      IFS="$us" read -r name repo commit kind new <<<"$entry"
      tmp="$stage_dir/next"
      if [ "$kind" = skills ] || [ "$kind" = skill_assets ]; then
        target="$stage_skills"
        awk -v sec="$kind" -v n="$name" -v c="$new" '
          /^\[/ { cur = ($0 == "[" sec "." n "]") }
          cur && /^commit = / { $0 = "commit = \"" c "\"" }
          { print }
        ' "$target" >"$tmp"
        cmp -s "$tmp" "$target" && { echo "書き換えられない: $name" >&2; exit 1; }
        mv "$tmp" "$target"
        skills_modified=true
      else
        target="$stage_settings"
        marketplace_changed=true
        # jqで書き直すと書式と行末が変わるので、そのマーケットプレイスのrefの行にある古いハッシュだけを置き換える
        awk -v key="^[ \t]*\"$name\"[ \t]*:" -v o="$commit" -v c="$new" '
          $0 ~ key { cur = 1 }
          cur && /"ref"/ && index($0, o) { sub(o, c); cur = 0 }
          { print }
        ' "$target" >"$tmp"
        cmp -s "$tmp" "$target" && { echo "書き換えられない: $name" >&2; exit 1; }
        mv "$tmp" "$target"
        settings_modified=true
      fi
    done
  fi

  if [ "${#source_order[@]}" -gt 0 ]; then
    for src in "${source_order[@]}"; do
      [ -n "${source_changed[$src]:-}" ] || continue
      [ "${src_track[$src]}" = "tag" ] || continue
      repo="${src_repo[$src]}"
      new_tag="${latest_tag[$repo]:-}"
      old_tag="${src_tag[$src]:-}"
      [ -n "$new_tag" ] && [ "$new_tag" != "$old_tag" ] || continue
      tmp="$stage_dir/next"
      awk -v n="$src" -v t="$new_tag" '
        /^\[/ { cur = ($0 == "[skill_sources." n "]") }
        cur && /^tag = / { $0 = "tag = \"" t "\"" }
        { print }
      ' "$stage_skills" >"$tmp"
      cmp -s "$tmp" "$stage_skills" && { echo "書き換えられない: $src" >&2; exit 1; }
      mv "$tmp" "$stage_skills"
      skills_modified=true
    done
  fi

  if $skills_modified; then
    cat "$stage_skills" >"$skills"
  fi
  if $settings_modified; then
    cat "$stage_settings" >"$settings"
  fi
fi

if [ "$changed" -eq 0 ]; then
  echo "すべて最新です"
elif $dry_run; then
  echo "${changed}件に新しいコミットがあります"
else
  echo "${changed}件を書き換えました。中身を確かめてからchezmoi applyで反映します"
  if $marketplace_changed; then
    echo "マーケットプレイスのプラグインは、反映した後にdocs/claude.mdの｢プラグイン｣の手順で入れ替えます"
  fi
fi
