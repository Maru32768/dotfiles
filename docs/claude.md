# Claude Code の設定

Windows と WSL で同じ設定を使うため、共通部分を chezmoi で管理する。

| ファイル | 内容 |
|---|---|
| `home/.claude-settings.json` | 共通の設定 (プラグイン、マーケットプレイス、フックなど) |
| `home/.chezmoitemplates/claude-shared-settings.json.tmpl` | `home/.claude-settings.json`に`review-loop`台帳の`additionalDirectories`を合成し、`work = true`では非商用プラグイン(`modularity`)を外す共通テンプレート |
| `home/dot_claude/modify_settings.json` | 共通の設定を `settings.json` へマージする (chezmoi のテンプレートなので両 OS で動く)。review-loopが台帳を置くディレクトリへの許可も足す(「review-loopの台帳の置き場」) |
| `home/dot_config/dotfiles/claude-shared-settings.json.tmpl` | 追加プロファイル同期用の共通設定JSON(`~/.config/dotfiles/claude-shared-settings.json`、非Windows･`agent`以外) |
| `home/dot_local/bin/executable_sync-claude-profiles` | `~/.claude-profiles/<名前>/`配下の追加プロファイルへ正本の4項目を同期するコマンド(`--dry-run`対応) |
| `home/run_after_80-claude-profiles.sh` | `chezmoi apply`の最後に`sync-claude-profiles`を実行する(プロファイルが無ければ何もしない) |
| `home/.agent-instructions.md` | Claude Code(`~/.claude/CLAUDE.md`)、Codex(`~/.codex/AGENTS.md`)、Antigravity(`~/.gemini/AGENTS.md`と`~/.gemini/config/AGENTS.md`)で共有するユーザー全体の指示の正本。dotfilesでの設定管理、日本語の表記、タスクの進め方、コードコメント、コミットとレビューの決まり、技術的な知見の記録を提案する決まりを書く。`agent`には置かない |
| `home/dot_claude/CLAUDE.md.tmpl` | `home/.agent-instructions.md`を展開し、末尾に`@~/.claude/pstack-models.md`を足す |
| `home/dot_claude/rules/` | 環境で変わる指示(「環境で変わる指示」)。`agent`には置かない |
| `home/.chezmoitemplates/cua-driver.md.tmpl` | Cua Driverの使い方の指示。Cua Driverを入れる環境でだけ中身を出し、`rules/cua-driver.md`とCodex･Antigravityの`AGENTS.md`の末尾に展開する(｢環境で変わる指示｣) |
| `home/dot_claude/pstack-models.md` | pstack のロールごとのモデル。`/setup-pstack` が書き、`CLAUDE.md` の `@` 行で読み込む |
| `home/dot_claude/skills/` | 自作のスキルのClaude Code側。共通のスキルは`home/dot_agents/skills/`から`include`で展開し、Claude Code専用(`usage-cap`)だけここに直接置く(`docs/skills.md`) |
| `home/.hooks-src/block-signing-bypass/` | 署名の回避を止めるフック(Go) |
| `home/.hooks-src/ja-style/` | 足した行の日本語の表記を検査するフック(Go) |
| `home/.hooks-src/ensure-command-timeout/` | Antigravityの`run_command`に通知タイムアウトを補完するフック(Go) |
| `home/.hooks-src/jigu-guard/` | `jigu`の着地前関所(`PreToolUse`)と状態注入(`SessionStart`･`PreInvocation`)を行うフック(Go) |
| `home/run_onchange_after_20-build-hooks.*` | フックをテストしてビルドする (`.sh` と `.ps1`) |

## 反映

```bash
chezmoi diff    # 差分を見るだけ
chezmoi apply   # 反映する
```

