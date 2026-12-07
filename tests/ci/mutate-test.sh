#!/bin/bash
# verification-harnessのmutate.shを、記録なしで単独で呼ぶ場合と、戻した後のビルドが失敗する場合について試す。
# evidence.sh経由の呼び方はreview-evidence-test.shが試す
# shellcheck disable=SC2016
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
mutate="$root/home/dot_agents/skills/verification-harness/scripts/mutate.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failures=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }
equals() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1"; printf '  want: %s\n  got:  %s\n' "$3" "$2"; fi; }

repo="$work/repo"
git init -q -b main "$repo"
git -C "$repo" config user.name test
git -C "$repo" config user.email test@example.com
printf 'add() { echo $(($1 + $2)); }\nmul() { echo $(($1 * $2)); }\n' > "$repo/app.sh"
printf '. ./app.sh\n[ "$(add 2 3)" = 5 ]\n' > "$repo/test.sh"
printf 'build/\n' > "$repo/.gitignore"
git -C "$repo" add -A && git -C "$repo" commit -q -m base
for spec in 'kill:s/\$1 + \$2/$1 - $2/' 'survive:s/\$1 \* \$2/$1 + $2/'; do
  sed "${spec#*:}" "$repo/app.sh" > "$work/app.mut"
  diff -u --label a/app.sh --label b/app.sh "$repo/app.sh" "$work/app.mut" > "$work/${spec%%:*}.patch"
done
m() { (cd "$repo" && bash "$mutate" "$@"); }
clean() { [ -z "$(git -C "$repo" status --porcelain)" ]; }

equals "記録なしでも、テストが落ちる変異はKilledで0" "$(m "$work/kill.patch" -- sh test.sh; echo "rc=$?")" "Killed kill.patch
rc=0"
equals "記録なしでも、テストが気づかない変異はSurvivedで1" "$(m "$work/survive.patch" -- sh test.sh; echo "rc=$?")" "Survived survive.patch
rc=1"
if clean; then pass "記録なしで回した後、作業ツリーがきれい"; else fail "記録なしで回した後、作業ツリーがきれい"; fi
equals "記録なしでも、基準の実行が落ちるとInvalidで4" "$(m "$work/kill.patch" -- false 2>/dev/null; echo "rc=$?")" "Invalid kill.patch
rc=4"
m "$work/kill.patch" -- > /dev/null 2>&1
equals "コマンドが無いと2" "$?" "2"

log="$work/log.tsv"
# 変異を当てている間と、戻した後だけ失敗するビルド。戻した後の成果物に変異が残るかもしれないので、結果を確定しない
MUTATE_BUILD='mkdir -p build; [ ! -e build/mutated ] || { rm -f build/mutated; exit 1; }; ! grep -q "1 - " app.sh || touch build/mutated' \
  m --log "$log" "$work/kill.patch" -- sh test.sh > /dev/null 2> "$work/rebuild.err"
rc=$?
equals "戻した後のビルドが失敗すると、5で終わる" "$rc" "5"
if ! grep -q '	mutate	' "$log" && grep -q 'MUTATE_BUILD fails' "$work/rebuild.err"; then
  pass "戻した後のビルドが失敗すると、変異の結果を記録しない"
else
  fail "戻した後のビルドが失敗すると、変異の結果を記録しない"
fi
if clean; then pass "戻した後のビルドが失敗しても、作業ツリーは戻っている"; else fail "戻した後のビルドが失敗しても、作業ツリーは戻っている"; fi

if [ "$failures" -gt 0 ]; then
  printf '%s件が失敗\n' "$failures"
  exit 1
fi
