# 実際のフレームサイズに追随して映像エンコーダーを構成する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/change-video-size-follow
- Polished: 2026-12-14

## 目的

`getSettings()` の `width` / `height` は、実際に流れるフレームの寸法と一致する保証がない。画面共有では、取得直後の `getSettings()` が最初のフレームより前の一時的なサイズを返すことがあり、そのサイズで catalog とエンコーダーを構成すると受信側の縦横比が崩れる。また共有中に共有対象のウィンドウのサイズが変わっても、開始時の固定サイズで符号化し続けるため、実際の解像度に追随できない。

音声は取り出し経路が実際に流す形式を catalog とエンコーダーへ反映しているが、映像だけが開始時の推定値に固定されている。入力フレームの visible 寸法とエンコーダー構成・catalog を一致させ、スケーリングによる縦横比の崩れを防ぐ。同じ「取り出し経路が決める実際の形式を catalog とエンコーダーへ反映する」扱いに揃える。

## 現状

- `start()` は `resolveVideoPublishSettings` で幅と高さを解決する。`VideoPublishOptions.width` / `height` の指定が無ければトラックの `getSettings()`、それも返さなければ 640x480 を使う
- 解決した値は `resolvedVideo` として保持し、catalog の `width` / `height` を作る `createCatalogTracks` と、映像エンコーダーを構成する `setupEncoders` の両方に同じ値を使う
- catalog の公開は映像の最初の Object より前に行う。映像エンコーダーの構成はその catalog の公開後である
- `processVideoFrames` は読んだフレームの寸法を調べず、そのまま `encode` する。フレームの寸法が構成と違っても再構成しない
- 実行中に catalog を組み立て直す経路はない。`buildCatalog` は `resolvedVideo` から作った catalog を保持し、`republishCatalog` は保持した catalog をそのまま送る。catalog は delta を送らない
- 音声は `prepareAudioFrameSource` が取り出し経路の形式で `resolvedAudio` を置き換える (`withCapturedAudioFormat`)。映像に対応する処理は無い
- 映像エンコーダーの wrapper と Worker には `flush` が無い。音声の Worker には flush 要求と応答がある

## 設計方針

### 開始時のサイズ

- `width` / `height` の指定に応じて、次のように扱う
  - 両方未指定: 最初のフレームの visible 寸法で catalog とエンコーダーを構成し、実行中の追随を有効にする
  - 片方だけ指定: 指定した項目は固定し、未指定の項目は最初のフレームの visible 寸法で確定して固定する。実行中の追随はしない
  - 両方指定: 従来どおり固定し、最初のフレームを待たない
- 寸法は `VideoFrame` の visible 寸法 (`visibleRect` の幅と高さ) から取る。`displayWidth` / `displayHeight` はアスペクト比と回転を反映した表示寸法なので使わない。`getSettings()` の `width` / `height` は使わない
- `prepareAudioFrameSource` と同じ位置に映像の取り出し経路を準備する段を設け、最初の `VideoFrame` を読んでから `resolvedVideo` の幅と高さを確定する
- 読んだ最初のフレームは捨てずに符号化の先頭に使う。catalog を映像の Object より前に送る MUST と、エンコーダーの構成が catalog に載せた寸法と一致することを両立させる
- 最初のフレームを得るまでの待ちの上限は 5,000 ms (定数) とし、得られない場合は `start()` を失敗させる。音声の取り出し経路を作れない場合と同じく、確保済みの資源は巻き戻しで解放する
- 最初のフレームを待つ間に `close()` された場合は、既存の close 先行の扱いに従って `start()` を失敗させる

### 実行中の追随

