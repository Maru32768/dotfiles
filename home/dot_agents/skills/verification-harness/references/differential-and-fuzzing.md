# Differential、Metamorphic、Characterization、Fuzzing

## 入力の探索とオラクルを別々に選ぶ

入力をどう作るかと、合否をどう決めるかは独立に選ぶ。

| 入力の探索 | 向く場面 |
|---|---|
| PBTのジェネレータ | 入力の構造が型で書ける(`pbt-and-stateful.md`) |
| カバレッジ誘導のFuzzer | バイト列や文法を持つ入力を、公開のパーサやAPIへ流す |
| 記録した実データ | 移行やリファクタで、実際に来る入力の分布を守る |

| オラクル | 向く場面 |
|---|---|
| 参照モデル･旧版との一致(Differential) | リファクタ、高速化、言語の移植、旧実装の置き換え |
| 入力の変換と出力の関係(Metamorphic) | 正解を計算できない検索、ランキング、数値計算 |
| 承認済みの出力との一致(Characterization) | 仕様が書かれていない既存コードを変える前 |
| クラッシュ･Sanitizer･5xxの不在 | Fuzzingの最低限。論理の不変量と併せて使う |

## Differential Testing

同じ入力を、新しい実装と参照(素朴な参照モデル、または旧版)の両方に通し、出力を比べる。

- 参照モデルは、性能を捨てて正しさが読める形で書く(全件の線形走査、`O(n^2)`の素朴な比較、標準ライブラリの組み合わせ)。
- 旧版は、`git worktree add <作業ツリーの外のパス> <base>`で別のディレクトリにビルドし、同じ入力で呼ぶ。
- 正規化は、非決定な項目(生成時刻、UUID、順序の決まらないマップやJSONのキー)を剥がすだけにする。金額、件数、状態などの業務の値は、丸めずにそのまま比べる。
- 正規化の関数と、仕様の差として比較から外す項目の一覧は、`.jigu/gates.json`の`protected_acceptance_tests`に入れる。項目を外す変更は人間が承認する。
- 不一致が旧版のバグに由来するときは、引き継ぐ(Bug-for-bug)か直すかを人間と決める。直すなら、その入力の条件と理由を除外の一覧に書く。
- Differentialはサンプリングなので、全入力での等価は示さない。新旧に共通するバグも見つからない。仕様から言える性質(PBT)を1つ以上併せて入れる。

```ts
fc.assert(
  fc.property(queryArb, docsArb, (q, docs) => {
    const fast = normalize(newSearch(index(docs), q));
    const slow = normalize(referenceSearch(docs, q));
    expect(fast).toEqual(slow);
  }),
);
```

## Metamorphic Testing

正解を計算できないときは、入力を変換したときに出力が満たすべき関係を検査する。

- 関係だけでは退化した実装が通る。たとえば絞り込みの関係`f(narrow(q)) ⊆ f(q)`は、常に空集合を返す実装で成り立つ。非退化の証人を必ず連言で入れる。
- 証人の典型は、一意なIDを持つ文書を足すこと。`q`に一致する一意な文書を1つ加えると、`f(q)`の総件数が1増え、その文書が`f(q)`に含まれる。
- 上位K件で打ち切るAPIでは、K+1位の繰り上がりで、部分集合の関係も、満杯のときの件数`+1`も成り立たない。この場合は、全件を返すモードで検査するか、`total_hits`(打ち切る前の総件数)の単調性と、一意なIDでの所属の検査に切り替える。

```ts
fc.assert(
  fc.property(docsArb, queryArb, fc.uuid(), (docs, q, uid) => {
    const marker = { id: `marker-${uid}`, text: matchingText(q) };
    const before = search(index(docs), q);
    const after = search(index([...docs, marker]), q);
    expect(after.total_hits).toBe(before.total_hits + 1);
    expect(searchById(index([...docs, marker]), q, marker.id)).toBe(true);
    const narrowed = search(index(docs), narrow(q));
    expect(narrowed.total_hits).toBeLessThanOrEqual(before.total_hits);
  }),
);
```

## Characterization、Approval、Snapshot

仕様が書かれていない既存コードを変える前に、今の振る舞いを承認済みの出力として固定する。

