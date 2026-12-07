# wfの設計と使い方

`wf`は、変更を着地させる前の検証ゲートと実行状態を管理する決定論CLI。ソースは`home/.wf-src/`のTypeScript(Node 26)プロジェクトとして管理し、`chezmoi apply`(`home/run_onchange_after_25-build-wf.{sh,ps1}.tmpl`)で型検査･静的解析･テストを通した後に`esbuild`で単一バンドル`~/.local/bin/wf.mjs`へビルドする。`~/.local/bin/wf`(Windowsでは`wf.cmd`)がNode 26上で起動し、実行時の外部依存はバンドル済み(`node:sqlite`はNode標準)のため`node_modules`不要で動く。`agent`プロファイルには置かない。

## 全体の中での位置づけ

開発フロー全体は、仕様･設計を詰める上流(Track A: `ship-task`や各種上流Skill)と、実装･検証･着地を回す下流(Track B: `impl-discipline` + `wf`)に分かれる(`docs/agentic-workflow.md`)。`wf`が担うのは下流の**決定論的な品質ゲートと状態･証跡の機械管理**だけ。

```mermaid
flowchart LR
    A["Track A: 上流対話<br/>(ship-task / grilling / architect等)"] -->|"確定仕様･オラクル"| B["Track B: 単一逐次実装<br/>(impl-discipline)"]
    B --> C["wf gate<br/>(必須ゲート + パス加算ゲート)"]
    C -->|"TEST_FAILED(上限未満)"| B
    C -->|"ENV_BLOCKED"| E["環境復旧後に再実行"]
    E --> C
    C -->|"WAITING_HUMAN<br/>(上限到達 / 受け入れテスト変更)"| H["人間確認･承認"]
    H --> C
    C -->|"GATED"| R["読取専用レビュー(白紙1回)"]
    R -->|"Must/Should修正あり"| B
    R -->|"指摘なし"| K["wf check → 着地 → wf state LANDED"]
```

## 設計思想(なぜこの形か)

### 1. LLMに状態管理と終了判定を任せない

プロンプトでMarkdown台帳の書式やリトライ回数、検証済みかの判定を守らせると、セッションが長くなるほど書式崩れ･回数超過･古い結果での着地が起きる。LLMはコードの実装と原因調査に集中させ、実行状態･入力指紋･リトライ上限･承認境界の記録と判定はすべて`wf`が機械所有する。

### 2. 上流の判断と下流の検査を混ぜない

仕様の曖昧さを潰す対話や設計比較は人間と対話するSkill側(Track A)に任せ、`wf`は｢確定した仕様ファイルとコードの変更に対して、どのゲートが最新ツリーで通ったか｣を客観的に証明することだけに絞る。

### 3. テスト全体ではなく｢承認済み受け入れテスト｣だけを守る

高リスク案件でもテストファイル全体を編集禁止にすると、実装中に必要な補助単体テストの追加やリファクタリングまで止まる。`wf`は`.wf/gates.json`の`protected_acceptance_tests`に明示した受け入れテストだけを保護対象にし、変更があれば`WAITING_HUMAN`(終了コード4)で止めて人間の明示承認(`--approve-acceptance-change`)を要求する。

### 4. ゲートは｢加算のみ｣で、起点(`base_sha`)は後から動かせない

変更ファイルに応じて実機検証などを追加できる一方(`path_addons`)、`default_gates`は条件によって間引かない。また、`init`で固定した`base_sha`は同じ`run_id`の`gate`/`check`で上書きできない。これにより、途中コミット後に`--base HEAD`を渡して保護受け入れテストの検出や`path_addons`をすり抜ける抜け道を塞いでいる。

同じブランチで新しいrunを作り直して起点を進める抜け道も塞ぐ。`wf init`と`wf gate`の自動initは、同じブランチの直前のrunを見て、次の場合だけ人間の承認なしに新しいrunを作る。それ以外は`exit 4`で止め、直前のrunに`BASE_SHA_ADVANCE_BLOCKED`を記録する。

- 同じブランチにrunが無い
- 直前のrunが`ABORTED`か`LANDED`で、同じ`base_sha`からやり直す
- 直前のrunが`LANDED`で、新しい`base_sha`のツリーが、そのrunが`GATED`になったときの作業ツリー(`verified_tree`)と同じか、`origin/HEAD`(リモートの既定のブランチ)の祖先である