- 追随の対象は、`width` と `height` の両方が未指定で、`altGroup` と `keyframeSpacing` のどちらも指定されていない配信だけとする
- `processVideoFrames` で visible 寸法を観測し、構成中の寸法と異なる寸法のフレームが同じ新しい寸法で 2 枚続いたら、2 枚目を保持して再構成する。単発の揺れでは再構成しない
- 再構成の前に投入済みの出力を `flush` で出し切る。再構成後の最初のフレームはキーフレームにし、新しい Group を開始する。直前の Group はそこで終える
- 再構成の手順は、2 枚目を保持する、`flush` する、エンコーダーを新しい visible 寸法で `configure` する、catalog の最大寸法が増える場合だけ catalog を組み立て直して新しい Group の先頭 Object より前に送る、新しい Group のキーフレームとして 2 枚目を符号化する、の順とする。1 枚目は旧構成のまま符号化される
- catalog の `width` / `height` は最大符号化寸法である (draft-ietf-moq-msf-02 §5.2.27 / §5.2.28)。新しい寸法が現在の catalog の幅または高さを上回る場合だけ、その項目を新しい寸法に更新して catalog を組み立て直し、新しい Group の先頭 Object より前に送る。上回らない場合は catalog を送り直さず、エンコーダーだけを新しい寸法に再構成する
- catalog の更新はフル catalog の送り直しとする (delta は送らない)。`VIDEO_CONFIG` は、新しい `description` が現れた場合と、既存の `resolveVideoConfigToSend` が送り直し要求に応えて保持値を返す場合だけ新しい Group の先頭 Object に載せる。新しい値が無く送り直し要求も無い場合は載せない (paused 1→0 の復帰で次のキーフレームに保持値を載せる既存の挙動は維持する)
- 再構成、`flush`、catalog の送信が失敗した場合、または catalog の Publisher が paused で送信できなかった場合は、映像の送信を止めて `onError` に 1 回だけ通知する。再構成の `flush` と `configure` の待ちの上限は 2,000 ms とし、失敗またはタイムアウトはこの失敗として扱う
- 購読側の `VideoDecoder` の再構成は本 issue の対象外とする。catalog の更新は購読側の `onCatalog` で観測できる。必要なら別 issue とする
- 再構成の間も音声、Session、PUBLISH は作り直さない。Group の採番とキーフレーム間隔の判定は既存の仕組みをそのまま使う
- `altGroup` / `keyframeSpacing` のどちらか一方でも指定した配信は、実行中の寸法変更に追随せず、開始時の寸法のまま固定する。この制限は公開ドキュメントに書く

### 映像エンコーダーの flush

- `VideoEncoderWrapper` に `flush()` を追加する。直接実行では `VideoEncoder.flush()` を待ち、Worker モードでは Worker メッセージに flush 要求と flushed 応答を追加し、投入済みの `encoded` 通知が `flushed` より先に届くことを待つ
- issue 1012 も同じ wrapper と Worker に `flush` と `configure` の更新経路を追加する。1012 が先に実装されていればその `flush` を流用し、未実装なら本 issue で追加する。関数名とテストを揃える
- `flush` の失敗とタイムアウトを直接実行モードと Worker モードの両方でテストする

## 完了条件

- `width` / `height` を指定しない配信で、最初のフレームの visible 寸法が catalog とエンコーダーに使われる
- 開始時の `getSettings()` が一時的なサイズを返しても、その値で構成されない
- `width` / `height` の片方だけ指定した配信は、指定した項目を固定し、未指定の項目を最初のフレームの visible 寸法で確定して固定し、実行中は追随しない
- `width` / `height` を両方指定した配信は、最初のフレームを待たずに指定値で構成される
- 最初のフレームが得られない場合 (5,000 ms のタイムアウト) に `start()` が失敗し、確保済みの資源が解放される
- 実行中に寸法が変わり、同じ新しい visible 寸法のフレームが 2 枚続くと、エンコーダーが再構成されて新しい Group がキーフレームで始まり、catalog の最大寸法が増えた場合だけ catalog が再構成されて新しい Group の先頭 Object より前に送られる。単発の揺れでは再構成しない
- 解像度が下がった場合は catalog の最大寸法を維持し、エンコーダーだけが新しい寸法に再構成される
- `flush` が直接実行と Worker モードの両方で動き、投入済みの出力が出し切られる
- `VIDEO_CONFIG` は、新しい `description` が現れた場合、または既存の送り直し要求に応える場合だけ新しい Group の先頭 Object に載る
- 再構成、`flush`、catalog の送信の失敗、または paused による送信見送りで、映像の送信が止まり `onError` が 1 回呼ばれる
- `width` / `height` を明示した配信と、`altGroup` / `keyframeSpacing` を指定した配信は、実行中の寸法変化に追随しない
- 購読側の `VideoDecoder` の再構成は本 issue の対象外とする
- 寸法の解決、再構成の判定、Group の開始、catalog の更新のテストがある
- 公開ドキュメントの `VideoPublishOptions.width` / `height`、`start()` の失敗条件、「カタログの送り直し」の節 (契機、catalog instance と `generatedAt`、寸法変更時の `onCatalog`)、追随の契約、追随しない条件を更新する
- 型検査、lint、単体テストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- W3C WebCodecs の `VideoEncoder` (構成) と `VideoFrame` (visible 寸法)
- draft-ietf-moq-msf-02 §5.2.27 (Width) / §5.2.28 (Height) / §11.3 (映像より前に catalog を publish する MUST)
- draft-ietf-moq-loc-05 §2.3.2.1 (Video Config)
- issue 1012 (映像ビットレート適応。同じ wrapper と Worker に `flush` と `configure` の更新経路を追加する)
- issue 1035 (配信中のトラック差し替え。同じ再構成経路を使う)

## 解決方法

{未着手}
