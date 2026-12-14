# 音声だけの購読でも適用した再生予算を統計で読めるようにする

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/add-audio-playout-delay-stats
- Polished: 2026-12-14

## 目的

音声だけの購読では A/V 同期の統計が作られない。`MediaReceiverStats.avSync` は音声と映像の両方のトラックを解決し、両方の壁時計 TIMESTAMP を観測したときだけ値を持つ。そのため映像なしの参加者の音声や、音声だけのライブ視聴では、実際に適用した音声の再生予算 (待ちの深さ) を購読側の統計から読めない。

アプリは待ちの深さから、遅延と欠落のどちらを優先するかを診断したい。再生の入口の統計にはその値があるのに、高レベル購読を使うアプリには入口がない。

## 現状

- 再生の入口 (`MediaPlayout`) の `getStats().audio.delay` は `AudioPlayoutDelayStats` を返す
  - `jitterMs`: 直近 2 秒の到着の揺らぎの百分位 (ミリ秒)。未観測なら null
  - `peakJitterMs`: 繰り返す遅着から求めた吸収すべき遅れ (ミリ秒)。未観測なら null
  - `outputLeadMs`: 今予約できる最早位置の先行量の p95 (ミリ秒)。有効な出力時計が未観測なら null
  - `targetMs`: 実際に適用した自動予算 (ミリ秒)
- 高レベル購読の統計 `AudioReceiverStats` には `playoutTiming` (鳴るはずの時刻、届いた時刻、鳴り始める時刻、鳴らなかった量) と `playoutCatchUp` はあるが、`delay` にあたる値が無い
- `AudioReceiverStats.playoutTiming` は分布と累積であり、今適用している予算そのものではない。`playoutLatenessMs` は最後に並べた音の遅れであり、予算ではない
- `MediaPlayout` の統計は公開されているが、高レベル購読を使うアプリは `MediaPlayout` を自分で持たないため読めない
- `MediaReceiverStats.avSync.delays` に遅延の内訳はあるが、`avSync` は音声と映像の両方を構成したときだけ非 null になる
- 公開ドキュメントは、`MediaPlayout` の統計では `audio.delay` を、購読側の統計では `audio.playoutTiming` と `avSync.delays` を読むと案内している。音声だけの購読では `avSync` が null になり、この案内どおりには読めない
- 1015 (高レベル購読の映像の再生計器の公開) は closed である

## 設計方針

- `AudioReceiverStats` に、`MediaPlayout` の `audio.delay` と同じ値を載せるフィールド (`playoutDelay` など) を追加する。型は公開済みの `AudioPlayoutDelayStats` をそのまま使う
- 値は `getStats()` を呼んだ時点の値とする。`jitterMs` / `peakJitterMs` / `outputLeadMs` は窓や観測に基づく現在値であり、観測が無ければ null である。`targetMs` はその時点で適用している自動予算である
- 音声を構成していない購読では `getStats().audio` が null のため値も無い、という既存の契約を変えない
- 再生の入口の値をそのまま載せ、購読側で計算し直さない。`MediaPlayout.getStats()` の値を 1 回だけ取得して写す経路にする
- `targetMs` に catalog の明示下限 (`targetLatency`) と同期の補償は含めない。実際の待ちは `playoutTiming` と `avSync.delays` を併せて読む、という既存の案内を維持する
- `playoutTiming` (分布と累積)、`playoutLatenessMs` (最後に並べた音の目標からの遅れ)、`playoutDelay` (今適用している予算と直近の窓の観測) の違いを JSDoc に書く。同じ値を 2 つの意味で読ませない。`playoutLatenessMs` を基準の取り直し (リベース) の遅れと混同しない
- 公開ドキュメントの購読側の統計情報の説明を更新し、音声だけの購読では `getStats().audio.playoutDelay` を読むこと、`avSync` が null でも読めることを書く

## 完了条件

- 音声だけの購読で `getStats().audio.playoutDelay` から `targetMs` / `jitterMs` / `peakJitterMs` / `outputLeadMs` が読める
- 値が `MediaPlayout.getStats().audio.delay` と一致する
- 観測が無いときに null になる項目と、窓の値と累積値の区別が JSDoc と公開ドキュメントに書かれている
- 音声だけの購読と、音声と映像の両方を購読する場合のそれぞれで値を固定するテストがある
- 既存の検証 (型検査・lint・テスト) が通る

## 参照

- draft-ietf-moq-msf-02 §5.2.9 (Target latency)
- issue 1015

## 解決方法

{未着手}
