# オーケストレーション時のモデル選択と系統別特性

T3 Codeの`delegate_task`や各ハーネスのサブエージェントで委譲先を選ぶときの決定表。特定バージョン番号は固定せず、`orchestrator_capabilities`が返す有効プロバイダ(`canRunChildTask: true`)の中から**系統名パターン**の最新版を選ぶ(`omittedModels > 0`のプロバイダは`orchestrator_capabilities(search: "<系統名>")`で省略分を確認する)。無効プロバイダやシェルCLIへの無断フォールバックはしない。同一プロバイダ･同一設定で済む読取や補助作業は、T3 Codeの`delegate_task`よりネイティブのサブエージェントを優先する。

## 1. タスク別ルーティング決定表

| タスク種別 | 個人T3 Code(`antigravity`有効) | 業務T3 Code(`antigravity`無効) / 単体CLI | 思考強度･運用ガード |
|---|---|---|---|
| **通常の機能実装･リファクタ** | `gemini-*-neon`(`thought_level: "high"`)単一逐次 | `claude-opus-*`(`effort: "medium"`)または`gpt-*-sol`(`reasoningEffort: "medium"`)単一逐次 | 契約共有ファイルの並列書き込みはしない。`Neon`実装は完了前に必ず異ファミリー監査を通す |
| **難所･中核ロジックの並列比較(`arena`)** | `gemini-*-neon` + `gpt-*-sol`(`reasoningEffort: "high"`) + `claude-opus-*`(`effort: "high"`)を`isolation: "worktree"`で並列実装 | `claude-opus-*` + `claude-fable-*`(Codex有効なら+`gpt-*-sol`)を`isolation: "worktree"`で並列実装 | 完全非共有スライスと壊すと痛い中核ロジックのみに絞り、1案採択+強み移植で統合する |
| **難バグ原因特定･性能改善(`diagnosing-bugs` / `hillclimb`)** | `claude-fable-*`(`effort: "high"`)または`gpt-*-astra`(`reasoningEffort: "high"`) | `claude-fable-*`(`effort: "high"`、Codex有効なら`gpt-*-astra`と並列切り分け可) | 再現手順と観測ログを渡す。原因が自明な局所修正は親または`claude-sonnet-*` / `gpt-*-sol`で直接直す |
| **白紙読取専用レビュー(通常スライス)** | `claude-fable-*`(仕様･UX･権限) + `gpt-*-astra`(`reasoningEffort: "high"`、並行性･境界･型･破壊的操作)の2並列 | `claude-fable-*`(親と同系統なら`claude-opus-*`と使い分け) + 有効なら`gpt-*-astra`(`reasoningEffort: "high"`) | 毎回新規`delegate_task`(`role: "review"`)。`Neon`は自己採点が甘いため監査役に置かない。Claude子スレッドは`ponytail`打ち消し文を冒頭に添える(`t3-orchestration.md`) |
| **上流設計批判･複数層跨ぎの高リスク監査(`interrogate` / `upstream-critique`)** | `claude-fable-*` + `gpt-*-astra`(`reasoningEffort: "high"`) + `gemini-*-carbon`(`thought_level: "high"`、全体設計整合･暗黙前提)の3並列1巡 | `claude-fable-*` + `claude-opus-*`(Codex有効なら+`gpt-*-astra`)の並列1巡 | `Carbon`は1回7〜10分かかるため通常スライスの同期ゲートから外し、設計批判と高リスク変更だけに使う |
| **コード探索･一次ソース調査(`how` / `why` / `research`)** | 高速探索･下読みは`gemini-*-hydrogen`(`thought_level: "medium"`〜`"high"`)またはネイティブ`research`。設計意図の統合(`why`)は`claude-opus-*` / `gemini-*-neon` | ネイティブ探索サブエージェント(`claude-opus-*` / `claude-sonnet-*` / `gpt-*-sol`) | 同一プロバイダ内の読取専用調査はネイティブサブエージェントで回し、異ファミリーの視点が要るときだけ`delegate_task`を使う |
| **UI実装･画面崩れ確認･マルチモーダル入力** | 実装･画像/PDF読取は`gemini-*-neon`(素早い試作は`gemini-*-hydrogen`)、複雑な画面再現や音声･動画入力は`gpt-*-astra`も可 | `claude-opus-*`(Codex有効なら画面･画像読取に`gpt-*-astra` / `gpt-*-terra`) | DOMテストと静的監査だけで閉じず、実画面スクリーンショット目視またはレイアウト自動検査を完了条件に入れる |
| **文書推敲(`prose-polish` / `imos-humanizer`)･PR本文** | `imos-humanizer`は`claude-sonnet-*`(`effort: "medium"`)1回固定。構成判断を伴う技術文書は`claude-opus-*` | 同左(`claudeAgent`不在のCodex単体では`gpt-*-sol`) | `CLAUDE.md`･`AGENTS.md`･`SKILL.md`等のエージェント向け指示文書には文体推敲をかけない |
| **定型大量処理･分類･軽量検査･知見記録(`knowledge-capture`)** | `gemini-*-hydrogen`(`thought_level: "low"`〜`"medium"`)、`claude-haiku-*`、または`gpt-*-luna` | `claude-haiku-*`(10万トークン以下) / `claude-sonnet-*` / `gpt-*-luna` | 重量系統(`Fable`･`Carbon`･`Astra`)を定型作業や単純整形に割り当てない |

