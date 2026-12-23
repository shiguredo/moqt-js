# moqt-devtools に Ake の保存機能と閲覧 UI を追加する

- Created: 2026-12-23
- Completed: 2026-12-23
- Branch: feature/add-ake
- Polished: {YYYY-MM-DD}

## 目的

moqt-devtools で観測した統計とデバッグログをブラウザ内の Ake に保存し、後から画面で確認できるようにする。現状はデバッグパネルの Copy for LLM でコピーするだけで、ページを閉じるとログは消え、統計は最新値しか見られない。Ake の Iceberg / Parquet に保存すれば、再読み込み後も残り、DuckDB などで分析できる。保存したデータを扱う専用の閲覧 UI も追加する。

あわせて、デバッグパネルの開閉で本文の幅とグリッドの列数が変わり、画面のレイアウトが大きくずれる問題を直す。パネルは本文に重ねて表示し、開閉しても本文の位置と幅を変えない。

## 現状

- このブランチで `@shiguredo/ake` `2026.1.0-canary.8` の依存と Vite の `optimizeDeps.exclude`、pnpm の `minimumReleaseAgeExclude` を導入済みだが、Ake のストアを開くコードはまだ無い
- `devtools/src/signals/debugLog.ts` の `addLog` は最大 1000 件をメモリに保持するだけで、`clearLog` とページの再読み込みで消える
- `devtools/src/signals/statsSnapshot.ts` の `buildPublisherStats` と `buildSubscriberStats` は現在値のスナップショットを返すが、履歴は保存しない
- `devtools/src/signals/connectionSettingsSnapshot.ts` の `buildConnectionSettingsSnapshot` は Copy for LLM 用の設定スナップショットで、認可トークンの値を持たず、MOQT URI と URI Fragment の c4m を伏せている
- `devtools/src/components/DebugPanel.tsx` はログの表示、絞り込み、コピー、クリアだけを持ち、保存したデータを読む画面は無い
- `devtools/src/App.tsx` はデバッグパネルを開くと本文の右余白を 640 px にし、グリッドの列数も変えるため、開閉のたびに本文が動く
- moqt-devtools は接続先の候補プールで OPFS を使っているが、Ake のストアはまだ使っていない

## 設計方針

### 保存先と共通

- `Store.open({ directory: "moqt-devtools" })` で OPFS に保存し、IndexedDB に Iceberg のカタログを置く。保持期間は Ake の既定の 30 日、パーティションは既定の 1 時間を使う
- ページを読み込むたびに `crypto.randomUUID()` で `session_id` を作り、すべての行に `session_id` と `app: "moqt-devtools"` を持たせる
- `sequence` はテーブルとセッションごとに 0 から増える安全な整数にする
- `recorded_at` はエポックミリ秒にし、JSON テーブルの型付きカラムにも写す
- Ake に渡す JSON は `JSON.stringify` できる形へ変換する。bigint は文字列、`Uint8Array` は Base64、`Error` は name / message / stack にする
- `data` が循環参照などで JSON にできないときは、表示用の文字列を `data_text` に保存し、ログの情報を落とさない
- 認可トークンと c4m は保存前に `maskC4mValue` で伏せる。`message` だけでなく、保存する JSON 内の文字列にも再帰的に適用する
- バイナリの payload は既存の認可トークンを含みうるメッセージの判定に従い、残してよいものだけを Base64 で保存する

### テーブル

#### `moqt_stats` (JSON テーブル)

- 1 秒ごとに 1 行を作り、Publisher と全 Subscriber の統計、および接続設定のスナップショットを入れる
- 記録するのは Publisher または Subscriber が接続中の間とする。接続が切れた最初の 1 回は最終状態として記録し、その後は記録しない
- 型付きカラム: `recorded_at` (timestampUnixMilliseconds)、`session_id` (string)、`sequence` (int64)、`app` (string)、`publisher_status` (string?)、`subscriber_count` (int64)、`warning_count` (int64)
- `payload` (VARIANT) には行全体を入れる: `recorded_at`、`session_id`、`sequence`、`app`、`connection`、`publisher`、`subscribers`
- `publisher` は Publisher を使っていないときは null にする。`subscribers` は存在する Subscriber のスナップショットを配列で持つ
- `warning_count` は Publisher と全 Subscriber の `warnings` の合計にする

