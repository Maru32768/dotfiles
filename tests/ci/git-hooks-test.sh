#!/bin/bash
# グローバルGitフック(pre-push / pre-commit)の業務PC境界遮断とレビューログ混入防止を確かめる。
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

hooks_dir="$work/hooks"
mkdir -p "$hooks_dir"
cp "$root/home/dot_config/git/hooks/executable_pre-push" "$hooks_dir/pre-push"
cp "$root/home/dot_config/git/hooks/executable_pre-commit" "$hooks_dir/pre-commit"
cp "$root/home/dot_config/git/hooks/executable_chain-local" "$hooks_dir/chain-local"
chmod +x "$hooks_dir/pre-push" "$hooks_dir/pre-commit" "$hooks_dir/chain-local"

pre_push="$hooks_dir/pre-push"
pre_commit="$hooks_dir/pre-commit"
fake_home="$work/fake-home"
mkdir -p "$fake_home"

failures=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }

make_repo() {
  local dir="$1" remote_url="$2"
  mkdir -p "$dir"
  git -C "$dir" init -q
  git -C "$dir" config user.name "Test"
  git -C "$dir" config user.email "test@example.com"
  git -C "$dir" config commit.gpgsign false
  git -C "$dir" remote add origin "$remote_url"
}

scope_work="$work/scope-work"
scope_personal="$work/scope-personal"
printf 'work\n' > "$scope_work"
printf 'personal\n' > "$scope_personal"

# --- pre-push: work scope blocks personal GitHub and no_push ---
repo_dot="$work/dotfiles-work"
make_repo "$repo_dot" "git@github.com:Maru32768/dotfiles.git"
if (cd "$repo_dot" && HOME="$fake_home" DOTFILES_SCOPE_FILE="$scope_work" bash "$pre_push" origin "git@github.com:Maru32768/dotfiles.git" </dev/null >/dev/null 2>&1); then
  fail "work: 個人GitHubへのpushを止めない"
else
  pass "work: 個人GitHubへのpushを止める"
fi

git -C "$repo_dot" remote set-url --push origin no_push
if (cd "$repo_dot" && HOME="$fake_home" DOTFILES_SCOPE_FILE="$scope_work" bash "$pre_push" origin "no_push" </dev/null >/dev/null 2>&1); then
  fail "work: pushurl=no_pushを止めない"
else
  pass "work: pushurl=no_pushを止める"
fi

repo_corp="$work/corp-repo"
make_repo "$repo_corp" "git@corp.example.com:team/app.git"
if (cd "$repo_corp" && HOME="$fake_home" DOTFILES_SCOPE_FILE="$scope_work" bash "$pre_push" origin "git@corp.example.com:team/app.git" </dev/null >/dev/null 2>&1); then
  pass "work: 社内リモートへのpushは通す"
else
  fail "work: 社内リモートへのpushを誤って止めた"
fi

# Missing scope file must fail closed when pushing to personal GitHub.
if (cd "$repo_dot" && HOME="$fake_home" DOTFILES_SCOPE_FILE="$work/missing-scope" bash "$pre_push" origin "git@github.com:Maru32768/dotfiles.git" </dev/null >/dev/null 2>&1); then
  fail "scope欠落: 個人GitHubへのpushをfail-closedで止めない"
else
  pass "scope欠落: 個人GitHubへのpushをfail-closedで止める"
fi

# Multiple push URLs on one remote: $2 destination personal URL must still be blocked even when first URL is corp.
git -C "$repo_corp" remote set-url --add --push origin "git@github.com:Maru32768/dotfiles.git"
if (cd "$repo_corp" && HOME="$fake_home" DOTFILES_SCOPE_FILE="$scope_work" bash "$pre_push" origin "git@github.com:Maru32768/dotfiles.git" </dev/null >/dev/null 2>&1); then
  fail "複数pushurl: 2番目の個人GitHub宛てpushを止めない"
else
  pass "複数pushurl: 2番目の個人GitHub宛てpushを止める"
fi

