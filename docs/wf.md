# wfの使い方

`wf`は、変更を着地させる前の検証ゲートと実行状態を管理する決定論CLI。ソースは`home/.wf-src/`のTypeScript(Node 26)プロジェクトとして管理し、`chezmoi apply`(`home/run_onchange_after_25-build-wf.{sh,ps1}.tmpl`)で型検査･静的解析･テストを通した後に`esbuild`で単一バンドル`~/.local/bin/wf.mjs`へビルドする。`~/.local/bin/wf`(Windowsでは`wf.cmd`)がNode 26上で起動し、実行時の外部依存はバンドル済み(`node:sqlite`はNode標準)のため`node_modules`不要で動く。`agent`プロファイルには置かない。

- 状態の保存先: `~/.local/state/wf/wf.sqlite`(SQLite WAL単一DB)
- ログ･証跡の保存先: `~/.local/state/wf/runs/<run_id>/artifacts/`(リポジトリのworktree外)
- 保存先を変えたいときは環境変数`WF_STATE_DIR`を指定する

## 基本の流れ

### 1. リポジトリに`.wf/gates.json`を用意する(任意)

リポジトリ直下に`.wf/gates.json`を置くと、毎回`--cmd`を渡さずにゲートを回せる。無い場合は`wf gate --cmd name=command`で都度指定する。

### 2. タスク開始〜着地までの手順

```bash
# 1) 実行レコードを作る(baseや仕様ファイルを固定)
wf init --base main --spec docs/spec.md --risk medium

# 2) 実装･修正の後にゲートを回す(未initなら自動でinitされる)
wf gate

# 3) 着地直前に、今の作業ツリーで全ゲートが新鮮に通っているか確かめる
wf check

# 4) 着地後に状態を完了へ進める(任意)
wf state <run_id> LANDED
```

`--run-id`を省略したときは、今のgitリポジトリとブランチで最新の実行レコードを自動で選ぶ。JSONで結果を受け取りたいときは`--json`を付ける。

### 3. 月次の振り返り

```bash
# 直近30日の状態別件数･ゲート結果･摩擦イベントを集計する
wf report --since 30
```

## エージェントの自律操作範囲と人間承認の境界

| 区分 | 操作 | 扱い |
|---|---|---|
| エージェント自律実行 | `wf init`→`wf gate`→`wf check`→`wf state <id> LANDED`、再開時の`wf status`、摩擦記録の`wf friction`、振り返りの`wf report` | スライスの着手〜着地と振り返りでエージェントが自律実行する |
| 人間承認が必須(独断禁止) | `exit 3`(`WAITING_HUMAN`)からの`wf state <id> RUNNING`によるリセット、`exit 4`時の`wf gate --approve-acceptance-change` | エージェントが独断で実行せず、必ず止まって人間に確認を取る |

## `.wf/gates.json`の書き方

```json
{
  "default_gates": [
    {
      "name": "lint",
      "cmd": ["npm", "run", "lint"]
    },
    {
      "name": "unit",
      "cmd": ["npm", "test"]
    }
  ],
  "path_addons": [
    {
      "name": "live-verify",
      "patterns": ["src/ui/**", "src-tauri/**"],
      "cmd": ["node", ".claude/skills/verify/scripts/verify-live.ts", "--evidence-dir", "{artifacts_dir}"],
      "envBlockedExitCodes": [75]
    }
  ],
  "protected_acceptance_tests": [
    "tests/acceptance/**"
  ]
}
```

| キー | 役割 |
|---|---|
| `default_gates` | 常に実行する必須ゲート。`path_addons`の条件に関わらず減らされない |
| `path_addons` | `base_sha`以降の変更ファイル(未追跡ファイルを含む)が`patterns`(glob)に1つでも一致したときに**加算**されるゲート |
| `protected_acceptance_tests` | 変更があると`WAITING_HUMAN`(終了コード4)で止める承認済み受け入れテストのglob。補助の単体テストは対象外のまま自由に編集できる |

