# PBTとStateful PBT

## ステートレスPBTの性質

性質は、実装を読まずに仕様から言えるものを選ぶ。1つのテストに次の性質を連言で入れ、どれか1つで恒真にならないようにする。

| 性質 | 形 | 例 |
|---|---|---|
| 往復 | `decode(encode(x)) == x` | シリアライザ、パーサとプリンタ |
| 冪等 | `f(f(x)) == f(x)` | 正規化、重複除去、整形 |
| 保存量 | 件数･合計･集合が入出力で保たれる | 並べ替え、分割と結合、送金 |
| 可換性 | `f(a, b) == f(b, a)`、適用順を変えても同じ | マージ、集約、CRDT |
| 順序つき完全性 | 出力が、入力から仕様で決まる要素の列そのもの | フィルタ、重複除去、射影 |

順序つき完全性は、空配列`[]`や定数を返す実装を落とすための性質。`res.length <= input.length`、出力の各要素の検査、冪等性だけでは、`return []`が全試行で通る。入力から期待する要素の列を独立に作り、出力と直接比べる。

```ts
import fc from "fast-check";

test("dedupeByKey keeps every key once in first-seen order", () => {
  fc.assert(
    fc.property(fc.array(fc.record({ key: fc.string(), v: fc.integer() })), (input) => {
      const res = dedupeByKey(input);
      const expectedKeys = [...new Set(input.map((r) => r.key))];
      expect(res.map((r) => r.key)).toEqual(expectedKeys);
      expect(dedupeByKey(res)).toEqual(res);
    }),
  );
});
```

Redの確認では、`return []`と`return input`の2つの破壊を`scripts/mutate.sh`で当て、どちらもKilledになることを見る。

## ジェネレータは構成的に作る

有効な入力は、最初から有効な構造として組み立てる(`map`、`flatMap`、`chain`)。後置フィルタ(`fc.pre`、`assume`、`prop_assume!`、`.filter`)は、棄却率が低い条件にだけ使う。

| 欲しい入力 | 構成的な作り方 |
|---|---|
| 重複の無い昇順の整数列(TS) | `fc.uniqueArray(fc.integer()).map((xs) => [...xs].sort((a, b) => a - b))` |
| 同(Python) | `st.lists(st.integers(), unique=True).map(sorted)` |
| 同(Rust) | `prop::collection::btree_set(any::<i32>(), 0..64).prop_map(\|s\| s.into_iter().collect::<Vec<_>>())` |
| チェックサムつきの電文 | 本体を生成し、`map`でチェックサムを計算して付ける |
| 存在するIDへの参照 | 先にIDの集合を生成し、`flatMap`でその中から選ぶ |

- Hypothesisの`HealthCheck`(`filter_too_much`、`too_slow`)は有効のまま使い、出たらジェネレータを構成的に直す。
- fast-checkは`fc.pre`の棄却が1回の`fc.assert`の全体で`maxSkipsPerRun * numRuns`回を超えると失敗し、proptestは`max_global_rejects`を超えると失敗する。この失敗も、ジェネレータを直す合図として扱う。
- 生成した値の分布は、`fc.statistics(arb, classify)`、`pytest --hypothesis-show-statistics`、Hypothesisの`event()`で確かめる。境界(空、1要素、上限)が実際に生成されていることを見る。

## Stateful PBT

内部状態を持つ対象は、操作の列を生成して、実装と抽象モデルに同じ操作を当て、毎手順で結果と状態を照合する。

1. 抽象モデルを、実装より素朴なデータ構造(配列、`Map`、辞書)で書く。
2. 操作ごとに、事前条件(`check`、`@precondition`)、モデルの更新、実装への適用、事後条件の照合を書く。
3. 不変条件(容量を超えない、残高が負にならない)は、操作の後に毎回確かめる。

| 言語 | 使うもの |
|---|---|
| TypeScript | `fc.commands([...])`と`fc.modelRun`(非同期は`fc.asyncModelRun`) |
| Python | `RuleBasedStateMachine`の`@rule`、`@precondition`、`@invariant`、`Bundle` |
| Rust | `proptest-state-machine`の`ReferenceStateMachine`と`StateMachineTest` |
| Go | `pgregory.net/rapid`の`t.Repeat(map[string]func(*rapid.T){...})`(`""`のキーが毎手順の不変条件) |

