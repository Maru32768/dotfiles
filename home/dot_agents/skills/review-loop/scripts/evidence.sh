#!/bin/bash
# Record checks and mutation experiments against the content of the current git worktree, so a report claims
# only what passed on the tree it reports.
#
# usage: evidence.sh <evidence.tsv> run <label> -- <command...>
#        evidence.sh <evidence.tsv> mutate <patch> -- <command...>
#        evidence.sh <evidence.tsv> check <label>...
#        evidence.sh <evidence.tsv> table
#
# One line per record: <UTC time>\t<run|mutate>\t<label>\t<result>\t<fingerprint>\t<command>. The command is quoted
# with printf %q, so the shell reads it back as the same arguments, tabs and newlines included. The fingerprint is
# the tree id of the worktree as it is (tracked files and untracked files that are not ignored), so it is the same
# before and after committing the same content. It misses changes inside nested repositories and submodules (only
# the commit they have checked out counts), and changes to files marked skip-worktree or assume-unchanged.
#
# run     Runs the command, records its exit code with the fingerprint from before it ran, and exits with that code.
#         When the worktree is different after the command (it rewrote files, or something else switched the tree
#         under it), the fingerprint is recorded as <before>><after>, which no worktree has, so check reports STALE
#         even after the tree is put back. When the fingerprint cannot be computed after the command, <after> is
#         the word unknown.
# check   Prints OK, MISSING, FAILED or STALE for the latest run of each label. Exits 0 only when all are OK.
#         An OK label whose same command failed earlier on the same fingerprint also gets a warning on stderr:
#         nothing changed between the failure and the pass, so the pass alone does not say what was wrong.
# table   Prints the latest runs on the current fingerprint as a Markdown table. Exits 1 when there are none.
# mutate  Runs ../../verification-harness/scripts/mutate.sh --log <evidence.tsv> <patch> -- <command...>, which
#         records in this file; its header has the results and exit codes.
# Exits 2 without running anything on a usage error or an <evidence.tsv> inside the worktree that is not ignored
# (every record would change the fingerprint). Also exits 2 when the record cannot be written: before running when
# the file is not writable, after running when the write fails.
set -uo pipefail

die() { printf 'evidence.sh: %s\n' "$1" >&2; exit 2; }
[ $# -ge 2 ] || die "usage: evidence.sh <evidence.tsv> run <label> -- <command...> | mutate <patch> -- <command...> | check <label>... | table"
file=$1 sub=$2
shift 2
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

clean() { [ -z "$(git -C "$top" status --porcelain --untracked-files=normal)" ]; }

record() {
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" "$4" "$cmd" >> "$file" ||
    die "cannot write the record to $file"
}

# Prints "<result>\t<fingerprint>\t<command>" of the latest run of the label, or nothing.
latest() {
  L=$1 awk -F'\t' '$2 == "run" && ($3 "") == (ENVIRON["L"] "") { r = $4 "\t" $5 "\t" $6 } END { if (r != "") print r }' "$src"
}

labels() { awk -F'\t' '$2 == "run" && $3 != "baseline" && !seen[$3]++ { print $3 }' "$src"; }

parse_command() {
  [ "${1:-}" = "--" ] && [ $# -ge 2 ] || die "$sub needs -- <command...>"
  shift
  command=("$@")
  printf -v cmd '%q ' "$@"
  cmd=${cmd% }
}

run_cmd() {
  local label=$1 before after rc
  valid_label "$label"
  [ "$label" != baseline ] || die "the label baseline is kept for mutate"
  shift
  parse_command "$@"
  mkdir -p "$(dirname -- "$file")" || die "cannot create the directory of $file"
  guard_file
  : >> "$file" 2> /dev/null || die "cannot write the record to $file"
  before=$(fingerprint) || die "cannot compute the fingerprint"
  (command -- "${command[@]}")
  rc=$?
  after=$(fingerprint) || after=unknown
  if [ "$after" != "$before" ]; then
    printf 'evidence.sh: the worktree changed while %s ran, or its fingerprint cannot be computed now; check will not report it OK until it runs again\n' "$label" >&2
    before="$before>$after"
  fi
  record run "$label" "$rc" "$before"
  exit "$rc"
}

# Whether a run of label $1 with command $3 failed after it started on fingerprint $2. A failing run that rewrote
# files is recorded as <$2>><after>; it still counts once the files are put back and the next run passes.
failed_on() {
  L=$1 FP=$2 C=$3 awk -F'\t' '$2 == "run" && ($3 "") == (ENVIRON["L"] "") && ($6 "") == (ENVIRON["C"] "") &&
    ($4 "") != "0" && (($5 "") == (ENVIRON["FP"] "") || index($5, ENVIRON["FP"] ">") == 1) { f = 1 }
    END { exit !f }' "$src"
}

check_cmd() {
  local now label row result fp ran state status=0
  for label; do valid_label "$label"; done
  guard_file
  now=$(fingerprint) || die "cannot compute the fingerprint"
  for label; do
    row=$(latest "$label")
    IFS=$'\t' read -r result fp ran <<< "$row"
    if [ -z "$row" ]; then state=MISSING
    elif [ "$result" != 0 ]; then state=FAILED
    elif [ "$fp" != "$now" ]; then state=STALE
    else state=OK
    fi
    printf '%s %s\n' "$state" "$label"
    [ "$state" = OK ] || status=1
    if [ "$state" = OK ] && failed_on "$label" "$now" "$ran"; then
      printf 'evidence.sh: %s failed on this worktree before it passed, with the same command; write the cause in the ledger before you count the pass\n' "$label" >&2
    fi
  done
  exit "$status"
}

table_cmd() {
  local now label result fp command rows=0
  guard_file
  now=$(fingerprint) || die "cannot compute the fingerprint"
  while IFS= read -r label; do
    IFS=$'\t' read -r result fp command <<< "$(latest "$label")"
    [ "$fp" = "$now" ] || continue
    [ "$rows" -gt 0 ] || printf '| 検査 | 結果 | コマンド |\n|---|---|---|\n'
    rows=$((rows + 1))
    if [ "$result" = 0 ]; then result=成功; else result="失敗(終了コード$result)"; fi
    printf "| %s | %s | \`%s\` |\n" "${label//|/\\|}" "$result" "${command//|/\\|}"
  done < <(labels)
  [ "$rows" -gt 0 ] || { printf 'evidence.sh: no runs on the current worktree in %s\n' "$file" >&2; exit 1; }
}

src=$file
[ -f "$src" ] || src=/dev/null
case $sub in
  run) [ $# -ge 1 ] || die "run needs <label>"; run_cmd "$@" ;;
  # exec keeps the pid, so signals sent to evidence.sh reach mutate.sh's traps. $BASH, not bash, since PATH may lack it.
  mutate) exec "$BASH" "$(dirname -- "${BASH_SOURCE[0]}")/../../verification-harness/scripts/mutate.sh" --log "$file" "$@" ;;
  check) [ $# -ge 1 ] || die "check needs <label>..."; check_cmd "$@" ;;
  table) [ $# -eq 0 ] || die "table takes no arguments"; table_cmd ;;
  *) die "unknown subcommand: $sub" ;;
esac
