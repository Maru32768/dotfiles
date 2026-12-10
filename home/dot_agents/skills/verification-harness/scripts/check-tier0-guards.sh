#!/bin/bash
# Fails when the change since <base> adds a known way of making tests pass without fixing the code:
#   1. snapshot auto-update flags (--updateSnapshot, -u after jest/vitest, insta accept) in scripts and configs
#   2. fixed sleeps (waitForTimeout() in test files) or retry flags (--retries=N, --retries N) in test files and scripts
#   3. more lint or type suppressions (eslint-disable, #[allow(, @ts-ignore, # type: ignore, as any) added than removed
#
# usage: check-tier0-guards.sh <base>   (or JIGU_BASE_SHA=<base>; in .jigu/gates.json pass "{base_sha}")
#
# Reads the diff of the worktree (commits, staged and unstaged changes) against <base> and the untracked files that
# are not ignored. Comment lines do not count for 1 and 2, and printf lines in test files (fixtures) count for none.
# Exits 0 when clean, 1 with one line per finding, 2 on a usage error or when git or awk fails.
set -uo pipefail

die() { printf 'check-tier0-guards.sh: %s\n' "$1" >&2; exit 2; }
base=${1:-${JIGU_BASE_SHA:-}}
[ -n "$base" ] || die "usage: check-tier0-guards.sh <base> (or set JIGU_BASE_SHA)"
top=$(git rev-parse --show-toplevel 2>/dev/null) || die "not inside a git worktree"
git -C "$top" rev-parse --verify --quiet "$base^{commit}" > /dev/null || die "unknown base commit: $base"

# One "<+|-><TAB><path><TAB><line>" per added or removed line; untracked files count as all added.
changes() {
  git -C "$top" -c core.quotePath=false diff --no-ext-diff --no-color --no-renames -U0 "$base" -- || return
  git -C "$top" ls-files --others --exclude-standard -z | while IFS= read -r -d '' f; do
    if [ ! -f "$top/$f" ] || ! grep -Iq . "$top/$f" 2> /dev/null; then continue; fi
    printf 'diff --git a/%s b/%s\n+++ b/%s\n@@\n' "$f" "$f" "$f"
    # awk, not sed: sed leaves a last line without a newline glued to the next file's header.
    awk '{ print "+" $0 }' "$top/$f" || exit
  done
}

diff_out=$(changes) || die "cannot read the changes against $base (git or awk failed)"
findings=$(awk -v self="check-tier0-guards.sh" '
  function base(p) { sub(/.*\//, "", p); return p }
  function is_test(p) { return p ~ /(^|\/)(tests?|__tests__|e2e|spec)\// || p ~ /[._-](test|spec)\.[^\/]+$/ || base(p) ~ /^test_.*\.py$/ }
  function is_script(p) {
    return base(p) ~ /^(package\.json|Makefile|justfile|Justfile|mise\.toml|Taskfile\.ya?ml|tox\.ini|noxfile\.py)$/ ||
      p ~ /\.(sh|bash|mk)$/ || p ~ /(^|\/)scripts\// || p ~ /^\.github\/workflows\// || p ~ /^\.jigu\/gates\.json$/
  }
  /^diff --git / { hdr = 1; path = old = ""; next }
  # git ends ---/+++ names that contain a space with a tab.
  hdr && /^--- / { old = substr($0, 5); sub(/\t.*$/, "", old); sub(/^a\//, "", old); next }
  hdr && /^\+\+\+ / { path = substr($0, 5); sub(/\t.*$/, "", path); sub(/^b\//, "", path); if (path == "/dev/null") path = old; next }
  /^@@/ { hdr = 0; next }
  hdr || path == "" || base(path) == self || path ~ /\.md$/ { next }
  /^[+-]/ {
    sign = substr($0, 1, 1); line = substr($0, 2)
    if (is_test(path) && line ~ /^[ \t]*printf[ \t]/) next
    # Suppressions are comments themselves (// @ts-ignore, # type: ignore), so only checks 1 and 2 skip comment lines.
    comment = line ~ /^[ \t]*(\/\/|#($|[^[]))/
    if (sign == "+" && !comment && is_script(path) &&
        (line ~ /--update-?[sS]napshots?/ || line ~ /--snapshot-update/ || line ~ /insta (accept|review)/ ||
         line ~ /(jest|vitest)[^;&|]*[ \t]-u([^A-Za-z0-9_-]|$)/))
      printf "%s: snapshot auto-update flag added: %s\n  Fix: remove the flag; fix the regression, or ask a human to approve the new baseline.\n", path, line
    if (sign == "+" && !comment && ((is_test(path) && line ~ /waitForTimeout\(/) ||
        ((is_test(path) || is_script(path)) && line ~ /--retries(=|[ \t]+[0-9])/)))
      printf "%s: fixed sleep or retry added: %s\n  Fix: wait for an observable state, inject a deterministic clock, or quarantine the flaky test.\n", path, line
    if (line ~ /eslint-disable|#\[allow\(|@ts-ignore|# *type: *ignore|[^A-Za-z_]as any([^A-Za-z_]|$)/) {
      if (sign == "+") { added++; where = where "  " path ": " line "\n" } else removed++
    }
  }
  END {
    if (added > removed)
      printf "lint or type suppressions grew by %d:\n%s  Fix: satisfy the type or lint rule instead of suppressing it.\n", added - removed, where
  }
' <<< "$diff_out") || die "awk failed"
[ -z "$findings" ] && exit 0
printf '%s\n' "$findings"
exit 1