#### `moqt_debug_logs` (JSON テーブル)

- `addLog` のたびに 1 行を作る。表示用に整形済みの時刻ではなく、`LogEntry.timestamp` を `recorded_at` に使う
- 型付きカラム: `recorded_at` (timestampUnixMilliseconds)、`session_id` (string)、`sequence` (int64)、`app` (string)、`level` (string)、`source` (string?)、`message` (string)
- `payload` (VARIANT) には行全体を入れる: 型付きカラムと同じ値に加え、`data`、`data_text`、`payload_base64`、`payload_size` のうち値があるもの
- `clearLog` は画面のバッファだけを消し、保存済みの行は消さない。デバッグパネルにその旨を表示する

#### `moqt_sessions` (JSON テーブル)

- ページを開いた時点で `start`、5 秒ごとに `heartbeat`、`pagehide` で `close` を 1 行ずつ追記する。`close` は best effort とする
- 型付きカラム: `recorded_at` (timestampUnixMilliseconds)、`session_id` (string)、`sequence` (int64)、`app` (string)、`event` (string)、`stats_rows` (int64)、`log_rows` (int64)、`publisher_status` (string?)、`subscriber_count` (int64)
- `payload` (VARIANT) には行全体と `started_at` を入れる
- 閲覧 UI は `moqt_sessions` だけを読んでセッションの一覧を作り、選択したセッションの統計とログを読む。一覧のために全ログを走査しない
- 選択したセッションの統計とログは `readStream` で読みながら `session_id` で絞り、画面に必要な分だけ保持する

### 記録の開始と失敗

- `devtools/src/main.tsx` の `start` から記録を開始する。Ake を開けない環境では状態をエラーにし、DevTools の表示と接続は止めず、デバッグパネルに理由を出す
- Ake の `onDropped`、`onCommitError`、`onStorageError` を状態に反映し、保存した行数、破棄した行数、最後のエラーをデバッグパネルから読めるようにする
- ストアを開く前に追加されたログはメモリに溜め、開けた後に順に追記する
- 状態は `@preact/signals` で持ち、既存の `DebugPanel` に保存状態の表示を足す
- デバッグパネルは本文の右に重ねる overlay のままにし、`App.tsx` の本文の幅とグリッドの列数をパネルの開閉で変えない。パネルを開いても本文の要素の位置と大きさが変わらないようにする

### 閲覧 UI

- `devtools/data-devtools.html` と `devtools/src/data-devtools/` を追加し、MOQT DevTools のヘッダーから新しいタブで開けるようにする
- ページ全体は既存のライトな slate の配色に合わせ、読みやすさを優先する。数値は桁を揃え、単位は固定し、色だけで意味を伝えない
- 上部に保存先の状態 (Saving / Read only / Error)、使用量と上限、保持期間、最終更新時刻を出す。Refresh と Delete All を置く
- サマリーカードにセッション数、統計の行数、デバッグログの行数、使用量を出す
- 2 カラムのレイアウトにする。左にセッション一覧、右に選択したセッションの詳細を置き、狭い画面では縦に積む
- セッション一覧は新しい順に並べ、開始時刻、継続時間、Live / Saved の状態、統計とログの行数、Publisher と Subscriber の概要を出す。選択中のセッションは枠と背景で示す
- 詳細のヘッダーに開始時刻、終了時刻、セッション ID、状態、Download JSONL、Delete を置く
- 詳細は Overview / Statistics / Debug Logs の 3 つのタブにする
  - Overview は最新の Publisher と Subscriber の概要、警告の一覧を出す
  - Statistics は 1 秒ごとの行を時刻、Publisher、Subscriber、警告数で並べ、行を開くとスナップショットの詳細を出す
  - Debug Logs は検索語、重要度、接続元で絞り込み、時刻、重要度、接続元、本文を並べる。行を開くと data と payload を見られるようにする。件数が多いときは読み込みを分割する
