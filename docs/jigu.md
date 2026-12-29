# jiguの設計と使い方

`jigu`は、変更を着地させる前の決定論的検証･アンチチート検査･テスト差分観測･着地前関所を担うステートレスなCLI。ソースは`home/.jigu-src/`のTypeScript(Node 26)プロジェクトとして管理し、`chezmoi apply`(`home/run_onchange_after_25-build-jigu.{sh,ps1}.tmpl`)で型検査･静的解析･テストを通した後に`esbuild`で単一バンドル`~/.local/bin/jigu.mjs`へビルドする。`~/.local/bin/jigu`(Windowsでは`jigu.cmd`)がNode 26上で起動し、実行時の外部依存はバンドル済み(`node:sqlite`はNode標準)のため`node_modules`不要で動く。`agent`プロファイルには置かない。

## 全体の中での位置づけ

開発フロー全体は、Gate 0での着手判定とAI自律ブラッシュアップ(上流)から、単一逐次実装→`jigu gate`→白紙レビュー1回→着地→短い完了ブリーフ→必要時の`Delta Fix`(事後修正)というノンストップ完走＋事後ブリーフ型で回る(`docs/agentic-workflow.md`)。`jigu`が担うのは、**決定論的なゲート実行、内蔵`integrity`チート遮断、テスト･コメント差分の機械観測、ツリー証跡の記録と着地前関所(`guard pre-push`)、およびセッション開始時の状態注入(`status --brief`)**と、指摘･着地したスライスの記録。

```mermaid
flowchart LR
    A["単一逐次実装<br/>(追記コミット)"] --> B["jigu gate<br/>(内蔵integrity + default + path_addons)"]
    B -->|"TEST_FAILED(exit 1)<br/>4連続でTHRASH_WARNING"| A
    B -->|"ENV_BLOCKED(exit 2)"| E["環境復旧後に再実行"]
    E --> B
    B -->|"初回VERIFIED(exit 0)<br/>tree_hash + oracle_diff"| R["白紙読取専用レビュー(1回)"]
    R -->|"Must/Should･局所リファクタあり"| F["追記コミット(別コミット分離)<br/>→ 最終jigu gate"]
    F -->|"VERIFIED(exit 0)"| K["git push / PR作成<br/>(guard pre-push照合)"]
    R -->|"指摘なし"| K
    K --> BR["完了ブリーフ(8〜20行)"]
```

## 設計思想(なぜこの形か)

### 1. 実装途中で人間を止めない(`WAITING_HUMAN`･`exit 4`の廃止)

テストファイルの変更や起点の進行で毎回人間承認(`WAITING_HUMAN`)を要求すると、新規テスト追加やレビュー対応の軽微修正のたびに作業が分断され、しかも追認になりやすい。`jigu`は実装途中で人間承認を求めない。代わりに次の3層で品質と改ざん耐性を保つ。

1. **機械的チートは`exit 1`で即座に弾く(`integrity`内蔵ゲート)**: `.jigu/gates.json`の弱体化、`.only`、新規`.skip`/`#[ignore]`/`@pytest.mark.skip`/`@Disabled`、スナップショット自動更新フラグ、`waitForTimeout(`、リトライフラグ、`eslint-disable`/`oxlint-disable`/`#[allow(`/ `@ts-ignore`/`@ts-expect-error`/`# type: ignore`/`as any`の純増を`TEST_FAILED`として拒否し、エージェントに正攻法で直させる。
2. **テスト変更を機械分離して観測する(`oracle_diff`)**: `base`以降の変更からテストファイルと`audit_paths`を抽出し、｢新規追加(`added`)｣と｢既存の変更(`modified`)･削除(`deleted`)｣を増減行数付きで分離出力する。
3. **白紙レビューと完了ブリーフへ露出する**: 抽出した`oracle_diff`を白紙読取専用レビュアーの冒頭とタスク終了時の完了ブリーフへ渡し、仕様から説明できない緩和は`Must`欠陥として修正し、正当な変更も人間が一目で確認できるようにする。

