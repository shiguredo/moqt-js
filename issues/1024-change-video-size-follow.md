# 実際のフレームサイズに追随して映像エンコーダーを構成する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/change-video-size-follow
- Polished: {YYYY-MM-DD}

## 目的

画面共有では、取得直後の `getSettings()` が最初のフレームより前の一時的なサイズを返すことがあり、そのサイズで catalog とエンコーダーを構成すると受信側の縦横比が崩れる。また共有中に共有対象のウィンドウのサイズが変わっても、開始時の固定サイズで符号化し続けるため、実際の解像度に追随できない。

音声は取り出し経路が実際に流す形式を catalog とエンコーダーへ反映しているが、映像だけが開始時の推定値に固定されている。同じ「取り出し経路が決める実際の形式を catalog とエンコーダーへ反映する」扱いに揃える。

## 現状

- `start()` は `resolveVideoPublishSettings` で幅と高さを解決する。`VideoPublishOptions.width` / `height` の指定が無ければトラックの `getSettings()`、それも返さなければ 640x480 を使う
- 解決した値は `resolvedVideo` として保持し、catalog の `width` / `height` を作る `createCatalogTracks` と、映像エンコーダーを構成する `setupEncoders` の両方に同じ値を使う
- catalog の公開は映像の最初の Object より前に行う。映像エンコーダーの構成はその catalog の公開後である
- `processVideoFrames` は読んだフレームの寸法を調べず、そのまま `encode` する。フレームの寸法が構成と違っても再構成しない
- 実行中に catalog を組み立て直す経路はない。`buildCatalog` は `resolvedVideo` から作った catalog を保持し、`republishCatalog` は保持した catalog をそのまま送る。catalog は delta を送らない
- 音声は `prepareAudioFrameSource` が取り出し経路の形式で `resolvedAudio` を置き換える (`withCapturedAudioFormat`)。映像に対応する処理は無い
- 0842 は正常な PUBLISH_DONE の通知であり、サイズ追随は対象外である

## 設計方針

### 開始時のサイズ

- `width` / `height` の指定が無い場合は、最初のフレームの実サイズで catalog とエンコーダーを構成する。`prepareAudioFrameSource` と同じ位置に映像の取り出し経路を準備する段を設け、最初の `VideoFrame` を読んでから `resolvedVideo` の幅と高さを確定する
- 読んだ最初のフレームは捨てずに符号化の先頭に使う。catalog を映像の Object より前に送る MUST と、エンコーダーの構成が catalog に載せた寸法と一致することを両立させる
- 最初のフレームを得るまでの待ちに上限を設け、得られない場合は `start()` を失敗させる。音声の取り出し経路を作れない場合と同じく、確保済みの資源は巻き戻しで解放する
- 寸法は `VideoFrame` の表示寸法から取る。`getSettings()` の値を正とせず、取得直後の一時的な値を catalog とエンコーダーの構成に使わない
- `width` / `height` を明示した場合は従来どおり固定し、フレームの実サイズで上書きしない

### 実行中の追随

- `processVideoFrames` でフレームの表示寸法を観測し、構成中の寸法と違うフレームが 2 枚続いたら再構成する。単発の揺れでは再構成しない
- 再構成の前に投入済みの出力を `flush` で出し切る。再構成後の最初のフレームはキーフレームにし、新しい Group を開始する。直前の Group はそこで終える
- catalog を組み立て直し、新しい寸法を載せた catalog を新しい Group の最初の Object より前に送る。catalog は delta を送らないため、更新はフル catalog の送り直しになる。復号設定 (`VIDEO_CONFIG`) は新しい Group の先頭 Object に載せる
- catalog の値は宣言であり、符号化の実寸法と食い違ったまま続けない。再構成か catalog の送信に失敗したら、映像の送信を止めて `onError` に 1 回だけ通知する
- 再構成の間も音声、Session、PUBLISH は作り直さない。Group の採番とキーフレーム間隔の判定は既存の仕組みをそのまま使う
- 追随の対象は既定の配信だけにする。`altGroup` / `keyframeSpacing` を指定した配信では、Group の切り替え境界と Group 内の Object 数の意味が変わるため、実行中の寸法変更では再構成せず、開始時の寸法のまま固定する。この制限はドキュメントに書く

## 完了条件

- `width` / `height` を指定しない配信で、最初のフレームの実サイズが catalog とエンコーダーに使われる
- 開始時の `getSettings()` が一時的なサイズを返しても、その値で構成されない
- 実行中にフレームの寸法が変わると、エンコーダーと catalog が新しい寸法で更新され、新しい Group がキーフレームで始まる
- `width` / `height` を明示した配信と、`altGroup` / `keyframeSpacing` を指定した配信は固定のままで、寸法の変化に追随しない
- 最初のフレームが得られない場合に `start()` が失敗し、確保済みの資源が解放される
- 寸法の解決、再構成の判定、Group の開始、catalog の送り直しのテストがある
- 公開ドキュメントの `VideoPublishOptions.width` / `height` に、未指定時の扱い、追随の契約、追随しない条件を書く
- 既存の検証 (型検査・lint・テスト) が通る

## 参照

- W3C WebCodecs の `VideoEncoder` (構成と `VideoFrame` の表示寸法)
- draft-ietf-moq-msf-02 §5.2.27 (Width) / §5.2.28 (Height) / §11.3 (映像より前に catalog を publish する MUST)
- draft-ietf-moq-loc-05 §2.3.2.1 (Video Config)
- issue 0842

## 解決方法

{未着手}