未着地のrun(`RUNNING`、`GATED`、`BLOCKED`、`WAITING_HUMAN`、`READY_TO_LAND`)が残っているブランチで新しいrunを作るには、人間の承認(`--approve-acceptance-change`)が要る。承認すると古いrunを`ABORTED`にしてから作る。`GATED`の後に保護テストを書き換えてコミットし、`LANDED`にしてから`wf gate`を回すと、新しい起点のツリーが`verified_tree`と違うので止まる。`GATED`の後に、コミットしなかった未追跡ファイルが残っていても、同じ理由で止まる。`wf gate --approve-acceptance-change`の自動initで起点の承認に使った承認は、同じ実行の保護テストやゲート設定の変更までは承認しない(`exit 4`で止まり、もう1回の承認が要る)。直前のrunの読み出しから新しいrunの作成までは1つのトランザクションで行うので、同時に動いた`wf init`のうち通るのは1つだけ。

### 5. `.wf/gates.json`は起点の版より弱くできない

ゲートの定義そのものを書き換えれば、保護テストの検出もゲートもすり抜けられる。`wf gate`と`wf check`は、作業ツリーの`.wf/gates.json`を`base_sha`のコミットにある版と比べ、次の変更を弱体化として扱う。弱体化があると`WAITING_HUMAN`(`exit 4`)で止め、`GATE_CONFIG_WEAKENED`を記録する。

- `.wf/gates.json`の削除
- `default_gates`と`path_addons`のゲートの削除、`cmd`の変更、`envBlockedExitCodes`の変更
- `path_addons`の`patterns`の削除
- `protected_acceptance_tests`のパターンの削除
- 起点の版が読めない(壊れたJSON、スキーマ違反、通常のファイルでない)

ゲートやパターンを足すだけなら止めない。保護テストの判定は、起点の版と作業ツリーの版のパターンをそれぞれ照合し、どちらかに一致すれば保護対象とする。全部のゲートを消した設定は、ゲートが無いエラー(`exit 2`)より先に弱体化として止める。起点のコミットや`.wf/gates.json`をgitから読めないときは、設定が無いとはみなさず`exit 2`で止める。作業ツリーの`.wf/gates.json`がシンボリックリンクのときも`exit 2`で止める。

人間の承認(`--approve-acceptance-change`)は、`ACCEPTANCE_APPROVED`に承認した範囲(`scope`: `acceptance`、`gates_config`)、作業ツリーのツリーID、`.wf/gates.json`のハッシュを残す。承認の後に作業ツリーか`.wf/gates.json`が1バイトでも変われば、承認は効かなくなる。範囲を持たない古い承認は、保護テストの変更だけを承認したものとして扱う。

### 6. ｢コードの失敗｣と｢環境の失敗｣を分ける

ネットワーク断･ポート競合･Docker未起動･コマンド未検出といった環境障害(`ENV_BLOCKED`)でリトライ上限を消費したり、復旧後の成功を不安定テスト(`FLAKY_WARNING`)と誤認したりすると、正常な作業が止まる。逆に、テストの無限ループ(タイムアウト)や出力超過(`ENOBUFS`)は真の失敗(`TEST_FAILED`)としてリトライを消費させる。正規表現による`ENV_BLOCKED`判定は`stderr`末尾20行だけに絞り、さらに`ENV_BLOCKED`が5回連続したら`WAITING_HUMAN`へ止める安全弁を置いている。

### 7. 証跡はworktree外に出し、実行中のツリー汚染を失敗とみなす

テストログや実機検証の成果物をリポジトリ内に書くと、作業ツリーが汚れて指紋がズレる。`wf`はすべてのログと`{artifacts_dir}`を`~/.local/state/wf/runs/<run_id>/artifacts/`(worktree外)に隔離する。ゲート実行の前後で作業ツリーの指紋が1バイトでも変われば、コマンドの終了コードが`0`でも`TEST_FAILED`として記録する。

### 8. 単一SQLite WAL DBと単一バンドル配布

