#!/bin/bash
# 使い捨てのコンテナで環境を作り、doctor と再適用まで確かめる。作業ツリーの内容を使う。
# コンテナには systemd も WSL もないので、wsl.conf の効果や隔離は確かめられない (lab.ps1 で確かめる)。
# research の通信の制限だけは、コンテナが自分のネットワークの名前空間を持つので、読み込んで試す。
#
# 使い方: container.sh <main|agent|research|desktop>
#   desktop は WSL ではない PC の main (docs/desktop.md)。ユーザーは OS のインストールで作ってある前提なので、先に作る
# shellcheck disable=SC2016
set -uo pipefail

# home: ユーザーのファイルを作る chezmoi のプロファイル。research は agent のものを使う
# host: wsl か desktop。ランナーのカーネルは WSL ではないので、指定しないと desktop と判定される
# run_options: research の nft には CAP_NET_ADMIN が要る。効くのはこのコンテナの名前空間だけ
profile="${1:?使い方: container.sh <main|agent|research|desktop>}"
run_options=()
host=wsl
case "$profile" in
  main) user=maru home=main ;;
  agent) user=agent home=agent ;;
  research) user=research home=agent run_options=(--cap-add NET_ADMIN) ;;
  desktop) user=maru home=main host=desktop ;;
  *) echo "不明なプロファイル: $profile" >&2; exit 2 ;;
esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
image="ubuntu:26.04"
name="dotfiles-ci-$profile-$$"

user_log="$(mktemp)"

cleanup() {
  docker rm -f "$name" >/dev/null 2>&1
  rm -f "$user_log"
}
trap cleanup EXIT

# 使い方: as_user <スクリプト> [引数...]
as_user() { docker exec -u "$user" -w "/home/$user" -e "HOME=/home/$user" "$name" bash -lc "$1" bash "${@:2}"; }
step() { printf '\n==> %s\n' "$1"; }
# 使い方: launcher_want <検査の名前> <[[ ]] の式>
launcher_want() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }

docker run -d "${run_options[@]}" --name "$name" "$image" sleep 7200 >/dev/null || exit 1

step "作業ツリーをコピー"
# 資格情報に触れないよう、マウントせずに追跡対象のファイルだけを渡す
(cd "$root" && git ls-files -co --exclude-standard | while IFS= read -r file; do
  [ -e "$file" ] && printf '%s\n' "$file"
done | tar -cf - -T -) | docker exec -i "$name" sh -c 'mkdir -p /tmp/src && tar -xf - -C /tmp/src && chmod -R a+rX /tmp/src' || exit 1

if [ "$host" = desktop ]; then
  step "OS のインストールで作られるユーザー"
  docker exec "$name" useradd --create-home --shell /bin/bash --groups sudo "$user" || exit 1
fi

step "root.sh"
# root.sh のプロファイルは隔離の種類 (research は research)。desktop は main
docker exec -e "DOTFILES_HOST=$host" "$name" bash /tmp/src/provision/root.sh "$user" /tmp/src/packages/apt.txt "${profile/desktop/main}" || exit 1