`comment_diff`は白紙レビュー用の手掛かり。ファイル別に行頭の`//`･`# `･`/*`･`* `･Goテンプレートのコメントらしき行の増減を表示し、本文は出さない。Markdown･shebang･ShellCheck指示は除く。行末のコメントを見落とす場合や式を拾う場合があるので、移動元と移動先の実際の差分を照合する。集計はゲートの合否に影響しない。

### 2. ステートレスなツリー証跡(`init`･7状態FSM･手動`state`の廃止)

着地関所(`guard pre-push`)が本当に必要とするのは、｢push対象のGitツリーIDが、`merge-base`以降の全必須ゲート･`integrity`･該当`path_addons`を通過した｣という事実だけ。`init`や7状態FSMを排し、`jigu gate`が`merge-base(HEAD, origin/HEAD)`(リモートが無ければデフォルトブランチまたは`HEAD`)から差分を自動解決して`verifications`テーブルへツリー証跡を記録する。残留runによるデッドロックや手動状態遷移は起きない。

### 3. リトライ上限はDBロックせずソフト警告(`THRASH_WARNING`)にする

同一ブランチで同じゲートが4回連続`TEST_FAILED`(間の`ENV_BLOCKED`は数えない)になると、`thrash_warning: true`と`FRICTION`イベントを返して盲目的な修正を止め原因診断･利用者報告へ切り替えさせる。DB自体はロックしないため、原因を直した次の`jigu gate`は手動リセット不要でそのまま通る。

### 4. ｢コードの失敗｣と｢環境の失敗｣を分ける

ネットワーク断･ポート競合･Docker未起動･コマンド未検出といった環境障害(`ENV_BLOCKED`, `exit 2`)は連続失敗カウントに含めず、復旧後の成功も`FLAKY_WARNING`と誤認しない。タイムアウトや出力超過(`ENOBUFS`)は`TEST_FAILED`として扱う。正規表現による`ENV_BLOCKED`判定は`stderr`末尾20行だけに絞る。

### 5. 証跡はworktree外に出し、実行中のツリー汚染を失敗とみなす

ゲートログと`{artifacts_dir}`は`~/.local/state/jigu/artifacts/<scope>/`(worktree外)に隔離する。ゲート実行の前後やゲート間で作業ツリーの指紋が1バイトでも変われば、終了コードが`0`でも`TEST_FAILED`として記録し、`verifications`には書かない。

### 6. 単一SQLite WAL DBと単一バンドル配布

`~/.local/state/jigu/jigu.sqlite`(`WAL` + `synchronous=FULL` + `BEGIN IMMEDIATE`)へツリー証跡･ゲート結果･イベント･関所イベント･非常迂回･実行ロックを原子的に記録する。`chezmoi apply`時にテスト通過後だけ`esbuild`で1ファイル(`~/.local/bin/jigu.mjs`)へ固めて原子置換し、Node 26標準の`node:sqlite`だけで動かす。

### 7. 記憶に頼らない関所と状態注入

- **着地前の関所**: グローバルGit `pre-push`フック(`~/.config/git/hooks/pre-push`)と、3ハーネス(Claude Code･Codex･Antigravity)共通のGoフック`jigu-guard`(`PreToolUse`)が、設定済みリポジトリへの**デフォルトブランチpush、`git push --no-verify`、Draftでない`gh pr create`、`gh pr ready`、`gh pr merge`**を検査する。対象コミットのツリーIDが同一リポジトリ(`git --git-common-dir`一致、別worktreeの証跡も含む)の通過済み`verifications`と一致し、`merge-base`基準の`integrity`･`path_addons`･設定弱体化に抜けが無ければ`ALLOW`、未検証なら`exit 1`で止める。作業ブランチpush(適宜のチェックポイントpush)とDraft PRは`WARN`で通し、未設定リポジトリは`UNGATED_PUSH`として記録して通す。
- **セッション開始時の状態注入**: Claude Code / Codexの`SessionStart`とAntigravityの`PreInvocation`で`jigu status --brief`を文脈へ注入し、現ツリーの検証状態と`next`を事実として渡す。

## 内部の仕組み

### データモデルと保存先

