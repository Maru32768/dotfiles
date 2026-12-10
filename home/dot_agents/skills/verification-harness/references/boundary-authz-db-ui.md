# 境界、認可、DB移行、UI/CLI

## 着手前の読み取りプローブ(Contract Before Code)

外部APIの仕様、認証、既存のDBの制約(列の型、NULL、一意制約)が曖昧な変更では、編集の前に読み取りだけのプローブを実行して前提を確かめる。手順は`blast-radius`の、実コード実行スクリプトによる裏取りに従う。

- プローブは、使い捨ての環境か読み取り専用の資格情報で動かす。
- サービス間のワイヤ形式、認証の流れ、DBの制約のように、変更のたびに破れうる境界を確かめたプローブは、捨てずにTier 1の契約テストへ昇格させる。
- 一度確かめれば変わらない事実(ライブラリの版の挙動など)は、プローブの結果を報告に書いて捨てる。

## 契約テストとHermeticな統合

| 手段 | 向く場面 | 動かし方 |
|---|---|---|
| Pact | 消費側と提供側の両方を自分たちが持ち、消費側の期待から契約を作る | 消費側のテストが契約ファイルを出し、提供側のCIがそれを検証する |
| Schemathesis | 提供側のOpenAPIがあり、スキーマに沿う全体を探索したい | `differential-and-fuzzing.md`のSchemathesis |

統合テストのDBは、本番と同じエンジンの使い捨てコンテナにする(Testcontainers)。

- ホストのポートは動的に割り当てる(`container.getMappedPort(5432)`)。並列のworktreeやワーカーが同じポートを取り合わない。
- ワーカーごとに論理DB(`test_<uuid>`)を作る。マイグレーション済みのDBを1つ作り、`CREATE DATABASE test_<uuid> TEMPLATE migrated`で複製すると速い。
- 本番がPostgreSQLなら、テストもPostgreSQLで回す。SQLiteは、`JSONB`、配列、`EXCLUDE USING gist`、`TIMESTAMPTZ`と型の厳格さ、複数接続での`SELECT ... FOR UPDATE SKIP LOCKED`、`SERIALIZABLE`の直列化失敗(`40001`)の振る舞いが違う。
- `BEGIN`〜`ROLLBACK`でのテストの分離は、テストと対象のコードが1つの接続と1つのトランザクションを共有するときにだけ効く。APIサーバーやワーカーが自分の接続でコミットする構成では、論理DBの作り直しか、テストごとの`TRUNCATE`で分離する。

## 認可マトリクス

OWASPのAuthorization Testingに沿い、主体、操作、リソースの所有の組み合わせを表にして、セルごとに実際に要求を送る。

| 主体 | テナントAのリソースへの`GET` | 更新･`DELETE` |
|---|---|---|
| 未認証 | 拒否 | 拒否 |
| テナントAのviewer | 許可 | 拒否 |
| テナントAのadmin | 許可 | 許可 |
| テナントBのadmin | 拒否 | 拒否 |

期待の値は仕様で決める。リソースに所有者がある(IDORが起こりうる)ときは、｢テナントAの別のユーザーが持つリソース｣の列を足す。

- セルごとに独立したfixtureを作る。前のセルの`DELETE`が次のセルの結果を変えないようにする。
- 拒否を期待するセルでは、次の3つをすべてアサートする。
  1. ステータスが、セルの`expectStatus`(401、403、404のうち仕様で決めたもの)と同じ。
  2. 応答の本文に、対象のリソースの機密の値(名前、メール、金額などのシード値の文字列)が含まれない。
  3. 対象の行が、論理削除のフラグや更新時刻も含めて、要求の前と完全に同じ(行全体を`deepEqual`)。
- 他テナントへの`GET`は、ステータスだけでなく、一覧APIの結果に他テナントの行が混ざらないことも確かめる。
- 許可を期待するセルも`expectStatus`を持ち、ステータスに加えて効果を確かめる。`GET`は応答の本文に対象のシード値が含まれること、`DELETE`や更新はDBの行が実際に消えたか変わったことを見る。
- ルーターから全ルートを列挙し、マトリクスの行と突き合わせて、表に無いエンドポイントが無いことをテストで確かめる。

```ts
for (const cell of matrix) {
  test(`${cell.subject} ${cell.method} ${cell.target}`, async () => {
    const { db, ids, secrets } = await seedIsolated();
    const before = await db.row("documents", ids[cell.target]);
    const res = await request(cell.method, `/documents/${ids[cell.target]}`, tokenFor(cell.subject), cell.body);
    expect(res.status).toBe(cell.expectStatus);
    const after = await db.row("documents", ids[cell.target]);
    if (cell.expect === "deny") {
      for (const s of secrets[cell.target]) expect(res.text).not.toContain(s);
      expect(after).toEqual(before);
    } else if (cell.method === "GET") {
      for (const s of secrets[cell.target]) expect(res.text).toContain(s);
      expect(after).toEqual(before);
    } else if (cell.method === "DELETE") {
      expect(after).toBeUndefined();
    } else {
      expect(after).toMatchObject(cell.body);
    }
  });
}
```

