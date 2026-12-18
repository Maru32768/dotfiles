#!/bin/bash
# 環境を作らずにできる検査をまとめて実行する。手元でも CI でも同じものが動く。
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"
cd "$root" || exit 1

# CI 専用のツール。普段の環境には入れないので mise.lock には載せない
GITLEAKS_VERSION="8.30.1"
ACTIONLINT_VERSION="1.7.12"

failures=0
section() {
  printf '\n==> %s\n' "$1"
  shift
  if ! "$@"; then
    printf 'FAIL 上の検査\n'
    failures=$((failures + 1))
  fi
}

# 追跡前の新しいファイルも対象にし、削除済みのものは除く
repo_files() {
  git ls-files -co --exclude-standard "$@" | while IFS= read -r file; do
    [ -e "$file" ] && printf '%s\n' "$file"
  done
}

run_shellcheck() {
  {
    repo_files '*.sh'
    repo_files 'home/dot_local/bin/executable_jigu' 'home/dot_local/bin/executable_sync-claude-profiles' 'home/dot_config/git/hooks/*'
  } | xargs shellcheck -s bash
}

run_go() {
  (cd home/.hooks-src/block-signing-bypass && go vet ./... && go test ./...)
  (cd home/.hooks-src/ja-style && go vet ./... && go test ./...)
  (cd home/.hooks-src/ensure-command-timeout && go vet ./... && go test ./...)
  (cd home/.hooks-src/jigu-guard && go vet ./... && go test ./...)
}

run_jigu() {
  (cd home/.jigu-src && npm ci --no-audit --no-fund && npm run check && npm run build && JIGU_TEST_ENTRY=dist/jigu.mjs npm test)
}

section "shellcheck" run_shellcheck
section "フックのテスト" run_go
section "op-run のテスト" bash tests/ci/op-run-test.sh
section "setup-credentials のテスト" bash tests/ci/setup-credentials-test.sh
section "グローバルGitフックのテスト" bash tests/ci/git-hooks-test.sh
section "split-pdf のテスト" bash tests/ci/split-pdf-test.sh
section "usage-log のテスト" bash tests/ci/usage-log-test.sh
section "split-pr-stackのテスト" bash tests/ci/split-pr-stack-test.sh
section "review-loopの記録のテスト" bash tests/ci/review-evidence-test.sh
section "mutate.shのテスト" bash tests/ci/mutate-test.sh
section "check-tier0-guards.shのテスト" bash tests/ci/check-tier0-guards-test.sh
section "jiguの検査とテスト" run_jigu
section "docs-redesignのスクリプトのテスト" bash tests/ci/docs-redesign-test.sh
section "docs-overviewのスクリプトのテスト" bash tests/ci/docs-overview-test.sh
section "update-skillsのテスト" bash tests/ci/update-skills-test.sh
section "update-t3-codeのテスト" bash tests/ci/update-t3-code-test.sh
section "Claudeプロファイル同期のテスト" bash tests/ci/claude-profiles-test.sh
section "不変条件" bash tests/ci/invariants.sh
section "chezmoi のレンダリング" bash tests/ci/render.sh
section "秘密情報の検出 (履歴すべて)" mise exec "gitleaks@$GITLEAKS_VERSION" -- gitleaks git --redact --no-banner .
section "workflow の検査" mise exec "aqua:rhysd/actionlint@$ACTIONLINT_VERSION" -- actionlint

if [ "$failures" -gt 0 ]; then
  printf '\n%s 件の検査が失敗しました\n' "$failures"
  exit 1
fi
printf '\nすべての検査に通りました\n'