# --- pre-push: harness-ledger rejects work-scoped jsonl records even when removed in HEAD commit ---
repo_ledger="$work/harness-ledger"
make_repo "$repo_ledger" "git@github.com:Maru32768/harness-ledger.git"
printf '{"id":"1","scope":"work","summary":"leak"}\n' > "$repo_ledger/findings.jsonl"
git -C "$repo_ledger" add findings.jsonl
git -C "$repo_ledger" commit -q -m "add leaked row"
printf '{"id":"2","scope":"personal","summary":"ok"}\n' > "$repo_ledger/findings.jsonl"
git -C "$repo_ledger" add findings.jsonl
git -C "$repo_ledger" commit -q -m "overwrite leaked row"
head_sha="$(git -C "$repo_ledger" rev-parse HEAD)"
zero_sha="0000000000000000000000000000000000000000"
if (cd "$repo_ledger" && HOME="$fake_home" DOTFILES_SCOPE_FILE="$scope_personal" printf 'refs/heads/main %s refs/heads/main %s\n' "$head_sha" "$zero_sha" | bash "$pre_push" origin "git@github.com:Maru32768/harness-ledger.git" >/dev/null 2>&1); then
  fail "harness-ledger: 途中コミットにscope=workを含むpushを止めない"
else
  pass "harness-ledger: 途中コミットにscope=workを含むpushを止める"
fi

# --- pre-commit: blocks docs/review-* and findings.tsv in project repos (including rename and non-ASCII) ---
repo_proj="$work/project-repo"
make_repo "$repo_proj" "git@github.com:Maru32768/lattice.git"
mkdir -p "$repo_proj/docs/review-2026-12-foo" "$repo_proj/docs/design-review"
printf 'a\tb\n' > "$repo_proj/docs/review-2026-12-foo/findings.tsv"
git -C "$repo_proj" add docs/review-2026-12-foo/findings.tsv
if (cd "$repo_proj" && bash "$pre_commit" >/dev/null 2>&1); then
  fail "pre-commit: docs/review-*/findings.tsvのコミットを止めない"
else
  pass "pre-commit: docs/review-*/findings.tsvのコミットを止める"
fi

git -C "$repo_proj" reset -q
rm -f "$repo_proj/docs/review-2026-12-foo/findings.tsv"
printf '# spec\n' > "$repo_proj/docs/design-review/01-spec.md"
git -C "$repo_proj" add docs/design-review/01-spec.md
if (cd "$repo_proj" && bash "$pre_commit" >/dev/null 2>&1); then
  pass "pre-commit: docs/design-review/の通常の仕様書は通す"
else
  fail "pre-commit: docs/design-review/の通常の仕様書を誤って止めた"
fi

git -C "$repo_proj" commit -q -m "add spec"
git -C "$repo_proj" mv docs/design-review/01-spec.md "docs/review-2026-12-foo/日本語.md"
if (cd "$repo_proj" && bash "$pre_commit" >/dev/null 2>&1); then
  fail "pre-commit: docs/review-*配下へのrename(非ASCII名)を止めない"
else
  pass "pre-commit: docs/review-*配下へのrename(非ASCII名)を止める"
fi

# --- pre-commit: chain-local forwards to repo-local .git/hooks/pre-commit ---
repo_chain="$work/chain-repo"
make_repo "$repo_chain" "git@github.com:Maru32768/marulabs-knowledge.git"
cat > "$repo_chain/.git/hooks/pre-commit" <<'EOF'
#!/usr/bin/env bash
if git diff --cached --name-only | grep -qx 'blocked.txt'; then
  echo "local pre-commit blocked" >&2
  exit 1
fi
exit 0
EOF
chmod +x "$repo_chain/.git/hooks/pre-commit"
printf 'ok\n' > "$repo_chain/ok.txt"
git -C "$repo_chain" add ok.txt
if (cd "$repo_chain" && bash "$pre_commit" >/dev/null 2>&1); then
  pass "pre-commit: chain-local経由のローカルフック(許可)が通る"
else
  fail "pre-commit: chain-local経由のローカルフック(許可)が誤って失敗した"
fi
printf 'bad\n' > "$repo_chain/blocked.txt"
git -C "$repo_chain" add blocked.txt
if (cd "$repo_chain" && bash "$pre_commit" >/dev/null 2>&1); then
  fail "pre-commit: chain-local経由のローカルフック(拒否)が止めない"
else
  pass "pre-commit: chain-local経由のローカルフック(拒否)が止める"
fi

if [ "$failures" -gt 0 ]; then
  printf '\n%s件の問題があります\n' "$failures"
  exit 1
fi
