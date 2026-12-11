# 理解予算･着地カード･閲覧面

理解確認は**段1〜2のうち中核領域(`Core`)に触れるスライスだけ**に絞る。段0(issueなし)には追加せず従来どおり即着地する。

## 1. 領域区分(`Core` / `Peripheral` / `Generated`)

- リポジトリ外の設定`~/.config/jigu/zones/<owner>__<repo>.json`(`origin`リモートから小文字正規化、リモート無しはディレクトリ名)を読み、`core`と`generated`のglob(リポジトリルート起点の相対パス)で変更ファイルを分類する。
  - `generated`に一致するファイルは集計･確認から除外する。
  - 1つでも`core`に一致すれば**`Core`接触スライス**、それ以外は**`Peripheral`のみ**とする。
- 設定ファイルが無いリポジトリでは、認可･永続化･公開API/スキーマ契約･主要状態所有に触れる変更を`Core`とみなす。
- 運用上、全スライスの3割超が`Core`になるならglobが広すぎるため絞る。

## 2. 上流での事前予測(`Core`接触スライスのみ)

直接着地は確認を待たずに自動pushされるため、人間の予測は着地前ではなく**上流の承認地点(完了条件またはスライス表の承認)**で取る。

- `Core`接触スライスの承認時に、利用者の見立て(影響する境界や振る舞いの予想)を1〜2行だけ任意で尋ねる。回答が無ければ無理に引き止めず進む。
- `Core`領域の`[設計の好み]`やOne-way doorの裁定では、選択肢とトレードオフを先に示してから見立てを聞く。

## 3. 毎日の着地カード(T3スレッド末尾･25行以内)

段1〜2の着地報告は、長文の要約に足さず**以下の着地カードで既存報告を置き換える**。

### `Core`接触スライス(25行以内)

````markdown
### 着地: <repo> #<子#> `<sha>` → `<target>` (`直接`|`PR #<n>`) / jigu: `<STATUS>`
**Zone:** `CORE` (<触れたCoreパス要約>) · **Door:** `Two-way`|`One-way` · **Issue:** #<親#> / #<子#>

#### 構造の変化
```diff
(prスキル流の10行以内コールツリー/状態遷移/契約diff)
```

#### 仕様外でエージェントが決めたこと (最大3件)
1. <判断内容と戻しやすさ> → [file.ts:42](/abs/path/file.ts:42)

#### 予測との差 / 境界1問
- **事前予測あり:** 予測｢…｣ → `✓`/`✗` 実際は…([file.ts:88](/abs/path/file.ts:88))
- **事前予測なし:** Q: <条件を1つ変えたら何が起きるか?> → 根拠: [test.ts:120](/abs/path/test.ts:120) / [spec.md:30](/abs/path/spec.md:30)
*(任意で拾えるプチリファクタ候補があれば最大2〜3件を1行ずつ添える)*
````

### `Peripheral`のみのスライス(5〜10行)

- ヘッダ1行、｢境界変化なし(周辺Nファイル、ゲート通過済み)｣、仕様外でエージェントが決めたこと(あれば最大3件)だけに縮める。
- 長文の実装解説、検証ログ全文、AIによる自由記述クイズ採点、合成の負債スコアは載せない。

## 4. ローカル記録(`jigu.sqlite`＋端末別JSONL)

個人の理解状態は**対象プロジェクトのGit作業ツリーやGitHub issueへ一切書かず**、ローカルへ分離する。

- **記録してよい条件(推測禁止)**:
  - `MODEL_MISMATCH`: 本人が述べた予測(事前予測または境界1問への返答)と、実コード･テストの根拠が食い違ったときだけ記録する。
  - `COMPREHENSION_GAP`: 本人が｢ここを説明できない/後で戻りたい｣と表明したときだけ記録する。
  - **無回答は未確認のままにし、エージェントの推測で絶対に埋めない。**
- **私用･業務の判定(`jigu finding`と同一基準)**:
  - `~/.config/dotfiles/scope`の中身が明示的に`personal`のときだけ`scope: "personal"`とし、ファイル欠落･空･不明値は安全側(`scope: "work"`)に倒す。
- **記録先**:
  1. `jigu.sqlite`: `jigu friction <run_id> MODEL_MISMATCH|COMPREHENSION_GAP "<1行要約>"`
  2. 端末別追記専用JSONL:
     - `scope=personal`: `~/.local/state/harness/comprehension/<repo>.<host>.jsonl`(`harness-ledger`のホワイトリスト管理下で未追跡ローカル保持)
     - `scope=work`: `~/.local/state/harness-work/comprehension/<repo>.<host>.jsonl`(いかなるGit作業ツリー配下にも置かない)
     - 項目: `{"v":1,"ts":"<ISO8601>","host":"<host>","scope":"personal|work","repo":"<slug>","kind":"landing|mismatch|gap","parent_issue":null,"issue":null,"sha":"<sha>","zone":"core|peripheral","files":[],"note":"<1行>"}`

## 5. 週次ダイジェスト･再入場･大きいウォークスルー(単一HTML)

常駐Webサーバーや独自DBは作らない。依頼時(または`schedule_task`)に`gh issue`＋`git log`＋`jigu.sqlite`＋端末別JSONLから都度1枚の静的HTMLを生成し、T3 Codeの`html_preview`＋`html_render`(大きいウォークスルーやT3 Code外の環境ではブラウザ向け単一HTMLまたは`docs-overview/scripts/view.sh`)で提示する。

- **鮮度と上限**: 冒頭に生成時刻と各リポのHEAD SHAを明示する。`Peripheral`の未解決項目は8週で表示から外し(記録は残す)、`Core`一覧は最大5件まで表示する。
- **週次ダイジェスト**: 対象リポ横断1画面(あなたの番･今週のCore変更･ズレの記録･返済候補上位3)。載せるものが無い週は｢今週は見るものなし｣の1行で終わる。
- **再入場ブリーフ**: 1リポ単位(今どこか･留守中に入ったCore/Peripheral変更･未確認決定とズレ･最初に確認する15分の入口)。
