# T3 Codeでのオーケストレーションと業務環境対応

T3 CodeのMCPツール(`orchestrator_capabilities`･`delegate_task`)が使える環境では、シェルの`codex review`や`agy -p`ではなくT3 Codeの委譲機構を使って役割分担する。ツールが無い環境(単体のClaude Code / Codex CLI)では、この文書を使わず従来の手順で進める。

## 1. 利用可能プロバイダの判定(着手時に1回)

スレッドの最初に`orchestrator_capabilities`を1回だけ呼び、`canRunChildTask: true`のプロバイダを確認する。確認できないプロバイダや無効(`Provider instance is disabled.`)なプロバイダは使わず、CLIコマンドへ無断フォールバックもしない。

モデルIDは特定バージョンを固定せず、`orchestrator_capabilities`の初回応答から以下の**系統名パターン**の最新版を選ぶ(エラー発生時または利用者がプロバイダ･省略モデルを明示変更したときだけ`search: "<系統名>"`で再確認する)。各系統の得意領域･コスト/速度帯･思考強度の既定値と、調査･バグ特定･UI･文書推敲･軽量処理を含むタスク別ルーティングは`references/models.md`を参照する。

| 環境パターン | 判定条件 | 親オーケストレーター | 実装担当(Track B) | 独立レビュー･上流批判 |
|---|---|---|---|---|
| **個人T3 Code(Antigravity有効)** | `antigravity`が有効 | Antigravity(最新`gemini-*-neon`, `thought_level: "high"`) | 親(最新`gemini-*-neon`)が単一逐次で実装。重要ロジック･難所(`arena`相当)のみ`isolation: "worktree"`で最新`gpt-*-sol`(`reasoningEffort: "high"`)や最新`claude-opus-*`と並列実装して1案採択･強み移植 | **設計批判･高リスク･大きい区切り**: 最新`claude-fable-*` + 最新`gpt-*-astra`(`reasoningEffort: "high"`) + 最新`gemini-*-carbon`(`thought_level: "high"`)の3者並列。<br>**通常スライス**: 最新`claude-fable-*` + 最新`gpt-*-astra`の異ファミリー2名並列(設計を跨ぐ変更では最新`gemini-*-carbon`を追加)。Neon自身はレビュアーに使わない |
| **業務T3 Code(Antigravity無効)** | `antigravity`が無効または不在 | Claude(最新`claude-opus-*`または最新`claude-fable-*`) | 親が単一逐次で実装(重要ロジックの並列比較や非共有スライス並列のみ`delegate_task`+`isolation: "worktree"`) | `delegate_task`(`role: "review"`)でClaude(最新`claude-fable-*`/`claude-opus-*`)と、有効ならCodex(最新`gpt-*-astra`)。Antigravityは起動しない |
| **単体CLI(非T3 Code)** | `orchestrator_capabilities`が無い | 起動元のエージェント本体 | 単一逐次実装(またはネイティブの実装サブエージェント) | ネイティブのサブエージェントと利用可能なCLI(`codex review`等) |

## 2. 委譲時のルール

- **通常実装は単一逐次、並列はworktreeに限定**: 通常のスライスは親がクリーンな作業ツリー(無関係な未コミット変更があれば別worktree)上で`jigu gate`を回しながら単一逐次で実装する。契約を共有する並列書き込みは避け、`isolation: "worktree"`による並列実装は｢完全に独立した非共有スライス｣か｢壊すと痛い中核ロジック･難所のBest-of-N比較(`arena`)｣に限定する。
- **Neon実装は必ず異ファミリー監査で締める**: Neonは自己チェックが甘くなりがちなため単独完了にせず、通常スライスでも最新`claude-fable-*`+最新`gpt-*-astra`の読取専用レビューを通す。設計批判･高リスク･複数層を跨ぐ変更では最新`gemini-*-carbon`を加えた3者並列(Fable: 仕様･UX、Astra: 並行性･境界･型、Carbon: 設計整合･前提)を標準とする。
- **UI変更は実画面の見た目を確認する**: DOMテストと静的レビューだけでははみ出し･幅崩壊･無装飾ボタンを見落とす。UIやCSSを変更したスライスは、実画面のスクリーンショット目視とレイアウト自動検査を完了条件に含める。はみ出しの自動検査は`overflow: hidden`な親の`scrollWidth <= clientWidth`だけに頼らず、対象要素と可視コンテナの`boundingBox`包含で判定し、新規UIやモバイル対象の変更ではモバイル幅を含む実画面スクリーンショット目視を併用する。
- **読取専用レビュー･上流批判は毎回新規`delegate_task`**: 既存の子スレッドへ`t3_thread_send`せず、白紙コンテキストの`delegate_task`(`role: "review"`)を起こす。対象SHA範囲･変更意図･`jigu gate`の`oracle_diff`のみを渡し、親の仮説や議論ログを渡さない。`isolation: "worktree"`を使うときは未コミット変更がコピーされないため、必ずコミット後に委譲する。全スライスのレビューで、以下3点を同時出力させて完了ブリーフ(`references/report.md`)の素材にする(追加エージェントは増やさない)。
  1. 再現または静的根拠のある`Must`/`Should`欠陥(仕様から説明できない既存テスト変更･期待値緩和を含む)
  2. 仕様に明記が無くコード側で決めた独自判断･境界挙動(最大3件、`file:line`付き)
  3. 構造･命名･重複解消のリファクタ候補(単なる好み`nit`は捨て、明確に保守性･可読性が上がるものだけ最大2〜3件、無ければ0件。`SKILL.md`の自動適用条件をすべて満たすか外れるかを付記し、レビュアー自身は編集しない)
- **並列`delegate_task`の完了待機**: T3 Codeの`delegate_task`はT3ホスト側で継続し、Antigravity ACPのターン再起動通知(`subagents and background tasks have been stopped`)では停止しない。複数並列で委譲したうち一部が先に完了してスレッドが再開したときは、残りの実行中タスクに`task_status`ポーリングや再委譲を行わず、そのままターンを終えて残りの完了通知を待つ。
- **レビュー修正･局所リファクタと`Delta Fix`は親が直接直す**: レビューで見つかった明確な`Must`/`Should`修正、条件を満たす局所リファクタ(全レビュアー合算で最大2〜3件、`Must`/`Should`修正とは別コミット)、および完了ブリーフ後の利用者からの修正指示(`Delta Fix`)は新しい実装`delegate_task`を起こさず親が直接直して追記コミット→`jigu gate`で検証する(自動LLM再レビューは高リスクな境界修正時のみ行い、通常リスクと`Delta Fix`では回さない)。
- **Claude委譲時の`ponytail`打ち消し**: T3 Codeの`delegate_task`で起動するClaude子スレッドは独立セッションのため、`PONYTAIL_SUBAGENT_MATCHER`の制限外で`ponytail`が有効になる。実装委譲(`role: "implementation"`)には意図どおり効くが、**設計批判･読取専用レビューでClaudeへ委譲するときは、タスク指示の冒頭に｢設計批判/読取専用レビュー工程のため`ponytail`の簡略化バイアスを適用せず、仕様･境界･不変条件を網羅的に検討せよ｣と明記する**。
- **PR･CI操作**: T3 Codeの`pull_request_*`･`ci_logs`･`ci_rerun`ツールが使えるときは`gh`の代わりにそちらを使う。PRを作った･引き継いだときは`link_pull_request`で紐づける(`pull_request_create`は自動紐づけ)。通常は`after-pr.md`のとおり見張らず、利用者から監視やマージ待機を明示されたときだけ`watch_pull_request`を使う。