## 2. 3プロバイダ各系統の得意領域･コスト/速度帯･盲点

単価目安は標準APIの100万トークンあたり入力/出力(USD)。定額枠でも枠消費の重さはほぼこの比に比例する。

| プロバイダ / 系統パターン | 位置づけ･単価目安･実測速度 | 得意領域 | 弱点･ハーネス上の注意点 |
|---|---|---|---|
| **Antigravity** `gemini-*-carbon` | 最上位重推論(`$4/$20`、1M文脈、極めて遅い: `high`で約7〜10分) | リポジトリ横断の設計整合性検証、暗黙前提の洗い出し、長期･多段推論 | 思考トークンと待機時間が突出して大きい。通常スライスの同期ゲートに置かず、T3 Codeの`thought_level`は上限の`"high"`まで(`"xhigh"`非対応)で使う |
| **Antigravity** `gemini-*-neon` | 実装主力バランス(`$3/$15`、1M文脈、高速) | 単一逐次の機能実装･リファクタ、複数ファイル改修、画像･PDF等のマルチモーダル処理 | 自身の変更に対する自己チェックが甘くなりやすいため、単独完了にせず異ファミリー(`Fable`+`Astra`)の読取専用監査で締める |
| **Antigravity** `gemini-*-hydrogen` | 軽量･低遅延主力(`$1.50/$7.50`、1M文脈、最速帯) | 高速コード探索、一次資料の下読み、UIプロトタイピング、並列ファンアウトの軽量ワーカー | 複数層に跨る不変条件や認可･並行性境界の深い監査には浅いため、設計･監査は上位系統へ上げる |
| **Antigravity** `gemini-pro-orchestrator*` | 親会話用の計画+実行自動切替(`Carbon`/`Argon`計画+高速系統実行) | 人間が対話する親スレッドでの探索→計画→実装の一貫実行 | 内部で計画と実行を二段制御するため、役割を固定したい`delegate_task`の単発子タスクには指定せず、`neon`/`carbon`/`hydrogen`を直接選ぶ |
| **Claude** `claude-fable-*` | 最難関･深推論(`$8/$40`、最大1M文脈、監査1回約2分) | 難バグ原因特定、性能改善(`hillclimb`)、仕様の抜け･UX不整合･権限/隔離穴の批判的監査(`Opus`が見逃した欠陥の捕捉実績あり) | 単価が`Opus`の2倍･実測1呼び出しあたり約3.5倍重く週枠を急速に消費する。日常の実装や小修正には使わず、難所と独立監査に絞る |
| **Claude** `claude-opus-*` | 開発標準主力(`$4/$20`、最大1M文脈、安定高速) | 複数ファイル機能実装、大規模リファクタ、サブシステム解説と背景統合(`how`/`why`)、技術文書と総合判断 | 同一モデルの反復レビューでは盲点(元ファイル上書き･IPv6隔離漏れ等)が残りやすいため、監査は`Fable`や`Codex`と組み合わせる |
| **Claude** `claude-sonnet-*` | 高効率･高速実装(`$2/$10`、`Opus`比30%超高速) | 範囲が明確なバグ修正、単体テスト作成、`imos-humanizer`等の1パス文書整形 | T3 Codeの既定`effort`が`"high"`のため、定型整形や軽量修正では`"medium"`を明示して過剰思考を抑える。曖昧な上流設計は`Opus`を使う |
| **Claude** `claude-haiku-*` | 超軽量ユーティリティ(`$0.10/$0.50`、超低遅延) | 短文脈の分類･ルーティング、構文･書式検査、高頻度の補助サブエージェント | 入力が10万トークンを超えると単価が5倍(`$0.50/$2.50`)に跳ね上がるため、小さい入力だけに限定する |
| **Codex** `gpt-*-astra` | 最上位フラッグシップ推論(`$8/$40`、監査1回約2分、音声･動画含むマルチモーダル) | 並行性･競合状態、型･API契約境界、破壊的エッジケース(上書き･キー競合等)の厳密監査、複数サービス横断デバッグ | `Fable`と同帯の重量枠。日常のコード記述には`Sol`を使い、監査･設計批判･難バグで`reasoningEffort: "high"`を指定する |
| **Codex** `gpt-*-sol` | コーディング主力バランス(`$2/$10`、高速) | 日常の機能実装･リファクタ、単体テスト作成、難所`arena`での異ファミリー実装候補 | T3 Codeでの既定`reasoningEffort`が`"low"`のため、通常実装では`"medium"`、難所`arena`では`"high"`を明示して浅い出力を防ぐ |
| **Codex** `gpt-*-terra` | 汎用ミドル･視覚読取(`$1/$5`) | 画面･画像･文書の読み取りを伴う一般処理、Codex単独パネルでの第3候補 | 既定`reasoningEffort`は`"low"`。純粋なコード実装の主力には`Sol`を優先する |
| **Codex** `gpt-*-luna` | 最軽量･低コスト高速(`$0.10/$0.50`) | 定型変換、大量の単純チェック、短い補助タスク | 多段ツール実行や複雑なコード推論には使わない |

