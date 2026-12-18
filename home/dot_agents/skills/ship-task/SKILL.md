---
name: ship-task
description: ノンストップ完走＋事後ブリーフ型の開発手順。Gate 0で真に確認が要る分岐だけ切り分け、裏で必要な設計･検証スキルを自律起動し、実装･jigu gate･白紙レビュー･着地･完了ブリーフ･Delta Fixまで進める。｢#1234に着手して｣｢このissueを進めて｣｢着手からPRまで｣｢タスクを最後まで進めて｣で使う。既にある大きいブランチやPRを分けるだけならsplit-pr-stackを直接使う。
---

# タスクの進め方(ノンストップ完走＋事後ブリーフ)

実装途中の人間停止と承認儀式を最小化し、**AIが実装･検証･白紙レビューまで止めずに完走し、タスク終了時の短い完了ブリーフを見て人間が必要に応じて事後修正(`Delta Fix`)する**流れを取る。

## 再開するとき

1. 対象issue(`references/issues.md`の信頼境界に従う)または会話、作業ブランチ、`git log`、`jigu status`から現在地を把握する。開いたPRがあれば先に`references/after-pr.md`を1巡する。
2. push、PRの作成、issueの更新の前にGitHubの今の状態を読む。前の実行が途中まで進めていることがある。

## 0. 着手判定(Gate 0)とAI自律ブラッシュアップ

issue指定があれば`gh issue view <N>`で本文を読む(信頼境界と扱いは`references/issues.md`)。T3 Code環境(`orchestrator_capabilities`･`delegate_task`が利用可能)なら着手時に`references/t3-orchestration.md`と`references/models.md`を読み、`orchestrator_capabilities`で有効なプロバイダ構成を確定する。

### 人間を止めて聞く条件(Gate 0: この2条件のみ)

次のどちらかに該当するときだけ、着手前に1往復だけ人間へ確認する。**それ以外は質問ゼロ･承認待ちゼロで自律実行へ直行する。**

1. **製品意図に複数解釈があり、外すと丸ごと作り直しになる**: `grilling`で未決の本丸を1往復だけ詰める(極端に曖昧なら先に`sharpen`で焦点を絞る)。
2. **不可逆(One-way door)な分岐がある**: DB破壊的移行･公開API契約･認可境界･本番デプロイ直結など後から戻しにくい設計分岐。必要に応じ`arena`や独立批判(`references/upstream-critique.md`)で選択肢とトレードオフを揃えてから1回確認する。

### AI自律ブラッシュアップ道具箱(人間を止めずに裏で使う)

着手後の設計･調査･検証で迷いがあれば、次の対応表に従って該当スキルを**人間を止めずに**自律起動する。`arena`や独立批判で案が割れても、**可逆ならベスト案で完走し、完了ブリーフの｢AI判断(代案あり)｣へ載せる**。

| 症状･領域 | 自律起動するスキル |
|---|---|
| 設計の形が1つに定まらない / 壊すと痛い中核ロジック | `architect` / `domain-modeling`、難所や分岐が大きいなら`arena`＋独立批判(`references/upstream-critique.md`) |
| 既存コードへの影響範囲に自信がない | `blast-radius` |
| 未知のライブラリ･仕様･環境依存 | `research` / 使い捨て`prototype`(spike。spikeのコードは着地させない) |
| 認可･並行性･DB移行･パーサ･UIなど高リスク領域 | `verification-harness`(性質別の検証設計とRed確認)、必要に応じ`interrogate` |
| 変更が大きく1回で検証しづらい | 内部計画としてスライス分割(`references/slicing.md`、非共有のみworktree並列可) |

変更対象の性質ごとの検証手法:
- 認可･権限: 権限マトリクス、ネガティブテスト
- 純粋な変換･パーサ: Property-based Testing
- 並行処理･状態機械: 状態遷移テスト、必要時のみ`statechart`(TLA+)
- DBマイグレーション: 実データ相当の移行･前後互換性検証
- 性能･ホットパス: ベンチマーク、プロファイリング
- OS･UI･PDF処理: 実機･実データ検証(`verify`スキル、実画面の目視またはレイアウト自動検査)
- 外部サービス連携: 契約テスト、障害注入

## 1. 自律実行(人間停止ゼロの完走ループ)

作業ツリーに無関係な未コミット変更がある場合は、部分コミットでごまかさず**別worktreeでクリーンに作業する**。

1. **単一逐次実装と追記コミット**: `impl-discipline`と必要に応じ`tdd`･`ponytail`(実装担当限定)を使い、単一エージェント逐次で実装と正常/異常/境界テストを作成する。契約を共有する並列書き込みはしない。
   - **コミット規約**: 常に追記コミットとし、`--amend`･`rebase`･`force push`は行わない。区切り(初回実装･テスト追加･レビュー修正等)で素直に追記コミットし、作業ブランチがあれば適宜pushする。
   - **途中で止める3条件**: ①git外の不可逆操作(本番データ破壊･公開･外部送信等)が必要、②進行不能(`ENV_BLOCKED`継続、同一ゲート4連続失敗の`THRASH_WARNING`で原因解消不能、マージ衝突･署名エラー)、③完了条件どうしが矛盾してどの解釈でも満たせない。これ以外の技術的前提ズレは保守的･可逆な代替案で完走し、判断メモを残す。