- `settings.json` は Claude Code 自身も書き換えるので、丸ごと置き換えずにマージする。
- Claude Code が書き換えると並び順が変わるので、`chezmoi status` には差分が出続ける。`doctor` はこのファイルを比べず、フックの登録だけを確かめる。
- モデルと effort は画面から変える個人の選択なので、共通の設定に入れない。
- 環境固有のキーは残り、同じキーは共通の設定が優先される。配列は丸ごと置き換わるので、共通の設定にある `hooks.PreToolUse` に環境固有のフックを足しても次の反映で消える。
- フックはソースが変わると自動でテストとビルドが走る。テストが落ちたら置き換えない。

どちらかの環境で `/config` などから変えた設定を共通にしたいときは、`home/.claude-settings.json` に書き写して反映し直す。

## プラグイン

プラグインは`home/.claude-settings.json`の`enabledPlugins`に`<プラグイン>@<マーケットプレイス>`で書き、`true`で有効、`false`で無効にする。公式の`claude-plugins-official`以外のマーケットプレイスは、`extraKnownMarketplaces`に出どころ(`source`)を書く。

第三者のマーケットプレイスを固定するときは、`source`を`github`にし、`ref`にコミットのハッシュ(40桁の小文字)を書く。プラグインはスキルと同じくエージェントへの指示なので、知らないうちに中身が変わらないようにする(`docs/skills.md`の｢方針｣)。

```json
"pstack-claude": {
  "source": {
    "source": "github",
    "repo": "michael-denyer/pstack-claude",
    "ref": "<40桁のハッシュ>"
  },
  "autoUpdate": true
}
```

- `ref`にコミットのハッシュを書けるのは、Claude Code 2.1.324から。
- マーケットプレイスの固定が効くのは、`marketplace.json`がマーケットプレイスの中の相対パス(pstackの`./plugins/pstack`など)で指すプラグインだけ。別のリポジトリを指すプラグインには効かない。
- `autoUpdate`は`source`と同じ階層に書く。第三者のマーケットプレイスは既定では自動で更新されない。`ref`がコミットのハッシュなら、更新しても固定したコミットより先には進まない。
- `ref`を書き換えて反映すると、次に対話のセッションを始めたときに、Claude Codeが、固定したコミットでマーケットプレイスを取り直す。それまでは`claude plugin`のコマンドから、そのマーケットプレイスが見えない。`claude -p`の実行では取り直さない。
- 入れたプラグインは、マーケットプレイスを取り直した後も前の版のまま。`claude plugin update <プラグイン>@<マーケットプレイス>`で、固定したコミットの版に入れ替え、セッションを始め直す。`autoUpdate`が`true`でも、起動しただけでは入れ替わらなかった(2026-11-18にClaude Code 2.1.325で確かめた)。

固定したコミットは`provision/update-skills.sh`が、スキルと同じく上流の既定のブランチの最新に上げる。対象は、`source`が`github`で`ref`がコミットのハッシュのマーケットプレイスだけ。週1回のPRにもスキルと並んで出る(`docs/skills.md`の｢更新する｣)。

`modularity@vladikk-modularity`(`vladikk-modularity`)は非商用ライセンス(CC BY-NC-SA 4.0)のため、`work = true`の環境では`claude-shared-settings.json.tmpl`が`enabledPlugins`と`extraKnownMarketplaces`から外す。私用から`work = true`へ切り替えた端末では、下の削除コマンドに加えて残骸(`rm -rf ~/.claude/plugins/{cache/vladikk-modularity,marketplaces/vladikk-modularity,data/modularity-vladikk-modularity,.install-manifests/modularity@vladikk-modularity.json}`、追加プロファイルがあるときは各`~/.claude-profiles/<名前>`でも`CLAUDE_CONFIG_DIR`付きの削除コマンドと残骸削除、また`settings.json`に`false`等でキーが残っていれば削除)まで消す(`doctor`がすべて検査する)。

共通の設定からプラグインやマーケットプレイスを消しても、今ある環境からは消えない。マージは`settings.json`にあるキーを消さないため。環境ごとに、次を実行して消す。

```bash
claude plugin uninstall <プラグイン>@<マーケットプレイス>
claude plugin marketplace remove <マーケットプレイス>
```