## 3. 思考強度パラメータとハーネス制約

- **思考強度の基準値**: 通常実装･探索は`medium`〜`high`、独立レビュー･設計批判･難バグ診断は`high`を基準にする。`xhigh` / `max` / `ultrathink` / `ultra`は`high`で解けなかった難所または不可逆な設計判断だけに限定し、既定では付けない。
- **子タスクで特殊自律モードを有効にしない**: Claudeの`ultracode: true`(内部でサブエージェント群を動的編成しトークン消費が数倍化)と`fastMode: true`(単価2倍)、およびCodex 6.3`Astra`の`reasoningEffort: "persistent"`(最長24時間の自律試行ベータ機能で枠消費が極大)は、利用者の明示指示が無い限り`delegate_task`に渡さない。
- **プロバイダ重複時の優先先**: `antigravity`内にもホスト版Claude(`claude-opus-*` / `claude-sonnet-*`)が見える場合があるが、`claudeAgent`が有効ならネイティブの`effort`段階とツールが揃う`claudeAgent`側を使う(`claudeAgent`無効時のみ代替利用)。
- **Antigravityネイティブ`invoke_subagent`の制限**: `Model`引数は`inherit` / `pro` / `flash` / `flash_lite`の固定tierしか受け付けず、元素名(`neon`/`carbon`)や他社モデルは指定できない。またカスタムエージェント定義は4倍の枠を消費するため、ネイティブ委譲は組み込みの`self`(書込･コマンドあり)と`research`(読取専用･ネットワークなし)だけに限定し、異ファミリー委譲やモデル明示にはT3 Codeの`delegate_task`を使う。
- **見直し条件**: 既定モデルの世代交代時、または`docs/agentic-workflow.md`の｢測り直す｣条件に達したときに実測と単価を更新する。
