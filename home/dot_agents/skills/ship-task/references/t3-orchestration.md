# T3 Codeでのオーケストレーションと業務環境対応

T3 CodeのMCPツール(`orchestrator_capabilities`･`delegate_task`)が使える環境では、シェルの`codex review`や`agy -p`ではなくT3 Codeの委譲機構を使って役割分担する。ツールが無い環境(単体のClaude Code / Codex CLI)では、この文書を使わず従来の手順で進める。

## 1. 利用可能プロバイダの判定(着手時に1回)

スレッドの最初に`orchestrator_capabilities`を1回だけ呼び、`canRunChildTask: true`のプロバイダを確認する。確認できないプロバイダや無効(`Provider instance is disabled.`)なプロバイダは使わず、CLIコマンドへ無断フォールバックもしない。

| 環境パターン | 判定条件 | 親オーケストレーター | 実装担当(Track B) | 独立レビュー･上流批判 |
|---|---|---|---|---|
| **個人T3 Code(Antigravity有効)** | `antigravity`と`claudeAgent`が有効 | Antigravity(`gemini-4-neon`, `thought_level: "high"`) | `delegate_task`(`providerInstanceId: "claudeAgent"`, `model: "claude-opus-5-5"`, `role: "implementation"`, `isolation: "shared"`) | `delegate_task`(`role: "review"`)でClaude(`claude-fable-5-2`または`claude-opus-5-5`)と、有効ならCodex(`gpt-6-astra`)。設計不確実性が高かつ時間余裕時のみAntigravity(`gemini-4-carbon`) |
| **業務T3 Code(Antigravity無効)** | `antigravity`が無効または不在 | Claude(`claude-opus-5-5`または`claude-fable-5-2`) | 親が単一逐次で実装(契約非共有の並列スライスのみ`delegate_task`+`isolation: "worktree"`) | `delegate_task`(`role: "review"`)でClaude(Fable/Opus)と、有効ならCodex(`gpt-6-astra`)。Antigravityは起動しない |
| **単体CLI(非T3 Code)** | `orchestrator_capabilities`が無い | 起動元のエージェント本体 | 単一逐次実装(またはネイティブの実装サブエージェント) | ネイティブのサブエージェントと利用可能なCLI(`codex review`等) |

## 2. 委譲時のルール

- **同一スライス実装は`isolation: "shared"`**: 親オーケストレーターが同じ作業ツリー上で`wf init`→`wf gate`→`wf check`を回すため、Opusへの単一逐次実装委譲は`isolation: "shared"`で実行し、契約を共有する並列書き込みをしない。完全に独立した非共有スライスを並列化するときだけ`isolation: "worktree"`を使う。
- **読取専用レビュー･上流批判は毎回新規`delegate_task`**: 既存の子スレッドへ`t3_thread_send`せず、白紙コンテキストの`delegate_task`(`role: "review"`)を起こす。対象SHA範囲と変更意図のみを渡し、親の仮説や議論ログを渡さない。`isolation: "worktree"`を使うときは未コミット変更がコピーされないため、必ずコミット後に委譲する。
- **小修正は親が直接直す**: レビューで見つかった数行の明確な修正は新しい実装`delegate_task`を起こさず、親が直接直して`wf gate`で検証する。
- **Claude委譲時の`ponytail`打ち消し**: T3 Codeの`delegate_task`で起動するClaude子スレッドは独立セッションのため、`PONYTAIL_SUBAGENT_MATCHER`の制限外で`ponytail`が有効になる。実装委譲(`role: "implementation"`)には意図どおり効くが、**設計批判･読取専用レビューでClaudeへ委譲するときは、タスク指示の冒頭に｢設計批判/読取専用レビュー工程のため`ponytail`の簡略化バイアスを適用せず、仕様･境界･不変条件を網羅的に検討せよ｣と明記する**。
- **PR･CI操作**: T3 Codeの`pull_request_*`･`ci_logs`･`ci_rerun`ツールが使えるときは`gh`の代わりにそちらを使う。PRを作った･引き継いだときは`link_pull_request`で紐づける(`pull_request_create`は自動紐づけ)。通常は`after-pr.md`のとおり見張らず、利用者から監視やマージ待機を明示されたときだけ`watch_pull_request`を使う。