## 環境で変わる指示

`CLAUDE.md`はどの環境でも同じ中身にし、環境で変わる指示は話題ごとのファイルにして`home/dot_claude/rules/`に置く。Claude Codeは`~/.claude/rules/`の`.md`も、`CLAUDE.md`と同じくユーザー全体の指示として読む。どのファイルをどの環境に置くかは、`cua-driver.md`のほかは`home/.chezmoiignore`で決める。

| ファイル | 内容 | 置く環境 |
|---|---|---|
| `plamo.md` | PLaMo 3 Translateの使い方(`docs/tools.md`) | Windowsだけ。WSLのLinuxのプロセスはNATのネットワークで動くので、Windowsの`127.0.0.1`で待ち受けるサーバーに届かない |
| `secrets.md` | APIキーを`op-run`で渡す決まり(`docs/secrets.md`) | mac以外 |
| `pr.md` | PRの作り方と、レビューコメントへの返信の決まり | chezmoiのデータで`work`が`true`の機械(`docs/mac.md`) |
| `pstack.md` | pstackプラグイン無効時の`pstack:*`サブエージェント読み替えと`no-comments`の運用ガード | Claude Codeを使う全環境(`agent`以外) |
| `cua-driver.md` | Cua Driverでデスクトップアプリを操作するときの決まり(`docs/tools.md`) | Cua Driverを入れる環境(`70-cua-driver.*`を実行する環境)。`.chezmoiignore`ではなく、`home/.chezmoitemplates/cua-driver.md.tmpl`の条件で決める。中身が空になる環境では、chezmoiはファイルを置かず、既にあれば消す |

- `work`が無い設定(`work`ができる前に`chezmoi init`した機械の設定)では、`false`として扱う。
- `work`が`true`の環境では、個人リポへ書き込む`knowledge-capture`と`frontier-watch`を`.chezmoiignore`で配布除外し、非商用プラグイン(`modularity@vladikk-modularity`)を共通設定から外し、`~/.config/dotfiles/scope`に`work`を書き出す(`docs/mac.md`)。
- `work`を`false`に戻しても、すでに置いた`pr.md`は消えない。同様に、既存の`work`端末へ新しく除外を足しても配置済みのスキルは消えない(`chezmoi`は無視するようになったファイルを消さないため)。`doctor.sh`が残留を検査する。
- CodexとAntigravityには`rules/`にあたる仕組みが無い。Cua Driverの指示だけは、`AGENTS.md`の末尾にも足す。
- `tests/ci/render.sh`は、指示(`CLAUDE.md`と`rules/`)にPLaMo、`op-run`、PR運用、Cua Driverが出るかを環境ごとに確かめる。Cua Driverの指示が`70-cua-driver.*`を実行する環境にだけ置かれることと、Codex･Antigravityの`AGENTS.md`が共通の指示にCua Driverの指示を足したものであることも確かめる。`CLAUDE.md`がどの環境でも同じことと、`work`が無い設定で適用できることも確かめる。

## compact

会話をcompactする時期を、既定より早める。main会話は毎回、文脈全体をキャッシュから読み直すので、文脈が小さいほど1回に送るトークンが減る。

- `autoCompactWindow: 500000`: 50万トークンでcompactする。既定では、1Mのモデルで約97万トークンまで待つ。値はモデルのコンテキストウィンドウで頭打ちになる。`/autocompact`で決めた値はモデルごとに`modelSettings`へ保存され、こちらより優先される。
- `idleCompaction: true`: 20万トークン以上の会話から離れると、1時間のキャッシュが切れる前にcompactする。戻ったときに、会話全体をキャッシュへ書き直さずに済む。1時間のキャッシュが使われるのは定額プランのmain会話だけなので、キャッシュが5分で切れるサブエージェントでは動かない。

compactが増えると、序盤の細かい指示が要約で落ちやすくなる。決めたことは会話の外(issue、PR、コミット)に残す。