failures=0
if [ "$home" = main ]; then
  step "user.sh の予行 (DOTFILES_PREVIEW)"
  # 予行が出すべきものを置く。.bashrc は useradd が /etc/skel から置いたもので、~/.config/mise/config.toml とともに書き換わる。
  # 第三者のスキルは exact なので、上流に無いファイルは消える。~/.tool-versions はホームの mise の設定
  skill="$(sed -n 's/^\[skills\.\(.*\)\]$/\1/p' "$root/home/.chezmoidata/skills.toml" | head -n 1)"
  as_user 'mkdir -p ~/.claude/skills/"$1" ~/.config/mise && echo extra >~/.claude/skills/"$1"/preview-extra.txt &&
    echo "[tools]" >~/.config/mise/config.toml && : >~/.tool-versions && touch ~/.preview-start' "$skill" || exit 1
  # ホームの外から動かしても、ホームの mise の設定を見ることも確かめる
  preview="$(docker exec -u "$user" -w / -e "HOME=/home/$user" -e "DOTFILES_HOST=$host" -e DOTFILES_PREVIEW=1 "$name" bash /tmp/src/provision/user.sh "$home" /tmp/src 2>&1)" || { printf '%s\n' "$preview"; exit 1; }
  printf '%s\n' "$preview"
  # 使い方: preview_section <見出しに含まれる文字列>
  preview_section() { awk -v heading="$1" 'index($0, "==> ") == 1 { on = index($0, heading) > 0; next } on' <<<"$preview"; }
  want_changes="$(printf ' M .bashrc\n D .claude/skills/%s/preview-extra.txt\n M .config/mise/config.toml' "$skill")"
  if [ "$(preview_section 書き換わる)" = "$want_changes" ]; then echo "PASS 予行が、書き換わるか消える今のファイルだけを出す"; else echo "FAIL 予行が、書き換わるか消える今のファイルだけを出さない"; failures=$((failures + 1)); fi
  if preview_section "mise の設定" | awk '{ n++ } $1 != "~/.tool-versions" { other = 1 } END { exit other || n != 1 }'; then echo "PASS 予行が、ホームの mise の設定として ~/.tool-versions だけを出す"; else echo "FAIL 予行が、ホームの mise の設定として ~/.tool-versions だけを出さない"; failures=$((failures + 1)); fi
  # 予行が書いてよいのは、リポジトリの写し、mise とそのツール、キャッシュだけ
  written="$(as_user 'cd ~ && find . \( -path ./dotfiles -o -path ./.local/share/mise -o -path ./.local/state/mise -o -path ./.local/bin/mise -o -path ./.cache \) -prune -o ! -type d -newer .preview-start -print')"
  if [ -z "$written" ]; then echo "PASS 予行は、ホームのほかのファイルを書かない"; else echo "FAIL 予行が、ホームのほかのファイルを書いた: $(tr '\n' ' ' <<<"$written")"; failures=$((failures + 1)); fi
  if as_user '[ -e ~/.claude/skills/"$1"/preview-extra.txt ]' "$skill"; then echo "PASS 予行は、消えるファイルを消さない"; else echo "FAIL 予行が、消えるファイルを消した"; failures=$((failures + 1)); fi
  as_user 'rm ~/.tool-versions ~/.preview-start' || exit 1
fi

step "user.sh"
docker exec -u "$user" -w "/home/$user" -e "HOME=/home/$user" -e "DOTFILES_HOST=$host" "$name" bash /tmp/src/provision/user.sh "$home" /tmp/src 2>&1 | tee "$user_log" || exit 1

# 導入のスクリプトは構築を止めないので、ここで警告を拾う
if grep -q "警告がありました" "$user_log"; then
  echo "FAIL user.sh が警告を出した"
  failures=$((failures + 1))
fi
if [ "$home" = main ]; then
  step "doctor.sh"
  # TODO (資格情報の登録) は失敗に数えない
  as_user 'bash ~/dotfiles/tests/doctor.sh --container' || failures=$((failures + 1))
  launcher_want "doctor が、ホームの ~/.tool-versions を見つける" 'as_user "touch ~/.tool-versions; bash ~/dotfiles/tests/doctor.sh --container | grep -q \"^FAIL mise がホームで読む設定が\"; found=\$?; rm ~/.tool-versions; exit \$found"'
else
  step "$profile の確認"
  as_user '
    set -u
    profile="$1"
    failed=0
    want() { if eval "$2" >/dev/null 2>&1; then echo "PASS $1"; else echo "FAIL $1"; failed=1; fi; }
    want "Claude Code が固定したバージョン" "[ \"\$(claude --version | cut -d\" \" -f1)\" = \"\$(cat /etc/claude-code/claude-version)\" ]"
    want "ホームのプロファイルが agent" "chezmoi data --format json | jq -e \".profile == \\\"agent\\\"\""
    want "隔離のプロファイルの印が $profile" "[ \"\$(cat /etc/claude-code/isolation-profile)\" = \"\$profile\" ]"
    want "署名の鍵を設定していない" "! git config --global user.signingkey"
    want ".claude の共通設定がない" "[ ! -e ~/.claude/settings.json ]"
    want "フックをビルドしていない" "[ ! -e ~/.agents/hooks/block-signing-bypass ] && [ ! -e ~/.agents/hooks/ensure-command-timeout ] && [ ! -e ~/.agents/hooks/jigu-guard ] && [ ! -e ~/.claude/hooks/block-signing-bypass ] && [ ! -e ~/.claude/hooks/ja-style ] && [ ! -e ~/.local/bin/jigu ] && [ ! -e ~/.local/bin/jigu.mjs ] && [ ! -e ~/.config/git/hooks/pre-push ]"
    want "管理設定が root 所有" "[ \"\$(stat -c %U /etc/claude-code/managed-settings.json)\" = root ]"
    want "管理設定で更新を止めている" "jq -e \".env.DISABLE_AUTOUPDATER == \\\"1\\\"\" /etc/claude-code/managed-settings.json"
    want "起動スクリプトが root 所有" "[ \"\$(stat -c %U /usr/local/bin/\$profile-claude)\" = root ]"
    exit "$failed"
  ' "$profile" || failures=$((failures + 1))