状態JSON･証跡TSV･ロックファイルを別々に持つと、異常終了や並行実行で不整合が起きる。`wf`は単一のSQLite DB(`~/.local/state/wf/wf.sqlite`、`WAL` + `synchronous=FULL` + `BEGIN IMMEDIATE`)へ実行状態･ゲート結果･イベントログを原子的に記録する。配布面では`chezmoi apply`時にテスト通過後だけ`esbuild`で1ファイル(`~/.local/bin/wf.mjs`)へ固めて原子置換し、実行時は`node_modules`を持たずにNode 26標準の`node:sqlite`だけで動かす。

## あえてやらないこと(非目標)

- **汎用ワークフローエンジンにしない**: 複雑なYAML/DAG定義やマルチエージェント調停は持たない。薄い決定論ハーネスに保つ。
- **LLM呼び出しや自動修正を内蔵しない**: コードを直す主体はエージェント(または人)であり、`wf`は合否と状態の判定に徹する。
- **リポジトリ固有のビルド･検証手順を本体に書かない**: 言語やプロジェクトごとの差分は各リポジトリの`.wf/gates.json`へ委譲する。
- **正常一発通過時の自動振り返りをしない**: 摩擦イベント(`FRICTION`)は異常時(上限到達･`ENV_BLOCKED`･`FLAKY_WARNING`･手動`wf friction`)だけ記録し、月次の`wf report`でまとめて見直す。

## 内部の仕組み

### 状態遷移

```mermaid
stateDiagram-v2
    [*] --> RUNNING: wf init
    RUNNING --> GATED: wf gate 全通過(exit 0)
    RUNNING --> RUNNING: TEST_FAILED 上限未満(exit 1)
    RUNNING --> BLOCKED: ENV_BLOCKED(exit 2, リトライ非消費)
    RUNNING --> WAITING_HUMAN: 上限到達(exit 3) / 保護テスト変更･設定の弱体化(exit 4) / 連続ENV_BLOCKED 5回
    BLOCKED --> RUNNING: 環境復旧後 wf gate または wf state RUNNING
    BLOCKED --> WAITING_HUMAN: 連続ENV_BLOCKED 5回
    WAITING_HUMAN --> RUNNING: 人間承認後 wf state RUNNING --reason(リトライ0へリセット)
    WAITING_HUMAN --> ABORTED: wf state ABORTED
    GATED --> READY_TO_LAND: wf state READY_TO_LAND
    GATED --> LANDED: wf state LANDED
    READY_TO_LAND --> LANDED: wf state LANDED
    GATED --> RUNNING: 追加修正
    LANDED --> [*]
    ABORTED --> [*]
```

- `wf state`は許可遷移表(`ALLOWED_TRANSITIONS`)で検証される。`WAITING_HUMAN`から`LANDED`や`GATED`へ直接飛ばして人間承認を迂回することはできない。
- `wf gate`は`retry_count >= max_retries`なら状態に関わらず終了コード`3`で停止する。
- `LANDED`と`ABORTED`のrunは`wf gate --run-id`で動かせない(`exit 2`)。`--run-id`を省いたときは、直前のrunが終わっていれば新しいrunを自動で作る(上の起点の規則に従う)。
- `wf gate`の実行中に`wf state`で`ABORTED`などにされたrunは、ゲートの結果だけを記録し、状態は上書きしない(`exit 2`)。`wf check`は`ABORTED`のrunを通さない。

### データモデルと保存先

- **保存ルート**: `~/.local/state/wf/`(環境変数`WF_STATE_DIR`で変更可)
- **`wf.sqlite`**:
  - `runs`: 実行レコード(`run_id`, `repo_root`, `branch`, `base_sha`, `status`, `spec_path`, `spec_hash`, `gate_def_hash`, `risk`, `retry_count`, `max_retries`, `owner_pid`)
  - `gate_results`: 各ゲートの実行履歴(`gate_name`, `kind`, `cmd_json`, `exit_code`, `outcome`, `input_fingerprint`, `head_sha`, `artifact_path`, `duration_ms`)
  - `events`: 監査･集計用イベント(`INIT`, `STATE_CHANGE`, `GATE_SUMMARY`, `PROTECTED_ACCEPTANCE_MODIFIED`, `GATE_CONFIG_WEAKENED`, `BASE_SHA_ADVANCE_BLOCKED`, `ACCEPTANCE_APPROVED`, `WORKTREE_MUTATED_DURING_GATE`, `RECOVERED_STALE_OWNER`, `FRICTION`)。`GATE_SUMMARY`は`GATED`になったときの作業ツリーのツリーID(`verified_tree`)を持つ