1. 実データに近い入力(記録した要求、代表的なファイル)で今の出力を取り、承認済みの基準ディレクトリ(`tests/approved/__snapshots__/`など)に置く。
2. 非決定な項目は、スナップショットのライブラリの置き換え(instaの`redactions`、Jestの`expect.any(...)`を使ったプロパティマッチャー)で剥がす。業務の値は剥がさない。
3. 基準ディレクトリを`protected_acceptance_tests`と`CODEOWNERS`で守る。リポジトリ全体の`**/*.snap`は守らない。`jigu`は未追跡のファイルも変更として数えるので、補助のスナップショットを足すたびに止まる。
4. 基準の更新(`jest -u`、`vitest -u`、`insta accept`、`cargo insta review`)は、人間が差分を読んで承認する経路でだけ行う。CIは新しいスナップショットを書かない設定で回す(Jestは`--ci`、instaは`INSTA_UPDATE=no`、VitestはCIの環境変数がある状態)。
5. リファクタが終わり、仕様が性質やDifferentialで書けたら、スナップショットをそちらに置き換えて範囲を減らす。

## 構造･意味を認識するFuzzing

Fuzzingは公開のエントリポイント(公開のパーサ、HTTP API、CLIの引数)から入れる。内部のヘルパーを直接呼ぶと、呼び出し元が守る事前条件を破った入力で偽のクラッシュが出る。

Fuzzのターゲットの中では、クラッシュの不在に加えて論理の不変量を検査する(往復、参照モデルとの一致、出力の検証器を通ること)。

### Rust: cargo-fuzzとArbitrary

```rust
#![no_main]
use libfuzzer_sys::fuzz_target;

#[derive(Debug, arbitrary::Arbitrary)]
struct Input { header: Header, body: Vec<u8> }

fuzz_target!(|input: Input| {
    let bytes = encode(&input.header, &input.body);
    // encodeした値は有効なので、parseが失敗すること自体を欠陥とする(常にErrを返すパーサを通さない)。
    let parsed = parse(&bytes);
    assert!(parsed.is_ok(), "parse rejected an encoded value: {parsed:?}");
    let msg = parsed.unwrap();
    assert_eq!(encode(&msg.header, &msg.body), bytes);
});
```

```bash
cargo fuzz init && cargo fuzz add parse
cargo +nightly fuzz run parse -- -max_total_time=300
cargo +nightly fuzz run parse fuzz/artifacts/parse/crash-<hash>
```

見つかった入力は`fuzz/artifacts/<ターゲット>/`に出る。再現したら、その入力を読む単体テストを足してTier 0の回帰にする。コーパス(`fuzz/corpus/<ターゲット>/`)は、`cargo fuzz cmin`で縮めてからコミットするか、CIのキャッシュに置く。

### Go: testing.F

```go
func FuzzParse(f *testing.F) {
    f.Add([]byte(`{"id":1}`))
    f.Fuzz(func(t *testing.T, b []byte) {
        v, err := Parse(b)
        if err != nil {
            return
        }
        if got, _ := Parse(Marshal(v)); !reflect.DeepEqual(got, v) {
            t.Fatalf("round trip: %#v != %#v", got, v)
        }
    })
}
```

```bash
go test -run '^$' -fuzz '^FuzzParse$' -fuzztime 5m ./pkg/parser
```

失敗した入力は`testdata/fuzz/FuzzParse/<hash>`に書かれ、`-fuzz`を付けない普通の`go test`がシードとして毎回回す。そのファイルをコミットすると、そのままTier 0の回帰になる。

### HTTP API: Schemathesis

OpenAPIのスキーマから要求を生成し、5xx、スキーマに合わない応答、ステータスコードの不整合を検査する。

```bash
schemathesis run http://127.0.0.1:8000/openapi.json --checks all
```

- 対象はTestcontainersなどで立てた使い捨ての環境にする(`boundary-authz-db-ui.md`)。
- 認可や業務の不変量は、スキーマからは出ない。認可マトリクスや参照モデルとの比較を別に入れる。
- 見つかった失敗は、出力にある再現用の要求を、APIの統合テストに移してTier 1に置く。