## review-loopの台帳の置き場

`modify_settings.json`が`permissions.additionalDirectories`に`<ホーム>/.local/state/review-loop`を足す。review-loopは台帳をここに置く(`home/dot_agents/skills/review-loop/SKILL.md`の0)。このディレクトリは作業ディレクトリと同じ扱いになり、読むときに確認が出ない。書き込みの確認は今の権限モードに従い、`acceptEdits`では出ない。

- ほかの置き場は向かない。セッションのscratchpadは、セッションが終わると消えることがあり、別のセッションからは見つからない。リポジトリの`.git`と`.claude`はClaude Codeの保護パスで、書き込みのたびに確認が出る。作業ツリーに置くと、リポジトリごとに無視の規則を足さない限り、台帳が`evidence.sh`の指紋に入る。
- 足すパスはchezmoiの`.chezmoi.homeDir`から作った絶対パスにする。`~`で書いたパスをClaude Codeが展開するかは、公式の文書に書かれていない。
- `additionalDirectories`はファイルを読み書きできるようにするだけで、そこからCLAUDE.md、スキル、設定を読み込まない(公式の文書の「Additional directories grant file access, not configuration」)。
- Claude Codeは、セッションの開始時に無い追加のディレクトリを、警告を出さずに外す(本体のコードで確かめた)。そこで、chezmoiが`home/dot_local/state/review-loop/.keep`から、このディレクトリを反映のときに作る。
- 配列は丸ごと置き換わるので、環境ごとに`permissions.additionalDirectories`へ足したディレクトリは、反映のたびに消える。
- `agent`と`research`には`~/.claude`を置かないので、この許可も入らない。台帳の置き場も作らない(`home/.chezmoiignore`)。
- `tests/ci/render.sh`は、反映で`permissions`に足されるのが台帳の置き場だけであることと、既存の`permissions.allow`が残ることを確かめる。

## 使用量の記録

新しいセッションを始めるたびに、`home/.claude-settings.json`と`home/dot_codex/hooks.json.tmpl`のSessionStartフックが、`usage-log collect`をバックグラウンドで動かす(Claude Codeは`async: true`、Codexは切り離したバックグラウンドプロセスで起動)。AntigravityはT3 Code標準のUsage機能を使う。Claude Codeがセッションのログを30日で消すので、このコマンドはログが消える前に、API呼び出しごとのトークン数と、その時刻やスキルなどの属性を`~/.local/state/usage/usage.sqlite3`に写す。会話の中身は写さない。Codexの記録(`~/.codex/sessions`と`archived_sessions`)も同じように写す。集計には`usage-log report`を使う(`docs/tools.md`)。