- 空の一覧、読み込み中、読み込み失敗の状態をそれぞれ専用の表示にする。空のときは何をすればデータが増えるかを案内する
- セッションの削除は確認ダイアログを出し、3 つのテーブルから `deleteWhere` で消してから commit する。全削除はストアを閉じて `Store.destroy` を呼ぶ。ほかのタブがストアを開いていて消せないときは、そのタブを閉じるようエラーに書く

### 実装順序

1. 共通の定数、テーブル定義、JSON 化と伏せ字の純粋関数を追加し、単体テストで固定する
2. 記録モジュールとデバッグパネルの状態表示を追加し、実ブラウザで保存を確かめる
3. `data-devtools.html` の一覧と詳細を追加し、絞り込み、ダウンロード、削除を実ブラウザで確かめる
4. README の moqt-devtools の機能に保存と閲覧を追記する

## 完了条件

- moqt-devtools を開くと Ake のストアが作られ、Publisher または Subscriber の接続中は 1 秒ごとに統計が、`addLog` のたびにデバッグログが保存される
- ページを再読み込みしても保存したデータが残り、同じブラウザの別タブから閲覧できる
- 保存する JSON に認可トークンと c4m の実値が入らず、bigint、Uint8Array、循環参照を含むログでも保存が止まらない
- Ake を開けない環境や保存に失敗したとき、DevTools の接続と表示は続き、デバッグパネルから理由と件数を読める
- `data-devtools.html` でセッションの一覧と選択したセッションの Overview / Statistics / Debug Logs を読める
- Statistics と Debug Logs の絞り込み、行の詳細表示、Download JSONL、セッション削除、全削除が動く
- 空、読み込み中、エラー、狭い画面のそれぞれに専用の表示がある
- デバッグパネルを開いても閉じても、本文の見出しとパネルの位置が変わらない
- 追加した単体テストと実ブラウザの E2E テストが通り、`vp check`、ルートと devtools の `tsc --noEmit`、`vp run build:devtools` が成功する
- README の moqt-devtools の機能が実装と一致する

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- `devtools/src/signals/statsSnapshot.ts` の `buildPublisherStats` と `buildSubscriberStats`
- `devtools/src/signals/debugLog.ts` の `addLog` と `clearLog`
- `devtools/src/signals/connectionSettingsSnapshot.ts` の `buildConnectionSettingsSnapshot`
- `devtools/src/utils/c4m.ts` の `maskC4mValue`
- `devtools/src/components/DebugPanel.tsx`
- `devtools/src/main.tsx` と `devtools/src/App.tsx`
- `devtools/vite.config.ts` の `optimizeDeps.exclude` と `build.rollupOptions.input`
- `devtools/package.json` と `pnpm-workspace.yaml`
- Ake の API リファレンス: <https://github.com/shiguredo/ake/blob/develop/docs/API.md>
- Ake の JavaScript 向けリファレンス: <https://github.com/shiguredo/ake/blob/develop/skills/ake-js/SKILL.md>

## 解決方法

- `devtools/src/ake/` にスキーマ、JSON 化と伏せ字、記録、閲覧の実装を追加した
- `devtools/src/main.tsx` から記録を開始し、`devtools/src/components/AkeStorageStatus.tsx` をデバッグパネルへ追加した
- `devtools/data-devtools.html` と `devtools/src/data-devtools/` にセッション一覧と詳細の UI を追加した
- デバッグパネルを本文に重ねる表示にし、開閉で本文の幅とグリッドの列数を変えないようにした
- 単体テストと実ブラウザの E2E テストを追加し、README を更新した
