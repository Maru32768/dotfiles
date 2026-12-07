# APIキー

APIキーは`.env`や`mise.local.toml`に書かない。1Passwordのvaultに置き、`op-run <vault> -- <コマンド>`で外から渡す。リポジトリに`mise.local.toml`の`op`タスクがあれば`mise run op <タスク>`を使う。OSSのリポジトリには`op-run`を書かない(`~/dotfiles/docs/secrets.md`)。

## vault

| vault | 中身 |
|---|---|
| `cadence` | Cadence(旧CommandLib)のリポジトリで使うキー |
| `cantus` | Cantus(現ConfigLib)のリポジトリで使うキー |
| `lattice` | Latticeのリポジトリで使うキー |
| `marulabs-blog` | marulabsのブログで使うキー |
| `cloudflare` | Cloudflareのキー。複数のプロジェクトで使う |
| `noodlemap` | noodlemapのリポジトリで使うキー |
| `noodlemap-research` | noodlemapの調べものに使うキー |
| `xai` | xAIのキー。Xの投稿を調べるのに使う |
| `typesafe` | typesafeのリポジトリで使うキー |

- 複数のvaultが要るコマンドには、カンマで区切って渡す(`op-run noodlemap,cloudflare -- <コマンド>`)。
- vaultにどの環境変数があるかは、`op-run --list <vault>`で名前だけを確かめる。値は表示させない。
- Xの投稿を調べるときは、xAI APIのX Searchを使える(`op-run xai`が`GROK_API_KEY`を渡す)。取得した投稿の数で課金されるので、呼ぶ前に見積もる。呼び方と費用の目安は`frontier-watch`スキルにある。
- トークンが無いと言われたら、利用者に`op-run --create-token <vault>`を頼む。自分では実行しない。本人のアカウントでサインインするため。
