# 要求した Track が catalog に無いことを型付きで通知する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/change-missing-track-notification
- Polished: {YYYY-MM-DD}

## 目的

`MediaSubscriberOptions` で音声または映像を要求しても、catalog に該当する Track が無い場合は `onError` が呼ばれたうえで `start()` が成功し、その Track だけが欠ける。`onError` は購読の失敗を表すため、アプリは「購読に失敗したのか」「相手がそのメディアを送っていないだけか」を区別できない。

区別できないと、表示のフォールバック (映像なしで音声だけを表示する、音声なしで映像だけを表示する、再接続する) を選べない。要求した Track が catalog に無いことを型付きで通知し、`start()` の成功・失敗の契約を公開ドキュメントに明記する。

既存の `onError` で Track の不在を扱っていたアプリは、この変更で通知を受け取れなくなる。`onTrackMissing` へ移行する必要がある (破壊的変更)。

## 現状

- catalog の受信後に、要求された音声と映像の Track を catalog から解決する。`audio.trackName` / `video.trackName` を指定した場合は名前が一致する Track だけを採り、省略した場合は既定名 (`"audio"` / `"video"`) を優先し、無ければ要求した role の先頭を採る
- 解決できない場合は、メディアごとに `MediaSubscriberCallbacks.onError` へ素の `Error` (`audio track '<name>' not found in catalog` など) を 1 回渡し、そのメディアの Track 情報を null にする
- 解決できたもう一方のメディアは購読を続け、`start()` は成功する。音声と映像の両方を解決できない場合も `start()` は成功し、state は `"active"` になり、`mediaStream` は要求したメディアのトラックを含まない
- 音声と映像の両方が無い場合、`onError` は音声、映像の順に 2 回呼ばれる
- 公開ドキュメントには「トラックを解決できない場合は `onError` で通知し、解決できたもう一方のメディアは購読する」とだけ書かれており、`start()` が成功すること、両方とも無い場合の扱い、型付きで不在を読む方法は書かれていない
- 同じ `onError` は購読の失敗 (SUBSCRIBE の拒否、エラーを示す Status Code の PUBLISH_DONE、`RequestError` など) にも使われており、アプリはメッセージ文字列以外に判別の材料を持たない

## 設計方針

Track の不在を購読の失敗から分離し、専用のコールバックで 1 回だけ通知する。

- `MediaSubscriberCallbacks` に `onTrackMissing?: (missing: MissingTrackInfo) => void` を追加する。公開型 `MissingTrackInfo` は `kind` (`"audio"` / `"video"`) と `trackName` (要求した名前。省略時は既定名) を持つ
- `onTrackMissing` は catalog から Track を解決した時点で、解決できなかったメディアごとに 1 回呼ぶ。音声と映像の両方が無い場合は音声、映像の順に 2 回呼ぶ
- Track の不在では `onError` を呼ばない。不在は失敗ではないため、購読の失敗を表す `onError` から外す (復号器のエラーを分離する issue 1040 と同じ方向)
- `start()` は従来どおり成功する。要求したメディアの一部だけが無い場合は、解決できたメディアの購読を続ける。すべて無い場合も `start()` は成功し、state は `"active"` になる
- `onTrackMissing` は `start()` の実行中に呼ばれる。`start()` の解決後には呼ばれない。`stop()` からの再 `start()` では、その購読期間の catalog に対して改めて呼ぶ
- `onTrackMissing` の例外は他のコールバックと同じく `start()` の失敗として扱い、確保済みの資源を解放する既存の巻き戻しに乗せる
- 通知の対象は catalog の解決結果だけにする。`trackName` の指定が無いときの既定名と role の探索も従来の規則を変えない。catalog の形式自体が不正な場合と、購読の生成に失敗した場合は Track の不在ではないため、従来どおり `onError` と `start()` の失敗を使う

## 完了条件

- catalog に音声が無く映像がある場合、`onTrackMissing` が `kind: "audio"` で 1 回呼ばれ、映像の購読が続き、`start()` が成功する
- catalog に音声と映像の両方が無い場合、`onTrackMissing` が音声、映像の順に 2 回呼ばれ、`start()` が成功する。`onError` は呼ばれない
- `audio.trackName` / `video.trackName` を指定した場合、その名前で解決できなければ `trackName` に指定した名前が入る。省略した場合は既定名が入る
- 購読の失敗 (SUBSCRIBE の拒否、エラーを示す Status Code の PUBLISH_DONE、セッション切断) では `onTrackMissing` を呼ばず、従来どおり `onError` を呼ぶ
- Track の不在の通知、両方とも無い場合の通知の順序、購読の失敗との区別を固定するテストがある
- 高レベル API の公開ドキュメントに、`onTrackMissing`、`start()` の成功・失敗の契約、両方とも無い場合の state と `mediaStream` の扱い、`onError` との区別を記述する
- 既存のチェック (整形・lint・型チェック) とテストが通る

## 参照

- draft-ietf-moq-msf-02 §5
- draft-ietf-moq-msf-02 §5.2.7
- issue 1040

## 解決方法

{未着手}