- 初回は残っているログを全部読むので、数分かかる(2026-11-14に約1,900ファイルで約2分)。2回目からは、新しいログと、大きさか更新時刻が変わったログだけを読む。
- 非同期のフックの失敗は画面に出ない。uvが見つからないときも、記録が増えないだけになる。記録が増えているかは、`usage-log report --by day`で確かめる。
- ログの形式はClaude Codeの内部のもので、公式には版で変わりうるとされている。`usage-log`は、JSONとして読めない行と、読めても形の違う行(トークン数を数として読めない、スキルやモデルが文字列でないなど)を、その行だけ飛ばして数える。飛ばした行の数は、`collect`の出力と、`report`の表の最後に出る。フックの`collect`は何も出さないので、形式が変わって記録される呼び出しが減っていないかは、`report`で確かめる。数はログごとに最後に読んだときのもので、伸びたログを読み直すと数え直す。
- サブエージェントの呼び出しは、自分にスキルが無く、それを起こした親の呼び出しにもスキルが無いと、「(なし)」に入る(2026-11-14に、サブエージェントの呼び出しの76%)。workflowで動いたサブエージェントは、`.meta.json`に親の呼び出しが無いので、自分にスキルが無ければ「(なし)」に入る。
- 呼び出しのスキルは、ログの`attributionSkill`による。スキルを呼ぶと、そのターンの残りの呼び出しは、そのスキルに付く。次のターンで外れる。ターンは、利用者の発言のほか、バックグラウンドで動いたサブエージェントの報告や、バックグラウンドの完了通知でも始まる(前景のサブエージェントの報告は、同じターンの中に返る)。ターンの途中の自動compactでは外れない(2026-11-14に手元のログで確かめた)。このため、バックグラウンドのサブエージェントを待つ仕事では、最初の通知より後の本体の呼び出しと、そこから起こしたサブエージェントが「(なし)」に入る。スラッシュコマンドで呼んだスキルは、そのターンの最初の応答から付く。
- SSHのリモートのセッションでは、サブエージェントのログが`subagents/`の外にあり、`.meta.json`に種類も説明も無い。こうしたサブエージェントの呼び出しは、`report --by agent`と`--by agent-type`で「(種類不明)」にまとまる。手元のサブエージェントでも、`.meta.json`が無いか、そこに種類が書かれていなければ、同じく「(種類不明)」に入る。
- セッションを再開すると、サブエージェントのログが`.meta.json`を持たずに新しいセッションへ写される。forkのログは、親の履歴を写して持つ。同じ応答は`message.id`で1回だけ数え、種類、説明、スキルは、元のログらしい方(種類が分かる、本体、fork、種類不明の順)のものを使う。トークン数は大きい方を使う。
- Claude Code 2.1.284〜2.1.304(2026-09-29〜10-21)が書いたサブエージェントのログでは、応答の最後の行も、出力トークン数が途中の値のことが多い(2026-11-14の手元のログで、この版のサブエージェントの応答の約4分の3)。ログに最後の値が無いので、この期間のサブエージェントの出力と費用は少なく出る。2.1.308からは、ほとんど起きていない。

### 大きい仕事の上限

多くの成果物を作る仕事や長いループが、週の枠を使い切ってほかの作業を止めないように、上限を決められる。`usage-log cap 70`で、週の枠(全モデル)の消費率が70%に達したら大きい仕事を止める、と決める。消費率は、ほかの作業で使った分も含む。モデルごとの週の枠(「Weekly · Fable」など)は見ないので、そちらが先に尽きることはある。上限は記録と同じディレクトリの`weekly-cap`に書かれる。WindowsとWSLではホームが違うので、上限は決めた側のセッションにだけ効く。`usage-log cap`は今の上限を出し、`usage-log cap off`は上限を外す。リセットの前日に枠を使い切りたいときは、上限を外すか上げる。

- 大きい仕事の指示に、`usage-cap`で週の枠の上限を確かめながら進めるよう書く。本体は、仕事を始める前、単位を終えるたび、サブエージェントをまとめて起こす前に、小さいサブエージェントを起こし、`usage-cap`スキルで確かめさせる。サブエージェントは、上限のファイルと、デスクトップアプリの`get_usage`ツールが返す週の消費率(「Weekly · all models」)を読み、`CONTINUE`か`STOP`と報告を返す。`STOP`なら、本体は新しい単位を始めずに止まって報告する。上限は確かめるたびに読み直すので、仕事の途中で変えてもよい。
- 確かめをサブエージェントに任せるのは、本体でスキルを呼ぶと、そのターンの残りの呼び出しがスキルに付き、`report --by skill`で仕事の費用が`usage-cap`に入るため。サブエージェントの中でスキルを呼んでも、帰属は変わらない(2026-11-14の手元のログで、スキルを呼んだサブエージェント304件のうち303件で、呼んだ後の行の`attributionSkill`が呼ぶ前と同じだった)。確かめの費用は、起こした本体の呼び出しのスキル(無ければ「(なし)」)に入り、`usage-cap`には付かない。スキルの許可(`allowed-tools`)は呼んだターンの間しか効かないが、サブエージェントは確かめのたびに新しく呼ぶので、毎回効く。本体はスキルを呼ばないので、委ねる手順はスキルの一覧の説明(description)に書いてある。
- ただし、このデスクトップアプリのAgentツールでは、サブエージェントはいつもバックグラウンドで動く(2026-11-14)。その報告で本体の新しいターンが始まり、帰属が外れるので、確かめの後の本体の呼び出しは、仕事のスキルではなく「(なし)」に入る。大きい仕事の費用は、`report --by session`か`--by project`で見る。
- 止まるのは指示に従うエージェントだけで、フックのように強制はしない。フックで強制するには、フックから`get_usage`の消費率を読んで上限と比べる必要があるが、その手段を確かめていないため(MCPのツールを呼ぶ`mcp_tool`のフックは、ツールの出力を返すだけで、比べる処理を持てない)。
- スキルは消費率を`get_usage`から読むので、デスクトップアプリの中でしか使えない。ターミナルの`claude`には`get_usage`が無いので、上限があれば、スキルは`STOP`を返す(ステータスラインは消費率を受け取るが、デスクトップアプリでは動かない)。
- スキルの`allowed-tools`で、確認なしに使えるようにするのは、上限のファイルを読むことと`get_usage`を呼ぶことだけ。