```python
from hypothesis.stateful import RuleBasedStateMachine, invariant, precondition, rule
from hypothesis import strategies as st

class CacheMachine(RuleBasedStateMachine):
    def __init__(self):
        super().__init__()
        self.real = LruCache(capacity=3)
        self.model = []  # 新しい順の(key, value)

    @rule(k=st.integers(0, 5), v=st.integers())
    def put(self, k, v):
        self.real.put(k, v)
        self.model = [(k, v)] + [(mk, mv) for mk, mv in self.model if mk != k]
        self.model = self.model[:3]

    @precondition(lambda self: self.model)
    @rule(data=st.data())
    def get_present(self, data):
        k, v = data.draw(st.sampled_from(self.model))
        assert self.real.get(k) == v
        self.model = [(k, v)] + [p for p in self.model if p[0] != k]

    @invariant()
    def size_bounded(self):
        assert len(self.real) == len(self.model)

TestCache = CacheMachine.TestCase
```

## 反例を再生できる形で残す

縮小(shrinking)は局所的に最小の反例を返す。大域的に最短とは限らないので、縮小後の反例を読んで原因を決める。

| 言語 | 再生に要るもの | 回帰として残す形 |
|---|---|---|
| fast-check | 失敗時に出る`seed`と`path`。`fc.commands`では`replayPath`も | `fc.assert(prop, { seed, path })`、`fc.commands(cmds, { replayPath })` |
| Hypothesis | 例のデータベース(`.hypothesis/`)、`@reproduce_failure`のblob | 値をそのまま書いた`@example(...)` |
| proptest | `proptest-regressions/*.txt`の`cc`の行 | そのファイルをコミットする |
| rapid | `testdata/rapid/<テスト名>/*.fail` | そのファイルをコミットし、`-rapid.failfile=<ファイル>`で再生する |

- 再生は、生成器の実装と初期状態に依る。ライブラリの版をロックファイルで固定し、Statefulでは初期状態(シードしたDB、空のキャッシュ)も固定する。
- Hypothesis(6.170系)は例を型付きの選択列で表す。`@reproduce_failure`のblobと例のデータベースは同じ版でしか再生できないので、長く残す反例は`@example(...)`の値で書く。
- PRNGのシードを固定しても、実時計、外部のDB、OSのスレッドのスケジュールは固定されない。これらは注入した時計、Testcontainersのシード済みDB、`fc.scheduler()`などで別に固定する。

## 言語別の実行

| 言語 | Tier 0(編集のたび) | Tier 1以上 |
|---|---|---|
| TypeScript(fast-check) | テストのセットアップファイルで`fc.configureGlobal({ numRuns: Number(process.env.FC_NUM_RUNS ?? 100) })`を1回だけ呼ぶ | `FC_NUM_RUNS=10000`で同じテストを回す |
| Rust(proptest) | `.cargo/config.toml`の`[env]`に`PROPTEST_CASES = "64"`を置き、テストは`ProptestConfig::default()`を使う | `PROPTEST_CASES=10000 cargo test` |
| Python(Hypothesis) | `conftest.py`で`settings.register_profile("dev", max_examples=100)`と`settings.load_profile("dev")` | `settings.register_profile("ci", max_examples=1000, derandomize=True)`と`pytest --hypothesis-profile=ci` |
| Go(rapid) | `go test -run TestX -rapid.checks=100` | `go test -run TestX -rapid.checks=10000 -rapid.seed=<N>` |

- 試行数は、Tier 0でもテストごとに書かない(`fc.assert(prop, { numRuns })`、`ProptestConfig::with_cases(n)`、`@settings(max_examples=n)`)。テストに書いた値は、Tier 1の環境変数やプロファイルより優先され、Tier 1でも試行数が増えない。

- CIで乱数を変えて回すときは、失敗したシードが出力に残る設定にし、そのシードを回帰に移す。
- `derandomize=True`はCIの再現性を上げるが、同じ入力しか試さない。夜間は乱数を変えて回す。
- Goの`testing/quick`は凍結されているので、新しく書くときは`rapid`か、入力の探索が目的なら`testing.F`のFuzzing(`differential-and-fuzzing.md`)を使う。
