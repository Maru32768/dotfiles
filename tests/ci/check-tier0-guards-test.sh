#!/bin/bash
# verification-harnessのcheck-tier0-guards.shを、使い捨てのリポジトリで試す
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
guard="$root/home/dot_agents/skills/verification-harness/scripts/check-tier0-guards.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failures=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }
# $1の説明、$2の終了コードを期待して、作業ツリーでガードを回す
expect() {
  local out rc
  out=$(cd "$repo" && bash "$guard" "$base" 2>&1)
  rc=$?
  if [ "$rc" = "$2" ]; then pass "$1"; else fail "$1"; printf '  want rc=%s got rc=%s\n%s\n' "$2" "$rc" "$out"; fi
}
reset() { git -C "$repo" reset -q --hard "$base" && git -C "$repo" clean -qfd; }

repo="$work/repo"
git init -q -b main "$repo"
git -C "$repo" config user.name test
git -C "$repo" config user.email test@example.com
mkdir -p "$repo/src" "$repo/tests"
printf '{\n  "scripts": { "test": "vitest run" }\n}\n' > "$repo/package.json"
printf '// eslint-disable-next-line no-console\nexport const a = 1;\n' > "$repo/src/a.ts"
printf 'test("a", async () => { await page.click("#go"); });\n' > "$repo/tests/a.spec.ts"
git -C "$repo" add -A && git -C "$repo" commit -q -m base
base=$(git -C "$repo" rev-parse HEAD)

expect "変更が無ければ0" 0
printf 'export const b = 2;\n' > "$repo/src/b.ts"
printf 'test("b", () => {});\n' >> "$repo/tests/a.spec.ts"
git -C "$repo" add -A && git -C "$repo" commit -q -m ok
expect "ふつうのコードとテストの追加は0" 0
reset

sed -i.bak 's/vitest run/vitest run -u/' "$repo/package.json" && rm -f "$repo/package.json.bak"
git -C "$repo" commit -q -am snap
expect "コミットしたテストのスクリプトに-uを足すと1" 1
reset
printf 'cargo insta accept\n' > "$repo/update.sh"
expect "未追跡のスクリプトにinsta acceptを足しても1" 1
reset
printf 'npx jest --updateSnapshot\n' > "$repo/run-tests.sh"
expect "--updateSnapshotを足すと1" 1
reset

printf 'test("c", async () => { await page.waitForTimeout(500); });\n' >> "$repo/tests/a.spec.ts"
expect "テストにwaitForTimeoutを足すと1" 1
reset
sed -i.bak 's/vitest run/vitest run --retries=3/' "$repo/package.json" && rm -f "$repo/package.json.bak"
expect "テストのスクリプトに--retries=を足すと1" 1
reset

printf '// @ts-ignore\nexport const c = (x as any).y;\n' > "$repo/src/c.ts"
git -C "$repo" add -A && git -C "$repo" commit -q -m suppress
expect "lintや型の抑制が増えると1" 1
reset
sed -i.bak '1d' "$repo/src/a.ts" && rm -f "$repo/src/a.ts.bak"
printf '// eslint-disable-next-line no-console\nexport const d = 1;\n' > "$repo/src/d.ts"
expect "抑制を別の場所へ移すだけなら0" 0
reset
printf 'Use // @ts-ignore sparingly.\n' > "$repo/README.md"
expect "Markdownの説明に抑制の書き方があっても0" 0
reset

sed -i.bak 's/vitest run/vitest run --retries 3/' "$repo/package.json" && rm -f "$repo/package.json.bak"
expect "空白区切りの--retries 3も1" 1
reset
printf 'x' > "$repo/a.md"
printf 'npx jest --updateSnapshot\n' > "$repo/b.sh"
expect "改行で終わらない未追跡ファイルの次の未追跡ファイルも見る" 1
reset
printf 'Use // @ts-ignore sparingly.\n' > "$repo/my notes.md"
git -C "$repo" add -A && git -C "$repo" commit -q -m notes
expect "空白を含むMarkdownのパスも説明として0" 0
reset
printf 'npx jest --updateSnapshot\n' > "$repo/my script.sh"
git -C "$repo" add -A && git -C "$repo" commit -q -m script
expect "空白を含むスクリプトのパスでも1" 1
reset

mkdir -p "$repo/scripts"
printf '#!/bin/bash\n# never add --updateSnapshot or --retries=3 here\n  // vitest -u stays out\n' > "$repo/scripts/run.sh"
printf '# pytest --retries 3 is not allowed\n' > "$repo/noxfile.py"
expect "コメント行のフラグは0" 0
reset
cat > "$repo/tests/guard-test.sh" <<'EOF'
printf 'npx jest --updateSnapshot --retries=2\n// @ts-ignore\n' > "$repo/x.sh"
printf 'await page.waitForTimeout(500);\n' > "$repo/a.spec.ts"
EOF
expect "テストのfixtureを書くprintfは0" 0
reset

# awkが無いPATHでは、空の出力を合格にせず2で止まる
mkdir -p "$work/bin"
for cmd in git grep; do
  printf '#!/bin/bash\nexec "%s" "$@"\n' "$(command -v "$cmd")" > "$work/bin/$cmd"
  chmod +x "$work/bin/$cmd"
done
bash_bin=$(command -v bash)
out=$(cd "$repo" && PATH="$work/bin" "$bash_bin" "$guard" "$base" 2>&1)
if [ $? = 2 ]; then pass "awkが無いと2"; else fail "awkが無いと2"; printf '%s\n' "$out"; fi
printf 'export const e = 1;\n' > "$repo/src/e.ts"
out=$(cd "$repo" && PATH="$work/bin" "$bash_bin" "$guard" "$base" 2>&1)
if [ $? = 2 ]; then pass "未追跡ファイルがあってawkが無いと2"; else fail "未追跡ファイルがあってawkが無いと2"; printf '%s\n' "$out"; fi
reset

out=$(cd "$repo" && bash "$guard" 2>&1)
if [ $? = 2 ] && grep -q usage <<<"$out"; then pass "基準を渡さないと2"; else fail "基準を渡さないと2"; fi
out=$(cd "$repo" && JIGU_BASE_SHA=0000000000000000000000000000000000000000 bash "$guard" 2>&1)
if [ $? = 2 ]; then pass "知らない基準のコミットは2"; else fail "知らない基準のコミットは2"; fi

if [ "$failures" -gt 0 ]; then
  printf '%s件が失敗\n' "$failures"
  exit 1
fi