## 署名回避を止めるフック

Claude Code(`Bash`/`Edit`/`Write`)、Codex(`Bash`/`apply_patch`)、Antigravity(`run_command`とファイル編集ツール)の`PreToolUse`で動き、コミット署名を回避する操作を拒否する。バイナリは共通の`~/.agents/hooks/block-signing-bypass`(Windowsは`.exe`)に置き、入力JSONの形からClaude Code･Codex形式とAntigravity形式を判別する。

| エージェント | 登録ファイル | 対象ツール |
|---|---|---|
| Claude Code | `~/.claude/settings.json`(`home/.claude-settings.json`) | `Bash`、`Edit`、`Write` |
| Codex | `~/.codex/hooks.json`(`home/dot_codex/hooks.json.tmpl`) | `Bash`、`apply_patch` |
| Antigravity | `~/.gemini/config/hooks.json`(`home/dot_gemini/config/hooks.json.tmpl`)およびT3 Codeプロファイル同期(`home/run_onchange_after_65-t3-antigravity-hooks.*`) | `run_command`、`edit_file`、`write_file`、`replace_file_content`、`multi_replace_file_content`、`write_to_file` |

| 種類 | 例 |
|---|---|
| 署名を外すフラグ | `--no-gpg-sign`, `git tag --no-sign` |
| Gitフックを回避するフラグ | `--no-verify`, `git commit -n` |
| 一時的な設定の上書き | `git -c commit.gpgsign=false`, `git -c gpg.program=...`, `git -c core.hooksPath=...` |
| 署名･フック設定の変更 | `git config commit.gpgsign false`, `git config core.hooksPath ...`, `--unset`, 別のファイルを読ませる`include.path`と`includeIf.*.path` |
| 環境変数での回避 | `GIT_CONFIG_GLOBAL=...`, `HOME=... git` |
| `git commit` を通らないコミット | `git commit-tree`, `git fast-import` |
| 設定ファイルの直接編集 | `.gitconfig`, `.gitconfig.local`, `.git/config` |

設定の読み取りと通常の `git commit` は通る。署名できないときは、Claude が失敗を報告して止まるので、自分のターミナルでコミットする。

発動の確認は、Claude に次の無害なコマンドを実行させる。拒否されれば動いている。

```bash
true # hook test: --no-gpg-sign
```

### 制限

- コマンド文字列の照合なので、スクリプトファイルに書いて実行するなどの方法はすり抜ける。
- 禁止フラグに言及しただけのコマンド (コミットメッセージや `grep`) も拒否される。
- フックの起動に失敗すると、エラーを報告してコマンドは実行される。
- Claude CodeのWindows環境ではコマンドの書き方がGit Bash前提で、PowerShellでは動かない。Claude CodeはGit Bashがあればそれを使う。CodexとAntigravityの`hooks.json`は、`chezmoi`がOSごとの絶対パスで書き出す。
- エージェントがフック自体や`settings.json`･`hooks.json`を書き換えることは止めていない。