- **保存ルート**: `~/.local/state/jigu/`(環境変数`JIGU_STATE_DIR`で変更可)
- **`jigu.sqlite`**(スキーマ版`PRAGMA user_version = 4`):
  - `verifications`: 通過済みツリー証跡(`repo_root`, `git_common_dir`, `branch`, `base_sha`, `head_sha`, `tree_hash`, `input_fingerprint`, `gate_def_hash`, `repo_config_hash`, `passed_gates_json`, `oracle_diff_json`, `diff_summary_json`, `dirty_worktree`, `created_at`)
  - `gate_results`: 各ゲートの実行履歴(`gate_name`, `kind`, `cmd_json`, `exit_code`, `outcome`, `input_fingerprint`, `tree_hash`, `head_sha`, `artifact_path`, `duration_ms`)
  - `events`: 着地･監査･摩擦イベント(`SLICE_LANDED`, `FRICTION`, `WORKTREE_MUTATED_DURING_GATE`, `RECOVERED_STALE_OWNER`)
  - `gate_locks`: worktree単位の同時実行排他(`lock_key`, `owner_pid`, `started_at`。死んだPIDは自動で回収、並列worktree同士は衝突しない)
  - `guard_events`: 関所イベント(`ALLOW`, `BLOCK`, `WARN`, `UNGATED_PUSH`, `SKIPPED`, `MANUAL_SKIP`)
  - `manual_skips`: コミットSHA単位の1回限り非常迂回(`jigu skip --reason`)
- **`artifacts/<scope>/`**: 各ゲートの標準出力/標準エラーログと`{artifacts_dir}`経由の証跡ファイル

### 入力指紋(`input_fingerprint`)

ゲート実行の前後で次の4要素のSHA-256を計算する。