- `cmd`: 配列で指定する。要素が2つ以上ならシェルを介さず直接実行(`shell: false`)、要素が1つだけならシェル経由(`shell: true`)で実行する。`{artifacts_dir}`はworktree外の`runs/<run_id>/artifacts`へ展開される。タイムアウトは1コマンドあたり10分
- `envBlockedExitCodes`: 環境障害(`ENV_BLOCKED`)とみなす終了コードをゲート単位で追加できる(任意)

## サブコマンド一覧

### `wf init`

新しい実行レコードをDBに作る。

```bash
wf init [--run-id <id>] [--stack <id>] [--base <sha>] [--spec <file>] [--risk low|medium|high] [--max-retries <n>] [--cmd name=cmd] [--json]
```

- `--run-id`: 省略時は`<ブランチ名>-<8桁hex>`を自動生成する
- `--base`: 変更ファイル検出の起点SHA(省略時は今の`HEAD`)。`init`で確定した`base_sha`は同じ`run_id`上で後から変更できない
- `--spec`: 仕様ファイルのパス。中身のSHA-256を指紋に含める
- `--risk`: 変更リスク(`low` / `medium` / `high`、既定`medium`)
- `--max-retries`: `TEST_FAILED`の許容回数(既定`3`)

### `wf gate`

解決した全ゲートを順番に実行し、ログを`artifacts/`へ保存してDBを更新する。

```bash
wf gate [--run-id <id>] [--base <sha>] [--spec <file>] [--cmd name=cmd] [--approve-acceptance-change] [--json]
```

- `--cmd name=cmd`: `.wf/gates.json`のゲートに加えて臨時コマンドを足せる(複数指定可)
- `--approve-acceptance-change`: `protected_acceptance_tests`に変更があるとき、人間承認済みとして通過させる

### `wf check`

ゲートを実行せず、今の作業ツリー･仕様ファイル･ゲート定義･ロックファイルに対応する最新の記録がすべて`PASS`または`FLAKY_WARNING`かだけを機械判定する。すべて揃っていれば終了コード`0`、1つでも`MISSING`･`STALE`･失敗があれば`1`を返す。

```bash
wf check [--run-id <id>] [--base <sha>] [--spec <file>] [--cmd name=cmd] [--json]
```

### `wf status`

今のブランチ(または`--run-id`)の状態、リトライ回数、直近20件のゲート結果、摩擦イベント、異常終了した旧プロセスの有無(`stale_owner_detected`)を表示する。

```bash
wf status [--run-id <id>] [--json]
```

### `wf state`

実行レコードの状態を手動で遷移させる。`WAITING_HUMAN`から遷移できるのは`RUNNING`(`--reason`必須)または`ABORTED`のみで、`LANDED`へは`GATED`または`READY_TO_LAND`からのみ遷移できる。`WAITING_HUMAN`または`BLOCKED`から`RUNNING`へ戻すと、`retry_count`も自動で`0`にリセットされる。

```bash
wf state <run_id> <RUNNING|GATED|BLOCKED|WAITING_HUMAN|READY_TO_LAND|LANDED|ABORTED> [--reason <text>]
```

### `wf friction`

着地後の欠陥や仕様逆戻りなど、ゲート外の摩擦イベントを手動で記録する(`wf report`の集計対象になる)。

```bash
wf friction <run_id> <kind> <note>
```

### `wf report`

指定日数内の状態別ラン数、ゲート別結果集計、直近50件の摩擦イベントをJSONで出力する。

```bash
wf report [--since <days>] [--json]
```

## 入力指紋(`input_fingerprint`)と改ざん検出

`wf`はゲート実行の前後で次の5要素をまとめたSHA-256を指紋として記録する。