確実に止めるには、GitHub のブランチ保護で署名を必須にする。

### Go で書いている理由

- Bash / Edit / Write の実行ごとに動くので、起動が速いほうがよい。計測では WSL で 4 ms、Windows で約 29 ms (Git Bash の起動分を除く) で、Perl や node より速かった。
- ビルド済みのバイナリを置くので、実行する環境にランタイムが要らない。
- 同じソースを Windows 用にもビルドできる。

### テスト

```bash
cd home/.hooks-src/block-signing-bypass && go test ./...
```

止めるコマンドと通すコマンドの一覧は `main_test.go` にある。回避方法を見つけたら、ここにケースを足してからルールを直す。

## 日本語の表記を検査するフック

`home/.hooks-src/ja-style/`は、Claude Code(`Edit`/`Write`の`PostToolUse`)、Codex(`apply_patch`の`PostToolUse`)、Antigravity(ファイル編集ツールの`PostToolUse`と次の`PreInvocation`)で動くフック。バイナリは共通の`~/.agents/hooks/ja-style`(Windowsは`.exe`)に置く。足した行のうち日本語を含む行を、`home/.agent-instructions.md`の｢日本語の表記｣の規則で検査し、違反の`ファイル:行`と直し方をエージェントに返す(Claude Codeはstderr+exit 2、Codexは`additionalContext`、Antigravityは一時ファイル経由で次の`PreInvocation`の`systemMessage`)。CodexとAntigravityでは、編集した行を1つに特定できないとき、候補の行に共通する違反を行番号なしで返す。Antigravityで大きな範囲を置換したときは、置換前の範囲に無かった行を検査する。

| 検査すること | 例 |
|---|---|
| 全角の英数字、丸括弧、カギカッコ、中黒 | `ＡＩ`、`（分）`、`「保存」`、`設計・開発` |
| 日本語と英数字の間のスペース | `AI を使う`、`` `chezmoi` で `` |
| 丸括弧の内側と外側のスペース | `更新間隔 (分)`、`( 分)` |
| カギカッコと中黒の前後のスペース | `｢保存｣ を押す`、`設計 ･ 開発` |

- 変えていない行は報告しない。規則はファイル全体を一括で書き換えることを禁じていて、報告するとそれを促すため。EditやWriteで変えた行は、前からある違反も報告する。
- インラインコードとURLの中身、Markdownのコードブロックの中は検査しない。
- 止めずに報告するだけで、直すかはClaudeが決める。引用、外部のデータ、履歴などの対象外にあたるか、プロジェクトに別の規則があるかは、文脈でしか決まらないため。
- スペースは、日本語と英数字の間、日本語と丸括弧の間、カギカッコと中黒の前後だけを見る。英単語の中のスペースは日本語と隣り合わないので、報告しない。`/`や`·`の前後と、行頭の`- `の後ろのスペースも、記号の隣にあるので報告しない。

テストは`cd home/.hooks-src/ja-style && go test ./...`で動かす。報告する行と報告しない行の一覧は`main_test.go`にあり、検査を変えるときは、ここにケースを足してから`main.go`を直す。

## コマンド通知タイムアウトを補完するフック

`home/.hooks-src/ensure-command-timeout/`は、Antigravityの`run_command`に対する`PreToolUse`フック。バイナリは`~/.agents/hooks/ensure-command-timeout`(Windowsは`.exe`)に置き、`home/dot_gemini/config/hooks.json.tmpl`とT3 Codeプロファイル同期(`home/run_onchange_after_65-t3-antigravity-hooks.*`)で登録する。

