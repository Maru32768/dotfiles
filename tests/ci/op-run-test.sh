#!/bin/bash
# op-run (home/dot_local/bin/executable_op-run) を、偽の gpg と op で試す。ネットワークも鍵も使わない。
# check に渡す文字列の中で変数を展開するので、SC2016 と SC2034 を抑える
# shellcheck disable=SC2016,SC2034
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
script="$root/home/dot_local/bin/executable_op-run"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failures=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }
check() { if eval "$2" >/dev/null 2>&1; then pass "$1"; else fail "$1"; fi; }
blocked() { if eval "$2" >/dev/null 2>&1; then fail "$1"; else pass "$1"; fi; }

token="ops_eyJzaWduSW5BZGRyZXNzIjoibXkuMXBhc3N3b3JkLmNvbSJ9-_$$"
vault_token="ops_eyJ2YXVsdCI6InZhdWx0In0-_$$"
mkdir -p "$work/bin" "$work/items" "$work/tokens"
printf 'encrypted' >"$work/token.gpg"
printf 'enc:%s' "$vault_token" >"$work/tokens/noodlemap.gpg"

# 偽の gpg: 暗号化では、宛先が TESTKEY のときだけ、入力に enc: を付けて --output に書く。
# 復号では、`enc:`で始まるファイルならその後ろを、ほかはトークン(FAKE_TOKENがあればそれ)を返す
cat >"$work/bin/gpg" <<EOF
#!/bin/bash
if [[ " \$* " == *" --encrypt "* ]]; then
  [[ " \$* " == *" --recipient TESTKEY "* ]] || exit 3
  { printf 'enc:'; cat; } >"\${*: -1}"
  exit 0
fi
[ -f "\${*: -1}" ] || exit 2
content="\$(cat "\${*: -1}")"
[[ "\$content" == enc:* ]] && { printf '%s\n' "\${content#enc:}"; exit 0; }
printf '%s\n' "\${FAKE_TOKEN:-$token}"
EOF

# 偽のop: トークンが合わなければ失敗し、使ったトークンを記録する。vaultのIDごとのディレクトリにアイテムを置き、
# 求められた vault の ID を記録する。FAKE_VAULTS で vault の一覧を変える。
# 本物の op は標準入力からも対象を読むので、端末でない標準入力は読み捨てる
cat >"$work/bin/op" <<EOF
#!/bin/bash
[ -t 0 ] || cat >/dev/null
# --create-tokenが本人のアカウントで使うコマンド。呼ばれた順に記録する
case "\$1 \$2" in
  "account list") [ -z "\${FAKE_LIST_FAIL:-}" ] || exit 1; printf '%s\n' "\${FAKE_ACCOUNTS-[]}"; exit 0 ;;
  # 本人のアカウントのコマンドは、サービスアカウントのトークンがあると記録せずに失敗する
  "account add" | "account forget" | signout*) [ -z "\${OP_SERVICE_ACCOUNT_TOKEN:-}" ] || exit 5; echo "\$*" >>"$work/op-log"; exit 0 ;;
  "signin --raw") echo "\$*" >>"$work/op-log"; echo "\${FAKE_SESSION-sess}"; exit 0 ;;
  "service-account create")
    echo "\$*" >>"$work/op-log"
    [ -z "\${OP_SERVICE_ACCOUNT_TOKEN:-}" ] && [ "\$4 \$5 \$6 \$7 \$8" = "--vault \${3#"\$(hostname)-"}:read_items --session sess --raw" ] && [ "\$3" != "\${3#"\$(hostname)-"}" ] || exit 5
    # grokには別のトークンを返し、vaultとトークンの組み違いを見分ける
    if [ "\$5" = grok:read_items ]; then echo "${vault_token}g"; else echo "$vault_token"; fi; exit 0 ;;
