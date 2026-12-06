#!/bin/bash
# home/.chezmoidata/t3code.tomlで固定したT3 Code CLIのバージョンを、上流の最新の安定版リリースに上げる。
#
#   provision/update-t3-code.sh            最新の安定版リリースに書き換える
#   provision/update-t3-code.sh --dry-run  書き換えずに、新しいリリースがあるかを表示する
set -euo pipefail

home="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/home"
file="$home/.chezmoidata/t3code.toml"
repo="pingdotgg/t3code"
dry_run=false

case "${1:-}" in
  "") ;;
  --dry-run) dry_run=true ;;
  *) echo "不明な引数: $1" >&2; exit 2 ;;
esac
if [ "$#" -gt 1 ]; then
  echo "引数が多すぎます" >&2
  exit 2
fi

current="$(awk '
  /^\[t3code\]/ { in_sec = 1; next }
  /^\[/ { in_sec = 0 }
  in_sec && /^version = / { v = $3; gsub(/"/, "", v); print v; exit }
' "$file")"
if ! grep -qxE '[0-9]+\.[0-9]+\.[0-9]+' <<<"$current"; then
  echo "現在のバージョンが読めません: $file" >&2
  exit 1
fi

# releases/latestはGitHub APIの回数制限を受けず、安定版リリースだけを指す
latest_json="$(curl -fsSL -H 'Accept: application/json' "https://github.com/${repo}/releases/latest")"
tag="$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' <<<"$latest_json" | head -n 1)"
latest="${tag#v}"
if [ -z "$tag" ] || ! grep -qxE '[0-9]+\.[0-9]+\.[0-9]+' <<<"$latest"; then
  echo "最新リリースが取得できません: ${tag:-(空)}" >&2
  exit 1
fi

if [ "$latest" = "$current" ]; then
  echo "T3 Codeは最新です (${current})"
  exit 0
fi

printf 't3code: https://github.com/%s/compare/v%s...v%s\n' "$repo" "$current" "$latest"
printf 'release: https://github.com/%s/releases/tag/v%s\n' "$repo" "$latest"

if $dry_run; then
  echo "新しいリリースがあります (${current} -> ${latest})"
  exit 0
fi

tmp="$(mktemp)"
awk -v v="$latest" '
  /^\[t3code\]/ { in_sec = 1 }
  /^\[/ && !/^\[t3code\]/ { in_sec = 0 }
  in_sec && /^version = / { $0 = "version = \"" v "\"" }
  { print }
' "$file" >"$tmp"
if cmp -s "$tmp" "$file"; then
  rm -f "$tmp"
  echo "書き換えられません: $file" >&2
  exit 1
fi
cat "$tmp" >"$file"
rm -f "$tmp"

echo "T3 Codeの固定を ${current} から ${latest} に書き換えました。変更を確認してから chezmoi apply で反映します"