`IsDaemon`が`true`ではなく、`NotificationTimeoutSeconds`が未指定または0以下の呼び出しに、`overwrite`で既定値(180秒)を補完して返す。バックグラウンド実行になったコマンドが子プロセスのパイプ残存などで終了しないときに、無期限待機になるのを防ぐ。テストは`cd home/.hooks-src/ensure-command-timeout && go test ./...`で動かす。

## 複数アカウント(`CLAUDE_CONFIG_DIR`)

T3 Codeなどで複数のClaudeアカウントを使い分けるとき、追加の`CLAUDE_CONFIG_DIR`を`~/.claude-profiles/<名前>`配下に置くと、`chezmoi apply`(または`sync-claude-profiles`の単独実行)で正本(`~/.claude`)の共通資産を実ファイルとして同期できる(macOS･Linuxの`main`環境が対象。`~/.claude-profiles`が無ければ何もしない)。公開リポジトリにアカウント名や個数を書かずに管理できる。

同期するのは次の4項目だけ。これ以外のファイル･ディレクトリ(認証情報、`.claude.json`、`projects/`、`plugins/`等)は触らず、アカウントごとに分離する。

| 同期対象 | 扱い |
|---|---|
| `CLAUDE.md` | 正本(`~/.claude/CLAUDE.md`)と差分があればatomicに置換 |
| `rules/` | 正本(`~/.claude/rules/`)と完全ミラー(ドット始まりは対象外) |
| `skills/` | 正本(`~/.claude/skills/`)と完全ミラー(ドット始まりと`synced`は対象外) |
| `settings.json` | `~/.config/dotfiles/claude-shared-settings.json`の共通キーを既存JSONへ再帰マージ(`modify_settings.json`と同じ規則。環境固有の`model`や`permissions.allow`は残る) |

- 同期する4項目は正本の写しであり、プロファイル側で直接編集･追加した`rules/`や`skills/`は次の同期で上書き･削除される。退避用ディレクトリは`.`で始まる名前にすれば対象外になる。
- 事前確認は`sync-claude-profiles --dry-run`を使う。
- 既存`settings.json`が壊れたJSONや空ファイルのとき、または正本･同期先にシンボリックリンクが混入しているときは、そのプロファイルの書き込みを中止してエラーを返す。
- `work = true`の端末(または`~/.config/dotfiles/scope`が`personal`以外の環境)で正本に除外スキル(`knowledge-capture`･`frontier-watch`)や非商用プラグインの共通設定(`modularity@vladikk-modularity`)が残っているときは、流出や誤配布を防ぐため同期を拒否する。
- 強制終了等でロック(`~/.claude-profiles/.sync.lock`)が残った場合は、他の同期プロセスが無いことを確認してから`rmdir ~/.claude-profiles/.sync.lock`で解除する。

### 新しいプロファイルの追加手順

```bash
mkdir -p ~/.claude-profiles/<名前>
sync-claude-profiles --dry-run   # 予定を確認
chezmoi apply                    # または sync-claude-profiles
CLAUDE_CONFIG_DIR="$HOME/.claude-profiles/<名前>" claude
```

- **初回は対話で1回起動する:** 非対話起動(`claude -p`相当)だけではマーケットプレイスやプラグインが取り込まれないため、作成直後に上のように対話起動してログインとプラグイン導入を済ませる。プラグインの更新(`claude plugin update`)や削除もプロファイルごとに行う。
- **macOS Keychainのパス一致:** macOS版Claude Codeは`CLAUDE_CONFIG_DIR`の文字列ごとにKeychainエントリを分ける。正本は`CLAUDE_CONFIG_DIR`を未設定のまま使い、追加プロファイルは初回ログイン時とクライアント(T3 Code等)設定の双方で、末尾`/`無しの展開済み絶対パス(`/Users/<user>/.claude-profiles/<名前>`)を完全に揃える。
- **使用量の記録(`usage-log`):** `usage-log collect`は既定で`~/.claude/projects`のみを集計するため、追加プロファイル側のセッション使用量は自動集計されない。