- **`runs/<run_id>/artifacts/`**: 各ゲートの標準出力/標準エラーログ(`gate-<name>-<ts>.log`)と、`{artifacts_dir}`経由でゲートが書き出した証跡ファイル

### 入力指紋(`input_fingerprint`)と改ざん検出

`wf`はゲート実行の前後で次の5要素をまとめたSHA-256を指紋として記録する。

1. 作業ツリー全体(追跡済み変更と`.gitignore`外の未追跡ファイルを一時indexで計算。リポジトリ本来のindexは汚さず、racy-git対策として一時indexコピー時に元indexの`mtime`を秒単位で切り捨て保持する)と固定`base_sha`
2. `--spec`で指定した仕様ファイルの中身
3. `.wf/gates.json`と解決済みゲート一覧(`gate_def_hash`)
4. 主要ロックファイル(`package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`bun.lock`、`Cargo.lock`、`uv.lock`、`poetry.lock`、`go.sum`、`mise.lock`)
5. 実行環境(OS･アーキテクチャ･Nodeバージョン)

ゲートの実行中か、ゲートとゲートの間に作業ツリーが`wf gate`の開始時と変わった場合は、終了コードが`0`でも`TEST_FAILED`扱いとなり、指紋には`開始時>実行後`が記録されて`wf check`を通らない。ゲートの解決中に作業ツリーが変わったときは、ゲートを動かさずに`exit 2`で止まる。

### 同時実行排他と異常終了の復旧(`owner_pid`)

`runs.owner_pid`は**`wf gate`を実行している間だけ**現在のプロセスPIDを保持し、終了時(`finally`)に`0`へ戻す。

- 別の生存プロセスが同じ`run_id`で`wf gate`を実行中なら、排他エラー(終了コード`2`)で即拒否する。
- 前回の`wf gate`が強制終了(SIGKILLや電源断等)して死んだPIDが残っていた場合は、`wf status`で`stale_owner_detected: true`を返し、次の`wf gate`が自動で`RECOVERED_STALE_OWNER`イベントを記録して引き継ぐ。

### ソース構成(`home/.wf-src/`)

| パス | 責務 |
|---|---|
| `src/types.ts` | 状態･結果型、`.wf/gates.json`の`zod`厳格スキーマ |
| `src/db.ts` | SQLite WAL初期化、`BEGIN IMMEDIATE`トランザクション、CRUD |
| `src/git.ts` | git操作、`base_sha`解決、一時indexによる作業ツリーハッシュ計算 |
| `src/fingerprint.ts` | SHA-256、仕様･ロックファイルハッシュ、5要素入力指紋 |
| `src/gates.ts` | `.wf/gates.json`検証、起点の版との比較、`picomatch`によるglob照合、ゲート解決･実行･失敗分類 |
| `src/errors.ts` | 終了コードとJSONの中身を持つ例外(`WfExitError`) |
| `src/state-machine.ts` | 許可遷移表、PID生存確認、承認の範囲の確認、連続`ENV_BLOCKED`集計 |
| `src/commands/*.ts` | 7サブコマンド(`init`/`gate`/`check`/`status`/`state`/`friction`/`report`)の実装 |
| `src/cli.ts` | `node:util`の`parseArgs({ strict: true })`による引数解析とディスパッチ |
| `test/*.test.ts` | ユニットテスト(`gates.test.ts`)とE1障害注入テスト(`wf.test.ts`、E1-1〜E1-19) |

## エージェントの自律操作範囲と人間承認の境界

| 区分 | 操作 | 扱い |
|---|---|---|
| エージェント自律実行 | `wf init`→`wf gate`→`wf check`→`wf state <id> LANDED`、再開時の`wf status`、摩擦記録の`wf friction`、振り返りの`wf report` | スライスの着手〜着地と振り返りでエージェントが自律実行する |
| 人間承認が必須(独断禁止) | `exit 3`(`WAITING_HUMAN`)からの`wf state <id> RUNNING`によるリセット、`exit 4`時の`wf gate --approve-acceptance-change`と`wf init --approve-acceptance-change` | エージェントが独断で実行せず、必ず止まって人間に確認を取る |

## 基本の使い方

### 1. タスク開始〜着地までの手順

```bash
# 1. 実行レコードを作る(baseや仕様ファイルを固定する)
wf init --base main --spec docs/spec.md --risk medium

# 2. 実装･修正の後にゲートを回す(未initなら自動でinitされる)
wf gate

# 3. 着地直前に、今の作業ツリーで全ゲートが新鮮に通っているか確かめる
wf check

# 4. 着地後に状態を完了へ進める。同じブランチの次のrunは、wf gateがGATEDへ遷移したときに記録した検証済みのツリーを起点の検査に使う
wf state <run_id> LANDED
```

`--run-id`を省略したときは、今のgitリポジトリとブランチで最新の実行レコードを自動で選ぶ。JSONで結果を受け取りたいときは`--json`を付ける。

### 2. 月次の振り返り

```bash
# 直近30日の状態別件数･ゲート結果･摩擦イベントを集計する
wf report --since 30
```

出力の`frictions`を`kind`ごとに数え、次のように還流する。

- `FLAKY_WARNING`: `gate`ごとに数える。同じゲートで繰り返していれば、そのテストを検疫し(必須のゲートから外し、隔離したゲートで回し続ける)、原因の時刻･順序･ポート･待ちを固定して決定論的にしてから戻す。
- `RETRY_LIMIT_REACHED`と手動の`wf friction`: 2回以上繰り返したミスを`correct`スキルに渡し、型、構造のlint、Tier 0のゲート(`verification-harness`の`scripts/check-tier0-guards.sh`など)で防げる形にする。
- `ENV_BLOCKED`: 同じ`exit_code`が続くゲートは、環境の準備(コンテナの起動、認証の更新)を手順か`envBlockedExitCodes`に反映する。

## `.wf/gates.json`の書き方

リポジトリ直下に`.wf/gates.json`を置くと、毎回`--cmd`を渡さずにゲートを回せる。無い場合は`wf gate --cmd name=command`で都度指定する。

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
| `protected_acceptance_tests` | 変更があると`WAITING_HUMAN`(終了コード4)で止める承認済み受け入れテストのglob。補助の単体テストは対象外のまま自由に編集できる。`.wf/gates.json`自身を入れると、足すだけの変更も承認が要る |

- `name`: `default_gates`、`path_addons`、`--cmd`を通して重複できない(`exit 2`)。`wf check`はゲート名ごとに最新の結果を見るので、同じ名前のゲートが失敗を隠せないようにしている。
- `cmd`: 配列で指定する。要素が2つ以上ならシェルを介さず直接実行(`shell: false`)、要素が1つだけならシェル経由(`shell: true`)で実行する。`{artifacts_dir}`はworktree外の`runs/<run_id>/artifacts`へ、`{base_sha}`はrunの`base_sha`へ展開される。既定タイムアウトは1コマンドあたり10分(`WF_GATE_TIMEOUT_MS`で上書き可)、出力バッファ上限は64 MiB。
- `envBlockedExitCodes`: 環境障害(`ENV_BLOCKED`)とみなす終了コードをゲート単位で追加できる(任意)。
- 未知のキーや空配列は`zod`の厳格検証で即エラー(`exit 2`)になる。
- `base_sha`のコミットにある版より弱める変更は、人間の承認が要る(｢`.wf/gates.json`は起点の版より弱くできない｣)。
- ゲートの入口(`package.json`のスクリプト、`scripts/check*`、テストランナーの設定)を書き換えればゲートは空振りする。入口のファイルも`protected_acceptance_tests`に入れる。依存の更新で`package.json`が頻繁に変わるリポジトリでは、`cmd`から`scripts/wf-gate.sh`などを直接呼び、そのスクリプトとテストランナーの設定だけを保護する。

テストを直さずに通す典型の手口(スナップショットの自動更新フラグ、固定の待ちやリトライの追加、lintや型の抑制の純増)は、verification-harnessスキルの`scripts/check-tier0-guards.sh`をリポジトリに置き、ゲートにすると止められる。

```json
{ "name": "tier0-guards", "cmd": ["bash", "scripts/check-tier0-guards.sh", "{base_sha}"] }
```

## サブコマンド一覧

| サブコマンド | 書式と主な役割 |
|---|---|
| `init` | `wf init [--run-id <id>] [--stack <id>] [--base <sha>] [--spec <file>] [--risk low\|medium\|high] [--max-retries <n>] [--cmd name=cmd] [--approve-acceptance-change] [--json]`<br/>実行レコードを作成する。`--base`は省略時`HEAD`で、作成後は同じ`run_id`上で変更不可。`--max-retries`の既定は`3`。同じブランチの直前のrunから見て起点を進めるときは`exit 4`で止まり、人間の承認(`--approve-acceptance-change`)が要る |
| `gate` | `wf gate [--run-id <id>] [--base <sha>] [--spec <file>] [--cmd name=cmd] [--approve-acceptance-change] [--json]`<br/>解決した全ゲートを順番に実行し、ログ保存とDB更新を行う。未initか、直前のrunが`LANDED`か`ABORTED`なら自動で初期化(`auto_initialized: true`)する。`--run-id`は今のリポジトリのrunだけを受け付ける |
| `check` | `wf check [--run-id <id>] [--base <sha>] [--spec <file>] [--cmd name=cmd] [--json]`<br/>ゲートを実行せず、今の指紋と承認の状態がすべて新鮮に通過しているかを判定する(通過`0` / `MISSING`･`STALE`･未承認･失敗･`ABORTED`のrun`1`)。未承認のものは`unapproved_acceptance_tests`と`unapproved_gate_config_weakenings`に出る |
| `status` | `wf status [--run-id <id>] [--json]`<br/>現在の状態、リトライ回数、直近20件のゲート結果、摩擦イベント、`stale_owner_detected`を表示する |
| `state` | `wf state <run_id> <STATUS> [--reason <text>]`<br/>許可遷移表に従って状態を手動遷移させる。`WAITING_HUMAN`→`RUNNING`は`--reason`必須で、`WAITING_HUMAN`/`BLOCKED`→`RUNNING`時は`retry_count`を`0`へ戻す |
| `friction` | `wf friction <run_id> <kind> <note>`<br/>着地後欠陥や仕様逆戻りなど、ゲート外の摩擦イベントを手動記録する |
| `report` | `wf report [--since <days>] [--json]`<br/>指定日数(既定30日)の状態別ラン数、ゲート別結果集計、直近50件の摩擦イベントをJSONで出力する |

## 終了コードと結果分類

### `wf gate`の終了コード

| コード | 状態 | 意味 |
|---:|---|---|
| `0` | `GATED` | 全ゲートが`PASS`または`FLAKY_WARNING`で通過 |
| `1` | `RUNNING` | `TEST_FAILED`あり(リトライ上限未満) |
| `2` | `BLOCKED` | `ENV_BLOCKED`のみ、または引数･設定･排他エラー。リトライ回数は消費しない |
| `3` | `WAITING_HUMAN` | `TEST_FAILED`が`max_retries`に達した、または`ENV_BLOCKED`が5回連続して停止 |
| `4` | `WAITING_HUMAN` | `protected_acceptance_tests`が未承認のまま変更されている(`reason: protected_acceptance_tests_modified`)か、`.wf/gates.json`が起点の版より弱められている(`reason: gates_config_weakened`)。自動initが起点を進めようとしたときも`4`(下の表) |

### `wf init`と自動initの終了コード

| コード | `reason` | 意味 |
|---:|---|---|
| `0` | | runを作った |
| `2` | | 引数･設定のエラー、gitから起点や`.wf/gates.json`を読めない |
| `4` | `active_run_exists` | 同じブランチに未着地のrunがある。既存のrunを使うか、人間が承認する |
| `4` | `base_sha_changed_after_abort` | 直前のrunが`ABORTED`で、別の`base_sha`から始めようとした |
| `4` | `base_not_verified_after_landing` | 直前のrunが`LANDED`で、新しい起点のツリーが`verified_tree`とも`origin/HEAD`の祖先とも合わない |

`--json`を付けると、`exit 4`でも`{"ok": false, "exit_code": 4, "reason": ..., ...}`の1つのJSONを標準出力に出す。

### ゲートごとの結果(`outcome`)

| 結果 | 意味 |
|---|---|
| `PASS` | 終了コード`0`かつ作業ツリーの汚染なし |
| `FLAKY_WARNING` | 同じ入力指紋で過去に`TEST_FAILED`が出た後に`0`で通った。`GATED`には進むが`FRICTION`イベントを残す |
| `ENV_BLOCKED` | 終了コード`126`/`127`(`ENOENT`/`EACCES`)、`envBlockedExitCodes`一致、または`stderr`末尾20行が環境障害パターン(`ECONNREFUSED`･`EADDRINUSE`･`ETIMEDOUT`･`ENOTFOUND`･Docker未起動･コマンド未検出･認証期限切れ等)に一致。リトライ回数を消費せず、復旧後の再実行は`FLAKY_WARNING`にならない |
| `TEST_FAILED` | 上記以外の失敗、タイムアウト/バッファ超過、またはゲート実行中かゲート間のworktreeの変化 |

## 困ったときの対処

- **`ENV_BLOCKED`(`exit 2`)で止まった**: ネットワーク･Docker･ポート競合･認証などの環境側を直して、そのまま`wf gate`を再実行する。リトライ回数は減っていない。
- **リトライ上限(`exit 3`, `WAITING_HUMAN`)で止まった**: 同じ修正を繰り返さず、原因や設計を人が確認する。続行するときは`wf state <run_id> RUNNING --reason "<理由>"`でリセットしてから`wf gate`を回す。
- **承認済み受け入れテストの変更か`.wf/gates.json`の弱体化(`exit 4`, `WAITING_HUMAN`)で止まった**: `files`と`weakenings`を見て、仕様変更に伴う妥当な変更かを人が確認し、問題なければ`wf gate --approve-acceptance-change`で通過させる。
- **`wf init`や自動initが`exit 4`で止まった**: `reason`と`previous_run_id`を見る。`active_run_exists`なら既存のrunで`wf gate`を続ける。起点を進めるのが妥当かは人が確認し、承認するなら`wf init --approve-acceptance-change`で作る。
- **`wf check`が`STALE`や`MISSING`を返す**: ゲート後にコード･仕様ファイル･`.wf/gates.json`･ロックファイルのいずれかが変わっているか、新しく`path_addons`の条件に該当するファイルが追加されている。`wf gate`を回し直す。
- **途中でプロセスが落ちた**: 次に`wf gate`を動かすと、`owner_pid`の生存確認から自動で`RECOVERED_STALE_OWNER`を記録して引き継ぐ。

## 守れる範囲と限界

`wf`はエージェントと同じOSユーザーで動くので、次のものは止められない。止めるには、エージェント用の資格情報を分け、Branch Protection(必須のCIとCODEOWNERSの承認)を張ったリポジトリのCIが要る。

- `wf.sqlite`の直接の書き換え、`WF_STATE_DIR`の差し替え、`--approve-acceptance-change`の無断使用
- 別のブランチやworktreeに切り出して作ったrun。起点の規則は同じブランチの直前のrunだけを見る
- runを`ABORTED`にして同じ`base_sha`から作り直すことによるリトライ回数のリセット。新しいrunの`retry_count`は0から始まるので、`wf report`の`ABORTED`の件数で気づくしかない
- `wf`を通さない`git push`

## 開発とテスト

静的解析(`tsc --noEmit`･`oxlint --deny-warnings`･`prettier --check`)とユニット･E1障害注入テスト(`test/gates.test.ts`･`test/wf.test.ts`)は`tests/ci/static.sh`の一部としてCIでも走る。`home/.wf-src/`を変更した後は`chezmoi apply`で自動再ビルドされ、`~/.local/bin/wf.mjs`が置き換わる。

```bash
cd home/.wf-src
npm run check                                 # 型検査･lint･テスト
npm run build                                 # dist/wf.mjsへ単一バンドル
WF_TEST_ENTRY=dist/wf.mjs npm test            # バンドル実物に対するE1テスト
```