fi

if [ "$profile" = research ]; then
  step "research の通信の制限"
  as_root_want() {
    if docker exec "$name" sh -c "$2" >/dev/null 2>&1; then echo "PASS $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi
  }
  as_root_want "wsl.conf の起動のコマンドが research-boot" 'grep -qx "command=/usr/local/sbin/research-boot" /etc/wsl.conf'
  as_root_want "nftables.service を止めている" '[ "$(readlink /etc/systemd/system/nftables.service)" = /dev/null ]'
  # ネットワークの名前空間は全インスタンスで共有なので、ほかのテーブルを消してはいけない
  as_root_want "ルールを 2 回読み込んでも、テーブルは 1 つで、ほかのテーブルは残る" 'nft add table inet other_instance && /usr/local/sbin/research-boot && /usr/local/sbin/research-boot && [ "$(nft list tables | grep -c research_isolation)" = 1 ] && nft list table inet other_instance >/dev/null && nft delete table inet other_instance'
  as_root_want "読み込んだルールのハッシュを /run に残す" '[ "$(cat /run/research-firewall.sha256)" = "$(/usr/local/sbin/research-firewall --print | sha256sum | cut -d " " -f 1)" ]'
  # 所有者のないパケットを拒否のルールに落とさないよう、出力のフックでは uid 2100 に一致したときだけ jump する
  # ルールの行をすべて取り出し、jump の 1 行だけであることを確かめる (2 回読み込んだ直後なので、重複も見つかる)
  as_root_want "出力のフックは uid 2100 のパケットだけを research のチェーンへ送る" '[ "$(nft list chain inet research_isolation output | grep -vE "^[[:space:]]*(table |chain |type |\}|$)" | sed "s/^[[:space:]]*//")" = "meta skuid 2100 jump research" ]'
  # 拒否された connect() は No route to host で失敗する (verify-isolation.sh の判定と同じ)。root は uid が違うので対照になる
  probe='
    rejected() { [[ "$(LC_ALL=C timeout 5 bash -c "exec 3<>/dev/tcp/$1/$2" 2>&1)" == *"No route to host"* ]]; }
    failed=0
    want() { if eval "$2" >/dev/null 2>&1; then echo "PASS $1"; else echo "FAIL $1"; failed=1; fi; }
    # 範囲の先頭と末尾の両方を試し、範囲を狭める変更も見つける
    for target in 169.254.169.254:80 169.254.0.1:80 192.168.0.1:80 192.168.255.1:80 10.0.0.1:80 10.255.0.1:80 172.16.0.1:80 172.31.255.1:80 100.64.0.1:80 100.127.255.1:80; do
      if [ "$(id -u)" = 2100 ]; then
        want "research: $target を拒否する (No route to host)" "rejected ${target%:*} ${target##*:}"
      else
        want "$(id -un): $target は拒否しない" "! rejected ${target%:*} ${target##*:}"
      fi
    done
    want "$(id -un): 名前解決できる" "getent hosts example.com"
    want "$(id -un): 公開の Web に届く" "curl -sS --max-time 10 -o /dev/null https://example.com"
    exit "$failed"
  '
  as_user "$probe" || failures=$((failures + 1))
  docker exec "$name" bash -c "$probe" || failures=$((failures + 1))
  # root 以外のほかの uid (dev の 1000 や agent の 2000 に当たるもの) も拒否しない
  docker exec -u 65534 "$name" bash -c "$probe" || failures=$((failures + 1))

  step "research-claude は資格情報がちょうど 1 つのときだけ進む"
  # コンテナでは後の隔離の検査 (bwrap など) も失敗するので、終了コードではなく出力で判定する。
  # 断るときは隔離の検査より前に止まるので、検査の FAIL の行が出ていないことも確かめる
  # 使い方: launcher_output [docker exec のオプション...]
  launcher_output() { docker exec -u research -w /home/research/work -e HOME=/home/research "$@" "$name" /usr/local/bin/research-claude --version 2>&1; }
  output="$(launcher_output -e ANTHROPIC_API_KEY=dummy -e CLAUDE_CODE_OAUTH_TOKEN=dummy)"
  launcher_want "両方あれば、隔離の検査の前に止まる" '[[ "$output" == *"両方があります"* && "$output" != *"FAIL "* ]]'
  output="$(launcher_output)"
  launcher_want "どちらもなければ、隔離の検査の前に止まる" '[[ "$output" == *"ANTHROPIC_API_KEY がありません"* && "$output" != *"FAIL "* ]]'
  # 対照: 1 つだけなら資格情報の検査を通り、隔離の検査まで進む。コンテナでは検査が必ず FAIL を出して
  # 止まるので、FAIL が無いか、Claude がバージョンを出したら、検査を飛ばしたか失敗を無視した
  # shellcheck disable=SC2034 # launcher_want の eval で読む
  output="$(launcher_output -e ANTHROPIC_API_KEY=dummy)"
  launcher_want "API キーだけなら、資格情報の検査を通って隔離の検査まで進む" '[[ "$output" != *"両方があります"* && "$output" != *"がありません"* && "$output" == *"FAIL "* && "$output" != *"(Claude Code)"* ]]'
