# msf fragment の符号化 API を公開する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-msf-fragment-encode
- Polished: 2026-12-14

## 目的

MSF の URI fragment を読む API はあるが、組み立てる API がない。アプリが接続先を組み立てたり、同じ Track を指す fragment を保存・比較したりするには、namespace と Track Name のエスケープ規則を自前で実装する必要がある。解析と符号化で規則がずれると、同じ Track を別の Track として扱ったり、relay から Track が見つからなくなる。

## 現状

- `parseMsfFragmentValue` は公開されている。`MsfFragmentValue` は `trackNamespace` / `trackName` / `parameters` を持ち、`parameters` は順序を保ち、同じ key の重複を許す
- 逆の符号化は公開されていない
- Track Namespace と Track Name のエスケープは Full Track Name のモジュールが `formatFullTrackName` / `formatTrackNamespace` として実装しているが、パッケージからは公開されていない
- `formatFullTrackName` は空の Track Name を受け付ける (Redirect の表示用)。一方、msf fragment の解析は空の Track Name と空の Track Namespace Field を拒否する
- 解析は `&` と最初の `=` で parameter を分ける。値全体の `?` と空の key は拒否するが、parameter の key と値の文字集合は検証せず、百分率符号化の復号もしない
- 解析が空の Track Name を拒否するのは draft-ietf-moq-transport-23 §2.4.1 に基づき正しい
- fragment の符号化規則と、解析と符号化で共有するテストベクタを持つ実装はない

## 設計方針

- `encodeMsfFragmentValue(value: MsfFragmentValue): string` を追加し、`parseMsfFragmentValue` と同じ入口から公開する。引数は解析結果と同じ `MsfFragmentValue` 型にし、呼び出し側の型変換を不要にする。値の検証は `encodeMsfFragmentValue` が行う。型は値の妥当性も往復も保証しない
- Track Namespace と Track Name の組み立ては `formatFullTrackName` を内部で再利用し、draft-ietf-moq-transport-23 §8.8 と draft-ietf-moq-msf-02 §11.1.2 の規則を 1 か所に保つ。同じ規則を 2 実装にしない
- 空の Track Name は生成時に拒否する。空の Track Namespace (フィールド 0 個) は許し、`--track` の形にする。空の Track Namespace Field は拒否する
- UTF-8 として符号化できない文字 (孤立したサロゲート) を含む namespace のフィールドと Track Name は拒否する。`TextEncoder` の置換で往復が崩れるため
- parameter は `&key=value` で連結し、与えられた順序と重複をそのまま保つ。空の値は許し、空の key は拒否する
- parameter の key と値は draft-ietf-moq-msf-02 §11.1 の `pchar-no-amp / "/"` に照らして検証する。生の `&` / `?` / `#` / 空白 / 非 ASCII と、`%` の後に 16 進 2 桁が続かない表記は拒否する
- key に `=` を含む指定は拒否する。解析は最初の `=` で分けるため、そのままでは key が変わる
- parameter の値は百分率符号化された表現をそのまま受け取り、符号化も復号もしない。解析が値を復号しないため、この規約で、検証を通った `v` について `parseMsfFragmentValue(encodeMsfFragmentValue(v))` が `v` と一致する。値の復号を導入するかは別 issue とする
- 解析は parameter の文字集合を検証しないため、解析が受け付けた値でも §11.1 に適合しない parameter を含む場合は `encodeMsfFragmentValue` が拒否する。この非対称は意図的であり、解析側の parameter 検証の追加は本 issue の範囲外とする
- 解析の挙動は変えない。不正な入力の拒否は既存の契約を保つ。解析が受け付ける値でも、parameter が §11.1 に適合しなければ符号化は拒否する

## 完了条件

- `encodeMsfFragmentValue(v)` が成功する任意の `v` について、`parseMsfFragmentValue(encodeMsfFragmentValue(v))` が `v` と等しい (namespace のフィールド列、Track Name、parameter の順序と重複を含む)
- 解析が受け付けた値のうち parameter が §11.1 に適合するものを符号化し、その結果を再解析すると、namespace のフィールド列、Track Name、parameter の順序と重複が元の値と一致する
- 解析が受け付けた値でも、parameter が §11.1 の文字集合と `%` 表記に反する場合は `encodeMsfFragmentValue` が拒否する
- 空の Track Name、空の Track Namespace Field、孤立したサロゲート、不正な parameter を生成時に拒否する
- 固定のテストベクタ (複数フィールドの namespace、非 ASCII、`.` と `-` を含む名前、空の namespace、parameter の重複) を解析と符号化で共有する
- 往復の性質テストと、拒否する入力のテストがある
- 公開ドキュメントに符号化 API と parameter の扱いを書く
- 型検査、lint、テストが通る

## 参照

- draft-ietf-moq-transport-23 §8.8
- draft-ietf-moq-msf-02 §11.1.2
- issue 0824 (open)

## 解決方法

{未着手}
