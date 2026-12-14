# catalog の更新で変わった Track の宣言を購読側の復号器へ反映する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/reconfigure-decoder-on-catalog-update
- Polished: {YYYY-MM-DD}

## 目的

publisher が配信中のトラック差し替え (issue 1035) や映像の寸法変更 (issue 1024) で catalog の宣言を更新し、新しい Group で送り直しても、高レベル `MediaSubscriber` は最初に受けた catalog で解決した Track 情報と復号器の構成を固定したままである。新しい宣言の解像度や音声形式で復号器が再構成されないため、購読側は更新後のメディアを正しく復号できない。後から届く catalog の宣言に追随して復号器を再構成できるようにする。

## 現状

- `MediaSubscriber` は catalog を受信すると、full / delta を適用して保持する catalog を置き換え、`onCatalog` を呼ぶ。トラック情報 (`audioTrackInfo` / `videoTrackInfo`) は購読の開始時に 1 回だけ解決し、後続の catalog で更新しない
- 映像の復号器の再構成は Object Property の VIDEO_CONFIG によるものが既存で、そのときの寸法と codec は購読開始時に解決したトラック情報を使う。音声の復号器の再構成も同じく、購読開始時に解決した samplerate と channelConfig を使う
- issue 1024 は購読側の `VideoDecoder` の再構成を対象外とし、catalog の更新は `onCatalog` で観測できるとしている。issue 0741 も「購読側は最初に届いた catalog でトラックの解決と decoder の組み立てを済ませる (後から届く catalog では作り直さない)」と現状を記述している
- issue 1035 は publisher 側のトラック差し替えで catalog を更新する。映像の幅と高さは最大符号化寸法として増えたときだけ更新され、音声は samplerate と channelConfig が変わったときだけ更新される
- 音声と映像の復号器には、エラーからの復帰を含む既存の再構成の経路がある。再構成の失敗の通知先は issue 1040 では変えず、従来どおり `onError` を使う。復帰を打ち切った後の再構成の扱いは issue 1040 に揃える

## 設計方針

- catalog の更新を受けた時点で、映像と音声の Track 情報を新しい宣言から解決し直し、購読の開始時に解決した値と比較する
- 変わった項目に対応する復号器だけを、新しい宣言で再構成する。映像の幅と高さ、音声の samplerate と channelConfig、codec の変更を対象にする。変わらないメディアの復号器と購読は触らない
- 映像の復号器は、新しい Group の最初のキーフレームを受信した時点で再構成し、それ以前のフレームを新しい寸法で復号しようとしない。音声の復号器は、形式が変わった後の最初の Object から新しい形式で復号する
- 再構成は、issue 1040 が定める復号器のエラーと復帰の扱いに乗せる。再構成の失敗の通知先は変えず、従来どおり `onError` で通知する。再構成の失敗で購読は閉じない
- issue 1040 の `onDecoderError` で `phase: "gave-up"` になった復号器は、catalog の更新による再構成の対象にしない (次の `start()` まで復号を再開しない)
- catalog の更新が差し替えを契機にしない送り直し (30 秒の予約と `paused` 解除) でも同じ経路を使う。宣言が変わらない catalog では再構成しない
- catalog の不備で再構成できない場合は、そのメディアの復号を止めて既存の復号器のエラーの通知に従う
- 公開ドキュメントに、後から届く catalog の宣言の変化に復号器が追随することを書き、追随しない項目 (対象外の項目) を明記する

## 完了条件

- 配信中の catalog 更新で映像の最大符号化寸法が変わったとき、購読側の映像の復号器が新しい寸法で再構成され、新しい Group のキーフレームから復号が続く
- 配信中の catalog 更新で音声の samplerate または channelConfig が変わったとき、購読側の音声の復号器が新しい形式で再構成され、更新後の Object から復号が続く
- 宣言が変わらない catalog の送り直しでは、復号器を再構成しない
- 購読の開始後、最初の catalog に音声または映像の Track が無かった場合に、後から届く catalog で追加された Track は対象外であることを明記し、テストで固定する
- 再構成に失敗しても購読は閉じず、従来どおり `onError` で通知する。復帰の打ち切りと `gave-up` の扱いは issue 1040 に従い、`gave-up` の後の再構成は行わない
- 追加したテストと既存のテストがすべて通る
- 公開ドキュメントが実装と一致する

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- 公開型 `MediaSubscriber`、`MediaSubscriberCallbacks`
- シンボル: `applyCatalogPayload`、`extractTrackInfo`、`reconfigureVideoDecoder`、`reconfigureAudioDecoder`、`videoTrackInfo`、`audioTrackInfo`
- issue 1024 (open。映像の寸法追随。購読側の再構成を対象外としている)
- issue 1035 (open。publisher のトラック差し替え。catalog の更新を送る)
- issue 0741 (open。devtools の catalog の食い違い)
- issue 1040 (open。復号器のエラーと復帰の通知。再構成の失敗の通知先は変えず、`gave-up` 後の再構成は行わない)

## 解決方法

{未着手}
