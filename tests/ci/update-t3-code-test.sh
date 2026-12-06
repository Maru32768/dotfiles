#!/bin/bash
# provision/update-t3-code.shを、使い捨ての作業ツリーと偽のcurlで試す
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failures=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }
equals() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1"; printf '  want: %s\n  got:  %s\n' "$3" "$2"; fi; }

mkdir -p "$work/bin" "$work/tree/provision" "$work/tree/home/.chezmoidata"
cp "$root/provision/update-t3-code.sh" "$work/tree/provision/"
cat >"$work/bin/curl" <<'EOF'
#!/bin/bash
printf '%s\n' "$FAKE_CURL_BODY"
EOF
chmod +x "$work/bin/curl"

file="$work/tree/home/.chezmoidata/t3code.toml"
cat >"$file.orig" <<'EOF'
# テスト用
[t3code]
version = "0.1.13"
EOF

reset() { cp "$file.orig" "$file"; }
run_update() { PATH="$work/bin:$PATH" FAKE_CURL_BODY="$1" bash "$work/tree/provision/update-t3-code.sh" "${@:2}" 2>&1; }
changes() { diff "$file.orig" "$file" | sed -n 's/^< /- /p; s/^> /+ /p'; }

reset
out="$(run_update '{"tag_name":"v0.1.14"}' --dry-run)"
equals "--dry-runはcompareとreleaseのURLを出す" "$(grep ': https://' <<<"$out")" "t3code: https://github.com/pingdotgg/t3code/compare/v0.1.13...v0.1.14
release: https://github.com/pingdotgg/t3code/releases/tag/v0.1.14"
if cmp -s "$file" "$file.orig"; then pass "--dry-runはファイルを変えない"; else fail "--dry-runはファイルを変えない"; fi

reset
out="$(run_update '{"tag_name":"v0.1.14"}')"
equals "更新時は0で終わる" "$?" 0
equals "versionの行だけを書き換える" "$(changes)" '- version = "0.1.13"
+ version = "0.1.14"'
equals "上げた後にもう一度実行すると最新になる" "$(run_update '{"tag_name":"v0.1.14"}')" "T3 Codeは最新です (0.1.14)"

reset
run_update '{"tag_name":"v0.1.14-nightly.20261206.1"}' >/dev/null
equals "nightlyなどのプレリリースは拒否する" "$?" 1
if cmp -s "$file" "$file.orig"; then pass "プレリリース拒否時はファイルを変えない"; else fail "プレリリース拒否時はファイルを変えない"; fi

reset
run_update '{}' >/dev/null
equals "tag_nameが無い応答は失敗する" "$?" 1

reset
run_update '{"tag_name":"v0.1.14"}' --unknown >/dev/null
equals "不明な引数は失敗する" "$?" 2

if [ "$failures" -gt 0 ]; then
  printf '\n%d件の問題があります\n' "$failures"
  exit 1
fi