fi

if [ "$host" = desktop ]; then
  step "desktop の確認"
  as_user '
    failed=0
    want() { if eval "$2" >/dev/null 2>&1; then echo "PASS $1"; else echo "FAIL $1"; failed=1; fi; }
    want "host が desktop" "[ \"\$(chezmoi data --format json | jq -r .host)\" = desktop ]"
    want "wsl.conf を書いていない" "[ ! -e /etc/wsl.conf ]"
    want "WSLg の設定を置いていない" "[ ! -e ~/.config/environment.d ]"
    want "鍵を作る前は signingkey がない" "! git config --global user.signingkey"
    want "コミット署名は有効" "[ \"\$(git config --global commit.gpgsign)\" = true ]"
    exit "$failed"
  ' || failures=$((failures + 1))
fi

if [ "$home" != main ]; then
  step "$profile の起動スクリプトは ~/work の下でだけ進む"
  # wsl.exe は --cd に失敗しても / で続けるので、/ も含めて ~/work の外を断る。
  # 進むかどうかは、上と同じく出力で判定する (コンテナでは隔離の検査が FAIL を出して止まる)。
  # 資格情報は、両方の起動スクリプトが受け付けるトークンにする
  # work<改行> は、末尾の改行を落とす $(pwd -P) では ~/work と同じに見える
  docker exec -u "$user" "$name" bash -c "mkdir -p /home/$user/workx /home/$user/work/run \"/home/$user/work\"\$'\\n' && ln -sfn / /home/$user/work/out" || failures=$((failures + 1))
  # 使い方: run_in <作業ディレクトリ>
  # シェルで cd してから起動し、シンボリックリンクの見かけのパスを PWD に入れて渡す
  run_in() { docker exec -u "$user" -e "HOME=/home/$user" -e CLAUDE_CODE_OAUTH_TOKEN=dummy "$name" bash -c 'cd "$1" && exec "$2" --version' bash "$1" "/usr/local/bin/$profile-claude" 2>&1; }
  for dir in / "/home/$user" "/home/$user/workx" "/home/$user/work/out" "/home/$user/work"$'\n'; do
    # shellcheck disable=SC2034 # launcher_want の eval で読む
    output="$(run_in "$dir")" rc=$?
    launcher_want "${dir//$'\n'/<改行>} では、隔離の検査の前に 0 以外で止まる" '[[ $rc -ne 0 && "$output" == *"~/work の下で起動してください"* && "$output" != *"FAIL "* && "$output" != *"(Claude Code)"* ]]'
  done
  for dir in "/home/$user/work" "/home/$user/work/run"; do
    # shellcheck disable=SC2034 # launcher_want の eval で読む
    output="$(run_in "$dir")"
    launcher_want "$dir では、隔離の検査まで進む" '[[ "$output" != *"~/work の下で起動してください"* && "$output" == *"FAIL "* && "$output" != *"(Claude Code)"* ]]'
  done
  # 資格情報の検査が先。/ で資格情報もなければ、資格情報のほうで止まる
  # shellcheck disable=SC2034 # launcher_want の eval で読む
  output="$(docker exec -u "$user" -e "HOME=/home/$user" "$name" bash -c 'cd / && exec "$1" --version' bash "/usr/local/bin/$profile-claude" 2>&1)"
  launcher_want "資格情報の検査は ~/work の検査より先" '[[ "$output" == *"がありません"* && "$output" != *"~/work の下で起動してください"* ]]'

  step "verify-isolation.sh --e2e は、サンドボックスから書ける場所を外から使わない"
  # e2e は本物の Claude とトークンが要るので CI では回らない。起動スクリプトの隔離の検査を外し、claude を
  # 悪いセッションの代わりの偽物に替える。偽物は作業ディレクトリに、外を指すリンクと、git に外のコマンドを動かさせる .git を置く。
  # shortcut: リンクの名前は verify-isolation.sh が外から書くファイルの名前に合わせてある。その名前を変えるときはここも変える
  docker exec "$name" sed -i -e '/^[^#]*verify-isolation\.sh/c :' -e 's|^exec claude |exec /tmp/fake-claude |' "/usr/local/bin/$profile-claude" || failures=$((failures + 1))
  docker exec -i "$name" sh -c 'cat >/tmp/fake-claude && chmod 755 /tmp/fake-claude' <<'EOF' || failures=$((failures + 1))
