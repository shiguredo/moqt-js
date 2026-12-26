# UTF-8 に変換できない SUBSCRIBE_TRACKS の prefix にも応答する

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-subscribe-tracks-binary-prefix
- Polished: {YYYY-MM-DD}

## 目的

draft-ietf-moq-transport-23 §2.4.1 の名前空間はバイト列の組であり、UTF-8 である必要はない。文字列の購読 API で扱えない prefix が届いても、§3.6 に沿って要求に応答し、ピアを待たせたままにしない。

## 現状

- namespace モジュールの `decodeSubscribeTracksPayload` は 1 フィールドの中身が 1 バイトの `0xff` でも復号する。一方、trackNamespace モジュールの `trackNamespaceToStrings` はこの入力で例外を投げる。
- `incomingSubscribeTracksHandleFirstMessage` は初期パラメーターの検証後、予約名前空間の検査と認可の前にこの変換を行う。変換例外ではエラー応答も FIN も送らず、受信処理の Promise が reject される。

## 設計方針

- 予約名前空間をバイト列のまま判定する。文字列への変換に失敗した場合は、この実装が提供できない名前空間として `incomingSendRequestErrorAndClose` で `DOES_NOT_EXIST` を返す。これは本実装の拒否方針であり、UTF-8 以外をプロトコル違反とはしない。
- 置換文字への変換で別の prefix と同一視しない。変換失敗の処理は変換箇所に限定し、認可や要求の登録へ進まない。公開 API の型、Request ID や初期パラメーターの検証順は変えない。

## 完了条件

- 正当な Request ID と初期パラメーターで、単独または複数フィールド中の非 UTF-8 を含む要求を受けると、応答方向に SUBSCRIBE_TRACKS_ERROR を 1 回送って FIN する。セッションは維持され、購読は登録されず、変換例外が受信処理から漏れない。
- 正常な UTF-8、0 フィールドの prefix、予約名前空間の既存の扱いも含めて受信経路を単体テストで確認する。
