# UTF-8 に変換できない SUBSCRIBE_TRACKS の prefix にも応答する

- Created: 2026-12-27
- Completed: 2026-12-27
- Branch: feature/fix-subscribe-tracks-binary-prefix
- Polished: 2026-12-27

## 目的

draft-ietf-moq-transport-23 §2.4.1 の名前空間はバイト列の組であり、UTF-8 である必要はない。文字列の購読 API で扱えない prefix が届いても、§3.6 に沿って要求に応答し、ピアを待たせたままにしない。

## 現状

- namespace モジュールの `decodeSubscribeTracksPayload` は 1 フィールドの中身が 1 バイトの `0xff` でも復号する。一方、trackNamespace モジュールの `trackNamespaceToStrings` はこの入力で例外を投げる。
- `incomingSubscribeTracksHandleFirstMessage` は初期パラメーターの検証後、予約名前空間の検査と認可の前にこの変換を行う。変換例外ではエラー応答も FIN も送らず、受信処理の Promise が reject される。

## 設計方針

- 対象は `incomingSubscribeTracksHandleFirstMessage` が受ける初回の SUBSCRIBE_TRACKS のみとし、REQUEST_UPDATE は変更しない。Request ID と初期パラメーターの検証順を維持し、その後、文字列変換より先に `isRejectedReceiveNamespace` を使う。先頭フィールドが `.` 単体または `.session` なら、後続のバイト列にかかわらずアプリに渡さず `DOES_NOT_EXIST` で拒否する (§2.4.3、§6.5)。
- それ以外は `trackNamespaceToStrings` の変換失敗だけを捕捉する。未認識の予約名前空間もアプリに渡す必要があるため (§2.4.3)、変換できない要求は、拒否前に Request ID、元の prefix の各フィールド (`readonly Uint8Array[]`)、受信パラメーターをまとめてアプリに通知する。低レベルの `ConnectCallbacks.unsupportedSubscribeTracks` と高レベルの `MediaPublisherCallbacks.onUnsupportedSubscribeTracks` を任意の通知先として追加し、`connectMediaSession` を介してつなぐ。既存の文字列による認可 API は変更しない。
- 通知は受理判定ではない。未指定なら既定で不提供とし、指定時も通知の完了を待たず、同期例外や Promise の reject を受信処理から漏らさない。変換できない場合は `incomingSendRequestErrorAndClose` で `DOES_NOT_EXIST` を返す。これは本実装の不提供時の応答であり、非 UTF-8 をプロトコル違反とはしない。置換文字への変換、文字列での認可、購読の登録は行わない。

## 完了条件

- 正当な Request ID と初期パラメーターで、単独または複数フィールド中の非 UTF-8 を含む初回要求を受けると、通知の有無や失敗によらず、応答方向に SUBSCRIBE_TRACKS_ERROR (`DOES_NOT_EXIST`) を 1 回送って FIN する。セッションは維持され、購読は登録されず、例外が受信処理から漏れない。
- 先頭が `0x2e 0xff` のフィールド、または `.foo` の後続が非 UTF-8 の場合も、通知先には元の要求が 1 回届く。`.` 単体と `.session` は後続が非 UTF-8 でも通知しない。この拒否対象を除く正常な UTF-8 (未認識の `.foo` を含む) と 0 フィールドの prefix は従来どおり認可判定に進む。受信経路を単体テストで確認し、両 API の通知条件と応答を文書化する。

## 解決方法

- 受信 SUBSCRIBE_TRACKS の先頭メッセージ処理で、予約名前空間の判定を文字列変換より先に移し、`.` 単体と `.session` は後続が非 UTF-8 でも通知せず `DOES_NOT_EXIST` で拒否するようにした。
- `trackNamespaceToStrings` の変換失敗だけを捕捉し、Request ID、元の prefix の各フィールド (バイト列)、受信した Message Parameters を、低レベルの `ConnectCallbacks.unsupportedSubscribeTracks` と高レベルの `MediaPublisherCallbacks.onUnsupportedSubscribeTracks` へ通知するようにした。通知は応答前に 1 回行い、完了を待たず、同期例外や Promise の reject が受信処理へ漏れないようにした。通知コールバックは利用者の callbacks オブジェクトをレシーバとして呼ぶ。
- 通知の有無や失敗によらず、変換できない要求には `DOES_NOT_EXIST` の `REQUEST_ERROR` を 1 回送って応答ストリームを FIN し、セッションを維持し、文字列認可と購読登録へ進まないようにした。REQUEST_UPDATE は変更していない。
- `connectMediaSession` で高レベルの通知先を配線し、公開型を追加して低レベルと高レベルの文書に通知条件と応答を記載した。
- テストを追加した。単一・複数フィールドの非 UTF-8、通知内容とレシーバ、通知なし・同期例外・Promise reject・未完了 Promise、予約名前空間と文字列変換の順序、Request ID・初期パラメータ・parameter scope の検証順、正常な UTF-8 と 0 フィールド、本番受信入口、低レベル・高レベルの通知先の配線を確認する。
- 検証: 対象テスト 265 件、全体の単体テスト 6457 件、`vp check`、`tsc --noEmit` が成功した。