esac
case "\${OP_SERVICE_ACCOUNT_TOKEN:-}" in "$token" | "$vault_token") ;; *) echo "bad token" >&2; exit 1 ;; esac
printf '%s' "\$OP_SERVICE_ACCOUNT_TOKEN" >"$work/used-token"
case "\$1 \$2" in
  "vault list") cat "\${FAKE_VAULTS:-$work/vaults.json}" ;;
  "item list")
    # noodlemapはvault専用のトークンで、ほかは端末のトークンで読む。違うトークンでは読めない
    want="$token"; [ "\$4" != v-noodlemap ] || want="$vault_token"
    [ "\$OP_SERVICE_ACCOUNT_TOKEN" = "\$want" ] || { echo "wrong token for \$4" >&2; exit 1; }
    printf '%s' "\$4" >"$work/requested-vault"
    jq -s 'map({id, title})' "$work/items/\$4"/*.json ;;
  "item get") [ "\$3" != broken ] || exit 1; cat "$work/items/\$5/\$3.json" ;;
  *) exit 4 ;;
esac
EOF
chmod +x "$work/bin/gpg" "$work/bin/op"

jq -n '[{id: "v-noodlemap", name: "noodlemap"}, {id: "v-lattice", name: "lattice"}, {id: "v-bad", name: "bad"},
  {id: "v-dupkey", name: "dupkey"}, {id: "v-none", name: "none"}, {id: "v-two", name: "two"},
  {id: "v-broken", name: "broken"}, {id: "v-emptytitle", name: "emptytitle"}, {id: "v-nltitle", name: "nltitle"}]' >"$work/vaults.json"
jq -n '[{id: "v-dup", name: "dup"}, {id: "v-dup2", name: "dup"}]' >"$work/vaults-dup.json"

# 使い方: item <vault の ID> <アイテムの ID> <タイトル> [秘匿フィールドの値...]
item() {
  local vault="$1" id="$2" title="$3"
  shift 3
  mkdir -p "$work/items/$vault"
  jq -n --arg id "$id" --arg title "$title" '{id: $id, title: $title,
    fields: ([{id: "username", type: "STRING", value: "someone"}] + [$ARGS.positional[] | {type: "CONCEALED", value: .}])}' \
    --args "$@" >"$work/items/$vault/$id.json"
}
item v-noodlemap i1 CLOUDFLARE_API_TOKEN "cf value"
item v-noodlemap i2 MULTI "line1
line2 = x"
item v-noodlemap i3 EMPTY_EXTRA "kept" ""
item v-bad i1 BAD=NAME x
item v-dupkey i1 A 1
item v-dupkey i2 A 2
item v-none i1 NOTHING
item v-two i1 TWO a b
item v-broken i1 GOOD g
item v-broken broken BROKEN b
item v-emptytitle i1 "" "SEKRIT-EMPTY"
item v-nltitle i1 "FOO
" "SEKRIT-NL"
# 検査がどれか 1 つではなくすべてのアイテムを見ることを確かめるため、正しいアイテムも置く
for vault in v-bad v-two v-emptytitle v-nltitle; do item "$vault" i0 GOOD g; done
item v-lattice i1 LATTICE l

marker="$work/ran"
run() { env PATH="$work/bin:$PATH" OP_RUN_TOKEN_FILE="$work/token.gpg" "$@"; }

out="$(run bash "$script" noodlemap -- bash -c 'printf "%s|%s|%s|%s" "$CLOUDFLARE_API_TOKEN" "$MULTI" "$EMPTY_EXTRA" "${OP_SERVICE_ACCOUNT_TOKEN-unset}"')"
check "秘匿フィールドの値がコマンドの環境変数に入る (空の秘匿フィールドは数えない)" '[ "$out" = "cf value|line1
line2 = x|kept|unset" ]'
check "vault 名から ID を引いて渡す" '[ "$(cat "$work/requested-vault")" = v-noodlemap ]'
check "vault専用のトークンがあれば、それを使う" '[ "$(cat "$work/used-token")" = "$vault_token" ]'
check "vault専用のトークンがなければ、端末のトークンを使う" 'run bash "$script" lattice -- true && [ "$(cat "$work/used-token")" = "$token" ]'
check "--listもvault専用のトークンを使う" 'run bash "$script" --list noodlemap && [ "$(cat "$work/used-token")" = "$vault_token" ]'
# noodlemapはvault専用のトークンで、latticeは端末のトークンで読む。偽のopはどちらかのトークンでしか通さない
out="$(run bash "$script" noodlemap,lattice -- bash -c 'printf "%s|%s" "$CLOUDFLARE_API_TOKEN" "$LATTICE"')"
check "カンマで区切った複数のvaultを、それぞれのトークンで読んで渡す" '[ "$out" = "cf value|l" ]'
check "--listも複数のvaultを受け付ける" '[ "$(run bash "$script" --list lattice,noodlemap | tr "\n" " ")" = "CLOUDFLARE_API_TOKEN EMPTY_EXTRA LATTICE MULTI " ]'
check "同じ名前のアイテムが複数のvaultにあれば、そう伝えて失敗する" '! run bash "$script" noodlemap,noodlemap -- touch "$marker" 2>"$work/err" && grep -q "同じ名前のアイテムが複数の vault にある" "$work/err" && [ ! -e "$marker" ]'
for name in 'lattice,' ,lattice lattice,,noodlemap lattice,../x; do
  check "空のvault名や危ないvault名($name)を含めば失敗する" '! run bash "$script" "$name" -- touch "$marker" 2>"$work/err" && grep -q "vault名に使えない文字" "$work/err" && [ ! -e "$marker" ]'
done
# tokens/の外を指す名前。外に置いたトークンを読めば、コマンドが動いてしまう
mkdir -p "$work/tokens/sub"
printf 'enc:%s' "$vault_token" >"$work/x.gpg"
printf 'enc:%s' "$vault_token" >"$work/tokens/sub/x.gpg"
for name in .. ../x sub/x 'sub\x' .hidden; do
  check "パスとして危ないvault名($name)は、そう伝えて失敗する" '! run bash "$script" "$name" -- touch "$marker" 2>"$work/err" && grep -q "vault名に使えない文字" "$work/err" && [ ! -e "$marker" ]'
  check "--listも危ないvault名($name)を拒む" '! run bash "$script" --list "$name" 2>"$work/err" && grep -q "vault名に使えない文字" "$work/err"'
done
out="$(run env OP_SERVICE_ACCOUNT_TOKEN=caller-token bash "$script" noodlemap env)"
check "-- を省いても動く" '[[ "$out" == *"CLOUDFLARE_API_TOKEN=cf value"* ]]'
blocked "トークンがコマンドに渡らない" '[[ "$out" == *"$token"* || "$out" == *"$vault_token"* ]]'
blocked "呼び出し元の OP_SERVICE_ACCOUNT_TOKEN もコマンドに渡らない" '[[ "$out" == *caller-token* ]]'
blocked "アイテムのほかのフィールドは渡さない" '[[ "$out" == *someone* ]]'

run bash "$script" noodlemap -- bash -c 'exit 7'
check "コマンドの終了コードを返す" '[ "$?" = 7 ]'

out="$(printf 'piped input\n' | run bash "$script" noodlemap -- cat)"
check "標準入力は op でなくコマンドに渡る" '[ "$out" = "piped input" ]'

out="$(run bash "$script" --list noodlemap)"
check "--list は名前だけを出す" '[ "$out" = "CLOUDFLARE_API_TOKEN
EMPTY_EXTRA
MULTI" ]'

blocked "知らない vault は失敗する" 'run bash "$script" nope -- touch "$marker"'
blocked "vault 名は大文字と小文字を区別して比べる" 'run bash "$script" NOODLEMAP -- touch "$marker"'
check "同じ名前の vault が複数あれば、そう伝えて失敗する" '! FAKE_VAULTS="$work/vaults-dup.json" run bash "$script" dup -- touch "$marker" 2>"$work/err" && grep -q "vault dup が 2 個ある" "$work/err"'
blocked "そのときコマンドは実行しない" '[ -e "$marker" ]'
blocked "環境変数にできない名前があれば失敗する" 'run bash "$script" bad -- touch "$marker"'
for vault in emptytitle nltitle; do
  check "タイトルが $vault でも、名前の検査で止まり、値を出さない" '! run bash "$script" $vault -- touch "$marker" 2>"$work/err" && grep -q "環境変数にできない名前がある" "$work/err" && ! grep -q SEKRIT "$work/err"'
done
blocked "そのときコマンドは実行しない" '[ -e "$marker" ]'
blocked "同じ名前のアイテムが複数あれば失敗する" 'run bash "$script" dupkey -- touch "$marker"'
blocked "秘匿フィールドのないアイテムがあれば失敗する" 'run bash "$script" none -- touch "$marker"'
check "秘匿フィールドが 2 つあるアイテムがあれば、そう伝えて失敗する" '! run bash "$script" two -- touch "$marker" 2>"$work/err" && grep -q "ちょうど 1 つではない.*TWO" "$work/err"'
blocked "アイテムを取得できなければ失敗する" 'run bash "$script" broken -- touch "$marker"'
blocked "そのときコマンドは実行しない" '[ -e "$marker" ]'
blocked "トークンのファイルがなければ失敗する" 'env PATH="$work/bin:$PATH" OP_RUN_TOKEN_FILE="$work/missing.gpg" bash "$script" lattice -- touch "$marker"'
blocked "そのときコマンドは実行しない" '[ -e "$marker" ]'
blocked "コマンドがなければ失敗する" 'run bash "$script" noodlemap --'
check "保存したトークンの形式が違えば、そう伝えて失敗する" '! FAKE_TOKEN="$token$token" run bash "$script" lattice -- touch "$marker" 2>"$work/err" && grep -q "トークンの形式が違う" "$work/err"'
blocked "そのときコマンドは実行しない" '[ -e "$marker" ]'

# --set-token は端末から読むので、script で疑似端末を用意する。util-linux の script は -c でコマンドを受け取り、
# macOS の script は引数で受け取る
if [ "$(uname -s)" = Darwin ]; then
  pty=(script -q /dev/null bash "$script" --set-token)
else
  pty=(script -qec "bash '$script' --set-token" /dev/null)
fi
# macOS の script は、標準入力の終わりを、直前に読んだ入力より先に端末へ渡す。script が終わるまで標準入力を閉じない。
# op-run が読み続けても止まるよう、10 秒で閉じる
set_token() {
  local exited="$work/set-token.exited"
  rm -f "$exited"
  { printf '%s\n' "$1"; for _ in $(seq 100); do [ -e "$exited" ] && break; sleep 0.1; done; } |
    { env PATH="$work/bin:$PATH" OP_RUN_GPG_RECIPIENT=TESTKEY OP_RUN_TOKEN_FILE="$work/new/token.gpg" "${pty[@]}"; rc=$?; : >"$exited"; exit "$rc"; }
}
blocked "--set-token は 2 回貼り付けたトークンを保存しない" 'set_token "$token$token" && [ -e "$work/new/token.gpg" ]'
blocked "--set-token は ops_ で始まらないトークンを保存しない" 'set_token "0.11111111-2222-3333-4444-555555555555.secret:a2V5==" && [ -e "$work/new/token.gpg" ]'
check "--set-token は前後の空白を除き、署名の鍵に暗号化して保存する" 'set_token " $token " && [ "$(cat "$work/new/token.gpg")" = "enc:$token" ]'
if [ "$(uname -s)" = Darwin ]; then
  pty=(script -q /dev/null bash "$script" --set-token xai)
else
  pty=(script -qec "bash '$script' --set-token xai" /dev/null)
fi
check "--set-token <vault>は、vault専用のトークンとして保存し、端末のトークンを変えない" 'set_token "$vault_token" && [ "$(cat "$work/new/tokens/xai.gpg")" = "enc:$vault_token" ] && [ "$(cat "$work/new/token.gpg")" = "enc:$token" ]'
create() { env PATH="$work/bin:$PATH" OP_RUN_GPG_RECIPIENT=TESTKEY OP_RUN_TOKEN_FILE="$work/created/token.gpg" OP_SERVICE_ACCOUNT_TOKEN=caller-token "$@" bash "$script" --create-token xai </dev/null; }
rm -f "$work/op-log"
check "--create-tokenは、そのvaultだけを読めるサービスアカウントを作り、トークンを保存する" 'create && [ "$(cat "$work/created/tokens/xai.gpg")" = "enc:$vault_token" ]'
check "--create-tokenは、足したアカウントでサインインし、終わったらサインアウトして忘れる" '[ "$(cut -d" " -f1-2 "$work/op-log" | tr "\n" ",")" = "account add,signin --raw,service-account create,signout --session,account forget," ]'
rm -f "$work/op-log"
check "--create-tokenは、前からあったアカウントを忘れない" 'create FAKE_ACCOUNTS="[{\"url\":\"my.1password.com\"}]" && ! grep -q "account add\|account forget" "$work/op-log" && grep -q "^signout" "$work/op-log"'
rm -f "$work/op-log"
rm -rf "$work/created"
check "--create-tokenは、サービスアカウントを作れなくてもサインアウトして忘れ、何も保存しない" '! create FAKE_SESSION=other && [ ! -e "$work/created/tokens/xai.gpg" ] && grep -q "^signout" "$work/op-log" && grep -q "^account forget" "$work/op-log"'
rm -rf "$work/created" "$work/op-log"
check "--create-tokenは、複数のvaultでも1回だけサインインし、vaultごとにトークンを保存する" 'env PATH="$work/bin:$PATH" OP_RUN_GPG_RECIPIENT=TESTKEY OP_RUN_TOKEN_FILE="$work/created/token.gpg" bash "$script" --create-token xai,grok </dev/null && [ "$(cat "$work/created/tokens/xai.gpg")" = "enc:$vault_token" ] && [ "$(cat "$work/created/tokens/grok.gpg")" = "enc:${vault_token}g" ] && [ "$(grep -c "^signin" "$work/op-log")" = 1 ] && [ "$(grep -c "^service-account create" "$work/op-log")" = 2 ]'
check "vault専用のトークンだけを置いても、トークンの置き場は本人だけが読める" '[ "$(ls -ld "$work/created" | cut -c1-10)" = drwx------ ] && [ "$(ls -ld "$work/created/tokens" | cut -c1-10)" = drwx------ ]'
check "--create-tokenは、危ないvault名が1つでもあれば、サインインせずに失敗する" 'rm -f "$work/op-log"; ! env PATH="$work/bin:$PATH" OP_RUN_GPG_RECIPIENT=TESTKEY OP_RUN_TOKEN_FILE="$work/created/token.gpg" bash "$script" --create-token xai,../evil </dev/null 2>"$work/err" && grep -q "vault名に使えない文字" "$work/err" && [ ! -e "$work/op-log" ]'
for name in '' $'xai\n../evil'; do
  check "--create-tokenは、空や改行を含むvault名を、opを呼ばずに拒む($(printf %q "$name"))" 'rm -f "$work/op-log"; ! env PATH="$work/bin:$PATH" OP_RUN_TOKEN_FILE="$work/created/token.gpg" bash "$script" --create-token "$name" </dev/null 2>"$work/err" && grep -q "vault名に使えない文字" "$work/err" && [ ! -e "$work/op-log" ]'
  check "空や改行を含むvault名は、そう伝えて失敗する($(printf %q "$name"))" '! run bash "$script" "$name" -- touch "$marker" 2>"$work/err" && grep -q "vault名に使えない文字" "$work/err" && [ ! -e "$marker" ]'
done
# --allで忘れると、前からあったアカウントまで忘れる
check "--create-tokenは、アカウントの一覧を取れなければ、アカウントを足しも忘れもせずに止まる" 'rm -f "$work/op-log"; ! create FAKE_LIST_FAIL=1 2>/dev/null && [ ! -e "$work/op-log" ]'
check "--create-tokenは、アカウントの一覧を読めなければ、アカウントを足しも忘れもせずに止まる" 'rm -f "$work/op-log"; ! create FAKE_ACCOUNTS="not json" 2>/dev/null && [ ! -e "$work/op-log" ]'
check "--create-tokenは、空のアカウントの一覧をアカウント無しと数える" 'rm -f "$work/op-log"; create FAKE_ACCOUNTS= && grep -q "^account add" "$work/op-log"'
check "--create-tokenは、サインインがセッションを返さなければ、サービスアカウントを作らずに止まる" 'rm -f "$work/op-log"; ! create FAKE_SESSION= 2>/dev/null && ! grep -q "^service-account" "$work/op-log" && grep -q "^account forget" "$work/op-log"'
check "--create-tokenも危ないvault名を拒み、opを呼ばない" 'rm -f "$work/op-log"; ! env PATH="$work/bin:$PATH" OP_RUN_TOKEN_FILE="$work/created/token.gpg" bash "$script" --create-token ../evil </dev/null 2>"$work/err" && grep -q "vault名に使えない文字" "$work/err" && [ ! -e "$work/op-log" ]'
check "--set-tokenも危ないvault名を拒む" '! env PATH="$work/bin:$PATH" OP_RUN_GPG_RECIPIENT=TESTKEY OP_RUN_TOKEN_FILE="$work/new/token.gpg" bash "$script" --set-token ../evil </dev/null 2>"$work/err" && grep -q "vault名に使えない文字" "$work/err"'

if [ "$failures" -gt 0 ]; then
  printf '\n%s 件の問題があります\n' "$failures"
  exit 1
fi
