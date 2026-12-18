---
name: knowledge-capture
description: 開発中に分かった技術的な知見を、Privateリポジトリmarulabs-knowledgeの調査記録に残す。利用者が/knowledge-captureを実行したとき、記録を頼んだとき、または仕事の区切りで親エージェントから自動記録を委譲されたときに使う。
argument-hint: "[記録する内容のメモ]"
allowed-tools: Bash(git remote -v) Read(~/work/blog/marulabs-knowledge/**) Edit(~/work/blog/marulabs-knowledge/knowledge/**) Bash(git -C ~/work/blog/marulabs-knowledge add *) Bash(git -C ~/work/blog/marulabs-knowledge commit *) Bash(gh repo clone Maru32768/marulabs-knowledge ~/work/blog/marulabs-knowledge)
---

# 調査記録を残す

この会話で分かった知見を、`~/work/blog/marulabs-knowledge`の調査記録に書いてコミットする。Draftは作らない。

コマンドは、`~`を展開せず、`$(...)`や変数を入れずに、ここに書いた形のまま実行する。`allowed-tools`の許可がこの文字列に合い、許可の判定もできるようにするため。

1. **所属を確かめる。** `~/work/blog/marulabs-knowledge`がなければ、`gh repo clone Maru32768/marulabs-knowledge ~/work/blog/marulabs-knowledge`でcloneする。cloneできなければ、出力を返して止まる。あれば、今のディレクトリで`git remote -v`を実行する。remoteがGitHubの`Maru32768`のもの(`git@github.com:Maru32768/…`か`https://github.com/Maru32768/…`)、上流が公開されているOSSのclone、remoteのないリポジトリ、gitのリポジトリでない場所のどれかなら次へ進む。どれでもなければ、所属を利用者に1回だけ尋ねて、このターンを終える。続けてよいと答えが来たら、Skillツールで`knowledge-capture`をもう一度呼んでから2へ進む。`allowed-tools`の許可は、利用者が次のメッセージを送ると消えるため
2. **書式を読む。** `~/work/blog/marulabs-knowledge/CLAUDE.md`の全体と`templates/knowledge.md`を読む。書式はこれらに従う
3. **既存の記録を探す。** Grepツールで`~/work/blog/marulabs-knowledge/knowledge/`を、`project`の値と、エラーメッセージや関数名で探す。同じ問題の記録があれば、それに追記する。なければ新しく作る
4. **書く。** `type`を選び、その種類の見出しで書く。主張のすべてに根拠のラベルが付き、CLAUDE.mdのラベルの表が求める根拠が同じ記録に貼ってあれば、このステップは終わり
   - 使うのは、この会話に残っている事実だけ。圧縮などで細部が曖昧なら、今のディレクトリと`~/work/blog/marulabs-knowledge`の中を、Read、Grep、`ls`、`rg`で読み直すか、今のディレクトリで`git log`か`git rev-parse`を実行するだけで確かめ直す。ほかのコマンドは、承認を求められたり副作用を繰り返したりしうるので再実行しない。確かめられない事実は、CLAUDE.mdの書き方に従って書く
   - 載せてよいか迷う情報は省き、返信で、省いたものを載せてよいか尋ねる(CLAUDE.mdの「絶対のルール」6)。載せてよいと答えが来たら、Skillツールで`knowledge-capture`をもう一度呼んでから書き足す
5. **コミットする。** `<記録のパス>`はリポジトリからの相対パス。先に`mise -C ~/work/blog/marulabs-knowledge exec -- gitleaks dir --no-banner --redact -v --config .gitleaks.toml --exit-code 3 <記録のパス>`を、ほかのコマンドをつなげずに実行する。終了コードはBashツールの結果に出る。終了コードが0なら次へ進む。0の後に記録を直したら、もう一度実行する。3なら、出力の`Line`と`RuleID`が示す値を`[REDACTED]`に置き換えて、もう一度実行する。誤検出だと判断した値は、CLAUDE.mdの書き方に従って印を付けて残し、もう一度実行して0になるのを確かめ、そのことを返信に書く。それ以外の終了コードのときと、gitleaksを実行できなかったとき(許可されなかったときも)は、コミットせずに止まり、理由と、記録のパスがコミットされないまま残っていることを返す。次に`git -C ~/work/blog/marulabs-knowledge add <記録のパス>`を実行し、続けて`git -C ~/work/blog/marulabs-knowledge commit -m "<記録の内容を表す英語の1文>" -- <記録のパス>`でコミットする。パスを付けるのは、前からステージされていた変更をコミットに入れないため。コミットが成功したら、このステップは終わり。addかcommitが失敗したときは、出力を返して止まる。プッシュは利用者の指示を待つ
6. **返す。** 1〜3行で、記録のパス、`article`の判断、確かめられなかったことや省いたことを書く

## 自動記録(T3 Codeの親からの委譲)

T3 Codeで親エージェントが仕事の区切りに`delegate_task`から委譲したときは、上の通常手順の代わりにこの節に従う(単体CLIや手動の`/knowledge-capture`では上の1〜6と`allowed-tools`に従う)。

1. **所属･保存先･フックの確認(尋ねずに見送る)。** 知見元のリポジトリで`git remote -v`を実行し、GitHubの`Maru32768`のリモート(`git@github.com:Maru32768/…`か`https://github.com/Maru32768/…`)だけを対象にする。公開OSSのclone、他組織、remoteのないリポジトリ、gitの外、判定不能、または業務･機密の疑いがある場合は、尋ねずに見送り理由を1行返して終える。`~/work/blog/marulabs-knowledge`がなければ`gh repo clone Maru32768/marulabs-knowledge ~/work/blog/marulabs-knowledge`を実行し、失敗したら出力を返して終える。保存先の`git -C ~/work/blog/marulabs-knowledge remote get-url origin`が`Maru32768/marulabs-knowledge`を指していることも確かめ、異なれば書かずに止まる。新規cloneか既存cloneかを問わず、`$(git -C ~/work/blog/marulabs-knowledge rev-parse --git-common-dir)/hooks/pre-commit`が存在し実行可能かを確かめ、欠けていて`scripts/install-hooks.sh`があれば実行して導入する。導入後も欠けるか失敗したら、書かずに理由を返して終える
2. **根拠の原文を読む。** 親から渡されたスレッドIDに対し、`t3_thread_read(view: "activity")`でツール入出力の原文を読む(コミット差分に残らない一時コマンドやプローブの実行出力`[観測]`･`[再現]`が根拠のときは、親ブリーフに検索用の特徴語やコマンド断片を添え、子はそれを手がかりに該当項目を辿る)。応答サイズ上限で件数が絞られるため、`beforePosition`/`afterPosition`や`itemId`+`textOffset`で追い読みし、根拠がレビューや設計の子スレッドにある場合はその子スレッドIDも読む。`file_change`項目はパスのみで差分本文を持たないため、対象リポジトリのコードやコミット差分は読み取り専用(`Read`･`Grep`･`git -C <対象> log`/`rev-parse`/`show`)だけで補い、副作用のあるコマンドは再実行しない。親ブリーフ中の数値･順序･定数名は仮説として扱い、記録に書く識別子･順序･定数値は必ず対象ソースを直接読んで裏取りする。書式は通常手順2どおり`marulabs-knowledge/CLAUDE.md`と`templates/knowledge.md`を読む
3. **閾値と機密の判断。** 迷ったら書かない。新規作成は`[観測]`･`[出典]`･`[再現]`のどれかを原文付きで同じ記録に貼れるときだけ行い、根拠に届かないか機密の除外で根拠が成立しなくなるなら尋ねずに見送る。自動記録では誤検出の自己承認(`gitleaks:allow`の付与)をしない。`gitleaks`が値を検出(終了コード3)したら`[REDACTED]`へ置換して再検査し、伏せることで根拠が成り立たないか消えないならコミットせずに見送る
4. **書き手ロック取得→既存照合→編集→コミット。** 並列スレッドの同時書き込みや重複作成を防ぐため、長い調査が終わった後の編集･コミット区間だけ、`~/.local/state/knowledge-capture/marulabs-knowledge.lock`ディレクトリを`mkdir`でアトミックに取得する(親ディレクトリが無ければ先に作り、中にUTC時刻と子スレッドIDを`owner`へ書く。終了時は成否にかかわらず必ず削除する)。競合時は数秒おきに最大60秒待ち、`owner`の時刻が10分超の古い残骸なら1回だけ掃除して再取得を試みる。取得できなければ編集せず失敗を返して終える。ロック取得後に`Grep`で`~/work/blog/marulabs-knowledge/knowledge/`を検索し、同じ`project`かつ**同じ問題･主張･根拠**に該当する既存記録があれば新規作成せず追記して`updated`を更新する(着地後の委譲で該当する`status: open`記録が解決していれば`status: resolved`にする。同じ`project`でも別問題の`open`記録は閉じない)。編集後は通常手順5の`gitleaks`を実行し、対象パス限定で`add`･`commit`する(リポジトリの`pre-commit`フックも通す。`--no-verify`や`--no-gpg-sign`などの回避はしない)。`commit.gpgsign`のキャッシュ切れ(pinentry待ち)･gitleaks失敗･コミット失敗のときは、`git -C ~/work/blog/marulabs-knowledge reset -q -- <記録のパス>`でステージを戻してからロックを外し、失敗理由と未コミットファイルの有無を返して終える。プッシュはしない
5. **返す。** 1〜3行で、結果(作成/追記/クローズ/見送り/失敗)、記録のパス、`article`の判断、注意点だけを書く。子自身の返信に`記録候補:`は付けない