1. 作業ツリー全体(追跡済み変更と`.gitignore`外の未追跡ファイルを一時indexで計算。racy-git対策として元indexの`mtime`を秒単位で切り捨て保持)と`base_sha`
2. `.jigu/gates.json`と解決済みゲート一覧(`gate_def_hash`)
3. 主要ロックファイル(`package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`bun.lock`、`Cargo.lock`、`uv.lock`、`poetry.lock`、`go.sum`、`mise.lock`)
4. 実行環境(OS･アーキテクチャ･Nodeバージョン)

### ソース構成(`home/.jigu-src/`)

| パス | 責務 |
|---|---|
| `src/types.ts` | 結果型、`.jigu/gates.json`の`zod`厳格スキーマ、`OracleDiff`/`DiffSummary`型 |
| `src/db.ts` | SQLite WAL初期化(v4自動移行)、`BEGIN IMMEDIATE`トランザクション、ツリー証跡･連続失敗集計･排他ロック |
| `src/git.ts` | git操作、`merge-base`自動解決、一時indexによる作業ツリーハッシュ、差分統計･行差分取得 |
| `src/fingerprint.ts` | SHA-256、ロックファイルハッシュ、入力指紋 |
| `src/gates.ts` | `.jigu/gates.json`検証、起点の版との比較、`picomatch`によるglob照合、ゲート解決･実行･失敗分類 |
| `src/integrity.ts` | 内蔵`integrity`ゲート(設定弱体化･`.only`･新規`.skip`･スナップショット自動更新･固定待ち･抑制純増) |
| `src/diff-summary.ts` | `diff_summary`･`comment_diff`･`oracle_diff`(added/modified/deleted)の機械集計 |
| `src/findings.ts` | レビュー指摘JSONLの追記･重複排除･昇格トリガー判定(私用/業務スコープ分離) |
| `src/commands/*.ts` | 9サブコマンド(`gate`/`guard`/`status`/`skip`/`setup`/`doctor`/`finding`/`slice`/`report`)の実装 |
| `src/cli.ts` | `node:util`の`parseArgs({ strict: true })`による引数解析とディスパッチ |
| `test/*.test.ts` | ユニットテスト(`gates.test.ts`)、E1障害注入テスト(`jigu.test.ts`)、関所･セットアップテスト(`guard.test.ts`)、指摘テスト(`finding.test.ts`) |

## `.jigu/gates.json`と外部設定(`~/.config/jigu/repos/`)の書き方

リポジトリ直下に`.jigu/gates.json`を置くか、OSSリポジトリを汚したくない場合はリポジトリ外の`~/.config/jigu/repos/<owner>__<repo>.json`(`origin`リモートURLから小文字正規化、リモートが無い場合はディレクトリ名。環境変数`JIGU_CONFIG_DIR`で変更可)に置く。両方あるときはリポジトリ内の`.jigu/gates.json`が優先される。`dotfiles`側(`home/dot_config/jigu/repos/`)に置けば`chezmoi apply`で全マシンへ同期される。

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
  "audit_paths": [
    "tests/acceptance/**"
  ],
  "integrity": {
    "ignore_paths": []
  }
}
```

| キー | 役割 |
|---|---|
| `default_gates` | 常に実行する必須ゲート。`path_addons`の条件に関わらず減らされない |
| `path_addons` | `base`以降の変更ファイル(未追跡ファイルを含む)が`patterns`(glob)に1つでも一致したときに**加算**されるゲート |
| `audit_paths` | 標準のテストファイルパターンに加えて`oracle_diff`で変更を露出するglob(任意)。止めずに追加/変更/削除を分離報告する |
| `integrity.ignore_paths` | 内蔵`integrity`検査から除外するフィクスチャ等のglob(任意。起点に無いパターンの新規追加自体は弱体化として`exit 1`で止める) |

- `name`: 予約名`integrity`は使用不可。`default_gates`･`path_addons`･`--cmd`を通して重複不可(`exit 2`)。
- `cmd`: 配列で指定。要素2つ以上なら直接実行(`shell: false`)、1つならシェル経由(`shell: true`)。`{artifacts_dir}`はworktree外、`{base_sha}`は解決済み起点へ展開される。既定タイムアウトは10分(`JIGU_GATE_TIMEOUT_MS`で上書き可)、出力バッファ上限64 MiB。
- Windowsでも`jigu gate --cmd 'build=./gradlew build'`と書ける。`--cmd`と設定の`cmd`は、先頭の実行ファイルが`gradlew`で同じ場所に`gradlew.bat`があれば、そちらを使う。シェル経由では引数や`&&`以降のコマンドをそのまま渡す。
- `envBlockedExitCodes`: 環境障害(`ENV_BLOCKED`)とみなす終了コードをゲート単位で追加できる(任意)。
- 未知のキーや空配列は`zod`の厳格検証で即エラー(`exit 2`)。

## サブコマンド一覧

| サブコマンド | 書式と主な役割 |
|---|---|
| `gate` | `jigu gate [--base <ref>] [--cmd name=cmd] [--json]`<br/>内蔵`integrity`＋必須･加算･CLIゲートを順に実行し、`diff_summary`･`oracle_diff`･`comment_diff`を出力。全通過で`verifications`へツリー証跡を記録する |
| `status` | `jigu status [--brief] [--json]`<br/>現在の作業ツリーと`HEAD`の検証状態(`verified`)、`dirty_worktree`、`diff_summary`、`oracle_diff`、直近ゲート結果、`next`を表示する。`--brief`はセッション開始フック向けの1行要約で常に`0`を返す |
| `guard` / `check-push` | `jigu guard pre-push [--action push\|pr-create\|pr-create-draft\|pr-ready\|pr-merge] [--remote <name>] [--ref <ref>] [--sha <sha>] [--remote-sha <sha>] [--no-verify] [--peek-skip] [--stdin] [--fail-open] [--json]`<br/>着地対象コミットのツリーが通過済み`verifications`と一致し、`merge-base`範囲の`integrity`･`path_addons`･設定弱体化に抜けが無いかを照合する |
| `skip` | `jigu skip --reason <text> [--json]`<br/>現在の`HEAD`コミットSHAに紐づく1回限りの非常迂回を記録する(利用者の明示指示時のみ使用) |
| `setup` | `jigu setup [--external] [--install-hook] [--force] [--json]`<br/>リポジトリのビルド設定から`.jigu/gates.json`の雛形を作る(`--external`で`~/.config/jigu/repos/<slug>.json`へ出力) |
| `doctor` | `jigu doctor [--json]`<br/>Node 26+、`jigu`のPATH解決、Windowsランチャーの終了コード伝播、SQLite DB、Git `pre-push`フック、`.jigu/gates.json`、最新検証記録を診断する |
| `finding` | `jigu finding <add\|list\|triage> [options]`<br/>裏取りした`must`/`should`(および採択した`refactor`)の構造化指摘を`zod`検証して追記専用JSONLへ記録･一覧･昇格トリガー判定する(`scope=personal`は`~/.local/state/harness/findings/`、`scope=work`は`~/.local/state/harness-work/`) |
| `slice` | `jigu slice --commit <sha>`または`jigu slice --pr <番号>`(両方とも`--json`可)。直接push成功時のコミットまたは初回ReadyのPRをローカルで記録。10件ごとに`INVENTORY_DUE`(`inventory_due: true`)を返す |
| `report` | `jigu report [--since <days>] [--json]`<br/>指定日数(既定30日)の通過回数、ゲート別結果集計、関所統計(`guard_stats`･`gated_push_rate`)、直近50件の摩擦イベント(`FLAKY_WARNING`･`ENV_BLOCKED`･`THRASH_WARNING`･`manual_skip`)をJSONで出力する |

`slice`は呼び出し側が着地を確認してから使う。GitHubへの通信は行わず、ゲート通過やpush前の関所だけでは数えない。同じ端末の同じ`git_common_dir`を使うworktreeで件数を共有し、別cloneは別集計とする。同一SHAまたは同一PR番号の再実行は`recorded: false`で、再通知しない。スキーマ更新で`events`を作り直すと、件数と重複判定はリセットされる。駐機･集約用PR･追記･`Delta Fix`では呼ばない。

## 終了コードと結果分類

### `jigu gate`の終了コード

| コード | 意味 |
|---:|---|
| `0` | 全ゲートが`PASS`または`FLAKY_WARNING`で通過(`verifications`へ記録済み) |
| `1` | `TEST_FAILED`あり(内蔵`integrity`違反やゲート中worktree汚染を含む)。同一ゲート4連続失敗時は`thrash_warning: true`を併記 |
| `2` | `ENV_BLOCKED`のみ、または引数･設定･同時実行排他エラー |

### ゲートごとの結果(`outcome`)

| 結果 | 意味 |
|---|---|
| `PASS` | 終了コード`0`かつ作業ツリーの汚染なし |
| `FLAKY_WARNING` | 同じ入力指紋で過去に`TEST_FAILED`が出た後に`0`で通った。検証は通るが`FRICTION`イベントを残す |
| `ENV_BLOCKED` | 終了コード`126`/`127`、`envBlockedExitCodes`一致、または`stderr`末尾20行が環境障害パターンに一致。連続失敗カウントには混ぜない |
| `TEST_FAILED` | 上記以外の失敗、内蔵`integrity`違反、タイムアウト/バッファ超過、またはゲート実行中/ゲート間のworktree変化 |

## 守れる範囲と限界

`jigu`はエージェントと同じOSユーザーで動くため、次のものはローカルだけでは止められない。業務リポジトリなど厳密な権限分離が要る場合は、Branch Protection(必須CIとCODEOWNERS承認)と分離した資格情報を最終防衛線とする。

- `jigu.sqlite`の直接書き換え、`JIGU_STATE_DIR`の差し替え、`jigu skip`の無断使用
- `git push --no-verify`等の難読化コマンドによる`PreToolUse`フックのすり抜け

## 開発とテスト

静的解析(`tsc --noEmit`･`oxlint --deny-warnings`･`prettier --check`)とテスト(`test/gates.test.ts`･`test/jigu.test.ts`･`test/guard.test.ts`･`test/finding.test.ts`)は`tests/ci/static.sh`の一部としてCIでも走る。`home/.jigu-src/`を変更した後は`chezmoi apply`で自動再ビルドされ、`~/.local/bin/jigu.mjs`が置き換わる。

```bash
cd home/.jigu-src
npm run check                                   # 型検査･lint･テスト
npm run build                                   # dist/jigu.mjsへ単一バンドル
JIGU_TEST_ENTRY=dist/jigu.mjs npm test          # バンドル実物に対するテスト
```
