#!/bin/bash
# Applies one mutation patch to a clean git worktree, runs a test command on the mutant, and puts the worktree back.
#
# usage: mutate.sh [--log <mutations.tsv>] <patch> -- <command...>
#
# Runs the command unmutated (the baseline), applies the patch, runs $MUTATE_BUILD with bash -c when it is set, runs
# the command (under `timeout $MUTATE_TIMEOUT` when it is set), reverts with git apply -R, runs $MUTATE_BUILD once more
# so no build output keeps the mutant, and checks that the worktree is back where it started. The baseline also runs
# $MUTATE_BUILD and the timeout. Prints "<result> <patch name>" and exits with the result's code.
#
# --log   Appends records in the format of review-loop's evidence.sh (evidence.sh mutate delegates here with it):
#         <UTC time>\t<run|mutate>\t<label>\t<result>\t<fingerprint>\t<command>. A passing baseline is recorded as a
#         run labelled baseline whose command column is the key: the command with the working directory,
#         $MUTATE_BUILD and $MUTATE_TIMEOUT in front. The baseline is skipped when the latest baseline row with the
#         same fingerprint and key passed. Without --log nothing is recorded and the baseline always runs.
#
# The fingerprint is the tree id of the worktree as it is (tracked files and untracked files that are not ignored).
# Exits 0 Killed, 1 Survived, 3 Timeout, 4 Invalid (the baseline fails, the patch does not apply, the mutant does not
# build, or the mutant run exits 126 or 127 because the command cannot run; 128 and above count as Killed), 5 when the
# worktree did not come back or $MUTATE_BUILD fails after the revert (nothing is recorded or cleaned up), and 130 when
# HUP, INT or TERM arrives from just before the patch is applied until the worktree is rebuilt and checked after the
# revert: it waits for the running command (or lets git apply finish), reverts the patch if it is applied, runs
# $MUTATE_BUILD, checks the worktree as above, and records nothing.
# Exits 2 without running anything on a usage error, a dirty worktree, $MUTATE_TIMEOUT without a timeout command, or
# a log inside the worktree that is not ignored (every record would change the fingerprint). Also exits 2 when the
# record cannot be written: before running when the file is not writable, after running when the write fails.
#
# Until the timeout check it runs only git, basename, dirname and bash builtins, so evidence.sh's tests can
# run it with a PATH that has no timeout and no bash.
set -uo pipefail