## DBの段階的な移行

スキーマの変更は、Parallel Changeの`Expand`→`Migrate`→`Contract`に分ける。1つのスライスで`DROP COLUMN`やデフォルトの無い`NOT NULL`の追加をせず、`Contract`は旧版のノードが無くなった後の別のスライスにする。

Testcontainersの実DBで、次の順に確かめる。

1. `base_sha`のスキーマに、NULL、空文字、上限の長さ、重複に近い値を含む実データ相当のシードを入れる(空のDBでは確かめない)。
2. `Expand`を当て、旧版のコードで書き込み、読み出せることを確かめる。
3. バックフィルを2回続けて実行し、2回目が変更する行の数が0で、結果が1回目と同じことを確かめる(冪等)。
4. 新版のコードで読み、旧版が書いた行とバックフィルした行が正しく見えることを確かめる。
5. 新版のコードで二重に書き込み、`down`で切り戻し、旧版のコードで読めてデータが失われていないことを確かめる。

## UI/CLIの実機での検証

### verifyの登録

1. リポジトリの`verify`スキル(無ければ`create-verification-skill`で作る)が呼ぶコマンドが実在することを確かめ、非対話で1回動かして終了コードと出力を見る。
2. 動いたコマンドを`.jigu/gates.json`の`path_addons`に、`{artifacts_dir}`を渡す形で登録する。`templates/gates.json`の`tier1-live-verify`は形の例なので、`cmd`を実在するコマンドに置き換える。`tier1-db-migration`と`tier1-authz-matrix`の`cmd`も同じく置き換える。
3. 登録したコマンドの入口(スクリプト、`package.json`)を`protected_acceptance_tests`と`CODEOWNERS`の保護に含める。

### Browserの駆動と独立オラクル

- ログインや決済などの安定した基幹の動線は、最初から`getByRole`を使うスクリプトのE2Eで固定する。ゴール駆動のBrowserエージェントは、頻繁に変わるUIや探索のスモークにだけ使う。
- Playwright MCPでは、`browser_snapshot`(アクセシビリティ木)で要素を選ぶ。座標のクリック(`--caps=vision`)は、ARIAを付けられない生のCanvasやWebGLの動線に限る。
- エージェントの実行は、モデルのIDを固定し、シード済みのデータに直接リンクする開始URLから始め、`maxSteps`(15〜18程度)を超えたら再試行せずに失敗とする。待つときは`browser_wait_for`で表示の条件を待つ。
- 合否はエージェントに決めさせず、ハーネスのオラクルで決める。URLは文字列の部分一致ではなく、`URL`で解析して`origin`と`pathname`を完全一致で比べる(`/error?next=/dashboard`を通さない)。

```ts
async function assertOnDashboard(page: Page, origin: string, account: string) {
  // 遷移の途中の画面で判定しないよう、条件を満たすまで自動で待つアサーションを使う。
  await expect(page).toHaveURL((url) => url.origin === origin && url.pathname === "/dashboard");
  const main = page.getByRole("main");
  await expect(main.getByText(account, { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
}
```

- `account`は、共通のヘッダーに出る文字列ではなく、シードしたデータに固有で`main`の中にだけ出る値にする。
- オラクル自体のRedを先に確かめる。誤ったパスワードでログインに失敗した画面と、ログイン画面に留まった状態で、この関数が例外を投げることを見る。

### スクリプトへの昇格

動線が安定したら、Playwright Test Agents(`npx playwright init-agents --loop=claude`)の`planner`で計画を書き、`generator`で`getByRole`と`getByLabel`を使う`tests/<動線>.spec.ts`を作り、Tier 1に置く。`healer`に任せるのはロケーターの更新だけにし、到達するURL、業務の状態、`expect(...)`の期待値は人間が承認して変える。

## 人間が主導する探索(SBTM)

次のどれかに当たるときは、自動テストに加えて、人間が主導する45〜90分の探索のセッションを利用者に提案する。エージェントは提案とCharterの下書きまでを行い、何を探し、何を問題とみなすか(Testing)は人間が決める。照合(Checking)はエージェントが手伝える。

- 要件やUXが流動的な、大きなUIの新機能
- 初めて組み込む、リスクの高い外部との統合
- 回帰が繰り返し起きている領域

Charterは1文で書く: `Explore <具体的な対象> with <道具･役割･シードデータ> to discover <知りたいリスクや情報>`。

- 最初の15分で対象を見渡し、40〜60分でFEW HICCUPS(Familiarity、Explainability、World、History、Image、Comparable、Claims、User expectations、Product、Standards)を手がかりに境界、状態、エラーを探り、最後の15分でデブリーフする。
- 記録は時刻つきで`BUG`、`QUESTION`、`IDEA`、`RISK`、`NOTE`に分ける。
- 再現した`BUG`は、それぞれRedを確かめた自動の回帰テストにする。