1. 作業ツリー全体(追跡済み変更と`.gitignore`外の未追跡ファイルを一時indexで計算。リポジトリ本来のindexは汚さない)と固定`base_sha`
2. `--spec`で指定した仕様ファイルの中身
3. `.wf/gates.json`と解決済みゲート一覧(`gate_def_hash`)
4. 主要ロックファイル(`package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`bun.lock`、`Cargo.lock`、`uv.lock`、`poetry.lock`、`go.sum`、`mise.lock`)
5. 実行環境(OS･アーキテクチャ･Nodeバージョン)

ゲート実行中に作業ツリーが書き換わった場合(テストが一時ファイルをworktree内に残した等)は、コマンドの終了コードが`0`でも`TEST_FAILED`扱いとなり、指紋には`before>after`が記録されて`wf check`を通らない。

## 終了コードと結果分類

### `wf gate`の終了コード

| コード | 状態 | 意味 |
|---:|---|---|
| `0` | `GATED` | 全ゲートが`PASS`または`FLAKY_WARNING`で通過 |
| `1` | `RUNNING` | `TEST_FAILED`あり(リトライ上限未満) |
| `2` | `BLOCKED` | `ENV_BLOCKED`のみ(または引数･設定エラー)。リトライ回数は消費しない |
| `3` | `WAITING_HUMAN` | `TEST_FAILED`が`max_retries`に達して停止 |
| `4` | `WAITING_HUMAN` | `protected_acceptance_tests`が未承認のまま変更されている |

### ゲートごとの結果(`outcome`)

| 結果 | 意味 |
|---|---|
| `PASS` | 終了コード`0`かつ作業ツリーの汚染なし |
| `FLAKY_WARNING` | 同じ入力指紋で過去に`TEST_FAILED`が出た後に`0`で通った。`GATED`には進むが`FRICTION`イベントを残す |
| `ENV_BLOCKED` | 終了コード`126`/`127`、`envBlockedExitCodes`一致、または`ECONNREFUSED`･`EADDRINUSE`･`ETIMEDOUT`･`ENOTFOUND`･Docker未起動･コマンド未検出･認証期限切れ等の環境障害。リトライ回数を消費せず、復旧後の再実行は`FLAKY_WARNING`にならない |
| `TEST_FAILED` | 上記以外の失敗、またはゲート実行中のworktree汚染 |

## 困ったときの対処

- **`ENV_BLOCKED`(`exit 2`)で止まった**: ネットワーク･Docker･ポート競合･認証などの環境側を直して、そのまま`wf gate`を再実行する。リトライ回数は減っていない。
- **リトライ上限(`exit 3`, `WAITING_HUMAN`)で止まった**: 同じ修正を繰り返さず、原因や設計を人が確認する。続行するときは`wf state <run_id> RUNNING --reason "<理由>"`でリセットしてから`wf gate`を回す。
- **承認済み受け入れテストの変更(`exit 4`, `WAITING_HUMAN`)で止まった**: 仕様変更に伴う妥当な変更かを確認し、問題なければ`wf gate --approve-acceptance-change`で通過させる。
- **`wf check`が`STALE`や`MISSING`を返す**: ゲート後にコード･仕様ファイル･`.wf/gates.json`･ロックファイルのいずれかが変わっているか、新しく`path_addons`の条件に該当するファイルが追加されている。`wf gate`を回し直す。
- **途中でプロセスが落ちた**: 次に`wf gate`を動かすと、`owner_pid`の生存確認から自動で`RECOVERED_STALE_OWNER`を記録して引き継ぐ。

## プロジェクト構成とテスト

ソースは`home/.wf-src/`にある。`.wf/gates.json`は`zod`で厳格検証し、glob照合は`picomatch`、引数解析は`node:util`の`parseArgs(strict: true)`を使う。静的解析(`tsc --noEmit`･`oxlint --deny-warnings`･`prettier --check`)とユニット･E1障害注入テスト(`test/gates.test.ts`･`test/wf.test.ts`)は`tests/ci/static.sh`の一部としてCIでも走る。

```bash
cd home/.wf-src
npm run check                                 # 型検査･lint･テスト
npm run build                                 # dist/wf.mjsへ単一バンドル
WF_TEST_ENTRY=dist/wf.mjs npm test            # バンドル実物に対するE1テスト
```