die() { printf 'mutate.sh: %s\n' "$1" >&2; exit 2; }
usage="usage: mutate.sh [--log <mutations.tsv>] <patch> -- <command...>"
file=
if [ "${1:-}" = --log ]; then
  [ $# -ge 2 ] || die "$usage"
  file=$2
  shift 2
fi
[ $# -ge 1 ] || die "$usage"
top=$(git rev-parse --show-toplevel 2>/dev/null) || die "not inside a git worktree"
index=$(git rev-parse --path-format=absolute --git-path index) || die "cannot find the index"

valid_label() {
  case $1 in '' | *$'\t'* | *$'\n'*) die "a label must be non-empty and have no tab or newline" ;; esac
}

guard_file() {
  local dir
  dir=$(dirname -- "$file")
  if [ "$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null)" = "$top" ] &&
    ! git -C "$dir" check-ignore -q -- "$(basename -- "$file")"; then
    die "$file is inside the worktree and not ignored; keep it outside or ignore it"
  fi
}

# Starts from a copy of the real index so tracked files that match .gitignore stay in, and the stat cache keeps it fast.
# The copy keeps the index's mtime: git rereads a file whose mtime is not older than the index, and a newer index
# would make it trust the stat cache for a same-size edit made in the second the real index was written.
fingerprint() {
  local tmp rc
  tmp=$(mktemp -d) || return
  [ ! -f "$index" ] || cp -p "$index" "$tmp/index"
  GIT_INDEX_FILE="$tmp/index" git -C "$top" -c advice.addEmbeddedRepo=false add -A &&
    GIT_INDEX_FILE="$tmp/index" git -C "$top" write-tree
  rc=$?
  rm -rf "$tmp"
  return "$rc"
}

# A failing git status prints nothing, so its exit code is checked before the empty output can mean clean.
clean() {
  local st
  st=$(git -C "$top" status --porcelain --untracked-files=normal) && [ -z "$st" ]
}

record() {
  [ -n "$file" ] || return 0
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" "$4" "$cmd" >> "$file" ||
    die "cannot write the record to $file"
}

build() { [ -z "${MUTATE_BUILD:-}" ] || bash -c "$MUTATE_BUILD"; }

target() {
  if [ -n "${MUTATE_TIMEOUT:-}" ]; then timeout "$MUTATE_TIMEOUT" "${command[@]}"; else (command -- "${command[@]}"); fi
}

intact() {
  [ "$(fingerprint)" = "$before" ] && clean && return 0
  {
    printf '!!! mutate.sh: the worktree did not come back after %s\n' "$1"
    printf '!!! Nothing was cleaned up or recorded. Inspect it before you do anything else:\n'
    git -C "$top" status --short --untracked-files=normal
  } >&2
  exit 5
}

invalid() {
  printf 'mutate.sh: Invalid: %s\n' "$1" >&2
  record mutate "$name" Invalid "$before"
  printf 'Invalid %s\n' "$name"
  exit 4
}

# Whether the patch is applied is kept in $applied, not guessed with git apply --check: when the patch's lines and
# context also appear elsewhere in the file, the patch applies both forward and in reverse in either state. git apply
# runs with HUP, INT and TERM ignored so a signal cannot stop it halfway; a signal that arrives meanwhile is held in
# $pending and handled once $applied is right.
apply_patch() { (trap '' HUP INT TERM; exec git -C "$top" apply "$@" -- "$patch"); }

revert() {
  [ -n "$applied" ] || return 0
  apply_patch -R
  applied=
}

# Rebuilds before the check, since the build can leave files of its own. A failed rebuild may leave the mutant in
# build outputs, so the result is not trusted.
rebuild_and_check() {
  local built=0
  build || built=$?
  intact "reverting $name"
  [ "$built" -eq 0 ] && return 0
  printf '!!! mutate.sh: MUTATE_BUILD fails (exit %s) after reverting %s; build outputs may still hold the mutant. Nothing was recorded.\n' "$built" "$name" >&2
  exit 5
}

on_signal() {
  trap '' HUP INT TERM
  revert
  rebuild_and_check
  exit 130
}

# shellcheck disable=SC2329 # called through guarded
apply_forward() { apply_patch && applied=1; }

# Runs "$@" (apply_forward or revert) while holding signals, then handles one that arrived.
guarded() {
  pending=
  trap 'pending=1' HUP INT TERM
  "$@"
  local rc=$?
  trap on_signal HUP INT TERM
  [ -z "$pending" ] || on_signal
  return "$rc"
}

patch=$1
name=$(basename -- "$patch")
valid_label "$name"
shift
[ "${1:-}" = "--" ] && [ $# -ge 2 ] || die "$usage"
shift
command=("$@")
printf -v cmd '%q ' "$@"
cmd=${cmd% }
[ -z "${MUTATE_TIMEOUT:-}" ] || command -v timeout > /dev/null || die "MUTATE_TIMEOUT is set but there is no timeout command"
[ -f "$patch" ] || die "no such patch: $patch"
# git apply skips paths outside the current directory, so it always runs from the top with an absolute path.
patch="$(cd "$(dirname -- "$patch")" && pwd)/$name"
src=/dev/null
if [ -n "$file" ]; then
  mkdir -p "$(dirname -- "$file")" || die "cannot create the directory of $file"
  guard_file
  : >> "$file" 2> /dev/null || die "cannot write the record to $file"
  src=$file
fi
clean || die "the worktree has uncommitted changes or untracked files; commit them first so the revert can be checked"
before=$(fingerprint) || die "cannot compute the fingerprint"
printf -v key 'PWD=%q MUTATE_BUILD=%q MUTATE_TIMEOUT=%q %s' "$PWD" "${MUTATE_BUILD:-}" "${MUTATE_TIMEOUT:-}" "$cmd"
if ! FP=$before KEY=$key awk -F'\t' '$2 == "run" && $3 == "baseline" && ($5 "") == (ENVIRON["FP"] "") &&
    ($6 "") == (ENVIRON["KEY"] "") { r = $4 } END { exit r != "0" }' "$src"; then
  build || { intact "the baseline build"; invalid "MUTATE_BUILD fails before mutating"; }
  target
  rc=$?
  intact "the baseline"
  [ "$rc" -eq 0 ] || invalid "the command fails before mutating (exit $rc)"
  cmd=$key record run baseline 0 "$before"
fi
applied=
guarded apply_forward || { trap - HUP INT TERM; intact "a failed git apply"; invalid "the patch does not apply"; }
if ! build; then
  result=Invalid
else
  target
  rc=$?
  if [ "$rc" -eq 0 ]; then result=Survived
  elif [ "$rc" -eq 124 ] && [ -n "${MUTATE_TIMEOUT:-}" ]; then result=Timeout
  elif [ "$rc" -eq 126 ] || [ "$rc" -eq 127 ]; then result=Invalid
  else result=Killed
  fi
fi
guarded revert
rebuild_and_check
trap - HUP INT TERM
record mutate "$name" "$result" "$before"
printf '%s %s\n' "$result" "$name"
case $result in Killed) exit 0 ;; Survived) exit 1 ;; Timeout) exit 3 ;; *) exit 4 ;; esac