2. **決定論検証(`jigu gate`)**: 設定済みリポジトリでは`jigu gate`を実行する(`init`不要)。内蔵`integrity`ゲート(`.jigu/gates.json`弱体化･`.only`･新規`.skip`･`waitForTimeout`･リトライフラグ･lint/型抑制純増)＋必須ゲート＋`path_addons`を通し、`oracle_diff`(テスト追加と既存テスト変更･削除の機械分離)を得る。設定済みでも`audit_paths`のみに属するテスト(個別E2E等)を追加･変更したときは、`--cmd "<name>=<対象spec実行>"`を添えてレビュー前･着地前の両ゲート証跡に含める。未設定リポジトリは`jigu setup`または`--cmd`、もしくはプロジェクトのテストコマンドを実行する。UI･OS･PDF領域は実機`verify`や実画面確認も行う。
3. **白紙読取専用レビュー(1回)**: 実装後に白紙コンテキストの読取専用レビューを1回実行する(T3 Codeでは`references/t3-orchestration.md`に従い新規`delegate_task`で実行)。対象SHA範囲･変更意図･`jigu gate`の`oracle_diff`を渡し、次の3点を同時出力させる。
   1. 再現または静的根拠のある`Must`/`Should`欠陥(仕様から説明できない既存テスト期待値の緩和･削除を含む)。`Could`の自律修正は既定禁止
   2. 仕様に明記が無くコード側で決めた独自判断･境界挙動(最大3件、`file:line`付き)
   3. 構造･命名･重複解消のプチリファクタ候補(最大2〜3件、自動適用禁止)
4. **修正と最終検証**: 裏取りした`Must`/`Should`だけを修正して追記コミットし、`git fetch`でリモートのデフォルトブランチが進んでいれば先に追記マージ(`git merge`、`rebase`禁止)したうえで最終`jigu gate`で締める(通常リスクでは修正後の自動LLM再レビューを行わない。高リスクな境界修正時のみ再レビュー)。裏取りした`Must`/`Should`や重大な申し送りは`jigu finding add`で記録する。

## 2. 着地と完了ブリーフ

着地の型はプロジェクトの`CLAUDE.md`に従い、無ければ次で決める。

| 型 | 使うとき | 着地時の挙動 |
|---|---|---|
| 直接 | デフォルトブランチへの直接pushが禁止されておらず、人のレビューもPR必須検査も無い | 原則`Auto-Land`(デフォルトブランチへマージ→push)。**本番自動デプロイ･不可逆移行直結か、解消不能な仕様矛盾があるときだけ**検証済みブランチへpushして駐機(`Park-on-Branch`) |
| PR | 直接push禁止か、人のレビューまたはPR必須検査があり、チームの決まりが無い | 作業ブランチへpush→Ready PR作成(Draftにせずレビューできる状態)。マージは確認を取る。CI失敗･コメント対応は`references/after-pr.md` |
| チームのPR | ベースPR･子issue･Sprint･QAの決まりがある | `references/team-prs.md`に従う |

- **別worktreeからの`Auto-Land`**: 別worktreeで作業したときはメインcheckoutのブランチを切り替えず、`git fetch origin <default>`でfast-forward可能を確認したうえでworktreeから`git push origin HEAD:<default>`＋`git fetch origin <default>:<default>`で着地し、完了後に一時worktreeと作業ブランチを片付ける。
- **PR本文**: `pr`の型で書き、検証の証拠と完了ブリーフの要点を載せて`prose-polish`にかける。
- **下のスライスを後から直したとき**: rebaseせず下のブランチを上へマージし、`jigu gate`を回し直す。
- **着地済みの変更の欠陥を直したとき**: `jigu finding add --origin post-landing --stage post-landing`で記録する。
- **完了ブリーフ**: 段0を含む全タスクの終了時に、`references/report.md`の型で短い完了ブリーフ(通常8〜20行)を出力する。既存issueがあるときは着地先で完了条件を満たしたことを確かめてから閉じる(`references/issues.md`)。

## 3. 事後修正(`Delta Fix`)と振り返り

- **`Delta Fix`**: 完了ブリーフを見た利用者から｢ここはB案に変えて｣｢この関数を直して｣｢R1を拾って｣と指示が来たら、上流儀式や自動LLM再レビューを回さず、**直接修正 → 追記コミット → `jigu gate` → 着地 → 短い差分報告(`references/report.md`)**で即完了させる。
- **振り返りトリガー**: 正常一発通過では振り返りエージェントを起動しない。`THRASH_WARNING`･`ENV_BLOCKED`･実機`verify`のみ捕捉欠陥･人間による手動差し戻し･`jigu finding triage --check`の`TRIGGERED`のいずれかが起きたときだけ、末尾に`reflect`または`correct`の起動候補を1行添える。
