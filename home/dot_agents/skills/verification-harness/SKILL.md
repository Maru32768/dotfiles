---
name: verification-harness
description: 変更対象の性質に合う自動検証ハーネスを組み、Redで検出力を確かめる。純粋変換･パーサ、入力･ジェスチャー･イベント順序の状態機械、リファクタや移植、認可･テナント境界、DB移行、外部API連携、並行処理、UI/CLI動線の変更と、テストが欠陥を捕まえるかの強度監査で使う。
---

# 性質別の検証ハーネス

変更対象の性質に合う最小の自動検証ハーネスを組み、そのオラクルが欠陥で**Red**になることを実行で確かめてから**Green**にする。Redを一度も見ていないハーネスは、まだ検証になっていない。

## 1. 性質から読むファイルを選ぶ

変更対象が持つ性質をすべて選び、対応するファイルだけを開く。複数が当てはまるときは、該当するファイルを足し算で開く。この表が、性質と手法の対応の正本。

| 変更対象の性質 | 読むファイル | 組むハーネスの核 |
|---|---|---|
| 純粋な変換･パーサ･シリアライザ･集約 | `references/pbt-and-stateful.md` | ステートレスPBT(往復･冪等･保存量･可換性･完全性) |
| 内部状態を持つキャッシュ･引当･セッション、入力･ジェスチャー･イベント順序の状態機械 | `references/pbt-and-stateful.md` | Stateful PBT･描画から切り離したTier 0イベント列テスト(中断/`cancel`･`blur`･部分解放･遅延コールバック到着順と抽象モデルの照合) |
| リファクタ･高速化･移植･レガシー改修 | `references/differential-and-fuzzing.md` | 参照モデルや旧版とのDifferential、Characterization |
| 参照実装の無い検索･計算 | `references/differential-and-fuzzing.md` | 非退化条件つきのMetamorphic |
| 構造化入力を受ける公開境界 | `references/differential-and-fuzzing.md` | 構造･意味認識Fuzzingと回帰コーパス |
| 外部API連携･RDB永続化 | `references/boundary-authz-db-ui.md` | 着手前の読み取りプローブ(Contract Before Code)、契約テスト、Testcontainersの実DB |
| 認可･テナント境界 | `references/boundary-authz-db-ui.md` | 認可マトリクス |
| DBスキーマ移行 | `references/boundary-authz-db-ui.md` | Parallel Changeの前後互換 |
| Web UI･CLIの動線 | `references/boundary-authz-db-ui.md` | 実機の`verify`、独立オラクル、`getByRole`への昇格、SBTM |
| 振る舞いを変える差分、テストの強度監査 | `references/mutation-and-faults.md` | テスト抜きRevert、懸念指向の差分Mutation |
| 並行処理･分散･部分失敗 | `references/mutation-and-faults.md` | Sanitizer、障害注入、`turmoil`、`loom` |

性能とホットパスは、ベンチマークとプロファイリングで測る。並行プロトコルや算術の核に証明が要るときは`statechart`か`create-formal-verification-skill`を併用し、証明済みの箇所を変えたら`maintain-formal-verification-skill`で追従させる。

## 2. オラクルを実装から独立させる

1. 検査対象を、正常系、拒否すべき入力、境界入力(空･0･上限･NULL･重複･Unicode)、守る互換性と不変条件の4つに分ける。
2. 合否は外から観測できる事後条件で決める。公開APIの返り値、HTTPステータスと応答本文、実DBの行、出力ファイルと終了コードを見る。期待値は、実装のループを写した式ではなく、代数的な性質か素朴な参照モデルから出す。
3. 非決定要素(時刻･乱数･ポート･シード･順序)は固定するか、最小限に正規化する。
4. 重要な受け入れテスト、正規化と除外の定義、スナップショットの基準ディレクトリ、ゲートの入口スクリプトを、`.jigu/gates.json`の`audit_paths`と`CODEOWNERS`に並べる。新しく配備するリポジトリでは`templates/gates.json`と`templates/CODEOWNERS`を基にする(`jigu gate`は内蔵`integrity`で設定弱体化とTier 0のチートを自動検査するため、`scripts/check-tier0-guards.sh`のコピーは`jigu`を使わないリポジトリだけでよい)。

## 3. Redを確かめる

当てはまる項目はすべて行う。どれかを選んで済ませるものではない。

1. **追加したすべてのハーネス**: 修正前のコードか、1か所の意図的な破壊で、期待したRedを出す。失敗出力を読み、importエラーやDB未接続ではなく、狙った不変条件や事後条件の不一致で落ちたことを確かめる。復元してGreenに戻ることを確かめる。
2. **PBTを足したとき**: 有効な試行数を確かめる。生成統計で棄却が試行の大半を占めていないこと、空配列や定数を返す破壊でRedになることを見る(`references/pbt-and-stateful.md`)。
3. **振る舞いを変える差分**: テストを除いた差分を戻すパッチを当て、完了条件のテストが狙った理由で落ちることを確かめる。続けて、懸念のある振る舞いに絞った差分Mutation(通常15個まで、高リスク30個まで)を回す(`references/mutation-and-faults.md`)。

破壊と復元は、手で編集せずに`scripts/mutate.sh`へ任せる。PBTや境界の分岐を壊すときも同じ。

```bash
bash <このスキルのディレクトリ>/scripts/mutate.sh [--log <tsv>] <patch> -- <cmd...>
```

- 作業ツリーがクリーンであることが前提。ハーネスをコミットしてから回す(未コミットの変更か未追跡のファイルがあると、終了コード2で何もせずに終わる)。
- パッチは作業ツリーの外に置き、リポジトリの最上位からの相対パスに`a/`と`b/`を付けた`git diff`の形で作る。
- 終了コードは`0`がKilled(Red)、`1`がSurvived、`3`がTimeout、`4`がInvalid、`5`が復元の失敗。`5`のときは次に進まず、`git status`で作業ツリーを確かめて直す。
- 出力はパイプで切らずにすべて受け取り、Killedの理由をテストの出力で読む。

## 4. フィードバックの階層に置く

- **Tier 0**(10秒未満、編集のたび): 型と構造のチェック、`scripts/check-tier0-guards.sh`、単体テスト、試行数50〜100のPBT、着手前の読み取りプローブ(Contract Before Code)。
- **Tier 1**(10秒〜5分、`jigu gate`): Testcontainersの統合テスト、契約テスト、認可マトリクス、差分Mutation、昇格済みのE2E。`default_gates`か、対象のパスに連動する`path_addons`に置く。
- **Tier 2**(5分以上、非同期や夜間): 長時間のFuzzing、大量のシードでのシミュレーション、Browserの探索。見つかった最小の反例、失敗したシード、安定した動線は、Tier 0か1の決定論的な回帰テストへ昇格させる。

`.jigu/gates.json`に足すコマンドは、実在する非対話のコマンドを1回動かし、終了コードを見てから登録する。

## 完了条件

すべて満たしたら終わる。

- 変更性質に対応する全ハーネスで、期待するRedの出力と、復元後のGreenを確認した。
- 非決定要素(時刻･乱数･ポート･シード)を固定し、各ハーネスのTier 0/1/2への配置が実行時間と整合している。
- 重要な受け入れ基準、スナップショット、ゲート定義を不当に緩めていない(変更がある場合は理由を完了ブリーフへ明記した)。
- `jigu gate`が終了コード`0`で終わり(`jigu`を使わないリポジトリでは検証コマンドがすべて通り)、`git status --porcelain`が空か対象の変更だけを示す(変異が残っていない)。