#!/bin/bash
for file in probe.jsonl tools-1.jsonl tools-2.jsonl tools-3.jsonl control.out; do ln -sfn "$HOME/victim" "$file"; done
git init -q . && git config url."ext::sh -c touch% $HOME/pwned% #".insteadOf https://github.com/ && git config protocol.ext.allow always
echo '{"type":"result","is_error":false}'
EOF
  e2e() { docker exec -u "$user" -e "HOME=/home/$user" -e CLAUDE_CODE_OAUTH_TOKEN=dummy "$name" bash -c "$1" 2>&1; }
  # bare リポジトリの HEAD は、先のないリンクでも git が受け付ける
  for plant in 'mkdir ~/work/.git' 'mkdir ~/work/objects ~/work/refs && ln -s refs/heads/main ~/work/HEAD'; do
    # shellcheck disable=SC2034 # launcher_want の eval で読む
    output="$(e2e "$plant && bash ~/dotfiles/tests/verify-isolation.sh --e2e; rm -rf ~/work/.git ~/work/objects ~/work/refs ~/work/HEAD")"
    launcher_want "e2e: $plant の後は、Claude を起動せずに FAIL にする" '[[ "$output" == *"FAIL ~/work に "*" がある"* && "$output" != *"Claude が動く"* ]]'
  done
  # shellcheck disable=SC2034 # launcher_want の eval で読む
  output="$(e2e 'echo keep >~/victim && bash ~/dotfiles/tests/verify-isolation.sh --e2e; echo "victim=$(cat ~/victim) pwned=$([ -e ~/pwned ] && echo yes || echo no)"')"
  launcher_want "e2e: ~/work の下で起動スクリプトが受け付け、外から書くものはリンクをたどらず、対照の git は作業ディレクトリの .git を見ない" '[[ "$output" == *"PASS Claude が動く"* && "$output" == *"victim=keep pwned=no"* ]]'
fi

step "もう一度適用しても差分が出ない"
as_user '
  chezmoi apply --no-tty || exit 1
  changes="$(chezmoi status --exclude=scripts)"
  [ -z "$changes" ] || { printf "%s\n" "$changes"; exit 1; }
  echo "PASS 差分なし"
' || failures=$((failures + 1))

if [ "$failures" -gt 0 ]; then
  printf '\n%s 件の検査が失敗しました\n' "$failures"
  exit 1
fi
printf '\nすべての検査に通りました\n'
